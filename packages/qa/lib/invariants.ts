/**
 * Global database invariant verifier derived from `docs/frostslot-checks.sql`
 * and Phase 1 conditions. Must pass in `afterEach` of every integration,
 * concurrency, chaos, and E2E test.
 */

import type { Pool, PoolClient } from "pg";

/** Queryable PostgreSQL connection (pool or transaction client). */
export type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

/** Thrown when any global FrostSlot PostgreSQL invariant is violated. */
export class InvariantViolationError extends Error {
  readonly violations: string[];

  constructor(violations: string[]) {
    super(`FrostSlot invariant violation(s):\n- ${violations.join("\n- ")}`);
    this.name = "InvariantViolationError";
    this.violations = violations;
  }
}

/**
 * Verifies all 8 global FrostSlot invariants against PostgreSQL:
 * 1. No compartment has `reserved < 0` or `reserved > capacity`.
 * 2. Every compartment's `reserved` equals the sum of its `ACTIVE` allocations.
 * 3. Every non-`STRANDED` shipment has `SUM(ACTIVE allocation.pallets) = shipment.pallets`.
 * 4. Invariant 3 (`frostslot-checks.sql`): every `ACTIVE` allocation's `trip.eta <= shipment.deliver_by`.
 * 5. `(partner_id, external_ref)` has zero duplicates where `external_ref IS NOT NULL`.
 * 6. At most one open (`status <> 'COMPLETED'`) incident exists per compartment.
 * 7. At most one `APPROVED` rescue plan exists per incident.
 * 8. `audit_event.seq` per incident is contiguous (`1..N`) with zero gaps or duplicates.
 *
 * @param db - Active PostgreSQL pool or transaction client.
 * @throws {InvariantViolationError} If any invariant check returns violating rows.
 */
export async function assertInvariants(db: Queryable): Promise<void> {
  const violations: string[] = [];

  const boundsRes = await db.query<{ id: string; reserved: number; capacity: number }>(
    `SELECT id, reserved, capacity
     FROM trip_compartment
     WHERE reserved < 0 OR reserved > capacity`,
  );
  if (boundsRes.rows.length > 0) {
    violations.push(
      `Compartment bounds violated on ${boundsRes.rows.length} row(s): ${JSON.stringify(boundsRes.rows)}`,
    );
  }

  const reservedMismatchRes = await db.query<{
    id: string;
    reserved: number;
    active_pallets: string;
  }>(
    `SELECT tc.id, tc.reserved, COALESCE(a.pallets, 0) AS active_pallets
     FROM trip_compartment tc
     LEFT JOIN (
       SELECT trip_compartment_id, SUM(pallets) AS pallets
       FROM allocation
       WHERE status = 'ACTIVE'
       GROUP BY 1
     ) a ON a.trip_compartment_id = tc.id
     WHERE tc.reserved <> COALESCE(a.pallets, 0)`,
  );
  if (reservedMismatchRes.rows.length > 0) {
    violations.push(
      `Compartment reserved <> active allocations on ${reservedMismatchRes.rows.length} row(s): ${JSON.stringify(reservedMismatchRes.rows)}`,
    );
  }

  const shipmentPlacementRes = await db.query<{
    id: string;
    pallets: number;
    active_pallets: string;
  }>(
    `SELECT s.id, s.pallets, COALESCE(a.pallets, 0) AS active_pallets
     FROM shipment s
     LEFT JOIN (
       SELECT shipment_id, SUM(pallets) AS pallets
       FROM allocation
       WHERE status = 'ACTIVE'
       GROUP BY 1
     ) a ON a.shipment_id = s.id
     WHERE s.status <> 'STRANDED' AND s.pallets <> COALESCE(a.pallets, 0)`,
  );
  if (shipmentPlacementRes.rows.length > 0) {
    violations.push(
      `Non-STRANDED shipment placement mismatch on ${shipmentPlacementRes.rows.length} row(s): ${JSON.stringify(shipmentPlacementRes.rows)}`,
    );
  }

  const deliverByRes = await db.query<{
    allocation_id: string;
    shipment_id: string;
    eta: Date;
    deliver_by: Date;
  }>(
    `SELECT a.id AS allocation_id, s.id AS shipment_id, t.eta, s.deliver_by
     FROM allocation a
     JOIN shipment s ON s.id = a.shipment_id
     JOIN trip_compartment tc ON tc.id = a.trip_compartment_id
     JOIN trip t ON t.id = tc.trip_id
     WHERE a.status = 'ACTIVE' AND t.eta > s.deliver_by`,
  );
  if (deliverByRes.rows.length > 0) {
    violations.push(
      `Active allocation violates deliver_by (trip.eta > shipment.deliver_by) on ${deliverByRes.rows.length} row(s): ${JSON.stringify(deliverByRes.rows)}`,
    );
  }

  const dupExternalRefRes = await db.query<{
    partner_id: number;
    external_ref: string;
    cnt: string;
  }>(
    `SELECT partner_id, external_ref, COUNT(*) AS cnt
     FROM shipment
     WHERE external_ref IS NOT NULL
     GROUP BY 1, 2
     HAVING COUNT(*) > 1`,
  );
  if (dupExternalRefRes.rows.length > 0) {
    violations.push(
      `Duplicate (partner_id, external_ref) detected: ${JSON.stringify(dupExternalRefRes.rows)}`,
    );
  }

  const dupOpenIncidentsRes = await db.query<{ trip_compartment_id: string; cnt: string }>(
    `SELECT trip_compartment_id, COUNT(*) AS cnt
     FROM incident
     WHERE status <> 'COMPLETED'
     GROUP BY 1
     HAVING COUNT(*) > 1`,
  );
  if (dupOpenIncidentsRes.rows.length > 0) {
    violations.push(
      `Multiple open incidents per compartment: ${JSON.stringify(dupOpenIncidentsRes.rows)}`,
    );
  }

  const dupApprovedPlanRes = await db.query<{ incident_id: string; cnt: string }>(
    `SELECT incident_id, COUNT(*) AS cnt
     FROM rescue_plan
     WHERE status = 'APPROVED'
     GROUP BY 1
     HAVING COUNT(*) > 1`,
  );
  if (dupApprovedPlanRes.rows.length > 0) {
    violations.push(
      `Multiple APPROVED plans per incident: ${JSON.stringify(dupApprovedPlanRes.rows)}`,
    );
  }

  const auditSeqRes = await db.query<{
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
    violations.push(
      `Audit sequence gap or duplicate detected: ${JSON.stringify(auditSeqRes.rows)}`,
    );
  }

  if (violations.length > 0) {
    throw new InvariantViolationError(violations);
  }
}
