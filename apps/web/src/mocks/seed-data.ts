/**
 * Deterministic mock seed data for the FrostSlot Operations Console.
 * All truck capacities, offsets, and spoilage deadlines strictly follow
 * docs/SRS.md Appendix G and docs/E2E-GUIDE.md.
 */

import type {
  AuditEvent,
  FailedJob,
  QueueMetrics,
  ServiceHealth,
  Shipment,
  Truck,
} from "@/types/cold-chain";

/** Available regional hubs in the FrostSlot cold-chain network. */
export const REGIONAL_HUBS = ["Dhaka", "Chattogram", "Khulna", "Sylhet"] as const;

/** Default booking deadline clock value in the demo (SRS Decision B). */
export const DEFAULT_DEMO_DEADLINE_TIME = "23:00";

/** Partner options for the booking drawer and demo triggers (matching `docs/frostslot-seed.sql`). */
export const DEMO_PARTNERS = [
  "PARTNER-A",
  "PARTNER-B",
  "PARTNER-C",
  "PARTNER-D",
  "PARTNER-E",
] as const;

/**
 * Adds a minute offset to a base date and returns an ISO 8601 timestamp.
 *
 * @param base - Reference startup timestamp `T`.
 * @param offsetMinutes - Signed offset in minutes.
 * @returns ISO timestamp string.
 */
export function addMinutesIso(base: Date, offsetMinutes: number): string {
  return new Date(base.getTime() + offsetMinutes * 60_000).toISOString();
}

/**
 * Builds an ISO timestamp for today at a given `HH:mm` local clock time.
 *
 * @param base - Reference date.
 * @param hhmm - Clock time string such as `"23:00"`.
 * @returns ISO timestamp string.
 */
export function buildTodayClockIso(base: Date, hhmm: string): string {
  const [hoursRaw = "23", minutesRaw = "00"] = hhmm.split(":");
  const target = new Date(base);
  target.setHours(Number(hoursRaw), Number(minutesRaw), 0, 0);
  if (target.getTime() <= base.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return target.toISOString();
}

/** Complete initial snapshot returned by {@link createInitialMockState}. */
export interface InitialMockState {
  startupTime: string;
  trucks: Truck[];
  shipments: Shipment[];
  auditEvents: AuditEvent[];
  services: ServiceHealth[];
  queues: QueueMetrics[];
  failedJobs: FailedJob[];
}

/**
 * Creates a fresh, deterministic mock dataset relative to startup time `T`.
 * Totals at start: 48 / 86 pallets reserved, 38 healthy free slots.
 *
 * @param startupTime - Reference startup time `T` (defaults to `new Date()`).
 * @returns Deep-cloned initial console state.
 */
export function createInitialMockState(startupTime: Date = new Date()): InitialMockState {
  const trucks: Truck[] = [
    {
      id: "TRK-01",
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      departureAt: addMinutesIso(startupTime, -41),
      estimatedArrivalAt: addMinutesIso(startupTime, 18),
      departed: true,
      compartments: [
        {
          id: "TRK-01-CHILLED",
          truckId: "TRK-01",
          zone: "CHILLED",
          capacityPallets: 10,
          reservedPallets: 4,
          status: "HEALTHY",
        },
        {
          id: "TRK-01-FROZEN",
          truckId: "TRK-01",
          zone: "FROZEN",
          capacityPallets: 6,
          reservedPallets: 4,
          status: "HEALTHY",
        },
      ],
    },
    {
      id: "TRK-02",
      originHub: "Dhaka",
      destinationHub: "Khulna",
      departureAt: addMinutesIso(startupTime, 204),
      estimatedArrivalAt: addMinutesIso(startupTime, 354),
      departed: false,
      compartments: [
        {
          id: "TRK-02-CHILLED",
          truckId: "TRK-02",
          zone: "CHILLED",
          capacityPallets: 8,
          reservedPallets: 5,
          status: "HEALTHY",
        },
        {
          id: "TRK-02-FROZEN",
          truckId: "TRK-02",
          zone: "FROZEN",
          capacityPallets: 6,
          reservedPallets: 2,
          status: "HEALTHY",
        },
      ],
    },
    {
      id: "TRK-03",
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      departureAt: addMinutesIso(startupTime, -56),
      estimatedArrivalAt: addMinutesIso(startupTime, 30),
      departed: true,
      compartments: [
        {
          id: "TRK-03-CHILLED",
          truckId: "TRK-03",
          zone: "CHILLED",
          capacityPallets: 8,
          reservedPallets: 8,
          status: "HEALTHY",
        },
        {
          id: "TRK-03-FROZEN",
          truckId: "TRK-03",
          zone: "FROZEN",
          capacityPallets: 4,
          reservedPallets: 4,
          status: "HEALTHY",
        },
      ],
    },
    {
      id: "TRK-04",
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      departureAt: addMinutesIso(startupTime, -31),
      estimatedArrivalAt: addMinutesIso(startupTime, 19),
      departed: true,
      compartments: [
        {
          id: "TRK-04-CHILLED",
          truckId: "TRK-04",
          zone: "CHILLED",
          capacityPallets: 8,
          reservedPallets: 4,
          status: "HEALTHY",
        },
        {
          id: "TRK-04-FROZEN",
          truckId: "TRK-04",
          zone: "FROZEN",
          capacityPallets: 6,
          reservedPallets: 5,
          status: "HEALTHY",
        },
      ],
    },
    {
      id: "TRK-05",
      originHub: "Dhaka",
      destinationHub: "Sylhet",
      departureAt: addMinutesIso(startupTime, 144),
      estimatedArrivalAt: addMinutesIso(startupTime, 284),
      departed: false,
      compartments: [
        {
          id: "TRK-05-CHILLED",
          truckId: "TRK-05",
          zone: "CHILLED",
          capacityPallets: 10,
          reservedPallets: 2,
          status: "HEALTHY",
        },
        {
          id: "TRK-05-FROZEN",
          truckId: "TRK-05",
          zone: "FROZEN",
          capacityPallets: 6,
          reservedPallets: 6,
          status: "HEALTHY",
        },
      ],
    },
    {
      id: "TRK-06",
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      departureAt: addMinutesIso(startupTime, 294),
      estimatedArrivalAt: addMinutesIso(startupTime, 414),
      departed: false,
      compartments: [
        {
          id: "TRK-06-CHILLED",
          truckId: "TRK-06",
          zone: "CHILLED",
          capacityPallets: 8,
          reservedPallets: 3,
          status: "HEALTHY",
        },
        {
          id: "TRK-06-FROZEN",
          truckId: "TRK-06",
          zone: "FROZEN",
          capacityPallets: 6,
          reservedPallets: 1,
          status: "HEALTHY",
        },
      ],
    },
  ];

  const shipments: Shipment[] = [
    {
      id: "SHP-1001",
      partnerId: "PARTNER-PHARMA-01",
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      zone: "CHILLED",
      pallets: 8,
      spoilageDeadline: addMinutesIso(startupTime, 38),
      status: "BOOKED",
      allocations: [{ truckId: "TRK-03", compartmentId: "TRK-03-CHILLED", pallets: 8 }],
      createdAt: addMinutesIso(startupTime, -75),
    },
    {
      id: "SHP-1002",
      partnerId: "PARTNER-SEAFOOD-02",
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      zone: "FROZEN",
      pallets: 5,
      spoilageDeadline: addMinutesIso(startupTime, 21),
      status: "BOOKED",
      allocations: [{ truckId: "TRK-04", compartmentId: "TRK-04-FROZEN", pallets: 5 }],
      createdAt: addMinutesIso(startupTime, -60),
    },
    {
      id: "SHP-1003",
      partnerId: "PARTNER-AGRO-03",
      originHub: "Dhaka",
      destinationHub: "Khulna",
      zone: "CHILLED",
      pallets: 5,
      spoilageDeadline: addMinutesIso(startupTime, 420),
      status: "BOOKED",
      allocations: [{ truckId: "TRK-02", compartmentId: "TRK-02-CHILLED", pallets: 5 }],
      createdAt: addMinutesIso(startupTime, -45),
    },
    {
      id: "SHP-1004",
      partnerId: "PARTNER-PHARMA-01",
      originHub: "Dhaka",
      destinationHub: "Sylhet",
      zone: "FROZEN",
      pallets: 6,
      spoilageDeadline: addMinutesIso(startupTime, 360),
      status: "BOOKED",
      allocations: [{ truckId: "TRK-05", compartmentId: "TRK-05-FROZEN", pallets: 6 }],
      createdAt: addMinutesIso(startupTime, -30),
    },
  ];

  const auditEvents: AuditEvent[] = [
    {
      id: "AUD-1001",
      action: "SEED_INITIALIZED",
      actor: "system",
      summary: "Loaded 6 cold-chain trucks (48/86 pallets reserved, 38 healthy free slots).",
      createdAt: startupTime.toISOString(),
    },
  ];

  const services: ServiceHealth[] = [
    { id: "api", name: "API Server (NestJS)", status: "HEALTHY", latencyMs: 12, detail: "Port 5050 · REST + tRPC" },
    { id: "worker", name: "Planner Worker (BullMQ)", status: "HEALTHY", latencyMs: 18, detail: "Outbox relay & rescue planner active" },
    { id: "postgres", name: "PostgreSQL 16", status: "HEALTHY", latencyMs: 4, detail: "Source of truth · row locks enabled" },
    { id: "redis", name: "Redis 7", status: "HEALTHY", latencyMs: 2, detail: "Rate limiter, sold-out cache & queues" },
  ];

  const queues: QueueMetrics[] = [
    { name: "alert-processing", waiting: 0, active: 0, completed: 14, failed: 0 },
    { name: "rescue-planning", waiting: 0, active: 0, completed: 9, failed: 0 },
    { name: "outbox-relay", waiting: 0, active: 1, completed: 23, failed: 0 },
    { name: "dead-letter", waiting: 1, active: 0, completed: 0, failed: 1 },
  ];

  const failedJobs: FailedJob[] = [
    {
      id: "JOB-DLQ-401",
      queue: "dead-letter",
      error: "Simulated advisor timeout after 3 retries (fell back to local ranker)",
      attempts: 3,
      failedAt: addMinutesIso(startupTime, -12),
    },
  ];

  return {
    startupTime: startupTime.toISOString(),
    trucks,
    shipments,
    auditEvents,
    services,
    queues,
    failedJobs,
  };
}
