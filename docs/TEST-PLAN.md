# FrostSlot: Test Plan (TDD)

## How to work

All test cases are listed here up front. **Implement them one at a time**: write one test, run it, see it fail for the right reason, write the least code to pass, commit. Refactor at review time. Writing every test file first leads to tests of imagined code.

1. Add all cases of a suite as `it.todo("TC-… …")`.
2. Turn one todo into a real test.
3. Commit red (`test: TC-BKG-03`), then green (`feat: TC-BKG-03`).

Each suite's commits show the reviewer that tests came first.

## Test levels and seams

| Level | Seam under test | Infrastructure |
|---|---|---|
| Unit | Allocation, planner and validator functions | None |
| Integration | HTTP API and service methods | Real PostgreSQL and Redis |
| Concurrency | HTTP API under parallel load | Real PostgreSQL and Redis |
| E2E | Browser against the whole Compose stack | Everything |

## Rules
- Do not mock Prisma, PostgreSQL, Redis or BullMQ.
- Expected values are literals taken from the SRS, never recalculated the way the code does it.
- Each test creates its own data and resets it.
- Pass a clock in; do not depend on today's date.
- No fixed sleeps. Poll with a timeout.

## Unit suites

| ID | Given / when | Expect |
|---|---|---|
| TC-ALC-01 | 5 pallets, free 3 and 4 | 3 + 2 |
| TC-ALC-02 | 8 pallets, free 3 and 4 | Rejected, no allocation |
| TC-ALC-03 | Wrong zone or lane has space | Not used |
| TC-ALC-04 | Arrival after deadline | Not used |
| TC-PLN-01 | Failed truck, mixed candidates | Only compatible and healthy ones |
| TC-PLN-02 | Several valid options | At most 3, ranked, each explained |
| TC-PLN-03 | Capacity for 6 of 10 | Partial plan, 4 stranded |
| TC-PLN-04 | No candidate | No plan, `NO_CAPACITY` |
| TC-PLN-05 | Advisor names unknown truck | Output discarded, default ranking used |
| TC-PLN-06 | Advisor times out or returns bad JSON | Default ranking used |

## Integration suites

| ID | Given / when | Expect |
|---|---|---|
| TC-BKG-01 | Valid booking | 201, reserved increases |
| TC-BKG-02 | Needs two trucks | Both reserved |
| TC-BKG-03 | 10 pallets, 9 free | 409, no row changed |
| TC-BKG-04 | Invalid pallets (0, -1, 1.5) | 400 |
| TC-BKG-05 | Error thrown after first allocation | Full rollback |
| TC-BKG-06 | Direct update beyond capacity | Database rejects it |
| TC-IDM-01 | Same key and body twice | Same shipment, booked once |
| TC-IDM-02 | Same key, other body | 422 |
| TC-IDM-03 | Retry after success on a now-full lane | Original 201, not 409 |
| TC-IDM-04 | Same key, two partners | Two shipments |
| TC-TRF-01 | Over the rate limit | 429 with `Retry-After` |
| TC-TRF-02 | Cached sold-out lane | 409 without a transaction |
| TC-TRF-03 | Capacity freed | Cache invalidated, booking succeeds |
| TC-TRF-04 | Redis stopped | Booking still works |
| TC-ALT-01 | Valid alert | 202, alert and outbox rows exist |
| TC-ALT-02 | Same `eventId` twice | One incident |
| TC-ALT-03 | Two different alerts, one truck | One open incident |
| TC-ALT-04 | Queue unavailable, then restored | Alert processed |
| TC-ALT-05 | Job delivered twice | One set of plans |
| TC-ALT-06 | Job always fails | Retried, then dead-lettered |
| TC-ALT-07 | Cooling failure | Truck takes no new bookings |
| TC-DSP-01 | Approve a valid plan | Cargo moved, audit written |
| TC-DSP-02 | Old `expectedVersion` | 409, nothing changes |
| TC-DSP-03 | Target filled after planning | `PLAN_STALE`, full rollback, replan |
| TC-DSP-04 | Override before pickup | Old space released, new reserved |
| TC-DSP-05 | Override after pickup | 409 |
| TC-DSP-06 | Partial plan without confirmation | Rejected |

## Concurrency suites

Run each 10 times in a row. After every one, assert the invariant: for every compartment, `0 <= reserved <= capacity` and `reserved` equals the sum of its active allocations.

| ID | Load | Expect |
|---|---|---|
| TC-CON-01 | 500 one-pallet bookings, 10 slots | 10 × 201, 490 × 409 |
| TC-CON-02 | 20 bookings of 6 pallets, 20 slots over 2 trucks | 3 succeed, 2 slots free |
| TC-CON-03 | Same key, 20 at once | One shipment |
| TC-CON-04 | Same alert, 20 at once | One incident |
| TC-CON-05 | Two approvals, same version | One 200, one 409 |
| TC-CON-06 | Rescue approval against new bookings | No oversell, no deadlock |
| TC-CON-07 | Bookings across overlapping compartments | No deadlock error |

Use distinct partner IDs, or raise the rate limit in the test environment, so the limiter does not hide the result.

**Prove the tests work:** remove `FOR UPDATE` and drop the CHECK constraint on a scratch branch. TC-CON-01 should fail. Restore both and note this in the README.

## Traceability

| Requirement | Tests |
|---|---|
| FR-INV-01, 02 | BKG-01, BKG-06, CON-01 |
| FR-BKG-01 to 04 | ALC-01 to 04, BKG-01 to 05, CON-02 |
| FR-IDM-01 to 04 | IDM-01 to 04, ALT-02, CON-03, CON-04 |
| FR-TRF-01 to 03 | TRF-01 to 03, IDM-03 |
| FR-ALT-01 to 05 | ALT-01 to 07 |
| FR-PLN-01 to 05 | PLN-01 to 06 |
| FR-DSP-01 to 05 | DSP-01 to 06, CON-05, CON-06 |
| FR-AUD-01 | DSP-01 |
| FR-UI-01, 02 | E2E-01 to 08 |
| NFR-PERF-01, 02 | CON-01 |
| NFR-PERF-03 | E2E-04 |
| NFR-REL-01, 02, 05 | TRF-04, ALT-04 |
| NFR-REL-03 | BKG-05 |
| NFR-REL-04 | ALT-05 |
