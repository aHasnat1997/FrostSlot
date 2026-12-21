import type { PrismaClient } from "@FrostSlot/db";

export { writeConflictAudit } from "./conflict-audit";

export type PrismaTx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];

export interface IncidentRecord {
  id: bigint;
  trip_compartment_id: bigint;
  kind: string;
  status: string;
  version: number;
  spoilage_deadline: Date;
}

export interface PlanRecord {
  id: bigint;
  status: string;
  full_rescue: boolean;
  pallets_total: number;
  pallets_placed: number;
  pallets_stranded: number;
  done_by: Date;
  strategy: string;
}

export interface ReleasedAllocationRow {
  id: bigint;
  trip_compartment_id: bigint;
  pallets: number;
}

/** Thrown inside `$transaction` to roll back an incident CAS when a plan is stale. */
export class PlanStaleRollbackError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "PlanStaleRollbackError";
  }
}

/** Thrown inside `$transaction` when a compartment version changed concurrently. */
export class StaleCompartmentVersionError extends Error {
  constructor() {
    super("Compartment version changed concurrently during rescue apply");
    this.name = "StaleCompartmentVersionError";
  }
}

export interface ApplyPlanResult {
  version: number;
  auditSeq: number;
  invalidateKey: { laneCode: string; zone: string } | null;
}

/**
 * Shared Prisma revalidation & atomic apply pipeline for both `approvePlan`
 * and `overridePlan`: reads all affected compartments, validates deadline,
 * source allocation status, target health, ETA, and net capacity, updates
 * compartments via versioned `updateMany` in ascending numeric `BigInt(id)` order,
 * moves/releases allocations, transitions shipments, updates plans, and appends
 * the gapless `audit_event` inside the caller's transaction.
 */
export async function revalidateAndApplyPlan(
  tx: PrismaTx,
  params: {
    mode: "APPROVE" | "OVERRIDE";
    incident: IncidentRecord;
    plan: PlanRecord;
    oldPlanId?: bigint;
    oldAllocs?: ReleasedAllocationRow[];
    newVersion: number;
    newSeq: number;
    actor: string;
    requestId?: string;
    now: Date;
  },
): Promise<ApplyPlanResult> {
  const { mode, incident, plan, oldPlanId, oldAllocs = [], newVersion, newSeq, actor, requestId, now } = params;

  const moves = await tx.rescue_plan_move.findMany({
    where: { plan_id: plan.id },
    include: {
      from_allocation: {
        include: { shipment: { select: { id: true, deliver_by: true } } },
      },
    },
    orderBy: [{ from_allocation_id: "asc" }, { to_trip_compartment_id: "asc" }],
  });

  const compIdSet = new Set<bigint>([incident.trip_compartment_id]);
  for (const a of oldAllocs) compIdSet.add(a.trip_compartment_id);
  for (const m of moves) {
    compIdSet.add(m.from_allocation.trip_compartment_id);
    compIdSet.add(m.to_trip_compartment_id);
  }
  const sortedCompIds = [...compIdSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const comps = await tx.trip_compartment.findMany({
    where: { id: { in: sortedCompIds } },
    include: {
      trip: { select: { eta: true } },
      lane: {
        include: {
          origin_hub: { select: { code: true } },
          destination_hub: { select: { code: true } },
        },
      },
    },
    orderBy: { id: "asc" },
  });
  const compById = new Map(comps.map((c) => [c.id, c]));

  const releasedByComp = new Map<bigint, number>();
  for (const a of oldAllocs) {
    releasedByComp.set(a.trip_compartment_id, (releasedByComp.get(a.trip_compartment_id) ?? 0) + a.pallets);
  }

  const movesByFromAlloc = new Map<bigint, typeof moves>();
  for (const m of moves) {
    const list = movesByFromAlloc.get(m.from_allocation_id) ?? [];
    list.push(m);
    movesByFromAlloc.set(m.from_allocation_id, list);
  }

  const addedByComp = new Map<bigint, number>();
  let staleReason: string | null = null;

  if (plan.done_by.getTime() > incident.spoilage_deadline.getTime()) {
    staleReason =
      mode === "OVERRIDE"
        ? "Replacement plan done_by exceeds incident spoilage_deadline"
        : "Plan done_by exceeds incident spoilage_deadline";
  }

  if (!staleReason) {
    for (const m of moves) {
      if (mode === "APPROVE" && m.from_allocation.status !== "ACTIVE") {
        staleReason = `Source allocation ${m.from_allocation_id.toString()} is no longer ACTIVE`;
        break;
      }
      const target = compById.get(m.to_trip_compartment_id);
      if (!target) {
        staleReason = `Target compartment ${m.to_trip_compartment_id.toString()} missing`;
        break;
      }
      if (target.health !== "HEALTHY") {
        staleReason = `Target compartment ${target.id.toString()} is no longer HEALTHY`;
        break;
      }
      if (target.trip.eta.getTime() > m.from_allocation.shipment.deliver_by.getTime()) {
        staleReason = `Target compartment ${target.id.toString()} ETA exceeds shipment ${m.from_allocation.shipment_id.toString()} deliver_by`;
        break;
      }
      addedByComp.set(target.id, (addedByComp.get(target.id) ?? 0) + m.pallets);
    }
  }

  for (const [, allocMoves] of movesByFromAlloc) {
    const first = allocMoves[0]!;
    const movedSum = allocMoves.reduce((s, m) => s + m.pallets, 0);
    const residual = first.from_allocation.pallets - movedSum;
    const fromCompId = first.from_allocation.trip_compartment_id;
    if (residual > 0) {
      addedByComp.set(fromCompId, (addedByComp.get(fromCompId) ?? 0) + residual);
    }
    if (mode === "APPROVE") {
      releasedByComp.set(fromCompId, (releasedByComp.get(fromCompId) ?? 0) + first.from_allocation.pallets);
    }
  }

  if (!staleReason) {
    for (const [compId, added] of addedByComp) {
      const comp = compById.get(compId)!;
      const virtualReserved = comp.reserved - (releasedByComp.get(compId) ?? 0);
      const free = comp.capacity - virtualReserved;
      if (free < added) {
        staleReason =
          mode === "OVERRIDE"
            ? `Compartment ${compId.toString()} has only ${free} free slots after release, needs ${added}`
            : `Target compartment ${compId.toString()} has only ${free} free slots, needs ${added}`;
        break;
      }
    }
  }

  if (staleReason) {
    throw new PlanStaleRollbackError(staleReason);
  }

  if (mode === "APPROVE") {
    for (const fromAllocId of movesByFromAlloc.keys()) {
      await tx.allocation.update({
        where: { id: fromAllocId },
        data: { status: "MOVED", closed_at: now },
      });
    }
  } else if (oldPlanId !== undefined) {
    await tx.allocation.updateMany({
      where: { created_by_plan_id: oldPlanId, status: "ACTIVE" },
      data: { status: "RELEASED", closed_at: now },
    });
  }

  // Apply net reserved deltas strictly in ascending BigInt compartment ID order via OCC.
  for (const compId of sortedCompIds) {
    const delta = (addedByComp.get(compId) ?? 0) - (releasedByComp.get(compId) ?? 0);
    if (delta === 0) continue;
    const comp = compById.get(compId)!;
    const updated = await tx.trip_compartment.updateMany({
      where: {
        id: compId,
        version: comp.version,
        ...(delta > 0
          ? { health: "HEALTHY", reserved: { lte: comp.capacity - delta } }
          : { reserved: { gte: -delta } }),
      },
      data: { reserved: { increment: delta }, version: { increment: 1 } },
    });
    if (updated.count !== 1) {
      throw new StaleCompartmentVersionError();
    }
  }

  const shipmentMovedTotals = new Map<bigint, { moved: number; fromTotal: number }>();
  for (const [fromAllocId, allocMoves] of movesByFromAlloc) {
    const first = allocMoves[0]!;
    const srcComp = compById.get(first.from_allocation.trip_compartment_id)!;
    const movedSum = allocMoves.reduce((s, m) => s + m.pallets, 0);
    const residual = first.from_allocation.pallets - movedSum;

    if (residual > 0) {
      await tx.allocation.create({
        data: {
          shipment_id: first.from_allocation.shipment_id,
          trip_compartment_id: srcComp.id,
          zone: srcComp.zone,
          lane_id: srcComp.lane_id,
          pallets: residual,
          status: "ACTIVE",
          created_by_plan_id: plan.id,
          moved_from_id: fromAllocId,
          created_at: now,
        },
      });
    }

    for (const m of allocMoves) {
      const targetComp = compById.get(m.to_trip_compartment_id)!;
      await tx.allocation.create({
        data: {
          shipment_id: m.from_allocation.shipment_id,
          trip_compartment_id: targetComp.id,
          zone: targetComp.zone,
          lane_id: targetComp.lane_id,
          pallets: m.pallets,
          status: "ACTIVE",
          created_by_plan_id: plan.id,
          moved_from_id: fromAllocId,
          created_at: now,
        },
      });
    }

    const sid = first.from_allocation.shipment_id;
    const prev = shipmentMovedTotals.get(sid) ?? { moved: 0, fromTotal: 0 };
    shipmentMovedTotals.set(sid, {
      moved: prev.moved + movedSum,
      fromTotal: prev.fromTotal + first.from_allocation.pallets,
    });
  }

  for (const [shipmentId, totals] of shipmentMovedTotals) {
    const nextStatus = totals.moved < totals.fromTotal ? "STRANDED" : "RESCUE_APPROVED";
    await tx.shipment.update({
      where: { id: shipmentId },
      data: { status: nextStatus, version: { increment: 1 } },
    });
  }

  if (mode === "OVERRIDE" && oldPlanId !== undefined) {
    await tx.rescue_plan.update({ where: { id: oldPlanId }, data: { status: "SUPERSEDED" } });
    await tx.rescue_plan.update({ where: { id: plan.id }, data: { status: "APPROVED" } });
  } else {
    await tx.rescue_plan.update({ where: { id: plan.id }, data: { status: "APPROVED" } });
    await tx.rescue_plan.updateMany({
      where: { incident_id: incident.id, id: { not: plan.id }, status: "PROPOSED" },
      data: { status: "SUPERSEDED" },
    });
  }

  const auditAction = mode === "APPROVE" ? "RESCUE_APPROVED" : "RESCUE_OVERRIDDEN";
  const auditDetails =
    mode === "APPROVE"
      ? {
          planId: plan.id.toString(),
          strategy: plan.strategy,
          palletsPlaced: plan.pallets_placed,
          palletsStranded: plan.pallets_stranded,
          fullRescue: plan.full_rescue,
        }
      : { oldPlanId: oldPlanId?.toString(), newPlanId: plan.id.toString(), strategy: plan.strategy };

  await tx.audit_event.create({
    data: {
      occurred_at: now,
      incident_id: incident.id,
      seq: newSeq,
      actor,
      action: auditAction,
      outcome: "APPROVED",
      request_id: requestId ?? null,
      details: auditDetails as object,
    },
  });

  const srcInfo = compById.get(incident.trip_compartment_id);
  const invalidateKey = srcInfo
    ? { laneCode: `${srcInfo.lane.origin_hub.code}-${srcInfo.lane.destination_hub.code}`, zone: srcInfo.zone }
    : null;

  return { version: newVersion, auditSeq: newSeq, invalidateKey };
}
