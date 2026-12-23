/**
 * Unit tests for pure FrostSlot frontend domain utilities (`src/lib/fleet-metrics.ts`).
 */

import { describe, expect, it } from "vitest";

import {
  computeBookingPreview,
  computeFleetMetrics,
  formatAllocationSummary,
  formatDateTimeShort,
  formatSpoilageCountdown,
  generateRescuePlans,
  toDateTimeLocalValue,
} from "@/lib/fleet-metrics";
import { addMinutesIso, createInitialMockState } from "@/mocks/seed-data";

const FIXED_T = new Date("2026-12-18T12:00:00.000Z");

describe("fleet-metrics utilities", () => {
  it("computes exact Appendix G seed totals (48/86 reserved, 38 healthy free)", () => {
    const seed = createInitialMockState(FIXED_T);
    const metrics = computeFleetMetrics(seed.trucks);

    expect(metrics.totalReserved).toBe(48);
    expect(metrics.totalCapacity).toBe(86);
    expect(metrics.healthyFreeSlots).toBe(38);
    expect(metrics.departedTrucks).toBe(3);
    expect(metrics.failedCompartments).toBe(0);
  });

  it("marks spoilage countdown urgent when under 10 minutes remain", () => {
    const urgent = formatSpoilageCountdown(addMinutesIso(FIXED_T, 8), FIXED_T);
    const normal = formatSpoilageCountdown(addMinutesIso(FIXED_T, 21), FIXED_T);
    const expired = formatSpoilageCountdown(addMinutesIso(FIXED_T, 0), FIXED_T);

    expect(urgent.isUrgent).toBe(true);
    expect(urgent.label).toMatch(/^Spoils at \d{2}:\d{2} · 8 min left$/);
    expect(normal.isUrgent).toBe(false);
    expect(normal.label).toMatch(/^Spoils at \d{2}:\d{2} · 21 min left$/);
    expect(expired.isUrgent).toBe(true);
    expect(expired.label).toMatch(/^Spoils at \d{2}:\d{2} · Expired$/);
  });

  it("previews booking only on undeparted trucks arriving before deadline", () => {
    const seed = createInitialMockState(FIXED_T);

    // Dhaka -> Chattogram: only TRK-06 is undeparted (5 free chilled, ETA T+414m).
    const okPreview = computeBookingPreview(seed.trucks, {
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      zone: "CHILLED",
      pallets: 4,
      spoilageDeadline: addMinutesIso(FIXED_T, 500),
    });
    expect(okPreview.canFulfill).toBe(true);
    expect(okPreview.plannedAllocations).toHaveLength(1);
    expect(okPreview.plannedAllocations[0]?.truckId).toBe("TRK-06");
    expect(okPreview.warning).toBeNull();

    // Deadline before TRK-06 ETA -> cannot fulfill, warning shown.
    const latePreview = computeBookingPreview(seed.trucks, {
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      zone: "CHILLED",
      pallets: 2,
      spoilageDeadline: addMinutesIso(FIXED_T, 120),
    });
    expect(latePreview.canFulfill).toBe(false);
    expect(latePreview.warning).toContain("No undeparted");
  });

  it("generates two full-rescue plans (Fastest before Balanced) for TRK-03 chilled with no partial plan", () => {
    const seed = createInitialMockState(FIXED_T);
    const plans = generateRescuePlans(
      seed.trucks,
      {
        id: "INC-TRK-03-CHILLED",
        truckId: "TRK-03",
        zone: "CHILLED",
        compartmentId: "TRK-03-CHILLED",
        palletsAtRisk: 8,
        spoilageDeadline: addMinutesIso(FIXED_T, 38),
      },
      FIXED_T,
    );

    expect(plans).toHaveLength(2);
    expect(plans[0]?.strategyLabel).toBe("Fastest");
    expect(plans[1]?.strategyLabel).toBe("Balanced");
    expect(plans.every((p) => p.isFullRescue && p.strandedPallets === 0)).toBe(true);
    expect(plans[0]?.spareSlotsLeft).toBe(2);
  });

  it("generates one partial plan with 3 pallets stranded for TRK-04 frozen", () => {
    const seed = createInitialMockState(FIXED_T);
    const plans = generateRescuePlans(
      seed.trucks,
      {
        id: "INC-TRK-04-FROZEN",
        truckId: "TRK-04",
        zone: "FROZEN",
        compartmentId: "TRK-04-FROZEN",
        palletsAtRisk: 5,
        spoilageDeadline: addMinutesIso(FIXED_T, 21),
      },
      FIXED_T,
    );

    expect(plans).toHaveLength(1);
    expect(plans[0]?.isFullRescue).toBe(false);
    expect(plans[0]?.strandedPallets).toBe(3);
    expect(plans[0]?.moves).toEqual([
      { toTruckId: "TRK-01", toCompartmentId: "TRK-01-FROZEN", pallets: 2 },
    ]);
  });

  it("U9: formats single and split booking allocations cleanly without (+N) suffix", () => {
    expect(formatAllocationSummary([{ truckId: "TRK-06", pallets: 1 }])).toBe("on TRK-06");
    expect(
      formatAllocationSummary([
        { truckId: "TRK-01", pallets: 6 },
        { truckId: "TRK-04", pallets: 2 },
      ]),
    ).toBe("split TRK-01 ×6, TRK-04 ×2");
  });

  it("U15: formats short locale-independent date+time and datetime-local values", () => {
    const sample = new Date(2026, 11, 22, 23, 0);
    expect(formatDateTimeShort(sample.toISOString())).toBe("Dec 22, 23:00");
    expect(toDateTimeLocalValue(sample)).toBe("2026-12-22T23:00");
  });
});
