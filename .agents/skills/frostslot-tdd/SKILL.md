---
name: frostslot-tdd
description: Rules for building FrostSlot. Use for any feature, bug fix, refactor or test in this repository, especially booking, idempotency, queues, rescue planning or dispatcher decisions, even if the request does not mention tests.
---

# Building FrostSlot

Read `docs/SRS.md` for behavior and `docs/TEST-PLAN.md` for tests. For browser tests also read `docs/E2E-GUIDE.md`.

## Loop
1. Name the requirement ID and test case ID you are working on.
2. Write one failing test. Run it and show the failure.
3. Write the least code that passes. Run it and show the result.
4. Commit red and green separately, then stop for review.

One test at a time keeps each test tied to real behavior.

## Invariants
- PostgreSQL is the source of truth. Redis can reject early but never grants capacity, because its data can be stale or lost.
- Capacity changes happen in one transaction with row locks in ascending compartment ID order, which prevents deadlocks.
- Every queue consumer is safe to run twice, because delivery is at least once.
- An advisor only suggests. Code validates and a human approves.

## Honesty
Never weaken or delete a test to make it pass. If a requirement seems wrong, say so and ask. Report only results you actually ran.
