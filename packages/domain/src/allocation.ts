/**
 * Pure domain logic for booking pallet allocation across healthy truck compartments.
 */

export type Zone = "CHILLED" | "FROZEN";
export type CompartmentHealth = "HEALTHY" | "FAILED";
export type TripStatus = "SCHEDULED" | "EN_ROUTE" | "COMPLETED" | "CANCELLED";

export interface CandidateCompartment {
  id: string;
  truckId: string;
  laneId: string;
  zone: Zone;
  capacity: number;
  reserved: number;
  health: CompartmentHealth;
  tripStatus: TripStatus;
  departsAt: Date;
  eta: Date;
}

export interface AllocatePalletsInput {
  laneId: string;
  zone: Zone;
  pallets: number;
  now: Date;
  deliverBy: Date;
  candidates: CandidateCompartment[];
}

export interface CompartmentAllocation {
  compartmentId: string;
  truckId: string;
  pallets: number;
}

export type AllocatePalletsResult =
  | {
      ok: true;
      allocations: CompartmentAllocation[];
    }
  | {
      ok: false;
      reason: "INVALID_PALLETS" | "INSUFFICIENT_CAPACITY";
      requested: number;
      available: number;
    };

const INT_ID_RE = /^-?\d+$/;

/**
 * Compares identifier strings numerically via `BigInt` when both are integer IDs
 * (matching PostgreSQL `ORDER BY id`), falling back to `localeCompare` only for
 * non-numeric synthetic test IDs.
 */
export function compareNumericIds(a: string, b: string): number {
  if (INT_ID_RE.test(a) && INT_ID_RE.test(b)) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  }
  return a.localeCompare(b);
}

/**
 * Determines whether a compartment is eligible to accept a new booking.
 */
function isEligibleCompartment(
  candidate: CandidateCompartment,
  input: Pick<AllocatePalletsInput, "laneId" | "zone" | "now" | "deliverBy">,
): boolean {
  if (candidate.laneId !== input.laneId) return false;
  if (candidate.zone !== input.zone) return false;
  if (candidate.health !== "HEALTHY") return false;
  if (candidate.tripStatus !== "SCHEDULED") return false;
  if (candidate.departsAt.getTime() <= input.now.getTime()) return false;
  if (candidate.eta.getTime() > input.deliverBy.getTime()) return false;
  return candidate.capacity - candidate.reserved > 0;
}

/**
 * Deterministically allocates a full shipment across eligible compartments (earliest ETA first, then compartment id).
 * Returns INSUFFICIENT_CAPACITY without partial allocations if total available slots < requested pallets.
 */
export function allocatePallets(input: AllocatePalletsInput): AllocatePalletsResult {
  if (!Number.isInteger(input.pallets) || input.pallets <= 0) {
    return {
      ok: false,
      reason: "INVALID_PALLETS",
      requested: input.pallets,
      available: 0,
    };
  }

  const eligible = input.candidates
    .filter((candidate) => isEligibleCompartment(candidate, input))
    .slice()
    .sort((a, b) => {
      const etaDiff = a.eta.getTime() - b.eta.getTime();
      if (etaDiff !== 0) return etaDiff;
      return compareNumericIds(a.id, b.id);
    });

  const available = eligible.reduce((sum, c) => sum + (c.capacity - c.reserved), 0);
  if (available < input.pallets) {
    return {
      ok: false,
      reason: "INSUFFICIENT_CAPACITY",
      requested: input.pallets,
      available,
    };
  }

  const allocations: CompartmentAllocation[] = [];
  let remaining = input.pallets;

  for (const comp of eligible) {
    if (remaining === 0) break;
    const free = comp.capacity - comp.reserved;
    const take = Math.min(free, remaining);
    if (take > 0) {
      allocations.push({
        compartmentId: comp.id,
        truckId: comp.truckId,
        pallets: take,
      });
      remaining -= take;
    }
  }

  return {
    ok: true,
    allocations,
  };
}
