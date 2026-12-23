import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { applyAdvisorSafely, type PlanAdvisor } from "../advisor";
import {
  type AtRiskAllocation,
  generateRescuePlans,
  type RescueCandidate,
} from "../planner";

const T0 = new Date("2026-12-18T12:00:00.000Z");
const plusMin = (m: number) => new Date(T0.getTime() + m * 60_000);

function makeAlloc(overrides: Partial<AtRiskAllocation> = {}): AtRiskAllocation {
  return {
    allocationId: "100",
    shipmentId: "10",
    laneId: "DHK-CTG",
    zone: "CHILLED",
    pallets: 4,
    deliverBy: plusMin(300),
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<RescueCandidate> = {}): RescueCandidate {
  return {
    id: "1",
    truckCode: "TRK-01",
    laneId: "DHK-CTG",
    zone: "CHILLED",
    capacity: 10,
    reserved: 4,
    health: "HEALTHY",
    tripStatus: "EN_ROUTE",
    eta: plusMin(220),
    transferMinutes: 15,
    ...overrides,
  };
}

describe("Rescue planner & advisor validation rules (FR-PLN-01..05)", () => {
  it("TC-PLN-01 [FR-PLN-01]: failed compartment with mixed candidates proposes only compatible healthy deadline-safe compartments (departed allowed)", () => {
    const result = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(40),
      allocations: [makeAlloc({ pallets: 4, deliverBy: plusMin(250) })],
      candidates: [
        // Excluded: source compartment itself
        makeCandidate({ id: "99", truckCode: "TRK-SRC", capacity: 10, reserved: 0 }),
        // Excluded: wrong zone
        makeCandidate({ id: "1", truckCode: "TRK-WRONG-ZONE", zone: "FROZEN", capacity: 10, reserved: 0 }),
        // Excluded: wrong lane
        makeCandidate({ id: "2", truckCode: "TRK-WRONG-LANE", laneId: "DHK-KHL", capacity: 10, reserved: 0 }),
        // Excluded: failed health
        makeCandidate({ id: "3", truckCode: "TRK-FAILED", health: "FAILED", capacity: 10, reserved: 0 }),
        // Excluded: arrives after shipment deliverBy
        makeCandidate({ id: "4", truckCode: "TRK-LATE-ETA", eta: plusMin(251), capacity: 10, reserved: 0 }),
        // Excluded: transfer completes after spoilageDeadline
        makeCandidate({ id: "5", truckCode: "TRK-SLOW-XFER", transferMinutes: 41, capacity: 10, reserved: 0 }),
        // Allowed: departed (EN_ROUTE) healthy compatible compartment
        makeCandidate({ id: "6", truckCode: "TRK-OK-ENROUTE", tripStatus: "EN_ROUTE", capacity: 8, reserved: 4 }),
      ],
    });

    expect(result.status).toBe("PLANS_READY");
    expect(result.plans.length).toBeGreaterThanOrEqual(1);
    for (const plan of result.plans) {
      expect(plan.fullRescue).toBe(true);
      expect(plan.palletsPlaced).toBe(4);
      expect(plan.palletsStranded).toBe(0);
      expect(plan.moves.every((m) => m.toTruckCode === "TRK-OK-ENROUTE")).toBe(true);
    }
  });

  it("TC-PLN-02 [FR-PLN-02, FR-PLN-03]: several valid options returns at most 3 deterministic ranked plans (fastest before balanced) with full explanations", () => {
    const input = {
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(60),
      allocations: [
        makeAlloc({ allocationId: "a1", shipmentId: "s1", pallets: 5, deliverBy: plusMin(300) }),
        makeAlloc({ allocationId: "a2", shipmentId: "s2", pallets: 3, deliverBy: plusMin(300) }),
      ],
      candidates: [
        makeCandidate({ id: "1", truckCode: "TRK-01", capacity: 10, reserved: 4, transferMinutes: 12, eta: plusMin(229) }),
        makeCandidate({ id: "2", truckCode: "TRK-04", capacity: 8, reserved: 4, transferMinutes: 20, eta: plusMin(239) }),
        makeCandidate({ id: "3", truckCode: "TRK-06", capacity: 10, reserved: 2, transferMinutes: 28, eta: plusMin(250) }),
      ],
    };

    const run1 = generateRescuePlans(input);
    const run2 = generateRescuePlans(input);

    expect(run1).toEqual(run2);
    expect(run1.status).toBe("PLANS_READY");
    expect(run1.plans.length).toBeGreaterThanOrEqual(2);
    expect(run1.plans.length).toBeLessThanOrEqual(3);
    expect(run1.plans[0]!.strategy).toBe("FASTEST");
    expect(run1.plans[1]!.strategy).toBe("BALANCED");
    expect(run1.plans[0]!.doneBy.getTime()).toBeLessThanOrEqual(run1.plans[1]!.doneBy.getTime());

    for (const plan of run1.plans) {
      expect(plan.advisor).toBe("RULES");
      expect(plan.explanation).toContain("full");
      expect(plan.explanation).toContain("stranded: 0");
      expect(plan.explanation).toContain("spare slots");
      for (const code of plan.trucksUsed) {
        expect(plan.explanation).toContain(code);
      }
    }
  });

  it("TC-PLN-03 [FR-PLN-05]: capacity for 6 of 10 pallets returns partial plan with 4 stranded", () => {
    const result = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(40),
      allocations: [makeAlloc({ pallets: 10, deliverBy: plusMin(300) })],
      candidates: [
        makeCandidate({ id: "1", truckCode: "TRK-01", capacity: 6, reserved: 2, transferMinutes: 15 }),
        makeCandidate({ id: "2", truckCode: "TRK-02", capacity: 5, reserved: 3, transferMinutes: 20 }),
      ],
    });

    expect(result.status).toBe("PLANS_READY");
    expect(result.plans).toHaveLength(1);
    const plan = result.plans[0]!;
    expect(plan.strategy).toBe("PARTIAL");
    expect(plan.fullRescue).toBe(false);
    expect(plan.palletsTotal).toBe(10);
    expect(plan.palletsPlaced).toBe(6);
    expect(plan.palletsStranded).toBe(4);
    expect(plan.spareSlots).toBe(0);
    expect(plan.explanation.toLowerCase()).toContain("partial");
    expect(plan.explanation).toContain("4");
  });

  it("TC-PLN-04 [FR-PLN-05]: no candidate compartment returns no plan and NO_CAPACITY", () => {
    const result = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(40),
      allocations: [makeAlloc({ pallets: 5 })],
      candidates: [
        makeCandidate({ id: "1", health: "FAILED", capacity: 10, reserved: 0 }),
        makeCandidate({ id: "2", zone: "FROZEN", capacity: 10, reserved: 0 }),
      ],
    });

    expect(result).toEqual({ status: "NO_CAPACITY", plans: [] });
  });

  it("TC-PLN-02b [FR-PLN-02]: equal-transfer compartment and allocation IDs are ordered numerically (9 before 10)", () => {
    const result = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(60),
      allocations: [
        makeAlloc({ allocationId: "10", shipmentId: "s10", pallets: 2, deliverBy: plusMin(300) }),
        makeAlloc({ allocationId: "9", shipmentId: "s9", pallets: 2, deliverBy: plusMin(300) }),
      ],
      candidates: [
        makeCandidate({ id: "10", truckCode: "TRK-10", capacity: 10, reserved: 4, transferMinutes: 15, eta: plusMin(220) }),
        makeCandidate({ id: "9", truckCode: "TRK-09", capacity: 10, reserved: 4, transferMinutes: 15, eta: plusMin(220) }),
      ],
    });

    expect(result.status).toBe("PLANS_READY");
    const fastest = result.plans.find((p) => p.strategy === "FASTEST")!;
    expect(fastest.moves[0]!.fromAllocationId).toBe("9");
    expect(fastest.moves[0]!.toCompartmentId).toBe("9");
    expect(fastest.moves[1]!.fromAllocationId).toBe("10");
    expect(fastest.moves[1]!.toCompartmentId).toBe("9");
  });

  it("TC-PLN-05 [FR-PLN-04]: advisor naming unknown truck or plan id is discarded and default ranking used", async () => {
    const base = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(60),
      allocations: [makeAlloc({ pallets: 8 })],
      candidates: [
        makeCandidate({ id: "1", truckCode: "TRK-01", capacity: 10, reserved: 4, transferMinutes: 12 }),
        makeCandidate({ id: "2", truckCode: "TRK-04", capacity: 8, reserved: 4, transferMinutes: 20 }),
      ],
    });
    expect(base.status).toBe("PLANS_READY");

    const badAdvisor: PlanAdvisor = {
      async rank() {
        return { rankedPlanIds: ["TRK-GHOST-999", "UNKNOWN-PLAN"] };
      },
    };

    const ranked = await applyAdvisorSafely({
      plans: base.plans,
      advisor: badAdvisor,
      timeoutMs: 100,
      spoilageDeadline: plusMin(60),
    });

    expect(ranked.map((p) => p.planKey)).toEqual(base.plans.map((p) => p.planKey));
    expect(ranked.every((p) => p.advisor === "RULES")).toBe(true);
  });

  it("TC-PLN-06 [FR-PLN-04]: advisor timeout or bad JSON falls back to default ranking", async () => {
    const base = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(60),
      allocations: [makeAlloc({ pallets: 8 })],
      candidates: [
        makeCandidate({ id: "1", truckCode: "TRK-01", capacity: 10, reserved: 4, transferMinutes: 12 }),
        makeCandidate({ id: "2", truckCode: "TRK-04", capacity: 8, reserved: 4, transferMinutes: 20 }),
      ],
    });
    expect(base.status).toBe("PLANS_READY");

    const hangingAdvisor: PlanAdvisor = {
      rank: () => new Promise(() => {}),
    };
    const badJsonAdvisor: PlanAdvisor = {
      async rank() {
        return "{not valid json";
      },
    };

    const afterTimeout = await applyAdvisorSafely({
      plans: base.plans,
      advisor: hangingAdvisor,
      timeoutMs: 40,
      spoilageDeadline: plusMin(60),
    });
    expect(afterTimeout.map((p) => p.planKey)).toEqual(base.plans.map((p) => p.planKey));
    expect(afterTimeout.every((p) => p.advisor === "RULES")).toBe(true);

    const afterBadJson = await applyAdvisorSafely({
      plans: base.plans,
      advisor: badJsonAdvisor,
      timeoutMs: 100,
      spoilageDeadline: plusMin(60),
    });
    expect(afterBadJson.map((p) => p.planKey)).toEqual(base.plans.map((p) => p.planKey));
    expect(afterBadJson.every((p) => p.advisor === "RULES")).toBe(true);
  });

  it("TC-PLN-07 [FR-PLN-05]: when full rescue is possible, no partial plan is offered", () => {
    const result = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(60),
      allocations: [makeAlloc({ pallets: 8 })],
      candidates: [
        makeCandidate({ id: "1", truckCode: "TRK-01", capacity: 10, reserved: 4, transferMinutes: 12 }),
        makeCandidate({ id: "2", truckCode: "TRK-04", capacity: 8, reserved: 4, transferMinutes: 20 }),
      ],
    });

    expect(result.status).toBe("PLANS_READY");
    expect(result.plans.every((p) => p.fullRescue && p.palletsStranded === 0)).toBe(true);
    expect(result.plans.some((p) => p.strategy === "PARTIAL")).toBe(false);
  });

  it("TC-PLN-ADV-01 [FR-PLN-04]: adversarial advisor cannot add moves, alter pallets, overfill trucks, or change zone; valid permutation reorders safely", async () => {
    const base = generateRescuePlans({
      sourceCompartmentId: "99",
      now: T0,
      spoilageDeadline: plusMin(60),
      allocations: [makeAlloc({ pallets: 8 })],
      candidates: [
        makeCandidate({ id: "1", truckCode: "TRK-01", capacity: 10, reserved: 4, transferMinutes: 12 }),
        makeCandidate({ id: "2", truckCode: "TRK-04", capacity: 8, reserved: 4, transferMinutes: 20 }),
      ],
    });
    expect(base.status).toBe("PLANS_READY");
    expect(base.plans.length).toBeGreaterThanOrEqual(2);

    const adversarialPayloads: unknown[] = [
      { rankedPlanIds: ["TRK-UNKNOWN"] },
      { rankedPlanIds: [base.plans[0]!.planKey] }, // missing sibling plan
      {
        rankedPlanIds: base.plans.map((p) => p.planKey),
        moves: [{ toTruckCode: "TRK-OVERFILLED", pallets: 999 }],
      },
      {
        rankedPlanIds: base.plans.map((p) => p.planKey),
        extraZone: "FROZEN",
      },
      {
        rankedPlanIds: [...base.plans.map((p) => p.planKey), base.plans[0]!.planKey],
      },
      null,
      42,
    ];

    for (const payload of adversarialPayloads) {
      const advisor: PlanAdvisor = { async rank() { return payload; } };
      const out = await applyAdvisorSafely({
        plans: base.plans,
        advisor,
        timeoutMs: 100,
        spoilageDeadline: plusMin(60),
      });
      expect(out.map((p) => p.planKey)).toEqual(base.plans.map((p) => p.planKey));
      expect(out.every((p) => p.advisor === "RULES")).toBe(true);
      expect(out.map((p) => p.moves)).toEqual(base.plans.map((p) => p.moves));
    }

    // Valid strict permutation reorders ONLY plan order and preserves deterministic moves verbatim.
    const reversedIds = [...base.plans].reverse().map((p) => p.planKey);
    const validAdvisor: PlanAdvisor = {
      async rank() {
        return { rankedPlanIds: reversedIds };
      },
    };
    const reordered = await applyAdvisorSafely({
      plans: base.plans,
      advisor: validAdvisor,
      timeoutMs: 100,
      spoilageDeadline: plusMin(60),
    });
    expect(reordered.map((p) => p.planKey)).toEqual(reversedIds);
    expect(reordered.every((p) => p.advisor === "LLM")).toBe(true);
    expect(reordered[0]!.moves).toEqual(base.plans[base.plans.length - 1]!.moves);
  });

  it("TC-PLN-PROP-01 [FR-PLN-01..05]: random fleets never produce invalid rescue moves or partial plans when full rescue exists", () => {
    const fixedSeed = 20261219;
    const allocArb = fc.record({
      pallets: fc.integer({ min: 1, max: 6 }),
      deliverMin: fc.integer({ min: 120, max: 400 }),
    });
    const candArb = fc.record({
      zone: fc.constantFrom("CHILLED" as const, "FROZEN" as const),
      laneId: fc.constantFrom("DHK-CTG", "DHK-KHL"),
      capacity: fc.integer({ min: 1, max: 10 }),
      reservedOffset: fc.integer({ min: 0, max: 10 }),
      health: fc.constantFrom("HEALTHY" as const, "FAILED" as const),
      tripStatus: fc.constantFrom("SCHEDULED" as const, "EN_ROUTE" as const),
      etaMin: fc.integer({ min: 80, max: 450 }),
      transferMinutes: fc.integer({ min: 5, max: 80 }),
    });

    fc.assert(
      fc.property(
        fc.array(allocArb, { minLength: 1, maxLength: 5 }),
        fc.array(candArb, { minLength: 0, maxLength: 8 }),
        fc.integer({ min: 20, max: 60 }),
        (rawAllocs, rawCands, spoilageMin) => {
          const allocations: AtRiskAllocation[] = rawAllocs.map((a, i) => ({
            allocationId: `alloc-${i + 1}`,
            shipmentId: `shp-${i + 1}`,
            laneId: "DHK-CTG",
            zone: "CHILLED",
            pallets: a.pallets,
            deliverBy: plusMin(a.deliverMin),
          }));
          const candidates: RescueCandidate[] = rawCands.map((c, i) => ({
            id: `cand-${i + 1}`,
            truckCode: `TRK-${i + 1}`,
            laneId: c.laneId,
            zone: c.zone,
            capacity: c.capacity,
            reserved: Math.min(c.capacity, c.reservedOffset),
            health: c.health,
            tripStatus: c.tripStatus,
            eta: plusMin(c.etaMin),
            transferMinutes: c.transferMinutes,
          }));
          const spoilageDeadline = plusMin(spoilageMin);

          const res = generateRescuePlans({
            sourceCompartmentId: "src-0",
            now: T0,
            spoilageDeadline,
            allocations,
            candidates,
          });

          const totalRequested = allocations.reduce((s, a) => s + a.pallets, 0);
          const allocById = new Map(allocations.map((a) => [a.allocationId, a]));
          const candById = new Map(candidates.map((c) => [c.id, c]));

          if (res.status === "NO_CAPACITY") {
            expect(res.plans).toHaveLength(0);
            return;
          }

          expect(res.plans.length).toBeGreaterThanOrEqual(1);
          expect(res.plans.length).toBeLessThanOrEqual(3);

          const hasFull = res.plans.some((p) => p.fullRescue);
          if (hasFull) {
            expect(res.plans.every((p) => p.fullRescue && p.palletsStranded === 0)).toBe(true);
          }

          for (const plan of res.plans) {
            expect(plan.palletsTotal).toBe(totalRequested);
            expect(plan.palletsPlaced + plan.palletsStranded).toBe(plan.palletsTotal);
            expect(plan.doneBy.getTime()).toBeLessThanOrEqual(spoilageDeadline.getTime());

            const usedPerComp = new Map<string, number>();
            const movedPerAlloc = new Map<string, number>();
            let placed = 0;

            for (const move of plan.moves) {
              const alloc = allocById.get(move.fromAllocationId)!;
              const cand = candById.get(move.toCompartmentId)!;
              expect(cand.id).not.toBe("src-0");
              expect(cand.laneId).toBe(alloc.laneId);
              expect(cand.zone).toBe(alloc.zone);
              expect(cand.health).toBe("HEALTHY");
              expect(cand.eta.getTime()).toBeLessThanOrEqual(alloc.deliverBy.getTime());
              expect(plusMin(cand.transferMinutes).getTime()).toBeLessThanOrEqual(
                spoilageDeadline.getTime(),
              );
              usedPerComp.set(cand.id, (usedPerComp.get(cand.id) ?? 0) + move.pallets);
              movedPerAlloc.set(alloc.allocationId, (movedPerAlloc.get(alloc.allocationId) ?? 0) + move.pallets);
              placed += move.pallets;
            }

            expect(placed).toBe(plan.palletsPlaced);
            for (const [compId, used] of usedPerComp) {
              const cand = candById.get(compId)!;
              expect(cand.reserved + used).toBeLessThanOrEqual(cand.capacity);
            }
            for (const [allocId, moved] of movedPerAlloc) {
              const alloc = allocById.get(allocId)!;
              expect(moved).toBeLessThanOrEqual(alloc.pallets);
            }
          }
        },
      ),
      { seed: fixedSeed, numRuns: 200 },
    );
  });
});
