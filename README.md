# FrostSlot

Real-time B2B Cold-Chain Cargo Capacity & Emergency Re-allocation Platform.

## Quick Start (Single-Command Docker Execution)

```sh
docker compose up --build
```

Measured clean startup time (`./scripts/verify-clean-start.sh`): **109s** from `docker compose down -v` to all 11 services healthy (`db`, `pgbouncer`, `redis`, `migrate`, `server-1..3`, `worker-1..2`, `lb`, `web`).

Starts the multi-replica stack with zero manual setup:
- **Operations Console:** http://localhost:5173 (Nginx serving React/Vite, proxying `/api/`, `/trpc/`, and `/socket.io/` to the load balancer)
- **API Load Balancer:** http://localhost:5050/api/health (Nginx `ip_hash` fronting `server-1`, `server-2`, `server-3`)
- **Swagger API Docs:** http://localhost:5050/api-docs (OpenAPI JSON: http://localhost:5050/api-docs-json)
- **PostgreSQL 16 + PgBouncer:** internal only (not published to the host; source of truth, auto-migrated + seeded, transaction pooling via PgBouncer)
- **Redis 7:** internal only (not published to the host; a local Postgres or Redis on your machine cannot conflict)
- **BullMQ Workers:** `worker-1`, `worker-2` (transactional outbox, alerts, rescue planning, and async booking queue `booking-processing`)

- **Scaling Blueprint:** [docs/SCALING-1M.md](docs/SCALING-1M.md) (measured single-host benchmarks + horizontal 1M-user architecture)

- **AI Coding Agent Used:** Antigravity (Gemini)
- **Google Stitch UI Design:** https://stitch.google.com/projects/6667725096034171165
- **Auth / Paid API Keys:** None (intentionally unauthenticated prototype; zero paid API keys required). With no key, AI runs locally via Ollama (first start downloads about 1 GB once). Optionally set `GEMINI_API_KEY` in `.env` (free key from Google AI Studio) to use Gemini instead.

> **Note on `DEMO_MODE`:** `docker-compose.yml` sets `DEMO_MODE=true` so the evaluator's **Reset demo** button works immediately. Outside demo evaluation, set `DEMO_MODE=false` (the default in `@FrostSlot/env/server`), which returns `404` for all `/api/test/*` routes.

---

## 2-Minute Evaluator Walkthrough

1. Open http://localhost:5173 — seeded fleet loads immediately (`48 / 86` reserved, `38` healthy free slots, `6` trucks).
2. Click **New booking** (default partner `PARTNER-A` is pre-filled and valid), book `1` Chilled pallet Dhaka → Chattogram, and watch live capacity update. Try `50` pallets to verify atomic rejection with live preview.
3. Click **Flash surge** — concurrent requests race for the remaining slots; zero overselling, zero `5xx`.
4. Click **Retry storm** — repeated identical requests with the same `Idempotency-Key` create exactly one shipment (`X-Idempotent-Replay: true`).
5. Click **Break TRK-03 Chilled** — cooling fails on that compartment only (`TRK-03 FROZEN` stays usable); deterministic rescue plans appear (`Fastest` before `Balanced`). Click **Competing Approval** to fire two simultaneous dispatcher decisions (1 winner, 1 clean `409 VERSION_CONFLICT`, gapless audit trail).
6. Click **Approve**, then **Confirm Pickup** (`APPROVED → COMPLETED`, shipments `RESCUE_APPROVED → RESCUED`). Click **Break TRK-04 Frozen** to evaluate partial rescue confirmation (`3 pallets stranded`) or **No Capacity** (`TRK-05 FROZEN`).
7. Click **Outage** to simulate API disconnection (Socket.IO disconnects, banner shows `Server unreachable`) and **Restore API** to reconnect. Click **Reset demo** to restore the initial 6-truck fleet.
8. Watch the header pills for **Live (Socket.IO)** real-time push status (zero HTTP polling) and your per-browser **Token Bucket** (`Tokens X/10`, `-1` per request, `+1` every `10 s`, strictly capped at `10`).

---

## Architecture & Core Guarantees

```text
FrostSlot/
├── apps/
│   ├── web/        # React + Vite + Tailwind + Zustand + RHF Operations Console (5173) + Playwright E2E
│   └── server/     # NestJS REST/tRPC API (5050) + BullMQ Outbox/Planner Worker
└── packages/
    ├── domain/     # Pure allocation engine, rescue planner & strict Zod advisor boundary
    ├── db/         # Prisma 7 schema/migrations (matching docs/frostslot-schema.sql) + seed
    ├── api/        # Shared tRPC router
    ├── env/        # Typed Zod environment validation
    ├── config/     # Shared TypeScript configs
    └── qa/         # Harness, invariant verifier, fault injection, M1..M12 mutation runner & reports
```

| Business Problem | Guarantee | Mechanism |
|---|---|---|
| **P1** Flash-surge overselling & split deadlocks | Zero oversells, all-or-nothing splits, zero deadlocks | `ORDER BY tc.id FOR UPDATE OF tc`, DB `CHECK (reserved BETWEEN 0 AND capacity)`, `BoundedSemaphore`, full rollback on shortage, plus `POST /api/bookings/async` (`202` -> BullMQ `booking-processing`) |
| **P2** Duplicate webhooks & retry storms | Exactly-once effect & edge traffic shedding | `(partner_id, idempotency_key)` PK claim + `422 KEY_REUSED`, `UNIQUE (partner_id, external_ref)`, atomic Redis Lua Token Bucket (`10 max`, `+1 / 10 s`, fail-open), sold-out cache, transactional outbox + BullMQ retries/DLQ |
| **P3** Mid-route cooling failure & AI boundary | Sub-minute rescue, zero invalid AI moves | Pure deterministic planner (`FASTEST`, `BALANCED`, `FEWEST_TRUCKS`, `PARTIAL` only when full is impossible), strict Zod + permutation guard (`LocalDeterministicAdvisor` labeled `RULES`), compartment-level failure scope |
| **P4** Competing dispatcher overrides | Exactly one winner, clean `409` for all losers, immutable audit | Incident-first row lock + ascending compartment locks, `expectedVersion` check, single-connection conflict audit + `BoundedSemaphore`, append-only `audit_event` with contiguous `seq` |

### AI Boundary

The LLM is a convenience layer for ranking and explanation — never a safety boundary:

```mermaid
flowchart LR
  P["1. Deterministic planner<br/>(validates capacity, zone,<br/>lane, health, ETA, deadline)"] --> L["2. LLM via LangChain<br/>(Gemini or local Ollama:<br/>reorder + 1-line explanations)"]
  L --> G["3. Strict Zod + 1-to-1<br/>permutation guard<br/>(invalid/timeout -> RULES)"]
  G --> H["4. Human dispatcher<br/>approves plan<br/>(confirmPartial on partial)"]
  H --> D["5. PostgreSQL revalidates<br/>under locks in one tx"]
```

Why the model can never create moves:
1. The prompt (`apps/server/src/rescue/ai/advisor-prompt.ts`) sends only already-validated plan drafts (`planKey`, `strategy`, `moves`, `doneBy`, `spareSlots`, `palletsStranded`) and the incident `spoilageDeadline`.
2. Structured output uses a strict Zod schema (`advisorResponseSchema` in `@FrostSlot/domain`) that accepts only `{ rankedPlanIds, explanations? }` — no `moves`, `trucks`, `pallets`, or extra fields.
3. `applyAdvisorSafely()` requires `rankedPlanIds` to be an exact 1-to-1 permutation of the deterministic `planKey`s; any unknown, duplicate, missing, malformed, rate-limited (`429`), or timed-out answer falls back to deterministic `RULES` ranking.
4. `moves` are always copied verbatim from the deterministic planner output; PostgreSQL still revalidates capacity, health, and deadlines under locks at approval time.

---

## Local dev

You do **not** need local Node/Bun to evaluate via Docker. To run locally with hot reload (web, API server, and planner worker):

```sh
bun install
bun run dev:infra
bun run dev
```

`bun run dev:infra` copies `.env.example` files if missing, starts PostgreSQL (`5433`) and Redis (`6380`) via `compose.test.yml`, runs Prisma migrations, and seeds the demo fleet. `bun run dev` starts `web` (`5173`), `server` (`5050`), and the planner `worker` together. `bun install` works cleanly even before any `.env` exists because `prisma generate` falls back to a placeholder URL when `DATABASE_URL` is unset.

### QA & Test Suites

```sh
bun run check-types      # Type-check all 6 workspace projects
bun run qa:traceability  # Verify SRS Must requirements map to real tests
bun run qa:unit          # Domain + Web unit/property tests
bun run qa:infra:up      # Start test PostgreSQL (5433) + Redis (6380) via compose.test.yml
bun run qa:harness       # Invariant, burst, fault-injection & schema-drift self-tests
bun run qa:integration   # Real PostgreSQL + Redis + BullMQ integration tests
bun run qa:concurrency   # 10x burst tests (including 500 bookings & 100 dispatcher approvals)
bun run qa:e2e           # Real-stack Playwright E2E suite (workers: 1, retries: 0)
bun run qa:mutations     # Automated M1..M12 safety mutation suite (12/12 caught)
bun run qa:load          # Single-host Token Bucket, Async Queue & Sold-Out Cache benchmark
bun run qa:report        # Generate packages/qa/reports/QA-REPORT.md
```
