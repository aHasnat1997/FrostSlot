/**
 * Complete OpenAPI 3.0.3 specification for the FrostSlot Cold-Chain API.
 * Served interactively at `/api-docs` (Swagger UI) and as raw JSON at
 * `/api-docs-json` and `/api-docs/openapi.json`.
 */

export const OPENAPI_SPEC = {
  openapi: "3.0.3",
  info: {
    title: "FrostSlot Cold-Chain API",
    version: "1.0.0",
    description: [
      "Real-time B2B cold-chain pallet slot booking and emergency cooling-failure re-allocation API.",
      "",
      "### Core Guarantees",
      "- **PostgreSQL is the source of truth.** Redis never grants capacity.",
      "- **Zero overselling & zero partial shipments.** Candidate compartments are locked with `ORDER BY tc.id FOR UPDATE OF tc` and guarded by `CHECK (reserved BETWEEN 0 AND capacity)`.",
      "- **Exactly-once idempotency.** Duplicate bookings (`Idempotency-Key` + `X-Partner-Id`, `externalRef`) and duplicate IoT alerts (`eventId`) have effect only once.",
      "- **Human-approved deterministic rescue.** Cooling failures affect a single compartment (`truck + zone`). Pure deterministic planning generates up to 3 ranked plans; approvals require human confirmation (plus `confirmPartial: true` on partial plans).",
      "- **Single winning dispatcher decision.** Competing approvals/overrides serialize on the incident row lock; exactly one wins and every loser receives a clean `409 Conflict` with contiguous `audit_seq`.",
      "- **No authentication & no paid AI keys.** Intentionally open prototype; `/api/test/*` routes return `404` when `DEMO_MODE !== 'true'`.",
      "",
      "### Per-Partner Rate Limiting (`FR-TRF-01`)",
      "- Fixed 1-second Redis window rate limiting per partner (`rl:{partner}:{epochSec}`), failing open when Redis is unreachable so PostgreSQL remains authoritative.",
      "- Requests exceeding a partner's `rate_limit_per_sec` return `429 RATE_LIMITED` with `Retry-After`.",
      "",
      "### Real-Time Push (Socket.IO)",
      "- Connect to `/socket.io` (with optional `auth: { clientId }`).",
      "- Server events: `console:snapshot` (initial + coalesced post-commit fleet snapshot), `console:invalidate` (lightweight refresh signal), and `booking:async_result` (delivered strictly to room `client:<clientId>`).",
      "",
      "### Demo Seed Quick Reference",
      "- **Hub codes:** `DHK` (Dhaka), `CTG` (Chattogram), `KHL` (Khulna), `SYL` (Sylhet)",
      "- **Partners:** `PARTNER-A`, `PARTNER-B`, `PARTNER-C`, `PARTNER-D`, `PARTNER-E`",
      "- **Fleet:** `TRK-01`..`TRK-06` (`48 / 86` reserved, `38` healthy free slots at start)",
      "- **Interesting rescue scenarios:** `TRK-03` `CHILLED` → 2 full plans (`FASTEST`, `BALANCED`); `TRK-04` `FROZEN` → 1 partial plan (`3 pallets stranded`); `TRK-05` `FROZEN` → `NO_CAPACITY`",
      "- **Raw OpenAPI JSON:** [`/api-docs-json`](/api-docs-json)",
    ].join("\n"),
    contact: {
      name: "FrostSlot Operations Platform",
    },
  },
  servers: [
    {
      url: "/",
      description: "Current host (works on any port, Docker Compose LB, or reverse proxy)",
    },
    {
      url: "http://localhost:5050",
      description: "Local API / Nginx Load Balancer",
    },
  ],
  tags: [
    {
      name: "Health & Console",
      description: "Service liveness, fleet availability, Operations Console snapshots, and failed-job retries.",
    },
    {
      name: "Bookings",
      description: "Atomic synchronous pallet bookings and BullMQ async peak-surge booking ingestion.",
    },
    {
      name: "Alerts & Incidents",
      description: "Transactional IoT alert ingestion, incident detail views, and manual replanning.",
    },
    {
      name: "Dispatcher Decisions",
      description: "Optimistically versioned rescue approvals, pre-pickup overrides, and dock pickup confirmation.",
    },
    {
      name: "Demo & Test Seams",
      description: "Reset, clock control, and concurrency probe endpoints (active only when `DEMO_MODE=true`).",
    },
  ],
  components: {
    parameters: {
      IdempotencyKeyHeader: {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        description: "Client-generated unique key scoped per partner. Replays return the original response with `X-Idempotent-Replay: true`.",
        schema: { type: "string", minLength: 1, example: "bkg-demo-001" },
      },
      PartnerIdHeader: {
        name: "X-Partner-Id",
        in: "header",
        required: true,
        description: "Partner code (`PARTNER-A`..`PARTNER-E`) or numeric partner ID.",
        schema: { type: "string", minLength: 1, example: "PARTNER-A" },
      },
      ClientIdHeader: {
        name: "X-Client-Id",
        in: "header",
        required: false,
        description: "Optional browser/client identifier for Socket.IO async booking result rooms.",
        schema: { type: "string", minLength: 1, example: "browser-demo-client" },
      },
      IncidentIdParam: {
        name: "id",
        in: "path",
        required: true,
        description: "Positive base-10 integer incident identifier (`bigint`).",
        schema: { type: "string", pattern: "^\\d+$", example: "1" },
      },
      JobFailureIdParam: {
        name: "id",
        in: "path",
        required: true,
        description: "Positive base-10 integer `job_failure` identifier.",
        schema: { type: "string", pattern: "^\\d+$", example: "1" },
      },
    },
    headers: {
      XIdempotentReplay: {
        description: "Set to `true` when returning a stored response for a previously processed `(partner, Idempotency-Key)`.",
        schema: { type: "string", enum: ["true"] },
      },
      RetryAfter: {
        description: "Seconds to wait before retrying when rate-limited (`429`).",
        schema: { type: "integer", example: 10 },
      },
    },
    schemas: {
      Zone: {
        type: "string",
        enum: ["CHILLED", "FROZEN"],
      },
      HealthResponse: {
        type: "object",
        required: ["status", "db", "timestamp"],
        properties: {
          status: { type: "string", example: "ok" },
          db: { type: "string", example: "ok" },
          timestamp: { type: "string", format: "date-time", example: "2026-12-19T11:00:00.000Z" },
        },
      },
      BookingRequest: {
        type: "object",
        required: ["originHub", "destinationHub", "zone", "pallets", "deliverBy", "externalRef"],
        properties: {
          originHub: { type: "string", example: "DHK", description: "Origin hub code (e.g. `DHK`)." },
          destinationHub: { type: "string", example: "CTG", description: "Destination hub code (`CTG`, `KHL`, `SYL`)." },
          zone: { $ref: "#/components/schemas/Zone" },
          pallets: { type: "integer", minimum: 1, example: 2 },
          deliverBy: {
            type: "string",
            format: "date-time",
            example: "2026-12-20T23:00:00.000Z",
            description: "ISO-8601 deadline. Only compartments with `eta <= deliverBy` are eligible.",
          },
          externalRef: {
            type: "string",
            minLength: 1,
            example: "EXT-DEMO-001",
            description: "Partner-unique external shipment reference (`UNIQUE (partner_id, external_ref)`).",
          },
        },
      },
      BookingAllocation: {
        type: "object",
        required: ["compartmentId", "truckCode", "pallets"],
        properties: {
          compartmentId: { type: "string", example: "11" },
          truckCode: { type: "string", example: "TRK-06" },
          pallets: { type: "integer", example: 2 },
        },
      },
      BookingResponse: {
        type: "object",
        required: ["id", "code", "pallets", "zone", "status", "allocations"],
        properties: {
          id: { type: "string", example: "1" },
          code: { type: "string", example: "SHP-2000" },
          pallets: { type: "integer", example: 2 },
          zone: { $ref: "#/components/schemas/Zone" },
          status: { type: "string", example: "BOOKED" },
          allocations: {
            type: "array",
            items: { $ref: "#/components/schemas/BookingAllocation" },
          },
        },
      },
      AsyncBookingAcceptedResponse: {
        type: "object",
        required: ["accepted", "status", "queue", "jobId"],
        properties: {
          accepted: { type: "boolean", example: true },
          status: { type: "string", enum: ["QUEUED"], example: "QUEUED" },
          queue: { type: "string", example: "booking-processing" },
          jobId: { type: "string", example: "bkg-PARTNER-A-bkg-demo-001" },
        },
      },
      AlertRequest: {
        type: "object",
        required: ["eventId", "truckId", "type", "occurredAt"],
        properties: {
          eventId: { type: "string", example: "evt-trk03-chilled-001", description: "Unique IoT event ID for deduplication." },
          truckId: { type: "string", example: "TRK-03", description: "Truck code (e.g. `TRK-03`) or numeric ID." },
          type: { type: "string", enum: ["COOLING_FAILURE", "DELAY"], example: "COOLING_FAILURE" },
          zone: {
            $ref: "#/components/schemas/Zone",
            description: "Required when `type` is `COOLING_FAILURE`. Only this compartment fails; the other zone stays usable.",
          },
          holdMinutes: {
            type: "integer",
            minimum: 1,
            example: 38,
            description: "Required when `type` is `COOLING_FAILURE`. Spoilage deadline is `occurredAt + holdMinutes`.",
          },
          delayMinutes: {
            type: "integer",
            minimum: 1,
            example: 45,
            description: "Required when `type` is `DELAY`.",
          },
          occurredAt: { type: "string", format: "date-time", example: "2026-12-19T11:00:00.000Z" },
        },
      },
      AlertIngestResponse: {
        type: "object",
        required: ["accepted", "eventId", "duplicate"],
        properties: {
          accepted: { type: "boolean", example: true },
          eventId: { type: "string", example: "evt-trk03-chilled-001" },
          duplicate: { type: "boolean", example: false },
        },
      },
      RescuePlanMove: {
        type: "object",
        properties: {
          planId: { type: "string", example: "1" },
          fromAllocationId: { type: "string", example: "4" },
          toCompartmentId: { type: "string", example: "1" },
          toTruckCode: { type: "string", example: "TRK-01" },
          pallets: { type: "integer", example: 6 },
        },
      },
      RescuePlan: {
        type: "object",
        properties: {
          id: { type: "string", example: "1" },
          generation: { type: "integer", example: 1 },
          rank: { type: "integer", example: 1 },
          strategy: { type: "string", enum: ["FASTEST", "BALANCED", "FEWEST_TRUCKS", "PARTIAL"], example: "FASTEST" },
          advisor: { type: "string", enum: ["RULES", "LLM"], example: "RULES" },
          advisorModel: { type: "string", nullable: true, example: "gemini/gemini-3.8-flash" },
          palletsTotal: { type: "integer", example: 8 },
          palletsPlaced: { type: "integer", example: 8 },
          palletsStranded: { type: "integer", example: 0 },
          fullRescue: { type: "boolean", example: true },
          doneBy: { type: "string", format: "date-time", example: "2026-12-19T11:20:00.000Z" },
          spareSlots: { type: "integer", example: 2 },
          score: { type: "number", example: 787.5 },
          explanation: { type: "string" },
          status: { type: "string", enum: ["PROPOSED", "APPROVED", "SUPERSEDED", "STALE"], example: "PROPOSED" },
          createdAt: { type: "string", format: "date-time" },
          moves: { type: "array", items: { $ref: "#/components/schemas/RescuePlanMove" } },
        },
      },
      AuditEvent: {
        type: "object",
        properties: {
          id: { type: "string", example: "12" },
          seq: { type: "integer", example: 3 },
          actor: { type: "string", example: "dispatcher-1" },
          action: {
            type: "string",
            example: "RESCUE_APPROVED",
            description: "e.g. `BOOKING_CREATED`, `INCIDENT_OPENED`, `PLANS_GENERATED`, `NO_CAPACITY`, `RESCUE_APPROVED`, `RESCUE_OVERRIDDEN`, `RESCUE_CONFLICT`, `RESCUE_STALE`, `PICKUP_COMPLETED`, `OVERRIDE_BLOCKED`.",
          },
          outcome: { type: "string", example: "APPROVED" },
          requestId: { type: "string", nullable: true },
          details: { type: "object", additionalProperties: true },
          occurredAt: { type: "string", format: "date-time" },
        },
      },
      IncidentDetail: {
        type: "object",
        properties: {
          id: { type: "string", example: "1" },
          tripCompartmentId: { type: "string", example: "5" },
          kind: { type: "string", enum: ["COOLING_FAILURE", "DELAY"], example: "COOLING_FAILURE" },
          status: {
            type: "string",
            enum: ["OPEN", "PLANNING", "AWAITING_APPROVAL", "NO_CAPACITY", "APPROVED", "COMPLETED"],
            example: "AWAITING_APPROVAL",
          },
          version: { type: "integer", example: 1 },
          auditSeq: { type: "integer", example: 2 },
          spoilageDeadline: { type: "string", format: "date-time" },
          openedAt: { type: "string", format: "date-time" },
          resolvedAt: { type: "string", format: "date-time", nullable: true },
          zone: { $ref: "#/components/schemas/Zone" },
          compartmentHealth: { type: "string", enum: ["HEALTHY", "FAILED"], example: "FAILED" },
          truckCode: { type: "string", example: "TRK-03" },
          plans: { type: "array", items: { $ref: "#/components/schemas/RescuePlan" } },
          auditEvents: { type: "array", items: { $ref: "#/components/schemas/AuditEvent" } },
        },
      },
      ApprovePlanRequest: {
        type: "object",
        required: ["planId", "expectedVersion"],
        properties: {
          planId: { type: "string", example: "1" },
          expectedVersion: { type: "integer", minimum: 0, example: 1 },
          actor: { type: "string", default: "dispatcher", example: "dispatcher-1" },
          confirmPartial: {
            type: "boolean",
            example: false,
            description: "Required (`true`) when approving a partial plan where `palletsStranded > 0`.",
          },
          requestId: { type: "string", example: "req-approve-001" },
        },
      },
      OverridePlanRequest: {
        type: "object",
        required: ["planId", "expectedVersion"],
        properties: {
          planId: { type: "string", example: "2" },
          expectedVersion: { type: "integer", minimum: 0, example: 2 },
          actor: { type: "string", default: "dispatcher", example: "dispatcher-lead" },
          confirmPartial: { type: "boolean", example: false },
          requestId: { type: "string", example: "req-override-001" },
        },
      },
      PickupRequest: {
        type: "object",
        required: ["expectedVersion"],
        properties: {
          expectedVersion: { type: "integer", minimum: 0, example: 2 },
          actor: { type: "string", default: "dock-lead", example: "dock-lead" },
          requestId: { type: "string", example: "req-pickup-001" },
        },
      },
      DecisionSuccessResponse: {
        type: "object",
        properties: {
          incidentId: { type: "string", example: "1" },
          planId: { type: "string", example: "1" },
          oldPlanId: { type: "string", example: "1", description: "Present on override responses." },
          status: { type: "string", example: "APPROVED" },
          version: { type: "integer", example: 2 },
          auditSeq: { type: "integer", example: 3 },
          fullRescue: { type: "boolean", example: true },
          palletsPlaced: { type: "integer", example: 8 },
          palletsStranded: { type: "integer", example: 0 },
        },
      },
      CompartmentSummary: {
        type: "object",
        properties: {
          id: { type: "string", example: "TRK-03-CHILLED" },
          truckId: { type: "string", example: "TRK-03" },
          zone: { $ref: "#/components/schemas/Zone" },
          capacityPallets: { type: "integer", example: 8 },
          reservedPallets: { type: "integer", example: 8 },
          status: { type: "string", enum: ["HEALTHY", "FAILED"], example: "HEALTHY" },
        },
      },
      TruckSummary: {
        type: "object",
        properties: {
          id: { type: "string", example: "TRK-03" },
          originHub: { type: "string", example: "Dhaka" },
          originHubCode: { type: "string", example: "DHK" },
          destinationHub: { type: "string", example: "Chattogram" },
          destinationHubCode: { type: "string", example: "CTG" },
          departureAt: { type: "string", format: "date-time" },
          estimatedArrivalAt: { type: "string", format: "date-time" },
          departed: { type: "boolean", example: true },
          compartments: {
            type: "array",
            items: { $ref: "#/components/schemas/CompartmentSummary" },
          },
        },
      },
      ServiceStatus: {
        type: "object",
        properties: {
          id: { type: "string", example: "worker" },
          name: { type: "string", example: "Planner Worker" },
          status: { type: "string", enum: ["HEALTHY", "DEGRADED", "DOWN"], example: "HEALTHY" },
          latencyMs: { type: "integer", example: 2 },
          detail: { type: "string", example: "Active (0 outbox event(s) pending)" },
        },
      },
      QueueMetrics: {
        type: "object",
        properties: {
          name: {
            type: "string",
            enum: ["alert-processing", "rescue-planning", "booking-processing", "outbox-relay", "dead-letter"],
          },
          waiting: { type: "integer", example: 0 },
          active: { type: "integer", example: 0 },
          completed: { type: "integer", example: 12 },
          failed: { type: "integer", example: 0 },
        },
      },
      FailedJob: {
        type: "object",
        properties: {
          id: { type: "string", example: "1" },
          queue: { type: "string", example: "rescue-planning" },
          error: { type: "string", example: "Transient planner error" },
          attempts: { type: "integer", example: 3 },
          failedAt: { type: "string", format: "date-time" },
        },
      },
      ConsoleSnapshot: {
        type: "object",
        properties: {
          serverTime: { type: "string", format: "date-time" },
          trucks: { type: "array", items: { $ref: "#/components/schemas/TruckSummary" } },
          shipments: { type: "array", items: { type: "object", additionalProperties: true } },
          incidents: { type: "array", items: { type: "object", additionalProperties: true } },
          auditEvents: { type: "array", items: { type: "object", additionalProperties: true } },
          services: { type: "array", items: { $ref: "#/components/schemas/ServiceStatus" } },
          queues: { type: "array", items: { $ref: "#/components/schemas/QueueMetrics" } },
          failedJobs: { type: "array", items: { $ref: "#/components/schemas/FailedJob" } },
        },
      },
      ReplanResponse: {
        type: "object",
        properties: {
          accepted: { type: "boolean", example: true },
          incidentId: { type: "string", example: "1" },
        },
      },
      RetryJobResponse: {
        type: "object",
        properties: {
          retried: { type: "boolean", example: true },
          id: { type: "string", example: "1" },
        },
      },
      ClockRequest: {
        type: "object",
        properties: {
          set: { type: "string", format: "date-time", example: "2026-12-19T12:00:00.000Z" },
          advanceMinutes: { type: "number", example: 15 },
          reset: { type: "boolean", example: false },
        },
      },
      ClockResponse: {
        type: "object",
        properties: {
          now: { type: "string", format: "date-time", example: "2026-12-19T12:00:00.000Z" },
        },
      },
      ResetDemoResponse: {
        type: "object",
        properties: {
          ok: { type: "boolean", example: true },
          now: { type: "string", format: "date-time" },
        },
      },
      InFlightMetricsResponse: {
        type: "object",
        properties: {
          currentInFlight: { type: "integer", example: 0 },
          maxInFlight: { type: "integer", example: 100 },
          bookingTxCount: { type: "integer", example: 10 },
        },
      },
      ErrorResponse: {
        type: "object",
        properties: {
          code: { type: "string", example: "INVALID_ID" },
          message: { type: "string", example: "Invalid incidentId: expected a positive integer identifier" },
        },
      },
      InsufficientCapacityError: {
        type: "object",
        properties: {
          code: { type: "string", example: "INSUFFICIENT_CAPACITY" },
          message: { type: "string", example: "Requested 50 pallets but only 4 compatible slots are free" },
          requested: { type: "integer", example: 50 },
          available: { type: "integer", example: 4 },
        },
      },
      VersionConflictError: {
        type: "object",
        properties: {
          code: { type: "string", enum: ["VERSION_CONFLICT", "PLAN_STALE", "ALREADY_PICKED_UP"], example: "VERSION_CONFLICT" },
          message: { type: "string", example: "Incident 1 is at version 2 (APPROVED)" },
          actualVersion: { type: "integer", example: 2 },
          actualStatus: { type: "string", example: "APPROVED" },
        },
      },
      RateLimitedError: {
        type: "object",
        properties: {
          code: { type: "string", example: "RATE_LIMITED" },
          message: { type: "string", example: "Rate limit exceeded for partner PARTNER-A" },
          retryAfter: { type: "integer", example: 1 },
          limit: { type: "integer", example: 10 },
          remaining: { type: "integer", example: 0 },
        },
      },
    },
  },
  paths: {
    "/": {
      get: {
        tags: ["Health & Console"],
        summary: "API root greeting",
        operationId: "getRoot",
        responses: {
          "200": {
            description: "Plain text liveness greeting.",
            content: {
              "text/plain": { schema: { type: "string", example: "Hello World!" } },
            },
          },
        },
      },
    },
    "/api/health": {
      get: {
        tags: ["Health & Console"],
        summary: "Health check (API + PostgreSQL)",
        description: "Verifies PostgreSQL connectivity.",
        operationId: "getHealth",
        responses: {
          "200": {
            description: "API and PostgreSQL are healthy.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/HealthResponse" } },
            },
          },
          "503": {
            description: "Database temporarily unavailable (`57P01` / connection error).",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } },
            },
          },
        },
      },
    },
    "/api/trucks": {
      get: {
        tags: ["Health & Console"],
        summary: "List fleet trucks and compartment capacities",
        description: "Returns every seeded truck along with its `CHILLED` and `FROZEN` compartments, capacity, reserved count, health, departure, and ETA.",
        operationId: "listTrucks",
        parameters: [{ $ref: "#/components/parameters/ClientIdHeader" }],
        responses: {
          "200": {
            description: "Fleet truck list.",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/TruckSummary" } },
              },
            },
          },
          "429": {
            description: "Token bucket exhausted.",
            headers: { "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/RateLimitedError" } } },
          },
        },
      },
    },
    "/api/console/snapshot": {
      get: {
        tags: ["Health & Console"],
        summary: "Get full Operations Console snapshot",
        description: "Returns live trucks, shipments, incidents (with ranked rescue plans), audit events, service statuses (including Redis worker heartbeat), BullMQ queue counts, and unretried failed jobs.",
        operationId: "getConsoleSnapshot",
        parameters: [{ $ref: "#/components/parameters/ClientIdHeader" }],
        responses: {
          "200": {
            description: "Current console snapshot.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ConsoleSnapshot" } },
            },
          },
          "429": {
            description: "Token bucket exhausted.",
            headers: { "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/RateLimitedError" } } },
          },
        },
      },
    },
    "/api/console/invariants": {
      get: {
        tags: ["Health & Console"],
        summary: "Compute live database integrity invariant summary",
        description: "Checks oversold/mismatched compartments, duplicate `(partner_id, external_ref)` bookings, and contiguous `audit_seq` sequences per incident directly in PostgreSQL.",
        operationId: "getConsoleInvariants",
        responses: {
          "200": {
            description: "Live invariant check counts.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    oversold: { type: "integer", example: 0 },
                    duplicateBookings: { type: "integer", example: 0 },
                    auditGaps: { type: "integer", example: 0 },
                    checkedAt: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/api/console/audit/replays": {
      post: {
        tags: ["Health & Console"],
        summary: "Record aggregated idempotent replay batch audit event",
        description: "Persists one aggregated `IDEMPOTENT_REPLAY_BATCH` row in `audit_event` (`incident_id: null`, `seq: null`) for a retry storm.",
        operationId: "recordReplayBatchAudit",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["idempotencyKey", "replayCount"],
                properties: {
                  idempotencyKey: { type: "string", example: "bk-retry-123456" },
                  replayCount: { type: "integer", minimum: 0, example: 9 },
                  totalRequests: { type: "integer", minimum: 1, example: 10 },
                  shipmentCode: { type: "string", example: "SHP-2001" },
                  actor: { type: "string", example: "demo-tools" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Aggregated replay audit row recorded.",
            content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
          },
          "400": {
            description: "Invalid idempotencyKey or replayCount.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/system/jobs/{id}/retry": {
      post: {
        tags: ["Health & Console"],
        summary: "Retry a failed BullMQ job",
        description: "Re-enqueues a recorded `job_failure` row back onto its original BullMQ queue (`alert-processing` or `rescue-planning`) and sets `retried_at`.",
        operationId: "retryFailedJob",
        parameters: [
          { $ref: "#/components/parameters/JobFailureIdParam" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        responses: {
          "200": {
            description: "Job re-enqueued successfully.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/RetryJobResponse" } },
            },
          },
          "400": {
            description: "Malformed `id` (`INVALID_ID`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Job failure row not found (`JOB_FAILURE_NOT_FOUND`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/bookings": {
      post: {
        tags: ["Bookings"],
        summary: "Create an atomic pallet booking (synchronous)",
        description: [
          "Executes the complete booking pipeline inside a bounded concurrency semaphore and a single PostgreSQL transaction:",
          "1. Validates headers & body (`400`).",
          "2. Enforces per-partner rate limit (`429`, fail-open when Redis is down).",
          "3. Checks stored idempotency row (`201` replay with `X-Idempotent-Replay: true`, or `422 KEY_REUSED` if payload hash differs) **before** the sold-out cache.",
          "4. Fast-rejects sold-out lanes via Redis cache (`409`, never grants capacity).",
          "5. Locks eligible compartments with `ORDER BY tc.id FOR UPDATE OF tc`, checks capacity, reserves atomically, writes `shipment`, `allocation`, and `BOOKING_CREATED` audit event.",
        ].join("\n"),
        operationId: "createBooking",
        parameters: [
          { $ref: "#/components/parameters/IdempotencyKeyHeader" },
          { $ref: "#/components/parameters/PartnerIdHeader" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/BookingRequest" },
              examples: {
                singlePallet: {
                  summary: "1 chilled pallet (DHK → CTG)",
                  value: {
                    originHub: "DHK",
                    destinationHub: "CTG",
                    zone: "CHILLED",
                    pallets: 1,
                    deliverBy: "2026-12-20T23:00:00.000Z",
                    externalRef: "EXT-DEMO-001",
                  },
                },
                oversizedReject: {
                  summary: "50 pallets (triggers atomic 409 rejection)",
                  value: {
                    originHub: "DHK",
                    destinationHub: "CTG",
                    zone: "CHILLED",
                    pallets: 50,
                    deliverBy: "2026-12-20T23:00:00.000Z",
                    externalRef: "EXT-OVER-050",
                  },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Booking committed (or idempotent replay when `X-Idempotent-Replay: true`).",
            headers: {
              "X-Idempotent-Replay": { $ref: "#/components/headers/XIdempotentReplay" },
            },
            content: { "application/json": { schema: { $ref: "#/components/schemas/BookingResponse" } } },
          },
          "400": {
            description: "Missing header, invalid pallets/payload, unknown partner, or unknown lane.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "Insufficient capacity (`INSUFFICIENT_CAPACITY`) or duplicate `externalRef` (`DUPLICATE_EXTERNAL_REF`). Nothing was reserved.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/InsufficientCapacityError" } } },
          },
          "422": {
            description: "Idempotency key reused with a different request payload (`KEY_REUSED`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "429": {
            description: "Per-partner rate limit exceeded (`FR-TRF-01`).",
            headers: { "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/RateLimitedError" } } },
          },
          "503": {
            description: "Database temporarily unavailable (`DB_UNAVAILABLE`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/bookings/async": {
      post: {
        tags: ["Bookings"],
        summary: "Enqueue a peak-surge booking (async BullMQ)",
        description: "Accepts valid booking requests immediately (`202 Accepted`) onto the `booking-processing` BullMQ queue (`jobId: bkg-<partner>-<idempotencyKey>`). Workers execute the same atomic PostgreSQL transaction and push `booking:async_result` to Socket.IO room `client:<X-Client-Id>`.",
        operationId: "enqueueBookingAsync",
        parameters: [
          { $ref: "#/components/parameters/IdempotencyKeyHeader" },
          { $ref: "#/components/parameters/PartnerIdHeader" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/BookingRequest" },
              example: {
                originHub: "DHK",
                destinationHub: "CTG",
                zone: "CHILLED",
                pallets: 1,
                deliverBy: "2026-12-20T23:00:00.000Z",
                externalRef: "EXT-ASYNC-001",
              },
            },
          },
        },
        responses: {
          "202": {
            description: "Accepted onto `booking-processing` queue.",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/AsyncBookingAcceptedResponse" } },
            },
          },
          "400": {
            description: "Missing header, invalid payload, unknown partner, or unknown lane.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "Lane+zone is cached as sold out (`INSUFFICIENT_CAPACITY`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/InsufficientCapacityError" } } },
          },
          "429": {
            description: "Per-partner rate limit exceeded (`FR-TRF-01`).",
            headers: { "Retry-After": { $ref: "#/components/headers/RetryAfter" } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/RateLimitedError" } } },
          },
          "503": {
            description: "Database temporarily unavailable (`DB_UNAVAILABLE`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/alerts": {
      post: {
        tags: ["Alerts & Incidents"],
        summary: "Ingest an IoT cooling-failure or delay alert",
        description: "Persists the alert and transactional `outbox` row inside one PostgreSQL transaction before returning `202`. Duplicate `eventId` values are ignored safely (`duplicate: true`). Worker processes the alert, opens at most one open incident per `(truck, zone)`, and generates ranked rescue plans.",
        operationId: "ingestAlert",
        parameters: [{ $ref: "#/components/parameters/ClientIdHeader" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/AlertRequest" },
              examples: {
                coolingFailureTrk03: {
                  summary: "Break TRK-03 CHILLED (2 full plans)",
                  value: {
                    eventId: "evt-trk03-chilled-001",
                    truckId: "TRK-03",
                    zone: "CHILLED",
                    type: "COOLING_FAILURE",
                    holdMinutes: 38,
                    occurredAt: "2026-12-19T11:00:00.000Z",
                  },
                },
                delayAlert: {
                  summary: "Delay alert on TRK-02",
                  value: {
                    eventId: "evt-trk02-delay-001",
                    truckId: "TRK-02",
                    type: "DELAY",
                    delayMinutes: 45,
                    occurredAt: "2026-12-19T11:00:00.000Z",
                  },
                },
              },
            },
          },
        },
        responses: {
          "202": {
            description: "Alert durably persisted in PostgreSQL (`alert` + `outbox`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/AlertIngestResponse" } } },
          },
          "400": {
            description: "Validation error (`INVALID_ALERT_PAYLOAD`, `MISSING_ZONE`, `MISSING_HOLD_MINUTES`, `MISSING_DELAY_MINUTES`, `INVALID_OCCURRED_AT`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Unknown truck ID/code.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/incidents/{id}": {
      get: {
        tags: ["Alerts & Incidents"],
        summary: "Get incident details, rescue plans, and audit trail",
        description: "Returns the incident record, compartment health, generated rescue plans (newest generation first) with move breakdowns, and append-only audit events ordered by contiguous `seq`.",
        operationId: "getIncident",
        parameters: [
          { $ref: "#/components/parameters/IncidentIdParam" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        responses: {
          "200": {
            description: "Incident detail payload.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/IncidentDetail" } } },
          },
          "400": {
            description: "Malformed incident ID (`INVALID_ID`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Incident not found (`INCIDENT_NOT_FOUND`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/incidents/{id}/replan": {
      post: {
        tags: ["Alerts & Incidents"],
        summary: "Queue a fresh rescue replan",
        description: "Inserts a `rescue-planning` transactional outbox event so workers recompute rescue plans against the latest PostgreSQL fleet capacity.",
        operationId: "requestReplan",
        parameters: [
          { $ref: "#/components/parameters/IncidentIdParam" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        responses: {
          "202": {
            description: "Replan outbox event queued.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ReplanResponse" } } },
          },
          "400": {
            description: "Malformed incident ID (`INVALID_ID`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Incident not found (`INCIDENT_NOT_FOUND`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/incidents/{id}/approve": {
      post: {
        tags: ["Dispatcher Decisions"],
        summary: "Approve a proposed rescue plan",
        description: [
          "Executes atomically under `BoundedSemaphore` with strict lock order (`incident FOR UPDATE`, then compartments in ascending `id`):",
          "- Rejects stale `expectedVersion` or non-`AWAITING_APPROVAL` status with `409 VERSION_CONFLICT` and appends `RESCUE_CONFLICT`.",
          "- Revalidates target capacity, health, ETA, and deadline; if invalid, marks the plan `STALE`, logs `RESCUE_STALE`, queues replan, and returns `409 PLAN_STALE`.",
          "- Partial plans require `confirmPartial: true` (`400 PARTIAL_CONFIRMATION_REQUIRED` otherwise).",
        ].join("\n"),
        operationId: "approvePlan",
        parameters: [
          { $ref: "#/components/parameters/IncidentIdParam" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ApprovePlanRequest" },
              examples: {
                fullApprove: {
                  summary: "Approve full rescue plan",
                  value: {
                    planId: "1",
                    expectedVersion: 1,
                    actor: "dispatcher-1",
                    requestId: "req-approve-001",
                  },
                },
                partialApprove: {
                  summary: "Approve partial rescue plan (confirmed)",
                  value: {
                    planId: "3",
                    expectedVersion: 1,
                    actor: "dispatcher-1",
                    confirmPartial: true,
                    requestId: "req-approve-partial-001",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Plan approved and cargo moved atomically.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/DecisionSuccessResponse" } } },
          },
          "400": {
            description: "Invalid payload, malformed ID, or `PARTIAL_CONFIRMATION_REQUIRED`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Incident or plan not found.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "Optimistic lock conflict (`VERSION_CONFLICT`) or target capacity changed (`PLAN_STALE`).",
            content: { "application/json": { schema: { $ref: "#/components/schemas/VersionConflictError" } } },
          },
        },
      },
    },
    "/api/incidents/{id}/override": {
      post: {
        tags: ["Dispatcher Decisions"],
        summary: "Override an approved rescue plan before pickup",
        description: "Atomically releases the old approved plan's allocations, applies net compartment reservation deltas in ascending `id` order, approves the new plan, supersedes the old plan, and logs `RESCUE_OVERRIDDEN`. Blocked after pickup with `409 ALREADY_PICKED_UP` (`OVERRIDE_BLOCKED`).",
        operationId: "overridePlan",
        parameters: [
          { $ref: "#/components/parameters/IncidentIdParam" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OverridePlanRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Approved plan overridden atomically.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/DecisionSuccessResponse" } } },
          },
          "400": {
            description: "Invalid payload, malformed ID, or `PARTIAL_CONFIRMATION_REQUIRED`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Incident or plan not found.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "`ALREADY_PICKED_UP`, `VERSION_CONFLICT`, or `PLAN_STALE`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/VersionConflictError" } } },
          },
        },
      },
    },
    "/api/incidents/{id}/pickup": {
      post: {
        tags: ["Dispatcher Decisions"],
        summary: "Confirm cargo pickup (complete incident)",
        description: "Transitions an `APPROVED` incident to `COMPLETED`, moves `RESCUE_APPROVED` shipments to `RESCUED`, increments `version` and `audit_seq`, and records `PICKUP_COMPLETED`.",
        operationId: "completePickup",
        parameters: [
          { $ref: "#/components/parameters/IncidentIdParam" },
          { $ref: "#/components/parameters/ClientIdHeader" },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PickupRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Pickup confirmed and incident completed.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    incidentId: { type: "string", example: "1" },
                    status: { type: "string", example: "COMPLETED" },
                    version: { type: "integer", example: 3 },
                    auditSeq: { type: "integer", example: 4 },
                  },
                },
              },
            },
          },
          "400": {
            description: "Invalid payload or malformed ID.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Incident not found.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "`ALREADY_PICKED_UP` or `VERSION_CONFLICT`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/VersionConflictError" } } },
          },
        },
      },
    },
    "/api/test/reset": {
      post: {
        tags: ["Demo & Test Seams"],
        summary: "Reset demo database, Redis, and BullMQ queues",
        description: "Truncates all tables, re-seeds `docs/frostslot-seed.sql`, clears BullMQ queues, flushes Redis while preserving `frostslot:worker:heartbeat`, and broadcasts `demo:reset` over Socket.IO. Active only when `DEMO_MODE=true`.",
        operationId: "resetDemo",
        responses: {
          "200": {
            description: "Demo state reset.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ResetDemoResponse" } } },
          },
          "404": {
            description: "Disabled outside `DEMO_MODE=true`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/test/clock": {
      post: {
        tags: ["Demo & Test Seams"],
        summary: "Control injectable server clock",
        description: "Sets, advances, or resets `ClockService` deterministically. Active only when `DEMO_MODE=true`.",
        operationId: "setClock",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ClockRequest" },
              examples: {
                advance: { summary: "Advance clock by 15 min", value: { advanceMinutes: 15 } },
                setExact: { summary: "Set exact ISO time", value: { set: "2026-12-19T12:00:00.000Z" } },
                reset: { summary: "Reset to wall clock", value: { reset: true } },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Updated server clock timestamp.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ClockResponse" } } },
          },
          "404": {
            description: "Disabled outside `DEMO_MODE=true`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/test/metrics": {
      get: {
        tags: ["Demo & Test Seams"],
        summary: "Read in-flight concurrency metrics",
        description: "Returns current/max observed in-flight requests and booking transaction count. Active only when `DEMO_MODE=true`.",
        operationId: "getTestMetrics",
        responses: {
          "200": {
            description: "In-flight concurrency snapshot.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/InFlightMetricsResponse" } } },
          },
          "404": {
            description: "Disabled outside `DEMO_MODE=true`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/test/metrics/reset": {
      post: {
        tags: ["Demo & Test Seams"],
        summary: "Reset in-flight concurrency metrics",
        operationId: "resetTestMetrics",
        responses: {
          "200": {
            description: "Metrics cleared.",
            content: {
              "application/json": {
                schema: { type: "object", properties: { ok: { type: "boolean", example: true } } },
              },
            },
          },
          "404": {
            description: "Disabled outside `DEMO_MODE=true`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/api/test/slow-probe": {
      get: {
        tags: ["Demo & Test Seams"],
        summary: "Delayed probe for concurrency burst verification",
        description: "Waits `delayMs` (`10..2000`, default `150`) before returning `{ ok: true, delayMs }`. Active only when `DEMO_MODE=true`.",
        operationId: "slowProbe",
        parameters: [
          {
            name: "delayMs",
            in: "query",
            required: false,
            schema: { type: "integer", minimum: 10, maximum: 2000, default: 150 },
          },
        ],
        responses: {
          "200": {
            description: "Delayed probe completed.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean", example: true },
                    delayMs: { type: "integer", example: 150 },
                  },
                },
              },
            },
          },
          "404": {
            description: "Disabled outside `DEMO_MODE=true`.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
  },
} as const;
