/**
 * Pure, framework-free domain utilities for the FrostSlot Operations Console.
 * Every KPI tile, booking preview, countdown, and mock rescue plan is computed
 * deterministically from live state — never hardcoded in JSX.
 */

import type {
  BookingPreview,
  BookingRequest,
  FleetMetrics,
  Incident,
  RescueMove,
  RescuePlan,
  Truck,
} from "@/types/cold-chain";

/**
 * Computes fleet-wide capacity metrics from the current truck list.
 *
 * @param trucks - Current fleet snapshot.
 * @returns Computed totals for capacity, reserved, healthy free slots, and utilization.
 */
export function computeFleetMetrics(trucks: Truck[]): FleetMetrics {
  let totalCapacity = 0;
  let totalReserved = 0;
  let chilledReserved = 0;
  let chilledCapacity = 0;
  let frozenReserved = 0;
  let frozenCapacity = 0;
  let chilledFreeHealthy = 0;
  let frozenFreeHealthy = 0;
  let healthyFreeSlots = 0;
  let failedCompartments = 0;
  let departedTrucks = 0;
  const failedCompartmentLabels: string[] = [];

  for (const truck of trucks) {
    if (truck.departed) {
      departedTrucks += 1;
    }
    for (const compartment of truck.compartments) {
      const free = compartment.capacityPallets - compartment.reservedPallets;
      totalCapacity += compartment.capacityPallets;
      totalReserved += compartment.reservedPallets;

      if (compartment.zone === "CHILLED") {
        chilledCapacity += compartment.capacityPallets;
        chilledReserved += compartment.reservedPallets;
      } else {
        frozenCapacity += compartment.capacityPallets;
        frozenReserved += compartment.reservedPallets;
      }

      if (compartment.status === "HEALTHY") {
        healthyFreeSlots += free;
        if (compartment.zone === "CHILLED") chilledFreeHealthy += free;
        else frozenFreeHealthy += free;
      } else {
        failedCompartments += 1;
        failedCompartmentLabels.push(
          `${compartment.truckId} ${compartment.zone.toLowerCase()}`,
        );
      }
    }
  }

  const utilizationPercent =
    totalCapacity === 0 ? 0 : Math.round((totalReserved / totalCapacity) * 100);

  return {
    totalCapacity,
    totalReserved,
    chilledReserved,
    chilledCapacity,
    frozenReserved,
    frozenCapacity,
    chilledFreeHealthy,
    frozenFreeHealthy,
    healthyFreeSlots,
    utilizationPercent,
    departedTrucks,
    failedCompartments,
    failedCompartmentLabels,
  };
}

/**
 * Formats a spoilage deadline into remaining minutes and urgency flag.
 * Per design rules, countdowns turn red when under 10 minutes remain.
 *
 * @param deadlineIso - Spoilage deadline ISO timestamp.
 * @param now - Current reference clock.
 * @returns Remaining minutes, display label, and urgency flag.
 */
export function formatSpoilageCountdown(
  deadlineIso: string,
  now: Date,
): { minutesRemaining: number; label: string; isUrgent: boolean } {
  const diffMs = new Date(deadlineIso).getTime() - now.getTime();
  const minutesRemaining = Math.max(0, Math.round(diffMs / 60_000));
  const spoilsClock = formatClockTime(deadlineIso);

  if (minutesRemaining === 0) {
    return { minutesRemaining: 0, label: `Spoils at ${spoilsClock} · Expired`, isUrgent: true };
  }

  return {
    minutesRemaining,
    label: `Spoils at ${spoilsClock} · ${minutesRemaining} min left`,
    isUrgent: minutesRemaining < 10,
  };
}

/**
 * Formats a truck departure timestamp relative to `now`.
 *
 * @param departureIso - Departure ISO timestamp.
 * @param departed - Whether the truck has already departed.
 * @param now - Current reference clock.
 * @returns Human-readable departure status string.
 */
export function formatRelativeDeparture(
  departureIso: string,
  departed: boolean,
  now: Date,
): string {
  const diffMinutes = Math.round(
    (new Date(departureIso).getTime() - now.getTime()) / 60_000,
  );
  const absMins = Math.abs(diffMinutes);
  const hours = Math.floor(absMins / 60);
  const mins = absMins % 60;
  const duration = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;

  return departed ? `Departed ${duration} ago` : `Departs in ${duration}`;
}

/**
 * Formats booking allocations without meaningless `(+N)` suffixes (U9).
 * Single-truck: `"on TRK-06"`. Multi-truck: `"split TRK-01 ×6, TRK-04 ×2"`.
 */
export function formatAllocationSummary(
  allocations: Array<{ truckId: string; pallets: number }>,
): string {
  if (allocations.length === 0) return "";
  if (allocations.length === 1) {
    return `on ${allocations[0]!.truckId}`;
  }
  return `split ${allocations.map((a) => `${a.truckId} ×${a.pallets}`).join(", ")}`;
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/**
 * Formats an ISO timestamp into a locale-independent `"Dec 22, 23:00"` string (U15).
 */
export function formatDateTimeShort(iso: string): string {
  const date = new Date(iso);
  const mon = SHORT_MONTHS[date.getMonth()] ?? "Jan";
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${mon} ${day}, ${hh}:${mm}`;
}

/**
 * Formats a `Date` into an HTML `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm`).
 */
export function toDateTimeLocalValue(date: Date): string {
  const yyyy = date.getFullYear();
  const mo = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mo}-${dd}T${hh}:${mm}`;
}

/**
 * Formats an ISO timestamp into a short `HH:mm` clock string.
 *
 * @param iso - ISO timestamp string.
 * @returns 24-hour `HH:mm` formatted string.
 */
export function formatClockTime(iso: string): string {
  const date = new Date(iso);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

/**
 * Previews how a booking request would split across eligible undeparted trucks
 * with healthy, matching compartments arriving before the spoilage deadline (FR-UI-03).
 *
 * @param trucks - Current fleet snapshot.
 * @param request - Draft booking parameters.
 * @returns Allocation preview with per-truck ETA and deadline/capacity warning.
 */
export function computeBookingPreview(
  trucks: Truck[],
  request: Pick<
    BookingRequest,
    "originHub" | "destinationHub" | "zone" | "pallets" | "spoilageDeadline"
  >,
): BookingPreview {
  const deadlineMs = new Date(request.spoilageDeadline).getTime();

  const candidates = trucks
    .filter(
      (truck) =>
        !truck.departed &&
        truck.originHub === request.originHub &&
        truck.destinationHub === request.destinationHub &&
        new Date(truck.estimatedArrivalAt).getTime() <= deadlineMs,
    )
    .flatMap((truck) =>
      truck.compartments
        .filter(
          (comp) =>
            comp.zone === request.zone &&
            comp.status === "HEALTHY" &&
            comp.capacityPallets - comp.reservedPallets > 0,
        )
        .map((comp) => ({
          truckId: truck.id,
          compartmentId: comp.id,
          freeSlotsBefore: comp.capacityPallets - comp.reservedPallets,
          estimatedArrivalAt: truck.estimatedArrivalAt,
        })),
    )
    .sort((a, b) => a.compartmentId.localeCompare(b.compartmentId));

  const availableBeforeDeadline = candidates.reduce(
    (sum, candidate) => sum + candidate.freeSlotsBefore,
    0,
  );

  if (candidates.length === 0) {
    return {
      canFulfill: false,
      availableBeforeDeadline: 0,
      plannedAllocations: [],
      warning: `No undeparted ${request.zone.toLowerCase()} truck on ${request.originHub} → ${request.destinationHub} can arrive before ${formatClockTime(request.spoilageDeadline)}.`,
    };
  }

  let remaining = Math.max(0, Math.floor(request.pallets));
  const plannedAllocations: BookingPreview["plannedAllocations"] = [];

  for (const candidate of candidates) {
    if (remaining <= 0) break;
    const allocatedPallets = Math.min(remaining, candidate.freeSlotsBefore);
    plannedAllocations.push({
      ...candidate,
      allocatedPallets,
    });
    remaining -= allocatedPallets;
  }

  const canFulfill = remaining === 0 && request.pallets > 0;

  return {
    canFulfill,
    availableBeforeDeadline,
    plannedAllocations,
    warning: canFulfill
      ? null
      : `Only ${availableBeforeDeadline} free ${request.zone.toLowerCase()} slots can arrive before the deadline (${request.pallets} requested). Booking will be rejected atomically.`,
  };
}

/**
 * Generates deterministic rescue plans for a failed compartment (SRS FR-PLN-01..05).
 * - Excludes the failed compartment while keeping the truck's other healthy compartment usable.
 * - Allows departed trucks as rescue receivers if they can meet the spoilage deadline.
 * - Offers partial plans ONLY when full rescue is impossible (TC-PLN-07).
 * - Ranks Fastest before Balanced (SRS Decision C).
 *
 * @param trucks - Current fleet snapshot.
 * @param incident - Open incident awaiting rescue plans.
 * @param now - Current reference clock.
 * @returns Ranked rescue plans (up to 3, or empty array for `NO_CAPACITY`).
 */
export function generateRescuePlans(
  trucks: Truck[],
  incident: Pick<Incident, "id" | "truckId" | "zone" | "compartmentId" | "palletsAtRisk" | "spoilageDeadline">,
  now: Date,
): RescuePlan[] {
  const sourceTruck = trucks.find((t) => t.id === incident.truckId);
  if (!sourceTruck) return [];

  const deadlineMs = new Date(incident.spoilageDeadline).getTime();

  const candidates = trucks
    .filter(
      (truck) =>
        truck.originHub === sourceTruck.originHub &&
        truck.destinationHub === sourceTruck.destinationHub &&
        new Date(truck.estimatedArrivalAt).getTime() <= deadlineMs,
    )
    .flatMap((truck) =>
      truck.compartments
        .filter(
          (comp) =>
            comp.id !== incident.compartmentId &&
            comp.zone === incident.zone &&
            comp.status === "HEALTHY" &&
            comp.capacityPallets - comp.reservedPallets > 0,
        )
        .map((comp) => ({
          truckId: truck.id,
          compartmentId: comp.id,
          freeSlots: comp.capacityPallets - comp.reservedPallets,
          etaMs: new Date(truck.estimatedArrivalAt).getTime(),
        })),
    )
    .sort((a, b) => a.etaMs - b.etaMs || a.compartmentId.localeCompare(b.compartmentId));

  const totalFree = candidates.reduce((sum, c) => sum + c.freeSlots, 0);
  if (totalFree === 0 || incident.palletsAtRisk <= 0) {
    return [];
  }

  // Partial rescue ONLY when full rescue is impossible (TC-PLN-07).
  if (totalFree < incident.palletsAtRisk) {
    const moves: RescueMove[] = candidates.map((c) => ({
      toTruckId: c.truckId,
      toCompartmentId: c.compartmentId,
      pallets: c.freeSlots,
    }));
    const strandedPallets = incident.palletsAtRisk - totalFree;
    const doneAt = new Date(now.getTime() + 18 * 60_000).toISOString();

    return [
      {
        id: `${incident.id}-PLAN-1`,
        incidentId: incident.id,
        rank: 1,
        strategyLabel: "Partial Rescue",
        status: "PROPOSED",
        moves,
        transferDoneBy: formatClockTime(doneAt),
        spareSlotsLeft: 0,
        isFullRescue: false,
        strandedPallets,
        explanation: `Moves ${totalFree} of ${incident.palletsAtRisk} pallets to ${moves.map((m) => m.toTruckId).join(", ")}. ${strandedPallets} pallets stranded due to insufficient deadline-safe capacity.`,
      },
    ];
  }

  const plans: RescuePlan[] = [];

  // Plan 1: Fastest (greedy fill in ETA order, fewest transfers).
  const fastestMoves: RescueMove[] = [];
  let remFastest = incident.palletsAtRisk;
  let usedCapacityFastest = 0;
  for (const c of candidates) {
    if (remFastest <= 0) break;
    const take = Math.min(remFastest, c.freeSlots);
    fastestMoves.push({ toTruckId: c.truckId, toCompartmentId: c.compartmentId, pallets: take });
    usedCapacityFastest += c.freeSlots;
    remFastest -= take;
  }

  plans.push({
    id: `${incident.id}-PLAN-1`,
    incidentId: incident.id,
    rank: 1,
    strategyLabel: "Fastest",
    status: "PROPOSED",
    moves: fastestMoves,
    transferDoneBy: formatClockTime(new Date(now.getTime() + 14 * 60_000).toISOString()),
    spareSlotsLeft: usedCapacityFastest - incident.palletsAtRisk,
    isFullRescue: true,
    strandedPallets: 0,
    explanation: `Minimizes transfer time by loading earliest-ETA compartments first (${fastestMoves.map((m) => `${m.pallets} on ${m.toTruckId}`).join(" + ")}).`,
  });

  // Plan 2: Balanced (spread evenly across at least 2 candidates when multiple exist).
  if (candidates.length >= 2) {
    const first = candidates[0]!;
    const second = candidates[1]!;
    if (first.freeSlots + second.freeSlots >= incident.palletsAtRisk) {
      const evenHalf = Math.ceil(incident.palletsAtRisk / 2);
      const takeSecond = Math.min(second.freeSlots, evenHalf);
      const takeFirst = incident.palletsAtRisk - takeSecond;

      const isDifferentFromFastest =
        fastestMoves.length !== 2 ||
        fastestMoves[0]?.pallets !== takeFirst ||
        fastestMoves[1]?.pallets !== takeSecond;

      if (takeFirst > 0 && takeFirst <= first.freeSlots && isDifferentFromFastest) {
        const balancedMoves: RescueMove[] = [
          { toTruckId: first.truckId, toCompartmentId: first.compartmentId, pallets: takeFirst },
          { toTruckId: second.truckId, toCompartmentId: second.compartmentId, pallets: takeSecond },
        ];
        plans.push({
          id: `${incident.id}-PLAN-2`,
          incidentId: incident.id,
          rank: 2,
          strategyLabel: "Balanced",
          status: "PROPOSED",
          moves: balancedMoves,
          transferDoneBy: formatClockTime(new Date(now.getTime() + 19 * 60_000).toISOString()),
          spareSlotsLeft: first.freeSlots + second.freeSlots - incident.palletsAtRisk,
          isFullRescue: true,
          strandedPallets: 0,
          explanation: `Balances load across ${first.truckId} (${takeFirst}) and ${second.truckId} (${takeSecond}) to preserve buffer space on both trucks.`,
        });
      }
    }
  }

  return plans.slice(0, 3);
}
