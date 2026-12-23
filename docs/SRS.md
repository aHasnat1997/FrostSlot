# FrostSlot: Software Requirements Specification

Version 1.0 · December 17, 2026 · IEEE 830 structure

## 1. Introduction

### 1.1 Purpose
Defines what FrostSlot shall do. Audience: the developer, the AI coding agent and the rajtech evaluators. Every test traces to an ID here.

### 1.2 Scope
FrostSlot is a B2B platform that allocates temperature-controlled pallet slots on refrigerated trucks and re-allocates cargo when a truck compartment fails. This release is a prototype of the core logic.

**Out of scope:** Authentication/RBAC (CON-02) and a truck detail page.

### 1.3 Definitions

| Term | Meaning |
|---|---|
| Zone | FROZEN (-20°C) or CHILLED (2-8°C) |
| Compartment | The part of one truck that holds one zone, measured in pallets, with status `HEALTHY` or `FAILED` |
| Lane | Origin hub to destination hub |
| Shipment | One partner's cargo of N pallets, one zone, one lane |
| Allocation | Pallets of a shipment placed in one compartment |
| Spoilage deadline | On an incident (`incident.spoilage_deadline`), `occurred_at + holdMinutes` — latest time affected cargo can remain usable without cooling. On a booking/shipment, the field is labeled **Deliver by** (`shipment.deliver_by`) |
| Incident | An open disruption on one truck compartment (truck + zone) |
| Rescue plan | Proposed moves from a failed compartment to other healthy compartments |
| Spare slots left | Free compatible slots remaining on the receiving trucks after the move |
| Outbox | Database table of events waiting to be published to the queue |

### 1.4 References
- rajtech, "Backend & Full-Stack System Design Challenge" (`docs/brief.pdf`)
- `docs/TEST-PLAN.md`, `docs/E2E-GUIDE.md`

### 1.5 Overview
Section 2 describes the system. Section 3 lists requirements. Section 4 holds models and traceability.

## 2. Overall description

### 2.1 Product perspective

| Interface | Used by | Protocol |
|---|---|---|
| Booking API | Partner ERP systems | REST |
| Alert API | IoT sensors | REST |
| Operations console | Dispatchers | React + REST (`/api/*`) + Socket.IO push (tRPC also available) |

Services: `web`, `api`, `worker`, `db` (PostgreSQL), `redis`.

### 2.2 Product functions
Fleet inventory, atomic booking, idempotency, traffic control, alert ingestion, rescue planning, dispatcher decisions, audit, operations console.

### 2.3 Users
- **Partner system:** automated, high volume, retries aggressively.
- **IoT sensor:** automated, may repeat or burst alerts.
- **Operations manager:** decides under time pressure, may act at the same moment as a colleague.

### 2.4 Constraints
- CON-01: TypeScript for frontend and backend.
- CON-02: No login, signup, JWT or RBAC. `X-Partner-Id` identifies a partner and is not a security control.
- CON-03: `docker compose up --build` shall start everything, including migrations and seed.
- CON-04: The planner shall work without a paid API key.
- CON-05: Public GitHub repository with `README.md` and the original `git-log.md`.
- CON-06: Stack: Bun, Nx, NestJS, tRPC, Prisma, PostgreSQL, Redis, BullMQ, React, Vite, Tailwind, shadcn/ui, Zustand, React Hook Form, Zod, Vitest, Playwright.

Redis, BullMQ and the other products in CON-06 are design choices. The brief does not require them.

### 2.5 Assumptions
The brief does not state these. List them in the README.
- A shipment may be split across trucks on the same lane and zone.
- New bookings are accepted only before a truck departs; departed trucks can still receive rescue cargo.
- Travel time is straight-line distance at a fixed average speed.
- A plan can be overridden only before cargo pickup.
- One region, one pallet size.

#### Test seams
- `SEAM-01`: Domain logic and services accept an injectable `Clock` (`() => Date`) so tests never depend on wall-clock time.
- `SEAM-02`: `POST /api/test/reset` resets PostgreSQL to the demo seed, flushes Redis keys, and drains BullMQ queues.
- `SEAM-03`: `POST /api/test/clock` sets, advances, or resets the server and worker clock.
- `SEAM-04`: `/api/test/*` endpoints are enabled only when `DEMO_MODE=true` and return `404` otherwise.

## 3. Specific requirements

Priority: M = must, S = should, C = could.

### 3.1 External interfaces

| Endpoint | Success | Errors |
|---|---|---|
| `POST /api/bookings` (headers `Idempotency-Key`, `X-Partner-Id`) | 201 shipment with allocations | 400 invalid or missing `Idempotency-Key`, 409 `INSUFFICIENT_CAPACITY` or `DUPLICATE_EXTERNAL_REF`, 422 `KEY_REUSED`, 429 `RATE_LIMITED` |
| `POST /api/alerts` | 202 accepted | 400 invalid, 404 unknown truck |
| `POST /api/incidents/:id/approve` | 200 | 409 `VERSION_CONFLICT`, 409 `PLAN_STALE` |
| `POST /api/incidents/:id/override` | 200 | 409 `VERSION_CONFLICT`, 409 `ALREADY_PICKED_UP` |
| `POST /api/incidents/:id/pickup` | 200 | 409 wrong state |
| `GET /api/trucks`, `GET /api/incidents/:id`, `GET /api/console/snapshot`, `GET /api/console/invariants`, `GET /api/health` | 200 | 404 |
| `POST /api/bookings/async`, `POST /api/console/audit/replays` | 202 / 201 | 400, 429 |

The console uses REST (`/api/*`) with Socket.IO real-time push (`@socket.io/redis-adapter`, zero HTTP polling); tRPC procedures also share the same services. Availability results (`GET /api/trucks`) include an ETA per truck.

Booking body: `{ originHub, destinationHub, zone, pallets, deliverBy, externalRef? }`.
Alert body: `{ eventId, truckId, zone?, type: "COOLING_FAILURE" | "DELAY", delayMinutes?, holdMinutes?, occurredAt }` (`zone` and `holdMinutes` required for `COOLING_FAILURE`).

### 3.2 Functional requirements

| ID | The system shall | Pri |
|---|---|---|
| FR-INV-01 | keep capacity and reserved pallets for each compartment | M |
| FR-INV-02 | never let reserved pallets exceed capacity or fall below zero | M |
| FR-BKG-01 | allocate pallets only to a matching lane and zone on an undeparted truck with a healthy compartment that arrives before the deadline | M |
| FR-BKG-02 | split a shipment across compartments when one is not enough | M |
| FR-BKG-03 | book all pallets of a shipment or none | M |
| FR-BKG-04 | reject a booking with too little capacity and change no data | M |
| FR-IDM-01 | return the original result for a repeated key with the same body | M |
| FR-IDM-02 | reject a repeated key with a different body | M |
| FR-IDM-03 | create one shipment when identical requests arrive at once | M |
| FR-IDM-04 | process an alert `eventId` once | M |
| FR-TRF-01 | limit request rate per partner (`rl:{partner}:{epochSec}`, browser token bucket removed) and return `Retry-After` | S |
| FR-TRF-02 | reject a sold-out lane early using Redis, without ever granting capacity from Redis | S |
| FR-TRF-03 | check for a stored idempotent result before the early rejection | M |
| FR-ALT-01 | store an alert and its outbox event in one transaction before answering 202 | M |
| FR-ALT-02 | publish outbox events to the queue at least once | M |
| FR-ALT-03 | retry a failed job with backoff, then move it to a dead-letter queue | M |
| FR-ALT-04 | keep one open incident per truck and zone | M |
| FR-ALT-05 | block new bookings and rescues on a compartment with a cooling failure; leave the truck's other healthy compartment usable as a rescue target | M |
| FR-PLN-01 | propose only compatible, healthy compartments that can meet the deadline (departed trucks may receive rescue cargo; a failed compartment is excluded while the truck's other compartment stays usable) | M |
| FR-PLN-02 | return up to three ranked plans with an explanation each, showing trucks used, pallet counts, "transfer done by" time (illustrative), spare slots left, full or partial status, and stranded count | M |
| FR-PLN-03 | rank plans locally with no paid key (LangChain Gemini when `GEMINI_API_KEY` is set, otherwise local Ollama `qwen2.5:1.5b`, falling back to deterministic `RULES`) | M |
| FR-PLN-04 | discard advisor output that fails schema or rule validation | M |
| FR-PLN-05 | offer partial plans and report stranded pallets only when full rescue is impossible | M |
| FR-DSP-01 | move cargo only after a dispatcher approves; moving cargo does not change total reserved pallets | M |
| FR-DSP-02 | revalidate capacity, zone and deadline at approval | M |
| FR-DSP-03 | accept exactly one of competing decisions on the same version | M |
| FR-DSP-04 | replace an approved plan atomically before pickup | S |
| FR-DSP-05 | require explicit confirmation for a partial rescue | M |
| FR-SHP-01 | transition shipment states (`BOOKED`, `AT_RISK`, `RESCUE_APPROVED`, `RESCUED`, `STRANDED`) in the same transaction as the decision; never store a rejected booking | M |
| FR-AUD-01 | write an audit event in the same transaction as each decision | M |
| FR-UI-01 | show fleet capacity, incidents, plans and audit history, refreshed within 3 s | M |
| FR-UI-02 | provide Demo tools actions: flash surge, retry storm, break truck, competing approval, reset | M |
| FR-UI-03 | preview in the booking drawer which trucks would receive pallets, their free slots and arrival time, and warn when no truck can meet the deadline | S |
| FR-UI-04 | provide a System page showing services, queues (`alert-processing`, `rescue-planning`, `outbox-relay`, `dead-letter`), and failed jobs with retry (lowest priority) | C |

### 3.3 Performance requirements
These are targets to measure on the development machine, not proven results.

| ID | Target |
|---|---|
| NFR-PERF-01 | 500 concurrent bookings complete with no 5xx response |
| NFR-PERF-02 | Booking p95 under 1 s in that run |
| NFR-PERF-03 | Rescue plans ready within 60 s of an alert, p95 under 5 s |

### 3.4 Design constraints
- PostgreSQL is the only source of truth. Redis data may be lost at any time without breaking a guarantee.
- Multi-row capacity changes run inside Prisma 7 transactions using optimistic CAS (`updateMany` with `version`, `health = 'HEALTHY'`, `reserved <= capacity - n`) in ascending numeric `BigInt(id)` order with bounded jittered retry. Competing dispatcher decisions use atomic CAS on `incident` (`version` + `audit_seq`) before compartment updates. Zero raw SQL runs in `apps/server/src`.
- Database CHECK and unique constraints back the application rules.
- Queue consumers are idempotent.

### 3.5 Quality attributes

| ID | Requirement |
|---|---|
| NFR-REL-01 | With Redis down, booking still works correctly; rate limit and early rejection are skipped |
| NFR-REL-02 | With Redis down, alerts are stored and processed after it returns |
| NFR-REL-03 | A crash mid-booking leaves no partial data |
| NFR-REL-04 | A restarted worker finishes pending jobs without duplicate incidents |
| NFR-REL-05 | A Redis call shall fail fast and never hold a request open |
| NFR-MAINT-01 | Domain rules are plain functions, testable without infrastructure |
| NFR-OPS-01 | Logs are structured and carry a request ID |

### 3.6 Database
Tables: Hub, Truck, Compartment (with `status`: `HEALTHY` | `FAILED`), Shipment, Allocation, IdempotencyKey, Alert, Outbox, Incident, RescuePlan, AuditEvent. Unique: `(partnerId, key)`, `Alert.eventId`, one open incident per truck and zone, one active approved plan per incident.

## 4. Appendices

### A. Incident states

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> AWAITING_APPROVAL: plans ready
  OPEN --> NO_CAPACITY: nothing fits
  NO_CAPACITY --> OPEN: replan
  AWAITING_APPROVAL --> APPROVED: approve
  APPROVED --> APPROVED: override
  APPROVED --> COMPLETED: pickup
```

### B. Booking flow

```mermaid
flowchart LR
  R[Request] --> L[Rate limit] --> I[Stored result?]
  I -->|yes| X[Return it]
  I -->|no| G[Sold out?]
  G -->|yes| C[409]
  G -->|no| T[Locked transaction]
```

### C. Alert flow

```mermaid
flowchart LR
  S[Sensor] --> A[API] --> D[(Alert + Outbox)]
  D --> P[Relay] --> Q[BullMQ] --> W[Planner worker] --> DB[(Incident + Plans)]
  Q --> DLQ[Dead letter]
```

A `COOLING_FAILURE` alert includes `zone`, sets that compartment's status to `FAILED` (blocking new bookings and rescues on it while leaving the truck's other compartment usable), and creates at most one open incident per `(truck, zone)`.

### D. Traceability
See the matrix at the end of `TEST-PLAN.md`.

### E. Why bookings are not queued
A partner needs an immediate all-or-nothing answer, so booking stays synchronous. The queue absorbs alert bursts and planning work.

### F. Shipment states

```mermaid
stateDiagram-v2
  [*] --> BOOKED: booking accepted
  BOOKED --> AT_RISK: compartment failure / delay alert
  AT_RISK --> RESCUE_APPROVED: rescue approved
  AT_RISK --> STRANDED: partial rescue (unmoved pallets) or NO_CAPACITY
  RESCUE_APPROVED --> RESCUED: pickup completed
```

A rejected booking is never stored. State transitions occur in the same transaction as the triggering event or dispatcher decision (FR-SHP-01).

### G. Demo seed and clock
Seed timestamps are computed relative to startup time `T` (offsets in minutes). Default booking deadline in the demo is `23:00`.

| Truck | Departure | Chilled | Frozen | Destination |
|---|---|---|---|---|
| `TRK-01` | departed `T-41` | `4/10` | `4/6` | Chattogram |
| `TRK-02` | departs `T+204` | `5/8` | `2/6` | Khulna |
| `TRK-03` | departed `T-56` | `8/8` | `4/4` | Chattogram |
| `TRK-04` | departed `T-31` | `4/8` | `5/6` | Chattogram |
| `TRK-05` | departs `T+144` | `2/10` | `6/6` | Sylhet |
| `TRK-06` | departs `T+294` | `3/8` | `1/6` | Chattogram |

- Totals: `48 / 86` reserved; healthy free capacity at start: `38` slots.
- `TRK-03` chilled incident `holdMinutes = 38` (`incident.spoilage_deadline = T+38 min`).
- `TRK-04` frozen incident `holdMinutes = 21` (`incident.spoilage_deadline = T+21 min`).
