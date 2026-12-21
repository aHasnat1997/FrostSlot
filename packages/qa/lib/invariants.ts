/**
 * Global database invariant verifier derived from `docs/frostslot-checks.sql`
 * and Phase 1 conditions. Must pass in `afterEach` of every integration,
 * concurrency, chaos, and E2E test.
 *
 * Uses Prisma Client (`groupBy`, `findMany`) for checks 1–7 whenever a `Pool`
 * is passed. Raw SQL is retained ONLY inside `packages/qa` for:
 * - Check 8 (`audit_event.seq` contiguous `1..N` via `COUNT(*) <> COUNT(DISTINCT seq)`),
 *   which Prisma `groupBy` cannot express in a single aggregation query.
 * - Uncommitted `PoolClient` transactions inside `HARNESS-INV-01..08` negative
 *   tests (where a separate `PrismaClient` pool cannot see rolled-back rows).
 */

import { createPrismaClient, type PrismaClient } from "@FrostSlot/db/client";
import type { Pool, PoolClient } from "pg";

/** Queryable PostgreSQL connection (pool or transaction client). */
export type Queryable = Pool | PoolClient;

/** Thrown when any global FrostSlot PostgreSQL invariant is violated. */
export class InvariantViolationError extends Error {
  readonly violations: string[];

  constructor(violations: string[]) {
    super(`FrostSlot invariant violation(s):\n- ${violations.join("\n- ")}`);
    this.name = "InvariantViolationError";
    this.violations = violations;
  }
}

function isPool(db: Queryable): db is Pool {
  return "connect" in db && "totalCount" in db;
}

async function assertInvariantsWithPrisma(prisma: PrismaClient, pool: Pool): Promise<void> {
  const violations: string[] = [];

  // 1. Compartment bounds (0 <= reserved <= capacity)
  const compartments = await prisma.trip_compartment.findMany({
    select: { id: true, reserved: true, capacity: true },
  });
  const outOfBounds = compartments.filter((c) => c.reserved < 0 || c.reserved > c.capacity);
  if (outOfBounds.length > 0) {
    violations.push(
      `Compartment bounds violated on ${outOfBounds.length} row(s): ${JSON.stringify(
        outOfBounds.map((c) => ({ id: c.id.toString(), reserved: c.reserved, capacity: c.capacity })),
      )}`,
    );
  }

  // 2. Compartment reserved equals SUM(ACTIVE allocation.pallets)
  const activeByComp = await prisma.allocation.groupBy({
    by: ["trip_compartment_id"],
    where: { status: "ACTIVE" },
    _sum: { pallets: true },
  });
  const compSumMap = new Map(activeByComp.map((g) => [g.trip_compartment_id, g._sum.pallets ?? 0]));
  const reservedMismatch = compartments.filter((c) => c.reserved !== (compSumMap.get(c.id) ?? 0));
  if (reservedMismatch.length > 0) {
    violations.push(
      `Compartment reserved <> active allocations on ${reservedMismatch.length} row(s): ${JSON.stringify(
        reservedMismatch.map((c) => ({
          id: c.id.toString(),
          reserved: c.reserved,
          active_pallets: String(compSumMap.get(c.id) ?? 0),
        })),
      )}`,
    );
  }

  // 3. Every non-STRANDED shipment has SUM(ACTIVE allocation.pallets) = shipment.pallets
  const nonStranded = await prisma.shipment.findMany({
    where: { status: { not: "STRANDED" } },
    select: { id: true, pallets: true },
  });
  const activeByShipment = await prisma.allocation.groupBy({
    by: ["shipment_id"],
    where: { status: "ACTIVE" },
    _sum: { pallets: true },
  });
  const shpSumMap = new Map(activeByShipment.map((g) => [g.shipment_id, g._sum.pallets ?? 0]));
  const shipmentMismatch = nonStranded.filter((s) => s.pallets !== (shpSumMap.get(s.id) ?? 0));
  if (shipmentMismatch.length > 0) {
    violations.push(
      `Non-STRANDED shipment placement mismatch on ${shipmentMismatch.length} row(s): ${JSON.stringify(
        shipmentMismatch.map((s) => ({
          id: s.id.toString(),
          pallets: s.pallets,
          active_pallets: String(shpSumMap.get(s.id) ?? 0),
        })),
      )}`,
    );
  }

  // 4. Invariant 3: every ACTIVE allocation's trip.eta <= shipment.deliver_by
  const activeAllocs = await prisma.allocation.findMany({
    where: { status: "ACTIVE" },
    select: {
      id: true,
      shipment_id: true,
      shipment: { select: { deliver_by: true } },
      compartment: { select: { trip: { select: { eta: true } } } },
    },
  });
  const lateAllocs = activeAllocs.filter(
    (a) => a.compartment.trip.eta.getTime() > a.shipment.deliver_by.getTime(),
  );
  if (lateAllocs.length > 0) {
    violations.push(
      `Active allocation violates deliver_by (trip.eta > shipment.deliver_by) on ${lateAllocs.length} row(s): ${JSON.stringify(
        lateAllocs.map((a) => ({
          allocation_id: a.id.toString(),
          shipment_id: a.shipment_id.toString(),
          eta: a.compartment.trip.eta,
          deliver_by: a.shipment.deliver_by,
        })),
      )}`,
    );
  }

  // 5. (partner_id, external_ref) uniqueness where external_ref IS NOT NULL
  const dupRefs = await prisma.shipment.groupBy({
    by: ["partner_id", "external_ref"],
    where: { external_ref: { not: null } },
    _count: { _all: true },
    having: { external_ref: { _count: { gt: 1 } } },
  });
  if (dupRefs.length > 0) {
    violations.push(`Duplicate (partner_id, external_ref) detected: ${JSON.stringify(dupRefs)}`);
  }

  // 6. At most one open incident per compartment
  const dupOpen = await prisma.incident.groupBy({
    by: ["trip_compartment_id"],
    where: { status: { not: "COMPLETED" } },
    _count: { _all: true },
    having: { trip_compartment_id: { _count: { gt: 1 } } },
  });
  if (dupOpen.length > 0) {
    violations.push(
      `Multiple open incidents per compartment: ${JSON.stringify(
        dupOpen.map((d) => ({ trip_compartment_id: d.trip_compartment_id.toString(), cnt: String(d._count._all) })),
      )}`,
    );
  }

  // 7. At most one APPROVED plan per incident
  const dupApproved = await prisma.rescue_plan.groupBy({
    by: ["incident_id"],
    where: { status: "APPROVED" },
    _count: { _all: true },
    having: { incident_id: { _count: { gt: 1 } } },
  });
  if (dupApproved.length > 0) {
    violations.push(
      `Multiple APPROVED plans per incident: ${JSON.stringify(
        dupApproved.map((d) => ({ incident_id: d.incident_id.toString(), cnt: String(d._count._all) })),
      )}`,
    );
  }

  // 8. Raw SQL only here: Prisma groupBy cannot express COUNT(*) <> COUNT(DISTINCT seq).
  const auditSeqRes = await pool.query<{
    incident_id: string;
    total: string;
    distinct_seq: string;
    min_seq: number;
    max_seq: number;
  }>(
    `SELECT incident_id,
            COUNT(*) AS total,
            COUNT(DISTINCT seq) AS distinct_seq,
            MIN(seq) AS min_seq,
            MAX(seq) AS max_seq
     FROM audit_event
     WHERE incident_id IS NOT NULL AND seq IS NOT NULL
     GROUP BY 1
     HAVING COUNT(*) <> COUNT(DISTINCT seq)
         OR MIN(seq) <> 1
         OR MAX(seq) <> COUNT(*)`,
  );
  if (auditSeqRes.rows.length > 0) {
    violations.push(`Audit sequence gap or duplicate detected: ${JSON.stringify(auditSeqRes.rows)}`);
  }

  if (violations.length > 0) {
    throw new InvariantViolationError(violations);
  }
}

async function assertInvariantsWithClient(db: PoolClient): Promise<void> {
  // Raw SQL path used strictly inside HARNESS-INV-01..08 uncommitted transactions.
  const violations: string[] = [];

  const boundsRes = await db.query(
    `SELECT id, reserved, capacity FROM trip_compartment WHERE reserved < 0 OR reserved > capacity`,
  );
  if (boundsRes.rows.length > 0) {
    violations.push(`Compartment bounds violated on ${boundsRes.rows.length} row(s): ${JSON.stringify(boundsRes.rows)}`);
  }

  const reservedMismatchRes = await db.query(
    `SELECT tc.id, tc.reserved, COALESCE(a.pallets, 0) AS active_pallets
     FROM trip_compartment tc
     LEFT JOIN (
       SELECT trip_compartment_id, SUM(pallets) AS pallets FROM allocation WHERE status = 'ACTIVE' GROUP BY 1
     ) a ON a.trip_compartment_id = tc.id
     WHERE tc.reserved <> COALESCE(a.pallets, 0)`,
  );
  if (reservedMismatchRes.rows.length > 0) {
    violations.push(`Compartment reserved <> active allocations on ${reservedMismatchRes.rows.length} row(s): ${JSON.stringify(reservedMismatchRes.rows)}`);
  }

  const shipmentPlacementRes = await db.query(
    `SELECT s.id, s.pallets, COALESCE(a.pallets, 0) AS active_pallets
     FROM shipment s
     LEFT JOIN (
       SELECT shipment_id, SUM(pallets) AS pallets FROM allocation WHERE status = 'ACTIVE' GROUP BY 1
     ) a ON a.shipment_id = s.id
     WHERE s.status <> 'STRANDED' AND s.pallets <> COALESCE(a.pallets, 0)`,
  );
  if (shipmentPlacementRes.rows.length > 0) {
    violations.push(`Non-STRANDED shipment placement mismatch on ${shipmentPlacementRes.rows.length} row(s): ${JSON.stringify(shipmentPlacementRes.rows)}`);
  }

  const deliverByRes = await db.query(
    `SELECT a.id AS allocation_id, s.id AS shipment_id, t.eta, s.deliver_by
     FROM allocation a
     JOIN shipment s ON s.id = a.shipment_id
     JOIN trip_compartment tc ON tc.id = a.trip_compartment_id
     JOIN trip t ON t.id = tc.trip_id
     WHERE a.status = 'ACTIVE' AND t.eta > s.deliver_by`,
  );
  if (deliverByRes.rows.length > 0) {
    violations.push(`Active allocation violates deliver_by (trip.eta > shipment.deliver_by) on ${deliverByRes.rows.length} row(s): ${JSON.stringify(deliverByRes.rows)}`);
  }

  const dupExternalRefRes = await db.query(
    `SELECT partner_id, external_ref, COUNT(*) AS cnt FROM shipment WHERE external_ref IS NOT NULL GROUP BY 1, 2 HAVING COUNT(*) > 1`,
  );
  if (dupExternalRefRes.rows.length > 0) {
    violations.push(`Duplicate (partner_id, external_ref) detected: ${JSON.stringify(dupExternalRefRes.rows)}`);
  }

  const dupOpenIncidentsRes = await db.query(
    `SELECT trip_compartment_id, COUNT(*) AS cnt FROM incident WHERE status <> 'COMPLETED' GROUP BY 1 HAVING COUNT(*) > 1`,
  );
  if (dupOpenIncidentsRes.rows.length > 0) {
    violations.push(`Multiple open incidents per compartment: ${JSON.stringify(dupOpenIncidentsRes.rows)}`);
  }

  const dupApprovedPlanRes = await db.query(
    `SELECT incident_id, COUNT(*) AS cnt FROM rescue_plan WHERE status = 'APPROVED' GROUP BY 1 HAVING COUNT(*) > 1`,
  );
  if (dupApprovedPlanRes.rows.length > 0) {
    violations.push(`Multiple APPROVED plans per incident: ${JSON.stringify(dupApprovedPlanRes.rows)}`);
  }

  const auditSeqRes = await db.query(
    `SELECT incident_id, COUNT(*) AS total, COUNT(DISTINCT seq) AS distinct_seq, MIN(seq) AS min_seq, MAX(seq) AS max_seq
     FROM audit_event WHERE incident_id IS NOT NULL AND seq IS NOT NULL
     GROUP BY 1 HAVING COUNT(*) <> COUNT(DISTINCT seq) OR MIN(seq) <> 1 OR MAX(seq) <> COUNT(*)`,
  );
  if (auditSeqRes.rows.length > 0) {
    violations.push(`Audit sequence gap or duplicate detected: ${JSON.stringify(auditSeqRes.rows)}`);
  }

  if (violations.length > 0) {
    throw new InvariantViolationError(violations);
  }
}

export async function assertInvariants(db: Queryable): Promise<void> {
  if (isPool(db)) {
    const prisma = createPrismaClient(db);
    try {
      await assertInvariantsWithPrisma(prisma, db);
    } finally {
      await prisma.$disconnect().catch(() => {});
    }
    return;
  }
  await assertInvariantsWithClient(db);
}
