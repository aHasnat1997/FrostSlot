# FrostSlot QA Progress Log

## Phase 1 — QA Harness & Acceptance Conditions (Complete)

- **Location:** Moved QA package into monorepo workspace at `packages/qa/` (`@FrostSlot/qa`).
- **Infra:** `compose.test.yml` (`postgres:16-alpine` on `127.0.0.1:5433`, `redis:7-alpine` on `127.0.0.1:6380`, healthchecked).
- **Schema, Seed & Checks Verified on PostgreSQL 16:**
  - `docs/frostslot-schema.sql`, `docs/frostslot-seed.sql`, and `docs/frostslot-checks.sql` executed cleanly via `psql -v ON_ERROR_STOP=1`.
  - All 3 invariants + `TC-DB-01`..`TC-DB-07`, `TC-DB-09`, and generated columns returned `NOTICE: PASS`.
- **Harness Self-Tests (`bun run --cwd packages/qa vitest run --reporter=verbose`):**
  - `17 passed (17)` across `HARNESS-01`, `HARNESS-INV-01`..`08`, `HARNESS-03`..`07`, `HARNESS-FAULT-02`, `HARNESS-BURST-02`, `HARNESS-CHAOS-01`.
  - Real `HARNESS-06` `burst(50)` numbers: `startSpreadMs=0.135ms`, `p50Ms=17.520ms`, `p95Ms=20.229ms`, `maxMs=20.335ms`.
  - Real `HARNESS-BURST-02` `burst(100)` numbers: `startSpreadMs=0.153ms`, `allStartedBeforeFirstFinished=true`, `p50Ms=150.691ms`.
- **Workspace Type-Check (`CI=true NX_DAEMON=false bun run check-types`):**
  - All 6 projects passed (`@FrostSlot/domain`, `@FrostSlot/db`, `@FrostSlot/qa`, `@FrostSlot/api`, `server`, `web`).

## Pre-Slice 1 Prerequisites & Slice 1 (P1 Booking Vertical Slice)

- **Git log relocation & restoration:** `git mv git-log.md docs/AGENT-SESSION-SUMMARIES.md` was subsequently reverted via `git mv docs/AGENT-SESSION-SUMMARIES.md git-log.md` (`M git-log.md`), keeping `git-log.md` in place without modifying its contents. Progress notes are written only to `packages/qa/reports/PROGRESS.md`.
- **Schema drift (`HARNESS-DRIFT-01`):** `docs/frostslot-schema.sql` and `packages/db/prisma/migrations/20261218000000_init/migration.sql` are byte-identical (`cmp -s` -> `SCHEMA_MIGRATION_IDENTICAL`), and `HARNESS-DRIFT-01` passed (`703ms`).
- **Docker check (`docker compose up --build -d --wait`):** `db`, `redis`, `migrate` (`Seeded FrostSlot demo fleet.`), `worker`, and `server` (`GET /api/health` -> `{"status":"ok","db":"ok"}`) started cleanly. `web` nginx proxy verified internally on `http://127.0.0.1:5173/api/health` (`{"status":"ok","db":"ok"}`); host port `5173` was already bound by an unrelated external process (`pid=162166` on `[::1]:5173`). Documented `docker compose up --build` at the top of `README.md`.
- **Server-side concurrency proof (`HARNESS-CONC-01`):** `httpBurst(baseUrl, 100)` using `http.Agent({ keepAlive: true, maxSockets: n })` on `GET /api/test/slow-probe?delayMs=150`:
  `total=100 observedMaxInFlight=100 startSpreadMs=3.543ms p50Ms=165.814ms p95Ms=166.012ms maxMs=166.243ms`.
- **Slice 1 DB & concurrency configuration:**
  - `PG_POOL_MAX = 25` (`pg.Pool` max connections)
  - `BOOKING_CONCURRENCY_LIMIT = 20` (`BoundedSemaphore` in `apps/server/src/bookings/semaphore.ts`, leaving 5 pool slots for health/admin queries)
  - Prisma interactive transaction: `maxWait = 10_000ms`, `timeout = 15_000ms`
  - Lock query: raw SQL `ORDER BY tc.id FOR UPDATE OF tc` in `apps/server/src/bookings/bookings.service.ts`
- **Tests (RED -> GREEN -> Restored Clean Verification):**
  - `@FrostSlot/domain test`: `5 passed | 6 todo (11)` (`TC-ALC-01`..`TC-ALC-04`, `TC-ALC-PROP-01` with `fast-check` seed `20261218`). `planner.test.ts` remains `it.todo` for Slice 3.
  - RED run before implementing `POST /api/bookings`: `TC-BKG-01`..`05`, `07` failed with `404`; `TC-CON-01`, `02`, `07`, `08` failed with `0` `201` responses; `TC-BKG-06` passed.
  - Restored GREEN integration + 10x concurrency run (`apps/server`): `11 passed | 4 todo (15)` in `7.71s`, `assertInvariants(pool)` passed in `afterEach`:
    - `TC-BKG-01`..`07`: 7/7 passed.
    - `TC-CON-01 x10`: `p50Max=187.88ms`, `p95Max=238.60ms`, `maxLatency=242.14ms`, `observedMaxInFlight=500`, `0` `5xx`, `10 x 201`, `490 x 409`.
    - `TC-CON-02 x10`: 3 x `201`, 17 x `409`, 2 free (`932ms`).
    - `TC-CON-07 x10`: 200 concurrent overlapping bookings with ETA order opposite to `tc.id` order -> 0 deadlocks (`1564ms`).
    - `TC-CON-08 x10`: mixed sizes `1, 2, 3, 6` -> 0 partial placements (`932ms`).
    - `TC-CON-03`..`06` remain `it.todo` for Slices 2 & 4.
- **Mutation proofs (in-place edits, then restored clean):**
  - **M1** (remove `FOR UPDATE OF tc` and drop `CHECK`): `TC-CON-01` failed (`expected 29 to be 10`; `Compartment bounds violated on 1 row(s): [{"id":"1","reserved":29,"capacity":10}]`).
  - **M2** (keep `CHECK`, remove `FOR UPDATE OF tc`): `TC-CON-01` failed (`expected 19 to be +0` for `serverErrCount`).
  - **M7** (commit partial allocations on shortage): `TC-BKG-03` failed (`idems: "1"` and `Compartment reserved <> active allocations on 2 row(s)`) and `TC-CON-02` failed (`total_reserved: "20"`, `total_free: "0"` and `Compartment reserved <> active allocations on 1 row(s)`).
- **Type-check & build after final restore:**
  - `CI=true NX_DAEMON=false bun run check-types`: 6/6 projects passed (`@FrostSlot/domain`, `@FrostSlot/db`, `@FrostSlot/qa`, `@FrostSlot/api`, `server`, `web`).
  - `bun run --filter server build`: built cleanly in `999ms`.

## Slice 2 — P2 (Idempotency, `externalRef`, Redis Safety, Alerts, Outbox Relay & Worker)

- **New dependencies & env defaults:**
  - Added `bullmq: ^5.61.0` to `apps/server/package.json`.
  - Added `OUTBOX_POLL_MS` (`100`), `WORKER_BACKOFF_MS` (`100`), `AVAIL_CACHE_TTL_SEC` (`2`) to `packages/env/src/server.ts`.
  - Added `installOutboxFaultTrigger` / `removeOutboxFaultTrigger` to `packages/qa/lib/fault-injection.ts`.
  - Added `bookingTxCount` tracking to `InFlightTracker` (`apps/server/src/test-support/in-flight.middleware.ts`) and moved `InFlightTracker` + `RedisService` into global `CommonModule`.
  - Updated `POST /api/test/reset` to obliterate BullMQ queues (`alert-processing`, `rescue-planning`, `dead-letter`) and flush Redis (fail-open if Redis is down).
- **RED baseline before Slice 2 implementation:**
  - `idempotency`, `traffic`, `alerts` integration suites: `16 failed | 5 passed (21)` (`404` on `/api/alerts`, missing `worker-runtime`, missing idempotency/traffic behaviors).
  - `concurrency -t "TC-CON-03|TC-CON-04|TC-CON-12"`: `3 failed | 6 skipped (9)` (`TC-CON-03`: 19 non-201s; `TC-CON-04`: missing `worker-runtime`; `TC-CON-12`: 19 non-201/409s).
- **Restored clean GREEN verification:**
  - `bun run --filter @FrostSlot/domain test`: `5 passed | 6 todo (11)`.
  - `bun run --cwd packages/qa vitest run --reporter=verbose`: `19 passed (19)` (`HARNESS-DRIFT-01` `676ms`, `HARNESS-CONC-01` `observedMaxInFlight=100` `p95Ms=164.891ms`, `HARNESS-06` `startSpreadMs=0.172ms`, `HARNESS-BURST-02` `startSpreadMs=0.133ms`).
  - `bun run --cwd apps/server vitest run --reporter=verbose`: `35 passed | 8 todo (43)` (`5 passed | 1 skipped (6)` files), `assertInvariants(pool)` green in every `afterEach`:
    - `TC-CON-01 x10`: `p50Max=287.19ms`, `p95Max=349.46ms`, `maxLatency=355.21ms`, `observedMaxInFlight=500`, `0` `5xx`.
    - `TC-CON-02 x10`, `TC-CON-03 x10`, `TC-CON-04 x10`, `TC-CON-12 x10`, `TC-CON-07 x10`, `TC-CON-08 x10`: all passed (10 runs each).
    - `TC-BKG-01..07`: 7/7 passed.
    - `TC-IDM-01..07`: 7/7 passed.
    - `TC-TRF-01..05`: 5/5 passed (including Redis down fail-open and poisoned cache safety).
    - `TC-ALT-01..09`: 9/9 passed (including Redis down durability, duplicate job delivery, 3-attempt retry to DLQ + `job_failure`, compartment-level failure isolation, worker stop/restart, and outbox fault rollback).
    - `TC-DSP-01..06` and `TC-CON-05..06` remain `it.todo` for Slices 3 & 4.
  - `CI=true NX_DAEMON=false bun run check-types`: 6/6 projects passed.
  - `bun run --filter server build`: built cleanly in `869ms`.
- **Slice 2 mutation proofs (in-place edits, then restored clean):**
  - **M3** (skip `idempotency_key` pre-check & claim): `TC-CON-03` failed (`expected 19 non-201 responses to be 0`).
  - **M9** (trust Redis `avail` cache `>= pallets`): `TC-TRF-05` failed (`expected 2 to be 10` — oversold 2 real slots).
  - **M11** (publish alert job directly to BullMQ before DB commit): `TC-ALT-09` failed (`expected 1 to be +0` queued jobs after outbox fault rollback).
- **Note:** During `TC-ALT-04` and `TC-TRF-04`, `ioredis` printed transient `ECONNREFUSED 127.0.0.1:6380` stderr lines while `test-redis` was intentionally stopped; all assertions passed and Redis was restored healthy in `finally`.

## Slice 3 — P3 (Rescue Planner, Advisor Boundary, Planning Worker & Stale/Partial Approval)

- **New domain modules (`@FrostSlot/domain`, added `zod` catalog dep):**
  - `packages/domain/src/planner.ts` (`generateRescuePlans`): enforces lane, zone, `HEALTHY`, non-source, free capacity, `eta <= deliverBy`, `transferDoneBy <= spoilageDeadline`; allows `EN_ROUTE` trucks; ranks up to 3 deduplicated plans (`FASTEST` before `BALANCED`, `FEWEST_TRUCKS`); returns `PARTIAL` ONLY when full rescue is impossible (`TC-PLN-07`), or `NO_CAPACITY` when zero pallets fit.
  - `packages/domain/src/advisor.ts` (`applyAdvisorSafely`, `LocalDeterministicAdvisor`): strict Zod schema, timeout enforcement, exact 1-to-1 permutation check on `planKey`s; discards invalid/malformed/timed-out/adversarial outputs and falls back to `RULES`.
- **Server rescue pipeline (`apps/server/src/rescue/`):**
  - `rescue-planner.service.ts` (`processRescuePlanningJob`): locks `incident FOR UPDATE`, builds candidate compartments, persists `rescue_plan` + `rescue_plan_move` rows (next generation, preserving `STALE`/`APPROVED` history), or sets `NO_CAPACITY` + `STRANDED`.
  - Wired BullMQ `rescue-planning` worker (with retry + `dead-letter` + `job_failure`) into `apps/server/src/alerts/worker-runtime.ts`.
  - `dispatcher.service.ts` + `rescue.controller.ts` (`POST /api/incidents/:id/approve`): locks `incident` first then compartments in ascending `id`, checks `expectedVersion`, enforces `confirmPartial: true` on partial plans, revalidates capacity/health/ETA/deadline (else rolls back, marks `STALE`, logs `RESCUE_STALE` with contiguous `audit_seq`, emits replan outbox job, returns `409 PLAN_STALE`), moves cargo atomically preserving residual active allocations on partial moves (total reserved unchanged), transitions shipment states (`FR-SHP-01`), and invalidates Redis cache.
  - Enriched `GET /api/incidents/:id` with `plans` (including `moves`) and `auditEvents` ordered by `seq`.
- **RED baseline before Slice 3 implementation:**
  - `packages/domain`: `planner.test.ts` failed with `Cannot find module '../advisor'`.
  - `apps/server` (`dispatcher` + `rescue-planning`): `TC-DSP-03`, `TC-DSP-06`, `TC-PLN-INT-01`, `TC-PLN-INT-02` timed out waiting for the missing `rescue-planning` worker (cancelled after confirming 4 RED failures).
- **Restored clean GREEN verification (after M5, M8, M12 reverted):**
  - `bun run --filter @FrostSlot/domain test`: `14 passed (14)` (`allocation`: 5/5, `planner`: 9/9 including `TC-PLN-01..07`, `TC-PLN-ADV-01`, `TC-PLN-PROP-01` 200 fast-check runs).
  - `bun run --cwd packages/qa vitest run --reporter=verbose`: `19 passed (19)` (`HARNESS-DRIFT-01` `682ms`, `HARNESS-CONC-01` `observedMaxInFlight=100` `p95Ms=165.293ms`).
  - `bun run --cwd apps/server vitest run --reporter=verbose`: `41 passed | 7 todo (48)` (`7 passed (7)` files), `assertInvariants(pool)` green in every `afterEach`:
    - `TC-PLN-INT-01` (demo seed `TRK-03 CHILLED`): 2 full-rescue plans (`FASTEST` before `BALANCED`, 0 stranded), `TRK-03 FROZEN` stayed `HEALTHY`.
    - `TC-PLN-INT-02` (demo seed `TRK-04 FROZEN`): 1 partial plan, `palletsPlaced=2`, `palletsStranded=3`.
    - `TC-PLN-INT-03`: `NO_CAPACITY`, affected shipment `STRANDED`.
    - `TC-PLN-PERF-01` (`packages/qa/reports/perf.json`): `runs=50`, `p50Ms=78.26ms`, `p95Ms=103.3ms` (`< 5000ms`), `maxMs=106.05ms` (`< 60000ms`), `passed=true`.
    - `TC-DSP-03`: `409 PLAN_STALE`, plan marked `STALE`, `RESCUE_STALE` audit event (`seq=1`), replan transitioned Incident A to `NO_CAPACITY`.
    - `TC-DSP-06`: `400 PARTIAL_CONFIRMATION_REQUIRED` without confirmation; `200` with `confirmPartial: true` leaving residual active allocation & marking shipment `STRANDED`.
    - `TC-CON-01 x10`: `p50Max=303.88ms`, `p95Max=394.24ms`, `maxLatency=401.74ms`, `observedMaxInFlight=500`, `0` `5xx`.
    - `TC-DSP-01`, `02`, `04`, `05`, `07` and `TC-CON-05`, `06` remain `it.todo` for Slice 4.
  - `CI=true NX_DAEMON=false bun run check-types`: 6/6 projects passed.
  - `bun run --filter server build`: built cleanly in `846ms`.
- **Slice 3 mutation proofs (in-place edits, then restored clean):**
  - **M5** (skip revalidation at approval): `TC-DSP-03` failed (`expected 500 to be 409`).
  - **M8** (planner ignores `zone`): `TC-PLN-01` failed (`expected false to be true`).
  - **M12** (advisor allowed to inject `moves`): `TC-PLN-ADV-01` failed (`expected false to be true`).

## Slice 4 — P4 (Dispatcher Decisions, Override/Pickup, 20-Manager Concurrency & Audit Immutability)

- **Added endpoints (`apps/server/src/rescue/`):**
  - `POST /api/incidents/:id/pickup` (`completePickup`): locks `incident FOR UPDATE`, checks `APPROVED` + `expectedVersion`, transitions active `RESCUE_APPROVED` shipments to `RESCUED`, sets `incident.status = 'COMPLETED'`, bumps `version` + `audit_seq`, appends `PICKUP_COMPLETED` audit event (logs `RESCUE_CONFLICT` on stale/invalid state; returns `409 ALREADY_PICKED_UP` if already completed).
  - `POST /api/incidents/:id/override` (`overridePlan`): locks `incident` first then all affected compartments ascending by `BigInt(id)`; blocks completed incidents with `409 ALREADY_PICKED_UP` + `OVERRIDE_BLOCKED` audit; checks `expectedVersion`; validates post-release capacity (`virtualReserved = reserved - released`) + health + ETA + deadline (else rolls back, marks `STALE`, logs `RESCUE_STALE`, emits replan outbox); releases old plan allocations (`RELEASED`), applies net `reserved` delta per compartment ascending (never transiently trips `CHECK`), inserts new allocations (+ residual on partial), updates shipment statuses, supersedes old plan before approving new plan (`uq_plan_approved`), bumps `version` + `audit_seq`, logs `RESCUE_OVERRIDDEN`, and invalidates Redis cache.
- **RED baseline before `/pickup` and `/override` implementation:**
  - `dispatcher.integration.test.ts`: `4 failed | 5 passed (9)` (`TC-DSP-04`, `TC-DSP-05`, `TC-DSP-07` failed `404`; `TC-AUD-01` stopped at seq 2).
- **Restored clean GREEN verification (after M4, M6, M10 reverted):**
  - `bun run --filter @FrostSlot/domain test`: `14 passed (14)`.
  - `bun run --cwd packages/qa vitest run --reporter=verbose`: `19 passed (19)` (`HARNESS-DRIFT-01` `675ms`, `HARNESS-CONC-01` `observedMaxInFlight=100` `p95Ms=165.062ms`).
  - `bun run --cwd apps/server vitest run --reporter=verbose`: `52 passed (52)` (`7 passed (7)` files, **0 `it.todo` remaining**), `assertInvariants(pool)` green in every `afterEach`:
    - `dispatcher.integration.test.ts`: `TC-DSP-01..07`, `TC-AUD-01..02` (`9/9` passed, including audit-fault rollback, override net-delta swap, blocked override after pickup, full shipment lifecycle, contiguous `audit_seq 1..5`, and append-only trigger rejection).
    - `concurrency.test.ts` (**10 runs each**, `11/11` passed):
      - `TC-CON-01 x10`: `p50Max=273.46ms`, `p95Max=332.30ms`, `maxLatency=336.65ms`, `observedMaxInFlight=500`, `0` `5xx`.
      - `TC-CON-05 x10`: 2 concurrent approvals on same version -> `1x200`, `1x409`, `seq [1, 2]`.
      - `TC-CON-06 x10`: 2 competing rescue approvals on 2 shared `SCHEDULED` compartments racing 20 3-pallet bookings -> `0` deadlocks, `0` `5xx`, `<= 1` approved.
      - `TC-CON-11 x10`: 20 managers approving across plans -> `1x200`, `19x409`, 20 contiguous audit rows (`1 RESCUE_APPROVED`, `19 RESCUE_CONFLICT`).
      - `TC-CON-13 x10`: 20 concurrent overrides before pickup -> `1x200`, `19x409`, 21 contiguous audit rows.
      - `TC-CON-02`, `03`, `04`, `07`, `08`, `12` x10: all passed.
    - `TC-PLN-PERF-01`: `runs=50`, `p50Ms=78.32ms`, `p95Ms=103.36ms`, `maxMs=106.18ms`.
  - `CI=true NX_DAEMON=false bun run check-types`: 6/6 projects passed.
  - `bun run --filter server build`: built cleanly in `1014ms`.
- **Slice 4 mutation proofs (in-place edits, then restored clean) — 12 / 12 total mutations verified:**
  - **M4** (skip `expectedVersion`/status check on approve): `TC-CON-11` failed (`expected [] to have a length of 19` for `RESCUE_CONFLICT` audit entries).
  - **M6** (reverse compartment lock order `DESC`, one row at a time): `TC-CON-06` failed (`9` `5xx` deadlock errors).
  - **M10** (write `RESCUE_APPROVED` `audit_event` after `COMMIT`): `TC-DSP-01` failed (`audits: "0"` while `inc_status: "APPROVED"`, `plan_status: "APPROVED"`).

## Slice 5 — Console Live Wiring, Playwright E2E, Automated Mutations, Traceability & CI (Complete)

- **Backend Console Read/Action APIs (`apps/server/src/console/`):**
  - `GET /api/trucks`, `GET /api/console/snapshot`, `POST /api/incidents/:id/replan`, `POST /api/system/jobs/:id/retry`.
- **Web Console (`apps/web/`):**
  - Live API client (`src/lib/api-client.ts`) and Vite proxy (`vite.config.ts`) wired into `useConsoleStore.ts` (mock fallback preserved in Vitest `test` mode).
  - Fixed two TypeScript issues caught by `web:check-types` (`as BookingOutcome` in `useConsoleStore.ts` mock branch and `TestPool = ReturnType<typeof createTestPool>` in `apps/web/e2e/fixtures.ts`).
- **Playwright E2E (`bun run qa:e2e`, `workers: 1`, `retries: 0`, real stack on isolated ports `5055`/`5175`):**
  - Installed Chrome Headless Shell `160.0.8195.19` (`chromium_headless_shell-1259`).
  - Added HTML + JUnit reporters (`playwright-report/junit.xml`) to `playwright.config.ts`.
  - Aligned `E2E-01..03` compartment testid selectors (`compartment-TRK-06-CHILLED`, `compartment-TRK-07-CHILLED`) with `TruckCard.tsx`.
  - Result: **`13 passed (22.0s)`** (`E2E-01..12` + `E2E-A11Y-01`), with `assertInvariants(dbPool)` passing after every test.
- **Automated Mutation Suite (`bun run qa:mutations`):**
  - **`12/12 CAUGHT`** in `15s` (0 survived, 0 errors), saved to `packages/qa/reports/mutations.json` with clean in-memory restore in `finally`.
- **Traceability Gate (`bun run qa:traceability`):**
  - Updated `docs/TEST-PLAN.md` with all added unit/integration/concurrency/E2E IDs and widened `check-traceability.ts` regex for compound IDs.
  - Result: **`SRS Must requirements checked: 29`, `TEST-PLAN.md test IDs checked: 79`, `TRACEABILITY PASS`**.
- **QA Scripts & CI:**
  - Added `qa:unit`, `qa:integration`, `qa:concurrency`, `qa:chaos`, `qa:e2e`, `qa:mutations`, `qa:traceability`, `qa:report`, `qa:all`, `qa:flaky` to root `package.json`.
  - Updated `.github/workflows/ci.yml` with PostgreSQL 16 (`5433`), Redis 7 (`6380`), full QA suite, Playwright E2E, QA report generation, and artifact uploads (`playwright-report/`, `QA-REPORT.md`, `perf.json`, `mutations.json`).
  - Generated `packages/qa/reports/QA-REPORT.md` via `bun run qa:report`.
- **Final Clean Verification:**
  - `CI=true NX_DAEMON=false bun run check-types`: **`6/6` projects passed (`6.1s`)**.
  - `bun run --filter server build`: succeeded.
  - `bun run --filter web build`: succeeded (`357ms`).
  - `bun run qa:unit`: `@FrostSlot/domain` **`14 passed (14)`**, `web` **`12 passed (12)`**.
  - `bun run qa:harness`: **`19 passed (19)`** (`12.05s`, `HARNESS-DRIFT-01`, `HARNESS-CONC-01` `observedMaxInFlight=100`, `HARNESS-CHAOS-01`).
  - `bun run --cwd apps/server vitest run --reporter=verbose`: **`52 passed (52)`** (`7 passed (7)` files, `42.43s`):
    - `TC-CON-01 x10`: `p50Max=432.47ms`, `p95Max=517.04ms`, `maxLatency=521.63ms`, `observedMaxInFlight=500`.
    - `TC-PLN-PERF-01` (`packages/qa/reports/perf.json`): `runs=50`, `p50Ms=78.18ms`, `p95Ms=103.66ms`, `maxMs=106.38ms`.
  - `git-log.md` verified untouched. No `git add`/`git commit` executed.

## Independent QA Defects (D1–D7, D9 Docs) & Recruiter Browser UX Fixes (Complete)

- **D1 (Blocking — Dispatcher Pool Self-Deadlock):** Moved `BoundedSemaphore` to `apps/server/src/common/semaphore.ts`, wrapped `DispatcherService.approvePlan` / `overridePlan` / `completePickup` in the semaphore, and changed `writeConflictAudit(client, params)` to reuse the already-acquired `PoolClient` after `ROLLBACK` instead of checking out a second connection. Added `TC-CON-14` (`100` concurrent approvals, `4x PG_POOL_MAX`): **`p50=41.78ms`, `p95=58.08ms`, `max=59.75ms`, `1x200`, `99x409`, `0x5xx`, `102` contiguous audit rows** (down from ~5,050ms / 500s).
- **D2 (Malformed IDs → 500):** Added `assertPositiveBigIntId` in `apps/server/src/common/validation.ts` and validated route/body bigint IDs in `AlertsService`, `DispatcherService`, and `ConsoleService`. Verified `GET /api/incidents/not-a-number` and `POST /api/incidents/abc/approve` return **`400 INVALID_ID`**.
- **D3 (PostgreSQL Stop Crashes API/Worker):** Added `pool.on("error", ...)` in `packages/db/src/index.ts` and global `PgErrorFilter` in `apps/server/src/app.factory.ts` (`57P01`/`57P02`/`57P03`/`08xxx` → `503 DB_UNAVAILABLE`, `22P02` → `400 INVALID_ID`).
- **D4 (Dead Worker Reported HEALTHY):** Added Redis heartbeat `frostslot:worker:heartbeat` (`EX 8`, refreshed every `3s`, deleted on `stop()`) in `worker-runtime.ts`. `ConsoleService` now reports `HEALTHY` / `DOWN` / `DEGRADED` accurately.
- **D5 (Audit Completeness):** Added transactional `audit_event` rows for `BOOKING_CREATED`, `INCIDENT_OPENED`, `PLANS_GENERATED`, and `NO_CAPACITY` with summaries in `ConsoleService` and labels in `AuditTrailPanel`. Updated integration/concurrency sequence assertions accordingly.
- **D6 (Honest Advisor Label & Deduped Plans):** Added `kind: "RULES"` on `LocalDeterministicAdvisor` so local runs honestly record `advisor: "RULES"`; deduplicated candidate plans in `planner.ts` by per-truck aggregate totals (eliminating duplicate `Fewest Trucks === Balanced` cards) and added strategy-differentiated scoring.
- **D7 & Recruiter Browser UX:**
  - Updated `DEMO_PARTNERS` to `PARTNER-A..PARTNER-E` with `<datalist>` autocomplete and added a `Close` button on booked banners in `BookingDrawer`.
  - Added `simulatedOutage` and `lastDemoSummary` in `useConsoleStore` so `Outage` pauses polling and sticks until `Restore API`; synced `selectedPlanId` to winning `approvedPlanId`; added guidance when `Competing Approval` lacks an open incident; added `Reset demo` confirmation feedback.
  - Updated `header.tsx` badge to dynamically reflect outage, offline/degraded service, `NO_CAPACITY`, open incidents, or `All systems operational`.
  - Updated `DemoToolsBar.tsx` to show `Ready` / `Outage` / `Pass` dynamically and compute live capacity totals from `metrics`.
  - Returned ISO `done_by` from `ConsoleService` and formatted in browser-local time inside `IncidentRescuePanel`; replaced ticking countdown with `Rescued` pill when `COMPLETED`; explained `Test Override After Pickup (409)` and added `NO_CAPACITY` next-step guidance.
- **Docs & Hygiene:** Rewrote `README.md` (single Docker command + 2-minute walkthrough + `DEMO_MODE` note, removed template boilerplate); added `playwright-report/` and `test-results/` to `.gitignore`; added `TC-CON-14` to `docs/TEST-PLAN.md`.
- **Full Verification Results:**
  - `bun run qa:traceability`: **`TRACEABILITY PASS`** (`29` Must requirements, `80` test IDs)
  - `CI=true NX_DAEMON=false bun run check-types`: **`6/6` projects passed (`4.8s`)**
  - `server build` (`1018ms`) & `web build` (`278ms`): both succeeded
  - `bun run qa:unit`: `@FrostSlot/domain` **`14 passed (14)`**, `web` **`12 passed (12)`**
  - `bun run qa:harness`: **`19 passed (19)` (`9.69s`)**
  - `bun run qa:integration`: **`42 passed (42)` (`20.33s`)**
  - `bun run qa:concurrency`: **`12 passed (12)` (`19.86s`)**, incl. `TC-CON-14` (`100` managers: `p50=41.78ms`, `p95=58.08ms`, `max=59.75ms`, `0x5xx`)
  - `bun run qa:e2e`: **`13 passed (21.4s)`** (`workers: 1`, `retries: 0`)
  - `bun run qa:mutations`: **`12/12 CAUGHT` (`17s`)**
  - `bun run qa:report`: regenerated `packages/qa/reports/QA-REPORT.md`
  - Fresh `docker compose down -v && docker compose up --build -d --wait`: **all 6 services (`db`, `redis`, `migrate`, `server`, `worker`, `web`) built & healthy in `1m 22s`**; `5050 /api/health` -> `200`, `5173 /api/health` -> `200`, `trucks: 6`, `worker:HEALTHY (Active (0 outbox event(s) pending))`, `/api/incidents/not-a-number` -> `400 INVALID_ID`; torn down cleanly via `docker compose down -v`.

## Real-Time Socket.IO, Token Bucket, Async BullMQ Queue & Multi-Replica Scaling (Complete)

- **Zero HTTP Polling + Socket.IO Push:**
  - Replaced all frontend `setInterval` polling with `Socket.IO` (`/socket.io`) backed by `@socket.io/redis-adapter` and Redis Pub/Sub (`frostslot:realtime:events`), coalesced broadcasts (`50 ms` debounce), and per-client rooms (`client:${clientId}`) for async booking results.
- **Atomic Redis Lua Token Bucket:**
  - Implemented `TOKEN_BUCKET_LUA` keyed by `X-Client-Id` (`max = 10`, `cost = 1`, refill `+1 / 10 s`, strictly capped at `10`, fail-open when Redis is unavailable). Exposes `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Refill-Seconds`, and `Retry-After` on `429`.
- **BullMQ Async Peak Booking Queue:**
  - Added `POST /api/bookings/async` (`202 Accepted`, deterministic `jobId: bkg-${partner}-${idempotencyKey}`) backed by `booking-processing` worker (`concurrency: 20`), reusing atomic `ORDER BY tc.id FOR UPDATE OF tc` PostgreSQL locking while keeping synchronous `POST /api/bookings` intact.
- **Multi-Replica Docker Compose (`docker-compose.yml`):**
  - Added shared image tag `frostslot-server:local`, PgBouncer transaction pool (`edoburu/pgbouncer:latest`, `AUTH_TYPE=scram-sha-256`), Nginx LB (`ip_hash`, `server-1..3:5050`), `worker-1..2`, `redis:7` (`--maxclients 10000`), and overridable host port/CORS env vars preserving defaults (`5432`, `6379`, `5050`, `5173`, `http://localhost:5173`).
- **Verification Results (Real Infrastructure):**
  - `bun run qa:traceability`: **`TRACEABILITY PASS`** (`29` SRS Must requirements, `83` test IDs).
  - `CI=true NX_DAEMON=false bun run check-types`: **`6/6` projects passed (`5.1s`)**.
  - `bun run --filter server build` (`986ms`) & `bun run --filter web build` (`273ms`): both succeeded.
  - `bun run qa:unit`: `@FrostSlot/domain` **`14 passed (14)`**, `web` **`12 passed (12)`**.
  - `bun run qa:integration`: **`45 passed (45)`** (`7` files, `29.32s`), incl. `TC-TB-01`, `TC-ASYNC-01`, `TC-RT-01`, `TC-PLN-PERF-01` (`p50=78.07ms`, `p95=103.36ms`, `max=105.78ms`).
  - `bun run qa:concurrency`: **`12 passed (12)`** (`19.86s`), incl. `TC-CON-01 x10` (`p50Max=266.96ms`, `p95Max=318.37ms`, `max=321.46ms`, `observedMaxInFlight=500`) and `TC-CON-14` (`100` concurrent approvals: `p50=38.30ms`, `p95=55.88ms`, `max=57.19ms`, `1x200`, `99x409`, `0x5xx`).
  - `bun run qa:e2e`: **`13 passed (15.5s)`** (`workers: 1`, `retries: 0`, Socket.IO push & zero polling).
  - `bun run qa:mutations`: **`12/12 CAUGHT` (`17s`)** after anchoring `M9` in `packages/qa/mutations/mutations.ts` to `createBooking`'s unique comment (avoiding match against `enqueueBookingAsync`).
  - `bun run qa:load` (`packages/qa/reports/load-bench.json`, separate `dist/*.mjs` API + worker processes on port `5056`):
    - Token Bucket shedding (`GET /api/trucks`, `2,000` reqs, `c=100`): **`14,353.3 RPS`**, `p50 4.44ms`, `p95 26.3ms`, `p99 43.78ms`, `10x200`, `1,990x429`, `0x5xx`.
    - Async BullMQ queue (`POST /api/bookings/async`, `500` reqs -> `10` slots, `c=100`): **`3,013.6 RPS`**, `p50 17.65ms`, `p95 80.43ms`, `p99 82.6ms`, `211x202`, `289x409`, `workerDrainMs 52.67ms`, `persistedShipments 10`, `reservedPallets 10`, `oversold false`, invariants passed.
    - Sold-out cache fast-path (`POST /api/bookings`, `1,000` reqs, `c=100`): **`4,556.3 RPS`**, `p50 20.71ms`, `p95 29.93ms`, `p99 38.56ms`, `1,000x409`, `0x5xx`.
  - Multi-replica Compose smoke test (`POSTGRES_PORT=15432 REDIS_PORT=16379 API_PORT=15050 WEB_PORT=15173 CORS_ORIGIN=http://localhost:15173 docker compose up -d --wait`): all **11 services** (`db`, `pgbouncer`, `redis`, `migrate`, `server-1..3`, `worker-1..2`, `lb`, `web`) healthy in **`28.6s`**; LB & Web `/api/health` -> `200 { status: "ok", db: "ok" }`; `/api/console/snapshot` -> `6` trucks, `worker: HEALTHY`, `booking-processing` queue listed; Token Bucket -> `10x200` (`remaining 9..0`), 11th `429` (`Retry-After: 10`); Socket.IO handshake through Web Nginx -> LB -> `200` with `sid`; `POST /api/bookings/async` (`DHK -> CTG`) -> `202 QUEUED`, persisted by `worker-1/2` via PgBouncer as `SHP-2000 | COMPOSE-SMOKE-EXT-1 | BOOKED`. Torn down cleanly via `docker compose down -v`.
- **Docs & Reports:**
  - Created `docs/SCALING-1M.md`, updated `README.md` & `AGENTS.md`, regenerated `packages/qa/reports/QA-REPORT.md` via `bun run qa:report`.
  - `git-log.md` remained untouched; no `git add` or `git commit` run.
