# FrostSlot — AI Coding Agent Log

**Agent:** Antigravity (Gemini 4 Neon)
**Started:** 2026-12-17

---

## Session 1 — 2026-12-17

### Prompt 1 (User)

> You are working with me on FrostSlot, a job assessment prototype for a
> senior role: a cold-chain pallet slot booking and emergency
> re-allocation platform. Deadline: December 24.
>
> READ FIRST
> 1. docs/brief.pdf        (the company's brief, highest authority)
> 2. docs/SRS.md           (behavior and requirement IDs)
> 3. docs/TEST-PLAN.md     (test cases and TDD rules)
> 4. docs/E2E-GUIDE.md     (browser tests)
> 5. docs/plan.md          (architecture and schedule)
> 6. .agents/skills/frostslot-tdd/SKILL.md (how we work)
> If documents conflict, tell me before acting.
>
> STACK (scaffolded with better-fullstack; keep it)
> Bun, Nx, React + Vite, Tailwind, shadcn/ui, Zustand, React Hook Form,
> Zod, NestJS, tRPC, Prisma, PostgreSQL, Redis, BullMQ, Vitest,
> Playwright, Docker Compose, GitHub Actions, devcontainer.
>
> NON-NEGOTIABLE
> - PostgreSQL is the source of truth. Redis never grants capacity.
> - No overselling and no partial shipments.
> - Retried requests and alerts have effect only once.
> - A rescue needs code validation and human approval.
> - Of competing dispatcher decisions, exactly one wins.
> - "docker compose up --build" starts everything, with no manual setup.
> - No authentication. No paid API key.
>
> HOW TO WORK
> - TDD: one failing test, minimum code, passing test, then stop.
> - Never weaken or delete a test to make it pass.
> - Never say something works unless you ran it; show the output.
> - Commit small steps with the test case ID in the message.
> - Never read or print real secrets.
>
> YOUR FIRST TASK (no code changes)
> 1. Summarize the problem and the five guarantees in your own words.
> 2. Inspect the scaffold. Report what exists, what is missing and any
>    risk with Bun + Nx + NestJS + Prisma + BullMQ in Docker.
> 3. Propose the folder structure, database schema and the test seams.
> 4. List unclear or contradictory points in the documents, with your
>    suggested answer for each.
> 5. Copy the NON-NEGOTIABLE and HOW TO WORK rules into your proposed
>    AGENTS.md text.
> Then wait for my approval.

#### Actions & Commands

- Inspected `docs/Candidate-Facing Technical Assignment-5.pdf`, `docs/SRS.md`, `docs/TEST-PLAN.md`, `docs/E2E-GUIDE.md`, `.agents/skills/frostslot-tdd/SKILL.md`, and the repository scaffold (`package.json`, `docker-compose.yml`, `nx.json`, `playwright.config.ts`, `apps/server/*`, `apps/web/*`, `packages/db/*`, `packages/api/*`, `packages/env/*`).
- Ran:
  - `find . -maxdepth 4 -not -path '*/node_modules*' -not -path '*/.git*' | sort`
  - `ls -la packages/db/prisma/schema .github/workflows apps/server/src/trpc packages/api/src/routers`
  - `ls -la apps/web/src/utils apps/web/src/routes`
- Returned full problem summary, scaffold/risk analysis, proposed architecture/schema/test seams, document conflict list, and proposed `AGENTS.md` text without modifying any files.

---

### Prompt 2 (User)

> on Unclear or Contradictory Points in the Documents
> - brief.pdf is `docs/Candidate-Facing Technical Assignment-5.pdf`. same thing.
> - Deadline mismatch, don't wory about that.
> - Port: `apps/web` 5173 and `apps/server` 5050.
> - Playwright config mismatch, `playwright.config.ts` this is form original. update this according to `docs/E2E-GUIDE.md` but testDir: "./apps/web/e2e", not ./e2e

#### Actions

- Confirmed port mapping (`apps/web`: 5173, `apps/server`: 5050) and Playwright `testDir: "./apps/web/e2e"`.

---

### Prompt 3 (User)

> analysis all requerment and write test sute for this platform. also mantain `git-log.md`.

#### Actions & Commands

- Inspected baseline test runner and git state:
  - `git status && git log --oneline -n 10`
  - `bun run test`
- Updated `AGENTS.md` with `NON-NEGOTIABLE` and `HOW TO WORK` rules and updated project structure (`packages/domain`, `apps/web/e2e`, ports 5173/5050).
- Created `packages/domain` (`package.json`, `tsconfig.json`, `src/index.ts`), added `@FrostSlot/domain` to root `package.json` `test` script, and linked `@playwright/test` + `playwright` (`catalog:`) at root `package.json` `devDependencies` for `playwright.config.ts` under Bun isolated linking; ran `bun install`.
- Updated `playwright.config.ts` per `docs/E2E-GUIDE.md` (`testDir: "./apps/web/e2e"`, `workers: 1`, `fullyParallel: false`, `retries: 0`, `timeout: 90_000`, `baseURL: process.env.E2E_BASE_URL ?? "http://localhost:5173"`, `chromium` only, no `webServer`).
- Added `apps/web/vitest.config.ts` (exclude `apps/web/e2e/**`) and `apps/server/vitest.config.ts` (exclude `dist/**` emitted by `tsc -b`).
- Scaffolded all 52 TDD test placeholders (`44` Vitest `it.todo` across unit, integration, and concurrency suites + `8` Playwright `test.fixme` E2E scenarios in `apps/web/e2e/frostslot.spec.ts` with `apps/web/e2e/fixtures.ts`):
  - `packages/domain/src/__tests__/allocation.test.ts` (`TC-ALC-01`..`TC-ALC-04`)
  - `packages/domain/src/__tests__/planner.test.ts` (`TC-PLN-01`..`TC-PLN-06`)
  - `apps/server/src/__tests__/integration/bookings.integration.test.ts` (`TC-BKG-01`..`TC-BKG-06`)
  - `apps/server/src/__tests__/integration/idempotency.integration.test.ts` (`TC-IDM-01`..`TC-IDM-04`)
  - `apps/server/src/__tests__/integration/traffic.integration.test.ts` (`TC-TRF-01`..`TC-TRF-04`)
  - `apps/server/src/__tests__/integration/alerts.integration.test.ts` (`TC-ALT-01`..`TC-ALT-07`)
  - `apps/server/src/__tests__/integration/dispatcher.integration.test.ts` (`TC-DSP-01`..`TC-DSP-06`)
  - `apps/server/src/__tests__/concurrency/concurrency.test.ts` (`TC-CON-01`..`TC-CON-07`)
  - `apps/web/e2e/fixtures.ts` & `apps/web/e2e/frostslot.spec.ts` (`E2E-01`..`E2E-08`)
- Verified:
  - `bun run test` (44 `todo` tests discovered across `@FrostSlot/domain` and `server`; 0 E2E leaked into `web`)
  - `bun --bun ./node_modules/.bin/playwright test --list` (8 tests listed in `apps/web/e2e/frostslot.spec.ts`)
  - `CI=true NX_DAEMON=false bun run check-types` (5 projects passed)
