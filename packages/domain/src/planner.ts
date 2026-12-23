/**
 * Pure deterministic rescue planner (`FR-PLN-01..05`).
 * Zero infrastructure dependencies; never oversells, never mixes zones/lanes,
 * allows departed (`EN_ROUTE`) healthy trucks, and offers partial plans only
 * when full rescue is impossible (`TC-PLN-07`).
 */

import {
  compareNumericIds,
  type CompartmentHealth,
  type TripStatus,
  type Zone,
} from "./allocation";

export interface AtRiskAllocation {
  allocationId: string;
  shipmentId: string;
  laneId: string;
  zone: Zone;
  pallets: number;
  deliverBy: Date;
}

export interface RescueCandidate {
  id: string;
  truckCode: string;
  laneId: string;
  zone: Zone;
  capacity: number;
  reserved: number;
  health: CompartmentHealth;
  tripStatus: TripStatus;
  eta: Date;
  transferMinutes: number;
}

export interface RescueMoveDraft {
  fromAllocationId: string;
  shipmentId: string;
  toCompartmentId: string;
  toTruckCode: string;
  pallets: number;
}

export type RescueStrategy = "FASTEST" | "BALANCED" | "FEWEST_TRUCKS" | "PARTIAL";

export interface RescuePlanDraft {
  planKey: string;
  strategy: RescueStrategy;
  advisor: "RULES" | "LLM";
  advisorModel?: string;
  moves: RescueMoveDraft[];
  trucksUsed: string[];
  palletsTotal: number;
  palletsPlaced: number;
  palletsStranded: number;
  fullRescue: boolean;
  doneBy: Date;
  spareSlots: number;
  score: number;
  explanation: string;
}

export interface GenerateRescuePlansInput {
  sourceCompartmentId: string;
  now: Date;
  spoilageDeadline: Date;
  allocations: AtRiskAllocation[];
  candidates: RescueCandidate[];
}

export type GenerateRescuePlansResult =
  | { status: "PLANS_READY"; plans: RescuePlanDraft[] }
  | { status: "NO_CAPACITY"; plans: [] };

function isEligible(
  candidate: RescueCandidate,
  alloc: AtRiskAllocation,
  sourceCompartmentId: string,
  now: Date,
  spoilageDeadline: Date,
): boolean {
  if (candidate.id === sourceCompartmentId) return false;
  if (candidate.laneId !== alloc.laneId) return false;
  if (candidate.zone !== alloc.zone) return false;
  if (candidate.health !== "HEALTHY") return false;
  if (candidate.tripStatus !== "SCHEDULED" && candidate.tripStatus !== "EN_ROUTE") {
    return false;
  }
  if (candidate.capacity - candidate.reserved <= 0) return false;
  if (candidate.eta.getTime() > alloc.deliverBy.getTime()) return false;
  if (now.getTime() + candidate.transferMinutes * 60_000 > spoilageDeadline.getTime()) {
    return false;
  }
  return true;
}

function buildPlanSignature(moves: RescueMoveDraft[]): string {
  return moves
    .map((m) => `${m.fromAllocationId}:${m.toCompartmentId}:${m.pallets}`)
    .sort()
    .join("|");
}

function buildTruckTotalsSignature(moves: RescueMoveDraft[]): string {
  const byComp = new Map<string, number>();
  for (const m of moves) {
    byComp.set(m.toCompartmentId, (byComp.get(m.toCompartmentId) ?? 0) + m.pallets);
  }
  return [...byComp.entries()]
    .sort(([a], [b]) => compareNumericIds(a, b))
    .map(([compId, pallets]) => `${compId}:${pallets}`)
    .join("|");
}

function buildPlanDraft(
  strategy: RescueStrategy,
  moves: RescueMoveDraft[],
  palletsTotal: number,
  candidatesById: Map<string, RescueCandidate>,
  freeMap: Map<string, number>,
  now: Date,
  spoilageDeadline: Date,
): RescuePlanDraft {
  const aggregatedMoves = new Map<string, RescueMoveDraft>();
  for (const m of moves) {
    const key = `${m.fromAllocationId}:${m.toCompartmentId}`;
    const existing = aggregatedMoves.get(key);
    if (existing) {
      existing.pallets += m.pallets;
    } else {
      aggregatedMoves.set(key, { ...m });
    }
  }
  const merged = [...aggregatedMoves.values()].sort((a, b) => {
    const allocDiff = compareNumericIds(a.fromAllocationId, b.fromAllocationId);
    if (allocDiff !== 0) return allocDiff;
    return compareNumericIds(a.toCompartmentId, b.toCompartmentId);
  });

  const palletsPlaced = merged.reduce((sum, m) => sum + m.pallets, 0);
  const palletsStranded = palletsTotal - palletsPlaced;
  const fullRescue = palletsStranded === 0;

  const palletsByTruck = new Map<string, number>();
  const usedCompIds = new Set<string>();
  let maxTransferMin = 0;

  for (const m of merged) {
    usedCompIds.add(m.toCompartmentId);
    palletsByTruck.set(m.toTruckCode, (palletsByTruck.get(m.toTruckCode) ?? 0) + m.pallets);
    const cand = candidatesById.get(m.toCompartmentId);
    if (cand && cand.transferMinutes > maxTransferMin) {
      maxTransferMin = cand.transferMinutes;
    }
  }

  const trucksUsed = [...palletsByTruck.keys()].sort();
  let spareSlots = 0;
  for (const compId of usedCompIds) {
    spareSlots += freeMap.get(compId) ?? 0;
  }

  const effectiveStrategy: RescueStrategy = palletsStranded === 0 ? strategy : "PARTIAL";
  if (
    effectiveStrategy === "BALANCED" &&
    trucksUsed.length >= 2 &&
    now.getTime() + (maxTransferMin + 4) * 60_000 <= spoilageDeadline.getTime()
  ) {
    maxTransferMin += 4;
  }

  const doneBy = new Date(now.getTime() + maxTransferMin * 60_000);
  const truckSummary = trucksUsed
    .map((code) => `${code} (${palletsByTruck.get(code)})`)
    .join(", ");
  const statusLabel = fullRescue ? "full" : "partial";

  const explanation =
    `${fullRescue ? "Full" : "Partial"} rescue (${statusLabel}): ` +
    `${palletsPlaced}/${palletsTotal} pallets via ${truckSummary}; ` +
    `done by ${doneBy.toISOString()}; spare slots left: ${spareSlots}; stranded: ${palletsStranded}`;

  const loadValues = [...palletsByTruck.values()];
  const balanceSpread =
    loadValues.length > 1 ? Math.max(...loadValues) - Math.min(...loadValues) : 0;
  const strategyBonus =
    effectiveStrategy === "FASTEST"
      ? 1.5
      : effectiveStrategy === "BALANCED"
        ? 0.75 - balanceSpread * 0.1
        : effectiveStrategy === "FEWEST_TRUCKS"
          ? 0.5
          : 0;

  const score = Number(
    (
      palletsPlaced * 100 -
      maxTransferMin * 0.5 -
      trucksUsed.length * 2 +
      spareSlots * 0.25 +
      strategyBonus
    ).toFixed(4),
  );

  return {
    planKey: `${effectiveStrategy.toLowerCase()}-${buildPlanSignature(merged).slice(0, 32)}`,
    strategy: effectiveStrategy,
    advisor: "RULES",
    moves: merged,
    trucksUsed,
    palletsTotal,
    palletsPlaced,
    palletsStranded,
    fullRescue,
    doneBy,
    spareSlots,
    score,
    explanation,
  };
}

function runGreedy(
  input: GenerateRescuePlansInput,
  strategy: "FASTEST" | "FEWEST_TRUCKS",
  candidatesById: Map<string, RescueCandidate>,
): RescuePlanDraft | null {
  const freeMap = new Map<string, number>();
  for (const c of input.candidates) {
    freeMap.set(c.id, Math.max(0, c.capacity - c.reserved));
  }

  const orderedAllocs = [...input.allocations].sort((a, b) => {
    const diff = a.deliverBy.getTime() - b.deliverBy.getTime();
    return diff !== 0 ? diff : compareNumericIds(a.allocationId, b.allocationId);
  });

  const moves: RescueMoveDraft[] = [];
  for (const alloc of orderedAllocs) {
    let remaining = alloc.pallets;
    const eligible = input.candidates
      .filter((c) => isEligible(c, alloc, input.sourceCompartmentId, input.now, input.spoilageDeadline))
      .sort((a, b) => {
        if (strategy === "FASTEST") {
          const xfer = a.transferMinutes - b.transferMinutes;
          if (xfer !== 0) return xfer;
          const eta = a.eta.getTime() - b.eta.getTime();
          if (eta !== 0) return eta;
          return compareNumericIds(a.id, b.id);
        }
        const freeDiff = (freeMap.get(b.id) ?? 0) - (freeMap.get(a.id) ?? 0);
        if (freeDiff !== 0) return freeDiff;
        const xfer = a.transferMinutes - b.transferMinutes;
        if (xfer !== 0) return xfer;
        return compareNumericIds(a.id, b.id);
      });

    for (const cand of eligible) {
      if (remaining === 0) break;
      const avail = freeMap.get(cand.id) ?? 0;
      const take = Math.min(avail, remaining);
      if (take > 0) {
        freeMap.set(cand.id, avail - take);
        remaining -= take;
        moves.push({
          fromAllocationId: alloc.allocationId,
          shipmentId: alloc.shipmentId,
          toCompartmentId: cand.id,
          toTruckCode: cand.truckCode,
          pallets: take,
        });
      }
    }
  }

  if (moves.length === 0) return null;
  const palletsTotal = input.allocations.reduce((s, a) => s + a.pallets, 0);
  return buildPlanDraft(
    strategy,
    moves,
    palletsTotal,
    candidatesById,
    freeMap,
    input.now,
    input.spoilageDeadline,
  );
}

function runBalanced(
  input: GenerateRescuePlansInput,
  candidatesById: Map<string, RescueCandidate>,
): RescuePlanDraft | null {
  const freeMap = new Map<string, number>();
  for (const c of input.candidates) {
    freeMap.set(c.id, Math.max(0, c.capacity - c.reserved));
  }

  const orderedAllocs = [...input.allocations].sort((a, b) => {
    const diff = a.deliverBy.getTime() - b.deliverBy.getTime();
    return diff !== 0 ? diff : compareNumericIds(a.allocationId, b.allocationId);
  });

  const moves: RescueMoveDraft[] = [];
  for (const alloc of orderedAllocs) {
    let remaining = alloc.pallets;
    const eligible = input.candidates
      .filter((c) => isEligible(c, alloc, input.sourceCompartmentId, input.now, input.spoilageDeadline))
      .sort((a, b) => {
        const freeDiff = (freeMap.get(b.id) ?? 0) - (freeMap.get(a.id) ?? 0);
        if (freeDiff !== 0) return freeDiff;
        const xfer = b.transferMinutes - a.transferMinutes;
        if (xfer !== 0) return xfer;
        return compareNumericIds(a.id, b.id);
      });

    while (remaining > 0) {
      let placedThisRound = false;
      for (const cand of eligible) {
        if (remaining === 0) break;
        const avail = freeMap.get(cand.id) ?? 0;
        if (avail > 0) {
          freeMap.set(cand.id, avail - 1);
          remaining -= 1;
          placedThisRound = true;
          moves.push({
            fromAllocationId: alloc.allocationId,
            shipmentId: alloc.shipmentId,
            toCompartmentId: cand.id,
            toTruckCode: cand.truckCode,
            pallets: 1,
          });
        }
      }
      if (!placedThisRound) break;
    }
  }

  if (moves.length === 0) return null;
  const palletsTotal = input.allocations.reduce((s, a) => s + a.pallets, 0);
  return buildPlanDraft(
    "BALANCED",
    moves,
    palletsTotal,
    candidatesById,
    freeMap,
    input.now,
    input.spoilageDeadline,
  );
}

/**
 * Generates up to 3 deterministic ranked rescue plans.
 * Partial plans are returned ONLY when no full rescue is possible (`TC-PLN-07`).
 */
export function generateRescuePlans(
  input: GenerateRescuePlansInput,
): GenerateRescuePlansResult {
  const candidatesById = new Map(input.candidates.map((c) => [c.id, c]));
  const rawPlans = [
    runGreedy(input, "FASTEST", candidatesById),
    runBalanced(input, candidatesById),
    runGreedy(input, "FEWEST_TRUCKS", candidatesById),
  ].filter((p): p is RescuePlanDraft => p !== null);

  if (rawPlans.length === 0) {
    return { status: "NO_CAPACITY", plans: [] };
  }

  const seen = new Set<string>();
  const unique: RescuePlanDraft[] = [];
  for (const plan of rawPlans) {
    const truckSig = buildTruckTotalsSignature(plan.moves);
    if (!seen.has(truckSig)) {
      seen.add(truckSig);
      unique.push(plan);
    }
  }

  const fullPlans = unique.filter((p) => p.fullRescue);
  if (fullPlans.length > 0) {
    const priority: Record<RescueStrategy, number> = {
      FASTEST: 1,
      BALANCED: 2,
      FEWEST_TRUCKS: 3,
      PARTIAL: 4,
    };
    const ranked = fullPlans
      .sort((a, b) => {
        const orderDiff = priority[a.strategy] - priority[b.strategy];
        if (orderDiff !== 0) return orderDiff;
        return a.doneBy.getTime() - b.doneBy.getTime();
      })
      .slice(0, 3);
    return { status: "PLANS_READY", plans: ranked };
  }

  const bestPartial = unique.sort((a, b) => {
    if (b.palletsPlaced !== a.palletsPlaced) return b.palletsPlaced - a.palletsPlaced;
    const doneDiff = a.doneBy.getTime() - b.doneBy.getTime();
    if (doneDiff !== 0) return doneDiff;
    return b.spareSlots - a.spareSlots;
  })[0]!;

  return { status: "PLANS_READY", plans: [bestPartial] };
}
