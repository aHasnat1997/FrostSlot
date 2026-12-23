# FrostSlot

Real-time B2B Cold-Chain Cargo Capacity & Emergency Re-allocation Platform.

## 1. Quick Start

```sh
docker compose up --build
```

Measured clean startup time (`./scripts/verify-clean-start.sh`): **92s** from `docker compose down -v` to all core services healthy (`db`, `pgbouncer`, `redis`, `migrate`, `server-1..3`, `worker-1..2`, `lb`, `web`), plus optional local `ollama` model pull in the background.

| Service | URL / Access |
|---|---|
| **Operations Console** | http://localhost:5173 (Nginx serving React/Vite, proxying `/api/`, `/trpc/`, `/socket.io/`) |
| **API Load Balancer** | http://localhost:5050/api/health (Nginx `ip_hash` fronting `server-1..3`) |
| **Swagger API Docs** | http://localhost:5050/api-docs (OpenAPI JSON: http://localhost:5050/api-docs-json) |
| **PostgreSQL 16 + PgBouncer** | Internal only (not published to host; auto-migrated + seeded; transaction pooling) |
| **Redis 7** | Internal only (not published to host; rate limit, sold-out cache, Pub/Sub, BullMQ) |
| **BullMQ Workers** | `worker-1`, `worker-2` (transactional outbox, alerts, rescue planning, `booking-processing`) |

- **No authentication & no paid API keys required.** With no key, AI ranking runs locally via Ollama (`qwen2.5:1.5b`, first start downloads ~1 GB once). Optionally set `GEMINI_API_KEY` in `.env` (free key from Google AI Studio) to use Gemini instead. If neither is available, workers fall back cleanly to deterministic `RULES` ranking.
- **Note on `DEMO_MODE`:** `docker-compose.yml` sets `DEMO_MODE=true` so the evaluator's **Reset** button works immediately. Outside demo evaluation, set `DEMO_MODE=false` (the default in `@FrostSlot/env/server`), which returns `404` for all `/api/test/*` routes.

---

## 2. 30-Second Walkthrough

![FrostSlot 30-second operations walkthrough](docs/screenshots/walkthrough.gif)

---

## 3. AI Agent(s) Used

- **AI Coding Agent:** Antigravity (Gemini)
- **Code Review & Prompts:** Claude (code review and prompts)
- **Google Stitch UI Design (reference only):** https://stitch.google.com/projects/6667725096034171165
- **Raw Agent Log:** `git-log.md`

---

## 4. How Each Business Problem Is Solved

| Problem | Mechanism | Enforcing Test File(s) | Backing DB Constraint(s) |
|---|---|---|---|
| **P1** Flash-surge overselling & split-shipment partial bookings | Single Prisma transaction using optimistic CAS (`updateMany` with `version`, `health = 'HEALTHY'`, `reserved <= capacity - n`) updated in ascending `BigInt(id)` order with bounded jittered retry and `BoundedSemaphore(20)`; full rollback on shortage; optional async surge queue (`POST /api/bookings/async` → BullMQ `booking-processing`) | `apps/server/src/__tests__/integration/bookings.integration.test.ts`, `apps/server/src/__tests__/concurrency/concurrency.test.ts` (`TC-CON-01`, `TC-CON-02`, `TC-CON-07`, `TC-CON-08`), `apps/web/e2e/frostslot.spec.ts` (`E2E-01`..`E2E-03`) | `trip_compartment`: `CHECK (reserved BETWEEN 0 AND capacity)`; `allocation`: composite FKs `(shipment_id, zone, lane_id)` & `(trip_compartment_id, zone, lane_id)` and `CHECK ((status = 'ACTIVE') = (closed_at IS NULL))` |
| **P2** Duplicate webhooks, retry storms & IoT alert bursts | Success-only `idempotency_key` PK claim (`422 KEY_REUSED` on hash mismatch, `X-Idempotent-Replay: true` on replay, deleted on failure/shortage); per-partner Redis fixed-window rate limit (`429 RATE_LIMITED` + `Retry-After`, fail-open); sold-out cache (never grants capacity); transactional `alert` + `outbox` relay (`PUBLISHING` CAS claim) with BullMQ retries & DLQ | `apps/server/src/__tests__/integration/idempotency.integration.test.ts`, `apps/server/src/__tests__/integration/alerts.integration.test.ts`, `apps/server/src/__tests__/integration/traffic.integration.test.ts`, `apps/server/src/__tests__/concurrency/concurrency.test.ts` (`TC-CON-03`, `TC-CON-04`, `TC-CON-12`) | `idempotency_key`: `PRIMARY KEY (partner_id, key)`; `shipment`: `UNIQUE (partner_id, external_ref)`; `alert`: `UNIQUE (event_id)`; `incident`: partial unique index `uq_incident_open` on `(trip_compartment_id) WHERE status <> 'COMPLETED'` |
| **P3** Mid-route cooling failure triage & AI safety boundary | Compartment-scoped failure (`truck + zone`, sibling zone remains usable); pure deterministic planner (`FASTEST`, `BALANCED`, `FEWEST_TRUCKS`, `PARTIAL` only when full rescue is impossible); async AI re-rank (`RULES`-ranked plans published immediately, then background AI re-rank via Gemini or local Ollama updates rank and explanations within seconds via CAS and Socket.IO `plans:reranked`), restricted to `{ rankedPlanIds, explanations? }` with strict Zod 1-to-1 permutation check and `RULES` fallback; mandatory human approval (`confirmPartial` required for partial) and compare-and-swap DB revalidation | `packages/domain/src/__tests__/`, `apps/server/src/__tests__/unit/langchain-advisor.test.ts`, `apps/server/src/__tests__/unit/advisor-factory.test.ts`, `apps/server/src/__tests__/integration/rescue-planning.integration.test.ts`, `apps/web/e2e/frostslot.spec.ts` (`E2E-04`, `E2E-08`, `E2E-09`, `E2E-10`) | `incident`: `uq_incident_open`; `rescue_plan`: `CHECK (rank BETWEEN 1 AND 3)`, `CHECK (pallets_placed BETWEEN 0 AND pallets_total)`, `UNIQUE (incident_id, generation, rank)`, generated columns `pallets_stranded` & `full_rescue`; `allocation`: composite FKs |
| **P4** Competing dispatcher approvals & overrides at the same second | Atomic CAS on `incident` (`WHERE id = $1 AND version = expectedVersion AND status = ...`), incrementing `version` and `audit_seq` inside the same transaction; ascending `BigInt(id)` compartment updates; losers write conflict audit rows (`RESCUE_CONFLICT`, `RESCUE_STALE`, `OVERRIDE_BLOCKED`) in a second short transaction taking the next `audit_seq` and return clean `409`; overrides blocked once cargo pickup completes | `apps/server/src/__tests__/integration/dispatcher.integration.test.ts`, `apps/server/src/__tests__/concurrency/concurrency.test.ts` (`TC-CON-05`, `TC-CON-06`, `TC-CON-11`, `TC-CON-13`), `apps/web/e2e/frostslot.spec.ts` (`E2E-05`, `E2E-06`, `E2E-11`) | `rescue_plan`: partial unique index `uq_plan_approved` on `(incident_id) WHERE status = 'APPROVED'`; `audit_event`: append-only trigger `trg_audit_immutable` raising on `UPDATE`/`DELETE` |

---

## 5. 2-Minute Evaluator Walkthrough

1. Open http://localhost:5173 — seeded fleet loads immediately (`48 / 86` reserved, `38` healthy free slots, `6` trucks, **Integrity** tile showing `Oversold 0 · Duplicate bookings 0 · Audit gaps 0` from `/api/console/invariants`).
2. Click **New booking** (partner `PARTNER-A` is pre-filled and valid). Choose **Deliver by** (date + time), book `1` Chilled pallet Dhaka → Chattogram, and watch live capacity update via Socket.IO push. Try `50` pallets to verify atomic rejection with live allocation preview.
3. Click **Flash surge** — fires `200` concurrent booking requests across `PARTNER-A..E` and displays the structured result card (`Requests`, `201 Booked`, `409 Rejected`, `5xx Errors`, `Oversold`, `p95 ms`, and final `TRK-06 chilled` / `Fleet` totals).
4. Click **Retry storm** — fires `10` identical requests with the same `Idempotency-Key`, showing `10 identical requests → 1 shipment (SHP-xxxx), 9 replays, 0 double-booked` and persisting one aggregated audit row (`Idempotent replays ×9 for key bk-retry-…`).
5. Click **Break TRK-03 Chilled** — fails only that compartment (`TRK-03 FROZEN` stays usable); rescue plans appear (`Fastest` before `Balanced`) with the AI advisor chip and unified spoilage countdown (`Spoils at HH:MM · N min left`). Click **Competing Approval** to fire two simultaneous dispatcher decisions (1 winner, 1 clean `409 VERSION_CONFLICT`, contiguous audit sequence).
6. Click **Confirm Pickup** (`APPROVED → COMPLETED`, `TRK-03 CHILLED` becomes `Evacuated · 0/8` with empty hatched slots). Then click **Break TRK-04 Frozen** — the panel switches automatically to the new open incident showing the single partial plan (`3 pallets stranded`) with explicit confirmation dialog.
7. Click **No Capacity** to test `TRK-05 FROZEN`, or **Outage** / **Restore API** to test Socket.IO disconnection and recovery. Click **Reset** inside **Demo tools** to restore the initial 6-truck fleet.
8. Open **Shipments** (`/shipments`) for lifecycle history and **Deliver by** timestamps, and **System** (`/system`) for live service statuses (matching the header heartbeat), all BullMQ queues, and dead-letter job retry.

---

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>(React + Vite Console)"] --> WEB["Nginx web :5173<br/>(SPA + proxy)"]
  WEB --> LB["Nginx lb :5050<br/>(ip_hash)"]
  LB --> API["API ×3<br/>(server-1..3, NestJS + Socket.IO)"]

  API --> PB["PgBouncer<br/>(transaction pool)"]
  W["Workers ×2<br/>(worker-1..2, BullMQ + OutboxRelay)"] --> PB
  PB --> PG[("PostgreSQL 16<br/>(Source of Truth)")]

  API <--> R[("Redis 7<br/>(rate limit, sold-out cache,<br/>Pub/Sub, BullMQ queues)")]
  W <--> R

  W --> AI["Ollama (local qwen2.5:1.5b)<br/>or Gemini (optional free key)<br/>-> RULES fallback"]
```

---

## Engineering Decisions & Trade-Offs

- **Why PostgreSQL row locks / OCC over Redis locks:** Capacity, allocations, shipment state, and idempotency keys must commit or roll back atomically. A Redis lock can expire during a GC pause or fail over after a write, creating split-brain overselling. Using PostgreSQL `CHECK (reserved BETWEEN 0 AND capacity)` plus optimistic CAS (`updateMany` with `version` and `reserved <= capacity - n`) in ascending `BigInt(id)` order means Redis can be wiped or stopped at any time without breaking a single guarantee.
- **Why the transactional outbox:** Publishing directly to BullMQ inside a request handler risks two failure modes: committing the alert without publishing (lost rescue) or publishing without committing (phantom incident). Writing `alert` and `outbox` in one PostgreSQL transaction and letting `OutboxRelay` claim batches with `PUBLISHING` CAS guarantees at-least-once delivery even if Redis or the worker crashes between commit and publish.
- **Why the LLM can only reorder plans:** A language model cannot guarantee capacity bounds, zone compatibility, ETA deadlines, or atomic conservation of pallets. The deterministic planner generates only valid plans, the LangChain advisor (Gemini or local Ollama) returns only `{ rankedPlanIds, explanations? }`, a strict Zod schema rejects extra fields and demands a 1-to-1 permutation, a human dispatcher approves, and PostgreSQL revalidates with conditional updates (compare-and-swap) in one transaction before moving a single pallet.
- **What was added beyond a 5–6 hour MVP, and what I would cut:**
  - *Added beyond MVP:* 3 API replicas behind Nginx + PgBouncer, `POST /api/bookings/async` + BullMQ `booking-processing`, Socket.IO `@socket.io/redis-adapter`, Swagger `/api-docs`, Ollama/Gemini LangChain integration, and an `M1..M13` mutation harness.
  - *What I would cut for a tight 5–6 hour MVP:* multi-replica Compose/PgBouncer, the async booking queue, the System Health page, Swagger UI, and live LLM containerization — keeping one NestJS API, one worker, PostgreSQL, Redis, the pure domain planner with `RULES` fallback, and the core booking/rescue/conflict tests.
- **Known limitations:**
  - **Single-host benchmarks only:** Measured in `packages/qa/reports/load-bench.json` (2026-12-21, single host with separate API/worker Bun processes + Docker Postgres 16 + Redis 7):
    - Per-partner rate limiting (`2,000` reqs, concurrency `100`): `1,260.1 rps`, `p50 50.47 ms`, `p95 300.3 ms`, `p99 576.92 ms` (`10×201`, `40×409`, `1,950×429`).
    - Async booking queue enqueue (`500` reqs, concurrency `100`): `3,266.7 rps`, `p95 50.86 ms` (`294×202`, `206×409`), worker drain `1,166.97 ms`. Note: that benchmark run recorded `persistedShipments: 0` because the benchmark script pinned the API clock to `2026-12-19` while the standalone worker process used wall clock (`2026-12-21`). See [docs/SCALING-1M.md](docs/SCALING-1M.md) for the horizontal blueprint.
    - Sold-out cache shedding (`1,000` reqs, concurrency `100`): `2,441.4 rps`, `p95 47.64 ms` (`1,000×409`).
  - **No authentication / RBAC:** Intentionally omitted per assessment brief (`X-Partner-Id` is an identifier, not auth). `DEMO_MODE=true` is enabled in `docker-compose.yml` so evaluators can reset the database; disable it in any non-demo deployment.
  - **Prisma WASM query compiler overhead:** Migrating from raw `pg` to Prisma 7 added measurable per-transaction CPU overhead compared to raw `SELECT ... FOR UPDATE`, though `TC-CON-01 x10` remains well under the `1 s` p95 target (`p95Max 583.05 ms` on this host).
  - **One-second local LLM cold start:** First Docker startup downloads `qwen2.5:1.5b` (~1 GB) in `ollama-pull` in the background; until downloaded (or if CPU inference exceeds `AI_TIMEOUT_MS`), requests fall back cleanly to `RULES`.
  - **Noisy-partner fairness:** Rate limiting is per partner (`50/s` default), so one aggressive partner can still claim contested capacity ahead of quieter partners.

---

## Local dev

You do **not** need local Node/Bun to evaluate via Docker. To run locally with hot reload (web, API server, and planner worker):

```sh
bun install
bun run dev:infra
bun run dev
```

`bun run dev:infra` copies `.env.example` files if missing, starts isolated dev PostgreSQL (`5434`, database `frostslot_dev`) and Redis (`6381`) via `compose.dev.yml`, runs Prisma migrations, and seeds the demo fleet (separate from QA's `compose.test.yml` on `5433` / `frostslot_test` and `6380`, so `bun run qa:integration` can run safely while `bun run dev` is running). `bun run dev` starts `web` (`5173`), `server` (`5050`), and the planner `worker` together. `bun install` works cleanly even before any `.env` exists because `prisma generate` falls back to a placeholder URL when `DATABASE_URL` is unset.

### QA & Test Suites

```sh
bun run check-types      # Type-check all 6 workspace projects
bun run qa:traceability  # Verify SRS Must requirements map to real tests
bun run qa:unit          # Domain + Server + Web unit/property tests
bun run qa:infra:up      # Start test PostgreSQL (5433) + Redis (6380) via compose.test.yml
bun run qa:harness       # Invariant, burst, fault-injection & schema-drift self-tests
bun run qa:integration   # Real PostgreSQL + Redis + BullMQ integration tests
bun run qa:concurrency   # 10x burst tests (including 500 bookings & 100 dispatcher approvals)
bun run qa:e2e           # Real-stack Playwright E2E suite (workers: 1, retries: 0)
bun run qa:mutations     # Automated M1..M13 safety mutation suite
bun run qa:load          # Single-host rate limit, async queue & sold-out cache benchmark
bun run qa:report        # Generate packages/qa/reports/QA-REPORT.md
```
