import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { allocatePallets, type CandidateCompartment } from "../allocation";

const T0 = new Date("2026-12-18T10:00:00.000Z");
const plusMin = (m: number) => new Date(T0.getTime() + m * 60_000);

function makeCandidate(overrides: Partial<CandidateCompartment> = {}): CandidateCompartment {
  return {
    id: "1",
    truckId: "TRK-01",
    laneId: "DHK-CTG",
    zone: "CHILLED",
    capacity: 10,
    reserved: 0,
    health: "HEALTHY",
    tripStatus: "SCHEDULED",
    departsAt: plusMin(60),
    eta: plusMin(240),
    ...overrides,
  };
}

describe("Allocation domain rules (FR-BKG-01..04)", () => {
  it("TC-ALC-01 [FR-BKG-01, FR-BKG-02]: 5 pallets with free 3 and 4 allocates 3 + 2", () => {
    const result = allocatePallets({
      laneId: "DHK-CTG",
      zone: "CHILLED",
      pallets: 5,
      now: T0,
      deliverBy: plusMin(300),
      candidates: [
        makeCandidate({ id: "1", truckId: "TRK-01", capacity: 6, reserved: 3, eta: plusMin(180) }),
        makeCandidate({ id: "2", truckId: "TRK-02", capacity: 8, reserved: 4, eta: plusMin(200) }),
      ],
    });

    expect(result).toEqual({
      ok: true,
      allocations: [
        { compartmentId: "1", truckId: "TRK-01", pallets: 3 },
        { compartmentId: "2", truckId: "TRK-02", pallets: 2 },
      ],
    });
  });

  it("TC-ALC-02 [FR-BKG-03, FR-BKG-04]: 8 pallets with free 3 and 4 is rejected with no allocation", () => {
    const result = allocatePallets({
      laneId: "DHK-CTG",
      zone: "CHILLED",
      pallets: 8,
      now: T0,
      deliverBy: plusMin(300),
      candidates: [
        makeCandidate({ id: "1", truckId: "TRK-01", capacity: 6, reserved: 3 }),
        makeCandidate({ id: "2", truckId: "TRK-02", capacity: 8, reserved: 4 }),
      ],
    });

    expect(result).toEqual({
      ok: false,
      reason: "INSUFFICIENT_CAPACITY",
      requested: 8,
      available: 7,
    });
  });

  it("TC-ALC-03 [FR-BKG-01]: compartment with wrong zone, wrong lane, failed health, or departed trip is not used", () => {
    const result = allocatePallets({
      laneId: "DHK-CTG",
      zone: "CHILLED",
      pallets: 3,
      now: T0,
      deliverBy: plusMin(300),
      candidates: [
        makeCandidate({ id: "1", zone: "FROZEN", capacity: 10, reserved: 0 }),
        makeCandidate({ id: "2", laneId: "DHK-KHL", capacity: 10, reserved: 0 }),
        makeCandidate({ id: "3", health: "FAILED", capacity: 10, reserved: 0 }),
        makeCandidate({ id: "4", tripStatus: "EN_ROUTE", departsAt: plusMin(-10), capacity: 10, reserved: 0 }),
        makeCandidate({ id: "5", truckId: "TRK-OK", capacity: 5, reserved: 2 }),
      ],
    });

    expect(result).toEqual({
      ok: true,
      allocations: [{ compartmentId: "5", truckId: "TRK-OK", pallets: 3 }],
    });
  });

  it("TC-ALC-04 [FR-BKG-01]: truck arriving after deliverBy deadline is not used", () => {
    const result = allocatePallets({
      laneId: "DHK-CTG",
      zone: "CHILLED",
      pallets: 4,
      now: T0,
      deliverBy: plusMin(200),
      candidates: [
        makeCandidate({ id: "1", truckId: "TRK-LATE", capacity: 10, reserved: 0, eta: plusMin(201) }),
        makeCandidate({ id: "2", truckId: "TRK-ONTIME", capacity: 5, reserved: 2, eta: plusMin(200) }),
      ],
    });

    expect(result).toEqual({
      ok: false,
      reason: "INSUFFICIENT_CAPACITY",
      requested: 4,
      available: 3,
    });
  });

  it("TC-ALC-04b [FR-BKG-01]: equal-ETA compartment IDs are ordered numerically (9 before 10)", () => {
    const result = allocatePallets({
      laneId: "DHK-CTG",
      zone: "CHILLED",
      pallets: 4,
      now: T0,
      deliverBy: plusMin(300),
      candidates: [
        makeCandidate({ id: "10", truckId: "TRK-10", capacity: 6, reserved: 0, eta: plusMin(200) }),
        makeCandidate({ id: "9", truckId: "TRK-09", capacity: 6, reserved: 0, eta: plusMin(200) }),
      ],
    });

    expect(result).toEqual({
      ok: true,
      allocations: [{ compartmentId: "9", truckId: "TRK-09", pallets: 4 }],
    });
  });

  it("TC-ALC-PROP-01 [FR-BKG-01..04]: random fleets and shipment sizes never violate capacity, zone, lane, or deliverBy", () => {
    const fixedSeed = 20261218;
    const candidateArb = fc.record({
      id: fc.uuid(),
      truckId: fc.constantFrom("TRK-1", "TRK-2", "TRK-3", "TRK-4"),
      laneId: fc.constantFrom("DHK-CTG", "DHK-KHL", "DHK-SYL"),
      zone: fc.constantFrom("CHILLED" as const, "FROZEN" as const),
      capacity: fc.integer({ min: 1, max: 12 }),
      reservedOffset: fc.integer({ min: 0, max: 12 }),
      health: fc.constantFrom("HEALTHY" as const, "FAILED" as const),
      tripStatus: fc.constantFrom("SCHEDULED" as const, "EN_ROUTE" as const),
      departsMin: fc.integer({ min: -60, max: 240 }),
      durationMin: fc.integer({ min: 30, max: 300 }),
    });

    fc.assert(
      fc.property(
        fc.array(candidateArb, { minLength: 0, maxLength: 12 }),
        fc.integer({ min: 1, max: 25 }),
        fc.constantFrom("DHK-CTG", "DHK-KHL"),
        fc.constantFrom("CHILLED" as const, "FROZEN" as const),
        fc.integer({ min: 60, max: 400 }),
        (rawCandidates, pallets, laneId, zone, deliverMin) => {
          const candidates: CandidateCompartment[] = rawCandidates.map((c, idx) => {
            const reserved = Math.min(c.capacity, c.reservedOffset);
            return {
              id: `${idx + 1}`,
              truckId: c.truckId,
              laneId: c.laneId,
              zone: c.zone,
              capacity: c.capacity,
              reserved,
              health: c.health,
              tripStatus: c.tripStatus,
              departsAt: plusMin(c.departsMin),
              eta: plusMin(c.departsMin + c.durationMin),
            };
          });

          const deliverBy = plusMin(deliverMin);
          const result = allocatePallets({
            laneId,
            zone,
            pallets,
            now: T0,
            deliverBy,
            candidates,
          });

          const byId = new Map(candidates.map((c) => [c.id, c]));

          if (result.ok) {
            const totalPlaced = result.allocations.reduce((s, a) => s + a.pallets, 0);
            expect(totalPlaced).toBe(pallets);
            for (const alloc of result.allocations) {
              const comp = byId.get(alloc.compartmentId);
              expect(comp).toBeDefined();
              expect(comp!.laneId).toBe(laneId);
              expect(comp!.zone).toBe(zone);
              expect(comp!.health).toBe("HEALTHY");
              expect(comp!.tripStatus).toBe("SCHEDULED");
              expect(comp!.departsAt.getTime()).toBeGreaterThan(T0.getTime());
              expect(comp!.eta.getTime()).toBeLessThanOrEqual(deliverBy.getTime());
              expect(alloc.pallets).toBeGreaterThan(0);
              expect(comp!.reserved + alloc.pallets).toBeLessThanOrEqual(comp!.capacity);
            }
          } else {
            expect(result.reason).toBe("INSUFFICIENT_CAPACITY");
          }
        },
      ),
      { seed: fixedSeed, numRuns: 250 },
    );
  });
});
