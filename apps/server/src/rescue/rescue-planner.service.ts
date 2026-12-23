import type { PrismaClient } from "@FrostSlot/db";
import {
  applyAdvisorSafely,
  type AtRiskAllocation,
  generateRescuePlans,
  type PlanAdvisor,
  type RescueCandidate,
  type RescuePlanDraft,
  type RescueStrategy,
} from "@FrostSlot/domain";

export interface RescuePlanningJobPayload {
  incidentId: string;
  tripCompartmentId: string;
  kind: "COOLING_FAILURE" | "DELAY";
  spoilageDeadline: string;
}

export interface RescueRerankJobPayload {
  incidentId: string;
  generation: number;
  expectedVersion: number;
}

export interface ProcessRescuePlanningOptions {
  prisma: PrismaClient;
  clock: () => Date;
  advisor?: PlanAdvisor;
  advisorTimeoutMs?: number;
}

export interface ProcessRescueRerankOptions {
  prisma: PrismaClient;
  clock: () => Date;
  advisor: PlanAdvisor;
  timeoutMs?: number;
}

function computeTransferMinutes(
  tripStatus: "SCHEDULED" | "EN_ROUTE" | "COMPLETED" | "CANCELLED",
  eta: Date,
  now: Date,
): number {
  const etaOffsetMin = Math.max(0, Math.round((eta.getTime() - now.getTime()) / 60_000));
  if (tripStatus === "EN_ROUTE") {
    return 10 + Math.min(8, Math.floor(etaOffsetMin / 40));
  }
  return 20 + Math.min(8, Math.floor(etaOffsetMin / 40));
}

/**
 * Generates and persists ranked rescue plans (or marks `NO_CAPACITY` + `STRANDED`)
 * for an open/awaiting incident inside one Prisma transaction (`C7`).
 */
export async function processRescuePlanningJob(
  payload: RescuePlanningJobPayload,
  options: ProcessRescuePlanningOptions,
): Promise<{
  status: "AWAITING_APPROVAL" | "NO_CAPACITY" | "SKIPPED";
  planCount: number;
  generation?: number;
  incidentVersion?: number;
}> {
  const incidentId = BigInt(payload.incidentId);
  const now = options.clock();

  // First read snapshot outside the write transaction so LLM ranking doesn't hold a DB transaction open.
  const incidentSnap = await options.prisma.incident.findUnique({
    where: { id: incidentId },
    include: {
      compartment: true,
    },
  });
  if (!incidentSnap) {
    throw new Error(`Incident ${payload.incidentId} not found`);
  }
  if (incidentSnap.status === "APPROVED" || incidentSnap.status === "COMPLETED") {
    return { status: "SKIPPED", planCount: 0 };
  }

  const srcComp = incidentSnap.compartment;
  const activeAllocs = await options.prisma.allocation.findMany({
    where: { trip_compartment_id: srcComp.id, status: "ACTIVE" },
    include: { shipment: { select: { deliver_by: true } } },
    orderBy: [{ shipment: { deliver_by: "asc" } }, { id: "asc" }],
  });

  const spoilageDeadline = incidentSnap.spoilage_deadline;

  if (activeAllocs.length === 0) {
    await options.prisma.$transaction(async (tx) => {
      const current = await tx.incident.findUnique({ where: { id: incidentId }, select: { status: true } });
      if (!current || current.status === "APPROVED" || current.status === "COMPLETED") return;
      await tx.rescue_plan.updateMany({
        where: { incident_id: incidentId, status: "PROPOSED" },
        data: { status: "SUPERSEDED" },
      });
      await tx.incident.update({
        where: { id: incidentId },
        data: { status: "NO_CAPACITY", version: { increment: 1 } },
      });
    });
    return { status: "NO_CAPACITY", planCount: 0 };
  }

  const candidateRows = await options.prisma.trip_compartment.findMany({
    where: {
      lane_id: srcComp.lane_id,
      zone: srcComp.zone,
      id: { not: srcComp.id },
      health: "HEALTHY",
      trip: { status: { in: ["SCHEDULED", "EN_ROUTE"] } },
    },
    include: { trip: { include: { truck: { select: { code: true } } } } },
    orderBy: { id: "asc" },
  });

  const domainAllocs: AtRiskAllocation[] = activeAllocs.map((a) => ({
    allocationId: a.id.toString(),
    shipmentId: a.shipment_id.toString(),
    laneId: String(a.lane_id),
    zone: a.zone,
    pallets: a.pallets,
    deliverBy: a.shipment.deliver_by,
  }));

  const domainCandidates: RescueCandidate[] = candidateRows
    .filter((c) => c.reserved < c.capacity)
    .map((c) => ({
      id: c.id.toString(),
      truckCode: c.trip.truck.code,
      laneId: String(c.lane_id),
      zone: c.zone,
      capacity: c.capacity,
      reserved: c.reserved,
      health: c.health,
      tripStatus: c.trip.status,
      eta: c.trip.eta,
      transferMinutes: computeTransferMinutes(c.trip.status, c.trip.eta, now),
    }));

  const planOutput = generateRescuePlans({
    sourceCompartmentId: srcComp.id.toString(),
    now,
    spoilageDeadline,
    allocations: domainAllocs,
    candidates: domainCandidates,
  });

  // Stage 1 (F1): always publish deterministic RULES plans immediately so
  // dispatchers never wait on LLM latency; AI reranking runs asynchronously.
  const rankedPlans = planOutput.status === "PLANS_READY" ? planOutput.plans : [];

  return options.prisma.$transaction(async (tx) => {
    const cas = await tx.incident.updateMany({
      where: {
        id: incidentId,
        status: { in: ["OPEN", "AWAITING_APPROVAL", "NO_CAPACITY"] },
      },
      data: {
        status: planOutput.status === "NO_CAPACITY" ? "NO_CAPACITY" : "AWAITING_APPROVAL",
        version: { increment: 1 },
        audit_seq: { increment: 1 },
      },
    });
    if (cas.count === 0) {
      return { status: "SKIPPED", planCount: 0 };
    }

    const updatedInc = await tx.incident.findUniqueOrThrow({ where: { id: incidentId } });

    await tx.rescue_plan.updateMany({
      where: { incident_id: incidentId, status: "PROPOSED" },
      data: { status: "SUPERSEDED" },
    });

    if (planOutput.status === "NO_CAPACITY") {
      await tx.audit_event.create({
        data: {
          occurred_at: now,
          incident_id: incidentId,
          seq: updatedInc.audit_seq,
          actor: "rescue-planner",
          action: "NO_CAPACITY",
          outcome: "NO_CAPACITY",
          details: { planCount: 0 },
        },
      });

      const shipmentIds = [...new Set(activeAllocs.map((a) => a.shipment_id))];
      if (shipmentIds.length > 0) {
        await tx.shipment.updateMany({
          where: { id: { in: shipmentIds }, status: { in: ["BOOKED", "AT_RISK"] } },
          data: { status: "STRANDED", version: { increment: 1 } },
        });
      }
      return { status: "NO_CAPACITY", planCount: 0 };
    }

    const agg = await tx.rescue_plan.aggregate({
      where: { incident_id: incidentId },
      _max: { generation: true },
    });
    const generation = (agg._max.generation ?? 0) + 1;

    for (let i = 0; i < rankedPlans.length; i++) {
      const plan = rankedPlans[i]!;
      const createdPlan = await tx.rescue_plan.create({
        data: {
          incident_id: incidentId,
          generation,
          rank: i + 1,
          strategy: plan.strategy,
          advisor: plan.advisor,
          pallets_total: plan.palletsTotal,
          pallets_placed: plan.palletsPlaced,
          done_by: plan.doneBy,
          spare_slots: plan.spareSlots,
          score: plan.score,
          explanation: plan.explanation,
          status: "PROPOSED",
          created_at: now,
          advisor_model: plan.advisorModel ?? null,
        },
        select: { id: true },
      });

      if (plan.moves.length > 0) {
        await tx.rescue_plan_move.createMany({
          data: plan.moves.map((move) => ({
            plan_id: createdPlan.id,
            from_allocation_id: BigInt(move.fromAllocationId),
            to_trip_compartment_id: BigInt(move.toCompartmentId),
            pallets: move.pallets,
          })),
        });
      }
    }

    await tx.audit_event.create({
      data: {
        occurred_at: now,
        incident_id: incidentId,
        seq: updatedInc.audit_seq,
        actor: "rescue-planner",
        action: "PLANS_GENERATED",
        outcome: "READY",
        details: {
          generation,
          planCount: rankedPlans.length,
          advisor: rankedPlans[0]?.advisor ?? "RULES",
          advisorModel: rankedPlans[0]?.advisorModel ?? null,
        },
      },
    });

    return {
      status: "AWAITING_APPROVAL",
      planCount: rankedPlans.length,
      generation,
      incidentVersion: updatedInc.version,
    };
  });
}

/**
 * Stage 2 (F1): asynchronously asks the AI advisor to rerank already-persisted
 * RULES plans and applies the updated order, explanations, and advisor metadata
 * in one CAS transaction only if the incident is still `AWAITING_APPROVAL` at
 * the same `version`.
 */
export async function processRescueRerankJob(
  payload: RescueRerankJobPayload,
  options: ProcessRescueRerankOptions,
): Promise<{
  status: "RERANKED" | "DISCARDED_STALE" | "DISCARDED_FALLBACK";
  advisor?: "LLM";
  advisorModel?: string | null;
  planCount?: number;
}> {
  const incidentId = BigInt(payload.incidentId);
  const now = options.clock();

  const incident = await options.prisma.incident.findUnique({
    where: { id: incidentId },
    select: { id: true, status: true, version: true, spoilage_deadline: true },
  });
  if (
    !incident ||
    incident.status !== "AWAITING_APPROVAL" ||
    incident.version !== payload.expectedVersion
  ) {
    return { status: "DISCARDED_STALE" };
  }

  const planRows = await options.prisma.rescue_plan.findMany({
    where: {
      incident_id: incidentId,
      generation: payload.generation,
      status: "PROPOSED",
    },
    include: {
      moves: {
        include: {
          from_allocation: { select: { shipment_id: true } },
          to_compartment: {
            include: { trip: { include: { truck: { select: { code: true } } } } },
          },
        },
        orderBy: { id: "asc" },
      },
    },
    orderBy: { rank: "asc" },
  });

  if (planRows.length === 0) {
    return { status: "DISCARDED_STALE" };
  }

  const drafts: RescuePlanDraft[] = planRows.map((p) => {
    const moves = p.moves.map((m) => ({
      fromAllocationId: m.from_allocation_id.toString(),
      shipmentId: m.from_allocation.shipment_id.toString(),
      toCompartmentId: m.to_trip_compartment_id.toString(),
      toTruckCode: m.to_compartment.trip.truck.code,
      pallets: m.pallets,
    }));
    const trucksUsed = [...new Set(moves.map((m) => m.toTruckCode))];
    return {
      planKey: p.id.toString(),
      strategy: p.strategy as RescueStrategy,
      advisor: "RULES",
      moves,
      trucksUsed,
      palletsTotal: p.pallets_total,
      palletsPlaced: p.pallets_placed,
      palletsStranded: p.pallets_stranded,
      fullRescue: p.full_rescue,
      doneBy: p.done_by,
      spareSlots: p.spare_slots,
      score: p.score !== null ? Number(p.score) : 0,
      explanation: p.explanation,
    };
  });

  const ranked = await applyAdvisorSafely({
    plans: drafts,
    advisor: options.advisor,
    timeoutMs: options.timeoutMs ?? 30_000,
    spoilageDeadline: incident.spoilage_deadline,
  });

  if (ranked.length !== drafts.length || ranked[0]?.advisor !== "LLM") {
    return { status: "DISCARDED_FALLBACK" };
  }

  const advisorModel = ranked[0].advisorModel ?? null;

  const committed = await options.prisma.$transaction(async (tx) => {
    const cas = await tx.incident.updateMany({
      where: {
        id: incidentId,
        status: "AWAITING_APPROVAL",
        version: payload.expectedVersion,
      },
      data: {
        audit_seq: { increment: 1 },
      },
    });
    if (cas.count !== 1) {
      return false;
    }

    const updatedInc = await tx.incident.findUniqueOrThrow({
      where: { id: incidentId },
      select: { audit_seq: true },
    });

    for (let i = 0; i < ranked.length; i++) {
      const plan = ranked[i]!;
      await tx.rescue_plan.update({
        where: { id: BigInt(plan.planKey) },
        data: {
          rank: i + 1,
          explanation: plan.explanation,
          advisor: plan.advisor,
          advisor_model: plan.advisorModel ?? null,
        },
      });
    }

    await tx.audit_event.create({
      data: {
        occurred_at: now,
        incident_id: incidentId,
        seq: updatedInc.audit_seq,
        actor: "ai-advisor",
        action: "PLANS_RERANKED",
        outcome: "RERANKED",
        details: {
          generation: payload.generation,
          planCount: ranked.length,
          advisor: "LLM",
          advisorModel,
        },
      },
    });

    return true;
  });

  if (!committed) {
    return { status: "DISCARDED_STALE" };
  }

  return {
    status: "RERANKED",
    advisor: "LLM",
    advisorModel,
    planCount: ranked.length,
  };
}
