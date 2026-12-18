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
