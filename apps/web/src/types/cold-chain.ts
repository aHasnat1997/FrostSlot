/**
 * Core domain types for the FrostSlot Cold-Chain Operations Console.
 * Aligned with docs/SRS.md (Decisions A–H) and the Google Stitch design system.
 */

/** Temperature-controlled cargo zone. */
export type Zone = "CHILLED" | "FROZEN";

/** Operational health status of a single truck compartment (truck + zone). */
export type CompartmentStatus = "HEALTHY" | "FAILED";

/** Lifecycle status of a shipment (SRS Appendix F, FR-SHP-01). */
export type ShipmentStatus =
  | "BOOKED"
  | "AT_RISK"
  | "RESCUE_APPROVED"
  | "RESCUED"
  | "STRANDED";

/** Lifecycle status of a compartment disruption incident (SRS Appendix A). */
export type IncidentStatus =
  | "OPEN"
  | "AWAITING_APPROVAL"
  | "NO_CAPACITY"
  | "APPROVED"
  | "COMPLETED";

/** Lifecycle status of a proposed rescue plan. */
export type RescuePlanStatus = "PROPOSED" | "APPROVED" | "SUPERSEDED" | "STALE";

/** One temperature-controlled compartment on a refrigerated truck. */
export interface Compartment {
  /** Unique compartment identifier (e.g., `TRK-01-CHILLED`). */
  id: string;
  /** Parent truck identifier. */
  truckId: string;
  /** Temperature zone (`CHILLED` 2–8°C or `FROZEN` -20°C). */
  zone: Zone;
  /** Maximum pallet capacity of this compartment. */
  capacityPallets: number;
  /** Currently reserved pallets (`0 <= reservedPallets <= capacityPallets`). */
  reservedPallets: number;
  /** Compartment cooling health status. */
  status: CompartmentStatus;
}

/** A refrigerated truck operating on a regional lane. */
export interface Truck {
  /** Unique truck identifier (e.g., `TRK-01`). */
  id: string;
  /** Origin hub name. */
  originHub: string;
  /** Destination hub name. */
  destinationHub: string;
  /** Scheduled or actual departure ISO timestamp. */
  departureAt: string;
  /** Estimated arrival ISO timestamp at destination hub. */
  estimatedArrivalAt: string;
  /** Whether the truck has already departed (rescue-only if true). */
  departed: boolean;
  /** Compartments belonging to this truck (Chilled and Frozen). */
  compartments: Compartment[];
}

/** A partner cargo shipment allocated across one or more compartments. */
export interface Shipment {
  /** Unique shipment identifier (e.g., `SHP-1001`). */
  id: string;
  /** Partner identifier (`X-Partner-Id`). */
  partnerId: string;
  /** Origin hub name. */
  originHub: string;
  /** Destination hub name. */
  destinationHub: string;
  /** Required temperature zone. */
  zone: Zone;
  /** Total pallets in the shipment. */
  pallets: number;
  /** Spoilage deadline ISO timestamp. */
  spoilageDeadline: string;
  /** Current transactional lifecycle state. */
  status: ShipmentStatus;
  /** Active pallet allocations across trucks. */
  allocations: Array<{ truckId: string; compartmentId: string; pallets: number }>;
  /** Creation ISO timestamp. */
  createdAt: string;
}

/** One pallet transfer leg inside a rescue plan. */
export interface RescueMove {
  /** Receiving truck identifier. */
  toTruckId: string;
  /** Receiving compartment identifier. */
  toCompartmentId: string;
  /** Number of pallets moved to this compartment. */
  pallets: number;
}

/** A validated rescue transfer plan for an active compartment incident. */
export interface RescuePlan {
  /** Unique plan identifier. */
  id: string;
  /** Parent incident identifier. */
  incidentId: string;
  /** Rank order (`1` = Fastest, `2` = Balanced, etc.). */
  rank: number;
  /** Human-readable strategy label (e.g., `Fastest`, `Balanced`, `Partial Rescue`). */
  strategyLabel: string;
  /** Current status of the plan. */
  status: RescuePlanStatus;
  /** Proposed pallet transfer legs. */
  moves: RescueMove[];
  /** Illustrative "transfer done by" clock label (SRS Decision C). */
  transferDoneBy: string;
  /** Free compatible slots remaining on receiving trucks after the move. */
  spareSlotsLeft: number;
  /** Whether the plan rescues all at-risk pallets (`false` = partial). */
  isFullRescue: boolean;
  /** Pallets left stranded if approved (`0` for full rescues). */
  strandedPallets: number;
  /** Human-readable rationale for this ranking. */
  explanation: string;
  /** Advisor type (`RULES` or `LLM`). */
  advisor?: "RULES" | "LLM";
  /** Optional provider/model identifier (e.g. `gemini/gemini-3.8-flash`). */
  advisorModel?: string | null;
}

/** An active or completed disruption incident on a single truck compartment. */
export interface Incident {
  /** Unique incident identifier. */
  id: string;
  /** Affected truck identifier. */
  truckId: string;
  /** Affected temperature zone. */
  zone: Zone;
  /** Affected compartment identifier. */
  compartmentId: string;
  /** Number of pallets at risk in the failed compartment. */
  palletsAtRisk: number;
  /** Earliest spoilage deadline ISO timestamp among at-risk cargo. */
  spoilageDeadline: string;
  /** Current incident state. */
  status: IncidentStatus;
  /** Optimistic concurrency version incremented on every decision. */
  version: number;
  /** Ranked rescue plans generated for this incident. */
  plans: RescuePlan[];
  /** Approved plan ID when status is `APPROVED` or `COMPLETED`. */
  approvedPlanId: string | null;
  /** Incident creation ISO timestamp. */
  createdAt: string;
}

/** Immutable audit trail record written alongside each operational decision. */
export interface AuditEvent {
  /** Unique audit event identifier. */
  id: string;
  /** Action category (e.g., `RESCUE_APPROVED`, `BOOKING_CREATED`, `RESCUE_OVERRIDDEN`). */
  action: string;
  /** Actor or system component performing the action. */
  actor: string;
  /** Concise human-readable description of the event. */
  summary: string;
  /** Optional related incident identifier. */
  incidentId?: string;
  /** Timestamp ISO string. */
  createdAt: string;
}

/** Input payload for creating a new cold-chain pallet booking. */
export interface BookingRequest {
  /** Partner identifier (`X-Partner-Id`). */
  partnerId: string;
  /** Idempotency key (`Idempotency-Key`). */
  idempotencyKey: string;
  /** Origin hub name. */
  originHub: string;
  /** Destination hub name. */
  destinationHub: string;
  /** Temperature zone. */
  zone: Zone;
  /** Requested pallet count (positive integer). */
  pallets: number;
  /** Spoilage deadline ISO timestamp. */
  spoilageDeadline: string;
}

/** Live booking allocation preview computed for the booking drawer (FR-UI-03). */
export interface BookingPreview {
  /** Whether undeparted healthy trucks can fulfill the full request before deadline. */
  canFulfill: boolean;
  /** Total available compatible pallets before deadline. */
  availableBeforeDeadline: number;
  /** Planned split allocations across eligible trucks. */
  plannedAllocations: Array<{
    truckId: string;
    compartmentId: string;
    allocatedPallets: number;
    freeSlotsBefore: number;
    estimatedArrivalAt: string;
  }>;
  /** Warning message when capacity or deadline cannot be satisfied. */
  warning: string | null;
}

/** Status banner feedback after a booking submission. */
export interface BookingOutcome {
  /** Machine-readable outcome kind. */
  kind:
    | "BOOKED"
    | "IDEMPOTENT_REPLAY"
    | "REJECTED"
    | "KEY_REUSED"
    | "RATE_LIMITED";
  /** HTTP-equivalent status code for operator clarity. */
  httpStatus: number;
  /** Optional custom banner title overriding `HTTP · KIND`. */
  title?: string;
  /** Exact user-facing status message rendered inside `role="status"`. */
  message: string;
  /** Optional Retry-After seconds for 429 rate-limited responses. */
  retryAfterSeconds?: number;
  /** Created or replayed shipment identifier. */
  shipmentId?: string;
}

/** Status banner feedback after a dispatcher rescue decision. */
export interface DecisionOutcome {
  /** Outcome classification matching E2E assertions (`Approved` / `Conflict` / etc.). */
  kind:
    | "APPROVED"
    | "CONFLICT"
    | "STALE_PLAN"
    | "OVERRIDDEN"
    | "PICKED_UP"
    | "ALREADY_PICKED_UP"
    | "REPLANNED"
    | "PRECONDITION";
  /** Short badge text (e.g., `Approved`, `Conflict`). */
  label: string;
  /** Detailed operator message rendered inside `role="status"`. */
  message: string;
}

/** Aggregate fleet KPI metrics derived dynamically from live truck state. */
export interface FleetMetrics {
  /** Sum of all compartment capacities across the fleet. */
  totalCapacity: number;
  /** Sum of all reserved pallets across the fleet. */
  totalReserved: number;
  /** Reserved chilled pallets across the fleet. */
  chilledReserved: number;
  /** Total chilled capacity across the fleet. */
  chilledCapacity: number;
  /** Reserved frozen pallets across the fleet. */
  frozenReserved: number;
  /** Total frozen capacity across the fleet. */
  frozenCapacity: number;
  /** Free slots on HEALTHY chilled compartments. */
  chilledFreeHealthy: number;
  /** Free slots on HEALTHY frozen compartments. */
  frozenFreeHealthy: number;
  /** Free slots on HEALTHY compartments across the fleet. */
  healthyFreeSlots: number;
  /** Fleet-wide capacity utilization percentage (0–100). */
  utilizationPercent: number;
  /** Count of trucks currently departed (rescue-only). */
  departedTrucks: number;
  /** Count of compartments currently in `FAILED` status. */
  failedCompartments: number;
  /** Human-readable labels of failed compartments (e.g., `TRK-03 chilled`). */
  failedCompartmentLabels: string[];
}

/** Structured metrics card rendered after running the 200-request flash surge (U8). */
export interface FlashSurgeResult {
  requests: number;
  succeeded201: number;
  rejected409: number;
  rateLimited429: number;
  errors5xx: number;
  oversold: number;
  p95Ms: number;
  laneReserved: number;
  laneCapacity: number;
  fleetReserved: number;
  fleetCapacity: number;
}

/** Live PostgreSQL integrity check counts returned by `/api/console/invariants` (U13). */
export interface ConsoleInvariants {
  ok: boolean;
  oversold: number;
  duplicateBookings: number;
  auditGaps: number;
  checkedAt: string;
}

/** Health status for one backend infrastructure service (FR-UI-04). */
export interface ServiceHealth {
  /** Service identifier (`api`, `worker`, `postgres`, `redis`). */
  id: string;
  /** Display name. */
  name: string;
  /** Operational state. */
  status: "HEALTHY" | "DEGRADED" | "DOWN";
  /** Latency in milliseconds. */
  latencyMs: number;
  /** Brief status note. */
  detail: string;
}

/** Metrics snapshot for one BullMQ queue (FR-UI-04). */
export interface QueueMetrics {
  /** Queue name (`alert-processing`, `rescue-planning`, `booking-processing`, `outbox-relay`, `dead-letter`). */
  name:
    | "alert-processing"
    | "rescue-planning"
    | "booking-processing"
    | "outbox-relay"
    | "dead-letter";
  /** Jobs waiting to be picked up. */
  waiting: number;
  /** Jobs currently being processed. */
  active: number;
  /** Completed jobs count. */
  completed: number;
  /** Failed jobs count. */
  failed: number;
}

/** A failed background job visible on the System Health page (FR-UI-04). */
export interface FailedJob {
  /** Job identifier. */
  id: string;
  /** Source queue name. */
  queue: QueueMetrics["name"];
  /** Failure reason message. */
  error: string;
  /** Number of attempts made. */
  attempts: number;
  /** Timestamp ISO string of last failure. */
  failedAt: string;
}
