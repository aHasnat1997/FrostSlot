import type { PoolClient } from "pg";

export { writeConflictAudit } from "./conflict-audit";

export interface LockedCompartmentRow {
  id: string;
  capacity: number;
  reserved: number;
  health: "HEALTHY" | "FAILED";
  zone: "CHILLED" | "FROZEN";
  lane_id: number;
  eta: Date;
  origin_code: string;
  dest_code: string;
}

export interface MoveRow {
  from_allocation_id: string;
  to_trip_compartment_id: string;
  pallets: number;
  shipment_id: string;
  deliver_by: Date;
  from_status: string;
  from_pallets: number;
  from_comp_id: string;
}

export interface PlanRecord {
  id: string;
  status: string;
  full_rescue: boolean;
  pallets_total: number;
  pallets_placed: number;
  pallets_stranded: number;
  done_by: Date;
  strategy: string;
}

export interface IncidentRecord {
  id: string;
  trip_compartment_id: string;
  kind: "COOLING_FAILURE" | "DELAY";
  status: string;
  version: number;
  spoilage_deadline: Date;
}

export interface ReleasedAllocationRow {
  id: string;
  trip_compartment_id: string;
  pallets: number;
}

export type RevalidateAndApplyOutcome =
  | {
      kind: "applied";
      version: number;
      auditSeq: number;
      invalidateKey: { laneCode: string; zone: string } | null;
    }
  | {
      kind: "stale";
      reason: string;
    };

/**
 * Shared revalidation & atomic apply pipeline for both `approvePlan` and
 * `overridePlan`: locks all affected compartments in ascending numeric ID order,
 * validates deadline, source state, target health, ETA, and net capacity, then
 * updates allocations, compartments, shipments, plans, incident, and audit.
 */
export async function revalidateAndApplyPlan(
  client: PoolClient,
  params: {
    mode: "APPROVE" | "OVERRIDE";
    incident: IncidentRecord;
    plan: PlanRecord;
    oldPlanId?: string;
    oldAllocs?: ReleasedAllocationRow[];
    actor: string;
    requestId?: string;
    now: Date;
  },
): Promise<RevalidateAndApplyOutcome> {
  const { mode, incident, plan, oldPlanId, oldAllocs = [], actor, requestId, now } = params;

  const movesRes = await client.query<MoveRow>(
    `SELECT
       m.from_allocation_id::text AS from_allocation_id,
       m.to_trip_compartment_id::text AS to_trip_compartment_id,
       m.pallets,
       a.shipment_id::text AS shipment_id,
       s.deliver_by,
       a.status AS from_status,
       a.pallets AS from_pallets,
       a.trip_compartment_id::text AS from_comp_id
     FROM rescue_plan_move m
     JOIN allocation a ON a.id = m.from_allocation_id
     JOIN shipment s ON s.id = a.shipment_id
     WHERE m.plan_id = $1::bigint
     ORDER BY m.from_allocation_id ASC, m.to_trip_compartment_id ASC`,
    [plan.id],
  );
  const moves = movesRes.rows;

  const compIdSet = new Set<string>([incident.trip_compartment_id]);
  for (const a of oldAllocs) compIdSet.add(a.trip_compartment_id);
  for (const m of moves) {
    compIdSet.add(m.from_comp_id);
    compIdSet.add(m.to_trip_compartment_id);
  }
  const sortedCompIds = [...compIdSet].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
  );

  // Lock source and target compartments in ascending ID order.
  const compsRes = await client.query<LockedCompartmentRow>(
    `SELECT
       tc.id::text AS id,
       tc.capacity,
       tc.reserved,
       tc.health,
       tc.zone,
       tc.lane_id,
       t.eta,
       oh.code AS origin_code,
       dh.code AS dest_code
     FROM trip_compartment tc
     JOIN trip t ON t.id = tc.trip_id
     JOIN lane l ON l.id = tc.lane_id
     JOIN hub oh ON oh.id = l.origin_hub_id
     JOIN hub dh ON dh.id = l.destination_hub_id
     WHERE tc.id = ANY($1::bigint[])
     ORDER BY tc.id ASC
     FOR UPDATE OF tc`,
    [sortedCompIds],
  );
  const compById = new Map(compsRes.rows.map((c) => [c.id, c]));

  const releasedByComp = new Map<string, number>();
  for (const a of oldAllocs) {
    releasedByComp.set(
      a.trip_compartment_id,
      (releasedByComp.get(a.trip_compartment_id) ?? 0) + Number(a.pallets),
    );
  }

  const movesByFromAlloc = new Map<string, MoveRow[]>();
  for (const m of moves) {
    const list = movesByFromAlloc.get(m.from_allocation_id) ?? [];
    list.push(m);
    movesByFromAlloc.set(m.from_allocation_id, list);
  }

  const addedByComp = new Map<string, number>();
  let staleReason: string | null = null;

  if (new Date(plan.done_by).getTime() > new Date(incident.spoilage_deadline).getTime()) {
    staleReason =
      mode === "OVERRIDE"
        ? "Replacement plan done_by exceeds incident spoilage_deadline"
        : "Plan done_by exceeds incident spoilage_deadline";
  }

  if (!staleReason) {
    for (const m of moves) {
      if (mode === "APPROVE" && m.from_status !== "ACTIVE") {
        staleReason = `Source allocation ${m.from_allocation_id} is no longer ACTIVE`;
        break;
      }
      const target = compById.get(m.to_trip_compartment_id);
      if (!target) {
        staleReason = `Target compartment ${m.to_trip_compartment_id} missing`;
        break;
      }
      if (target.health !== "HEALTHY") {
        staleReason = `Target compartment ${target.id} is no longer HEALTHY`;
        break;
      }
      if (new Date(target.eta).getTime() > new Date(m.deliver_by).getTime()) {
        staleReason = `Target compartment ${target.id} ETA exceeds shipment ${m.shipment_id} deliver_by`;
        break;
      }
      addedByComp.set(target.id, (addedByComp.get(target.id) ?? 0) + Number(m.pallets));
    }
  }

  for (const [, allocMoves] of movesByFromAlloc) {
    const first = allocMoves[0]!;
    const movedSum = allocMoves.reduce((s, m) => s + Number(m.pallets), 0);
    const residual = Number(first.from_pallets) - movedSum;
    if (residual > 0) {
      addedByComp.set(first.from_comp_id, (addedByComp.get(first.from_comp_id) ?? 0) + residual);
    }
    if (mode === "APPROVE") {
      releasedByComp.set(
        first.from_comp_id,
        (releasedByComp.get(first.from_comp_id) ?? 0) + Number(first.from_pallets),
      );
    }
  }

  if (!staleReason) {
    for (const [compId, added] of addedByComp) {
      const comp = compById.get(compId)!;
      const virtualReserved = Number(comp.reserved) - (releasedByComp.get(compId) ?? 0);
      const free = Number(comp.capacity) - virtualReserved;
      if (free < added) {
        staleReason =
          mode === "OVERRIDE"
            ? `Compartment ${compId} has only ${free} free slots after release, needs ${added}`
            : `Target compartment ${compId} has only ${free} free slots, needs ${added}`;
        break;
      }
    }
  }

  if (staleReason) {
    return { kind: "stale", reason: staleReason };
  }

  if (mode === "APPROVE") {
    for (const fromAllocId of movesByFromAlloc.keys()) {
      await client.query(
        `UPDATE allocation SET status = 'MOVED', closed_at = $1 WHERE id = $2::bigint`,
        [now, fromAllocId],
      );
    }
  } else if (oldPlanId) {
    await client.query(
      `UPDATE allocation SET status = 'RELEASED', closed_at = $1
       WHERE created_by_plan_id = $2::bigint AND status = 'ACTIVE'`,
      [now, oldPlanId],
    );
  }

  // Apply net reserved deltas in ascending compartment ID order.
  for (const compId of sortedCompIds) {
    const delta = (addedByComp.get(compId) ?? 0) - (releasedByComp.get(compId) ?? 0);
    if (delta !== 0) {
      await client.query(
        `UPDATE trip_compartment
         SET reserved = reserved + $1, version = version + 1
         WHERE id = $2::bigint`,
        [delta, compId],
      );
    }
  }

  const shipmentMovedTotals = new Map<string, { moved: number; fromTotal: number }>();
  for (const [fromAllocId, allocMoves] of movesByFromAlloc) {
    const first = allocMoves[0]!;
    const srcComp = compById.get(first.from_comp_id)!;
    const movedSum = allocMoves.reduce((s, m) => s + Number(m.pallets), 0);
    const residual = Number(first.from_pallets) - movedSum;

    if (residual > 0) {
      await client.query(
        `INSERT INTO allocation (
           shipment_id, trip_compartment_id, zone, lane_id, pallets,
           status, created_by_plan_id, moved_from_id, created_at
         )
         VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6::bigint, $7::bigint, $8)`,
        [first.shipment_id, srcComp.id, srcComp.zone, srcComp.lane_id, residual, plan.id, fromAllocId, now],
      );
    }

    for (const m of allocMoves) {
      const targetComp = compById.get(m.to_trip_compartment_id)!;
      await client.query(
        `INSERT INTO allocation (
           shipment_id, trip_compartment_id, zone, lane_id, pallets,
           status, created_by_plan_id, moved_from_id, created_at
         )
         VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6::bigint, $7::bigint, $8)`,
        [m.shipment_id, targetComp.id, targetComp.zone, targetComp.lane_id, m.pallets, plan.id, fromAllocId, now],
      );
    }

    const prev = shipmentMovedTotals.get(first.shipment_id) ?? { moved: 0, fromTotal: 0 };
    shipmentMovedTotals.set(first.shipment_id, {
      moved: prev.moved + movedSum,
      fromTotal: prev.fromTotal + Number(first.from_pallets),
    });
  }

  for (const [shipmentId, totals] of shipmentMovedTotals) {
    const nextStatus = totals.moved < totals.fromTotal ? "STRANDED" : "RESCUE_APPROVED";
    await client.query(
      `UPDATE shipment SET status = $1, version = version + 1 WHERE id = $2::bigint`,
      [nextStatus, shipmentId],
    );
  }

  if (mode === "OVERRIDE" && oldPlanId) {
    // Supersede old approved plan FIRST to satisfy uq_plan_approved partial unique index.
    await client.query(`UPDATE rescue_plan SET status = 'SUPERSEDED' WHERE id = $1::bigint`, [oldPlanId]);
    await client.query(`UPDATE rescue_plan SET status = 'APPROVED' WHERE id = $1::bigint`, [plan.id]);
  } else {
    await client.query(`UPDATE rescue_plan SET status = 'APPROVED' WHERE id = $1::bigint`, [plan.id]);
    await client.query(
      `UPDATE rescue_plan SET status = 'SUPERSEDED'
       WHERE incident_id = $1::bigint AND id <> $2::bigint AND status = 'PROPOSED'`,
      [incident.id, plan.id],
    );
  }

  const updatedIncRes = await client.query<{ version: number; audit_seq: number }>(
    mode === "APPROVE"
      ? `UPDATE incident SET status = 'APPROVED', version = version + 1, audit_seq = audit_seq + 1
         WHERE id = $1::bigint RETURNING version, audit_seq`
      : `UPDATE incident SET version = version + 1, audit_seq = audit_seq + 1
         WHERE id = $1::bigint RETURNING version, audit_seq`,
    [incident.id],
  );
  const { version: newVersion, audit_seq: newSeq } = updatedIncRes.rows[0]!;

  const auditAction = mode === "APPROVE" ? "RESCUE_APPROVED" : "RESCUE_OVERRIDDEN";
  const auditDetails =
    mode === "APPROVE"
      ? {
          planId: plan.id,
          strategy: plan.strategy,
          palletsPlaced: plan.pallets_placed,
          palletsStranded: plan.pallets_stranded,
          fullRescue: plan.full_rescue,
        }
      : { oldPlanId, newPlanId: plan.id, strategy: plan.strategy };

  await client.query(
    `INSERT INTO audit_event (
       occurred_at, incident_id, seq, actor, action, outcome, request_id, details
     )
     VALUES ($1, $2::bigint, $3, $4, $5, 'APPROVED', $6, $7::jsonb)`,
    [now, incident.id, newSeq, actor, auditAction, requestId ?? null, JSON.stringify(auditDetails)],
  );

  const srcInfo = compById.get(incident.trip_compartment_id);
  const invalidateKey = srcInfo
    ? { laneCode: `${srcInfo.origin_code}-${srcInfo.dest_code}`, zone: srcInfo.zone }
    : null;

  return { kind: "applied", version: newVersion, auditSeq: newSeq, invalidateKey };
}
