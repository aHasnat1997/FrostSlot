# FrostSlot QA Verification Report

Generated: 2026-12-19T06:10:01.932Z

## Business Problems Coverage

| Problem | Guarantee | Suites | Status |
|---|---|---|---|
| **P1** Flash-surge overselling & split bookings | PostgreSQL `FOR UPDATE OF tc` + `CHECK`, all-or-nothing splits | `TC-ALC-01..04`, `TC-ALC-PROP-01`, `TC-BKG-01..07`, `TC-CON-01/02/07/08` (10x), `TC-TRF-01..05`, `E2E-01..03` | Covered |
| **P2** Duplicate webhook & retry storms | Idempotency PK claim, `external_ref` unique, transactional outbox, BullMQ DLQ | `TC-IDM-01..07`, `TC-CON-03/04/12` (10x), `TC-ALT-01..09`, `E2E-07`, `E2E-12` | Covered |
| **P3** Mid-route cooling failure triage & AI boundary | Pure deterministic planner, strict Zod advisor guard, stale-plan revalidation | `TC-PLN-01..07`, `TC-PLN-ADV-01`, `TC-PLN-PROP-01`, `TC-PLN-INT-01..03`, `TC-PLN-PERF-01`, `TC-DSP-03/06`, `E2E-04/08/09/10` | Covered |
| **P4** Competing dispatcher decisions | Incident lock first, optimistic version, contiguous immutable audit | `TC-DSP-01/02/04/05/07`, `TC-AUD-01/02`, `TC-CON-05/06/11/13` (10x), `E2E-05/06/11` | Covered |

## Global Database Invariants (`assertInvariants`)

Executed in `afterEach` of every integration, concurrency, chaos, and E2E test:
1. `0 <= reserved <= capacity` on every `trip_compartment`.
2. `trip_compartment.reserved === SUM(ACTIVE allocation.pallets)`.
3. Every non-`STRANDED` shipment has `SUM(ACTIVE allocation.pallets) === shipment.pallets`.
4. Every `ACTIVE` allocation satisfies `trip.eta <= shipment.deliver_by`.
5. `(partner_id, external_ref)` is unique where non-null.
6. At most one open incident (`status <> 'COMPLETED'`) per compartment.
7. At most one `APPROVED` rescue plan per incident.
8. `audit_event.seq` per incident is contiguous (`1..N`) with zero gaps or duplicates.

## Rescue Planning Performance (`TC-PLN-PERF-01`)

| Metric | Value | Target | Result |
|---|---|---|---|
| Runs | 50 | 50 | PASS |
| p50 | 78.18 ms | — | INFO |
| p95 | 103.66 ms | < 5000 ms | PASS |
| max | 106.38 ms | < 60000 ms | PASS |

## Mutation Checks (`M1..M12`)

Caught **12 / 12** (survived: 0, errors: 0).

| ID | Mutation | Target Test(s) | Status |
|---|---|---|---|
| M1 | Remove FOR UPDATE OF tc and drop CHECK (reserved BETWEEN 0 AND capacity) | `TC-CON-01` | **CAUGHT** |
| M2 | Keep CHECK constraint, remove FOR UPDATE OF tc | `TC-CON-01` | **CAUGHT** |
| M3 | Skip idempotency_key pre-check and in-tx claim | `TC-CON-03` | **CAUGHT** |
| M4 | Skip expectedVersion/status check on approve | `TC-CON-05`, `TC-CON-11` | **CAUGHT** |
| M5 | Skip target capacity/health/deadline revalidation at approval | `TC-DSP-03` | **CAUGHT** |
| M6 | Reverse compartment lock order (DESC, one row at a time) in approvePlan | `TC-CON-06` | **CAUGHT** |
| M7 | Commit partial allocations on capacity shortage instead of rolling back | `TC-BKG-03`, `TC-CON-02` | **CAUGHT** |
| M8 | Planner ignores zone compatibility | `TC-PLN-01` | **CAUGHT** |
| M9 | Trust Redis avail cache to grant capacity without PostgreSQL lock | `TC-TRF-05` | **CAUGHT** |
| M10 | Write RESCUE_APPROVED audit_event outside transaction (after COMMIT) | `TC-DSP-01` | **CAUGHT** |
| M11 | Publish alert job to BullMQ before DB outbox commit | `TC-ALT-09` | **CAUGHT** |
| M12 | Allow advisor to inject/modify moves bypassing strict validation | `TC-PLN-ADV-01` | **CAUGHT** |

## Known Gaps & Caveats

- `FR-UI-04` (System Health & DLQ page) is covered by component tests (`SecondaryPages.test.tsx`) and live backend APIs (`/api/console/snapshot`, `/api/system/jobs/:id/retry`); no dedicated Playwright E2E spec is required since it is Priority Could.
- Host port `5173` was occupied by an unrelated external process during the earlier Docker Compose smoke check; the built nginx web container was verified internally on `127.0.0.1:5173/api/health`, and the automated E2E runner uses isolated ports `5055` (API) and `5175` (Web).
