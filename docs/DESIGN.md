---
name: FrostSlot Operations
colors:
  background: "#EEF2F5"
  surface: "#FFFFFF"
  ink: "#12263A"
  muted: "#52667A"
  line: "#CBD5DF"
  primary: "#0B5CAD"
  frozen: "#4338CA"
  chilled: "#0F766E"
  warning: "#B45309"
  danger: "#B91C1C"
  success: "#15803D"
  dark-background: "#0B1219"
  dark-surface: "#131E29"
  dark-ink: "#E6EDF3"
  dark-muted: "#94A3B8"
  dark-line: "#263545"
  dark-primary: "#3898FF"
  dark-frozen: "#818CF8"
  dark-chilled: "#2DD4BF"
  dark-warning: "#FBBF24"
  dark-danger: "#F87171"
  dark-success: "#4ADE80"
typography:
  heading: { fontFamily: "IBM Plex Sans Condensed", fontSize: 20px, fontWeight: 600 }
  body: { fontFamily: "IBM Plex Sans", fontSize: 14px, fontWeight: 400 }
  number: { fontFamily: "IBM Plex Sans", fontWeight: 600, fontVariantNumeric: tabular-nums }
rounded:
  sm: 4px
  md: 8px
spacing:
  unit: 4px
  gap: 16px
---

# FrostSlot design system

## Overview
A dispatch console for people deciding under time pressure. Calm, dense and exact. Supports both **Light** (`#EEF2F5` ground, `#FFFFFF` surface, `#12263A` ink) and **Dark** (`#0B1219` ground, `#131E29` surface, `#E6EDF3` ink) themes, desktop first (1440px), usable at 768px and 375px.

> **Stitch reference note:** The Stitch screens are visual reference only; mockup numbers, timestamps, and counts shown in them are illustrative examples. All live KPI and tile totals are computed from database/API data.

## Themes (Light & Dark)
- **Light theme:** Default high-daylight palette using `#EEF2F5` background, `#FFFFFF` cards, `#12263A` primary text, `#0B5CAD` primary actions, `#0F766E` chilled, and `#4338CA` frozen.
- **Dark theme:** Low-glare shift palette using `#0B1219` background, `#131E29` cards, `#E6EDF3` primary text, `#3898FF` primary actions (paired with `#0B1219` button text for >6:1 contrast), `#2DD4BF` chilled, and `#818CF8` frozen.
- **Parity:** Both themes preserve identical layout, semantic borders, 4.5:1+ text contrast, and compartment-level `HEALTHY` / `FAILED` indicators.

## The one signature element: the pallet strip
Each compartment is a row of squares, one per pallet slot. Filled squares are reserved, outlined squares are free. Overselling would be visible at a glance. Frozen squares are indigo with a snowflake icon; chilled are teal with a thermometer icon. A failed compartment's squares are hatched red, while the truck's other healthy compartment stays usable.

## Rules
- Color never carries meaning alone; pair it with a word or icon.
- Red is only for failures and destructive results; the spoilage countdown turns red under 10 minutes.
- Sentence case. No decorative gradients or charts.
- Visible keyboard focus and 4.5:1 text contrast.
- Use `aria-live="polite"` (`role="status"`) on booking results, decision results, and the spoilage countdown.
- Render loading skeletons while async fleet or incident data is fetching.
- Compute all KPI and tile totals dynamically from live data; never hardcode totals.

## Screens in scope
- **Console (`/`)**: Bento grid workspace (KPIs, Demo tools, Fleet 2×3 grid, Incidents & Rescue Plans, Audit timeline).
- **New booking drawer**: Slide-over drawer with live allocation preview and result states (`booked`, `rejected`, `rate-limited`, `idempotent-replay`, `key-reused`).
- **Shipments (`/shipments`)**: Filterable shipment lifecycle table (`BOOKED`, `AT_RISK`, `RESCUE_APPROVED`, `RESCUED`, `STRANDED`) and vertical status timeline.
- **System (`/system`)**: Optional, lowest priority — service health, BullMQ queues, and failed jobs with retry.
- **Out of scope**: Truck detail page (and authentication/RBAC).

## Layout of the console (`/`)

```text
+-----------------------------------------------------------------------------+
| FrostSlot | Console  Shipments  System | status | Live | Theme | [+ Book]   |
+-----------------------------------------+-----------------------------------+
| Utilization  | Free capacity | Integrity| Demo tools                        |
| 48 / 86      | 38 slots      | 0/0/0    | [Flash surge] [Retry storm]       |
| Chilled/Froz | healthy free  | verified | [Break TRK-03/04] [Race] [Reset]  |
+-----------------------------------------+-----------------------------------+
| Fleet (2x3 bento sub-grid)              | Incidents (2 rows, sticky actions)|
| TRK-01  Departed (Rescue only) HEALTHY  | TRK-03 · CHILLED rescue plans     |
|  Chilled ■■■■□□□□□□  4/10   Frozen 4/6  | [Ranked by: Gemini/Ollama/Rules]  |
| TRK-02..TRK-06 ...                      | (•) Fastest   [6->TRK-01][2->TRK-04]|
| (Evacuated · 0/8 when rescued empty)    | ( ) Balanced  [5->TRK-01][3->TRK-04]|
+-----------------------------------------+ [Approve] (sticky directly below) |
| Audit timeline                          | [decision-result aria-live]       |
| Time | Actor | Action | Outcome         |                                   |
+-----------------------------------------+-----------------------------------+
```

Booking opens in a right-side drawer (`New booking`) with **Deliver by** (`datetime-local`), Escape/backdrop close, Tab focus trap, and trigger focus return. On narrow mobile viewports (`390px`), the header compacts to 2 rows (brand + theme + New booking on row 1; nav + single unified status pill on row 2; secondary Socket.IO pill hidden below `sm`).

## User flows

**Book:** New booking, fill lane, zone, pallets, **Deliver by**, submit, see the allocation by truck (or exact result/replay/rejection state).
**Rescue:** Alert arrives, compartment incident appears, compare plans, approve (with confirmation dialog for partial rescues), see cargo move and the audit entry.
**Demo:** Reset demo, run a Demo tools scenario, read expected against actual.
**Maintain:** Open `/system`, find a failed job, read its error, retry it.

## Components and states

| Component | Shows | States |
|---|---|---|
| Truck row / card | code, lane, departure, compartment strips | healthy (single card-level badge), departed (rescue only), compartment failed, evacuated (`Evacuated · 0/N` with empty dashed hatched slots) |
| Booking drawer | lane, zone, pallets, **Deliver by** (`datetime-local`), preview | idle, sending, booked (`on TRK-06` / `split TRK-01 ×6, TRK-04 ×2`), rejected, rate-limited, idempotent-replay, key-reused; Escape/backdrop/focus-trap a11y |
| Plan card | moves, transfer done by, spare slots, AI advisor chip, explanation | ready, selected, partial-confirmation, stale, conflict, no-capacity, approved; sticky action bar directly beneath plans |
| Shipments table | shipment ID, partner, zone, pallets, allocation, **Deliver by** (date + time) | `BOOKED`, `AT_RISK`, `RESCUE_APPROVED`, `RESCUED`, `STRANDED` |
| Demo tools | expected, wrapped actual proof text, status badge (`Ready`/`Pass`/`Action needed`/`Error`/`Outage`) | idle, running, done, error banner, server-unreachable |
| Audit entry | time, actor, action, outcome | booking, incident opened, plans generated, approval, override, conflict, stale, override-blocked, aggregated replay batch (`Idempotent replays ×N`) |
| Integrity KPI tile | live PostgreSQL checks from `GET /api/console/invariants` | `Oversold 0 · Duplicate bookings 0 · Audit gaps 0` |

## Messages

| Case | Text |
|---|---|
| No capacity (booking) | "Not booked. 10 pallets requested, 9 free. Nothing was reserved." |
| Rate limited | "Too many requests. Try again in 5 seconds." |
| Idempotent replay | "Idempotent replay: returned existing shipment without double-booking." |
| Key reused | "Idempotency key already used with a different request body (422)." |
| Conflict | "Another manager already decided this incident. Review the current plan." |
| Stale plan | "Capacity changed. New plans are ready." |
| Partial confirmation | "This plan leaves 3 pallets stranded. Confirm to continue." |
| No capacity (incident) | "NO_CAPACITY: no healthy compartment can meet the spoilage deadline." |
| No incidents | "No disruptions. Use Break truck to test a rescue." |
| Server unreachable | "Cannot reach the server. Showing last loaded data." |

## Demo tools

| Scenario | Expected |
|---|---|
| Flash surge | `200` concurrent requests across `PARTNER-A..E`; result card shows `201`, `409`, `0` `5xx`, `0` oversold, `p95 ms`, and final lane/fleet reserved totals |
| Retry storm | `10` identical requests → `1` shipment (`SHP-xxxx`), `9` replays, `0` double-booked + 1 aggregated audit row |
| Break truck | Incident and plans within 60 s (`Spoils at HH:MM · N min left`); explicit error banner if planning times out or fails |
| Race (Competing approval) | 1 approved, 1 conflict (requires open incident with 2+ plans; warns with `Action needed` otherwise) |
| Reset | Restores initial seed and clears demo state (single button inside Demo tools, not duplicated in header) |

"Race" sends two decisions at once. Compute results from server responses; never hard-code them.

## Test hooks (must match E2E-GUIDE.md)
- `data-testid="rescue-plan"` on each plan card, with a radio input.
- A button named "Approve".
- `data-testid="decision-result"` (with `aria-live="polite"`) containing "Approved" or "Conflict".
- `data-testid="audit-approval"` on each approval entry.
- `data-testid="audit-conflict"` on each conflict audit entry (`RESCUE_CONFLICT`, `RESCUE_STALE`, `OVERRIDE_BLOCKED`).
- `data-testid="pallet-strip"` with `data-reserved` and `data-capacity`.

## Idempotency storage policy

Only **successful (`201 Created`)** booking responses are persisted on `idempotency_key`. When a booking attempt fails due to `409 INSUFFICIENT_CAPACITY`, `409 DUPLICATE_EXTERNAL_REF`, or a transient database/infrastructure error, the pending claim is deleted on rollback so the row is not cached as a permanent rejection.

- **Why:** Cold-chain capacity changes constantly (new trucks depart later, rescue overrides release slots, or competing bursts cancel out). Storing a `409` would lock a legitimate partner out from retrying the same order with the same `Idempotency-Key` once capacity frees up.
- **Safety preserved:** Once a booking succeeds, `(partner_id, key)` stores the `request_hash` and `201` response body for `24 h`:
  - Replaying the same key + canonical payload (hashed with resolved numeric `partner.id`) returns the original `201` with `X-Idempotent-Replay: true`, even if the lane later sells out.
  - Reusing the same key with a different payload returns `422 KEY_REUSED`.
  - Submitting a different key with the same `(partner_id, external_ref)` returns `409 DUPLICATE_EXTERNAL_REF`.

## Prisma concurrency & CAS patterns (zero raw SQL in `apps/server/src`)

All runtime data access in `apps/server/src` runs through `PrismaClient` (`@prisma/adapter-pg`). Because Prisma has no `SELECT ... FOR UPDATE` or `SKIP LOCKED`, FrostSlot preserves all five guarantees with these patterns:

1. **P1 — No overselling & all-or-nothing splits (OCC + ascending lock order):** Bookings run inside `prisma.$transaction(..., { isolationLevel: "ReadCommitted" })`. After computing allocations with the pure `allocatePallets()`, `tx.trip_compartment.updateMany({ where: { id, version: readVersion, health: "HEALTHY", reserved: { lte: capacity - n } }, data: { reserved: { increment: n }, version: { increment: 1 } } })` executes strictly in **ascending numeric `BigInt(id)` order** so row locks never deadlock. Any `count !== 1` throws `StaleCapacityError`, rolling back the entire transaction and retrying with short jitter (`Math.max(3, BOOKING_CONCURRENCY_LIMIT)` attempts). PostgreSQL `CHECK (reserved BETWEEN 0 AND capacity)` stays enforced as the final guard (`23514` -> `409`).
2. **P2 — Idempotency without `ON CONFLICT`:** A short standalone transaction deletes any expired `(partner_id, key)` row and runs `idempotency_key.create(...)`. On `P2002`, the existing row is read: mismatched `request_hash` -> `422 KEY_REUSED`; stored response -> `201` replay; pending claim -> brief jittered poll up to `2.5 s` (so concurrent identical bursts replay `201`), returning `409 IN_PROGRESS` if still active. On booking failure or shortage, the pending claim is deleted. Duplicate `external_ref` and alert `event_id` catch `P2002` cleanly.
3. **P4 — Competing dispatcher decisions as CAS:** `tx.incident.updateMany({ where: { id, version: expectedVersion, status: ... }, data: { status: ..., version: { increment: 1 }, audit_seq: { increment: 1 } } })` elects at most one winner atomically. Losers (`count === 0`) write `RESCUE_CONFLICT` / `OVERRIDE_BLOCKED` in a separate transaction and return `409`. Target capacity revalidation uses the ascending versioned `updateMany` pattern from P1.
4. **Outbox relay without `SKIP LOCKED`:** `OutboxRelay` claims batches with `outbox.updateMany({ where: { id: { in: ids }, status: "PENDING" }, data: { status: "PUBLISHING", claimed_by, claimed_at } })`. Rows published to BullMQ advance to `PUBLISHED`; Redis failures revert them to `PENDING`; claims stuck in `PUBLISHING` for `> 30 s` are reclaimed automatically.
5. **Gapless audit sequence:** Every incident `audit_event.seq` comes directly from the winning `incident.update`/`updateMany` `audit_seq: { increment: 1 }` value, never from `count()`.

## AI boundary

1. **Deterministic planner** (`packages/domain/src/planner.ts`) generates valid plans respecting capacity, zone, lane, compartment health, ETA, and spoilage deadline.
2. **LLM via LangChain** (`apps/server/src/rescue/ai/`) — Google Gemini when `GEMINI_API_KEY` is set, otherwise local Ollama (`qwen2.5:1.5b`) — can only reorder the validated `planKey`s and write one-sentence explanations.
3. **Strict Zod + permutation guard** (`applyAdvisorSafely` in `@FrostSlot/domain`) rejects any extra fields, invented moves, unknown/duplicate/missing IDs, timeouts, or errors (including `429` quota limits) and falls back to `RULES`.
4. **Human dispatcher approval** is mandatory (with explicit confirmation before approving any partial rescue).
5. **PostgreSQL revalidation** checks capacity, health, and deadlines again by revalidating with conditional updates (compare-and-swap) in one transaction when the decision executes.

Because the output schema contains only `rankedPlanIds` and optional `explanations` and moves are always copied verbatim from the deterministic planner, the model can never invent trucks, alter pallet counts, or create moves.

```text
Deterministic planner -> LLM (Gemini / Ollama, reorder + explain) -> Zod + permutation guard -> Human approve -> Postgres revalidates with conditional updates (compare-and-swap) in one transaction
```

## For maintainers
- Put color and type values in Tailwind theme tokens, not in components.
- One component per row in the table above, built on shadcn/ui.
- Server data comes from REST (`/api/*`) + Socket.IO real-time push (`@socket.io/redis-adapter`, zero HTTP polling); Zustand holds UI state and live snapshot hydration.
- System Health (`/system`) reads the exact same `frostslot:worker:heartbeat` service entry as the top header pill so status indicators never disagree.
- Add a new scenario as one entry in a single scenario list.
