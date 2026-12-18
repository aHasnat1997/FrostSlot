import { describe, it } from "vitest";

describe("Concurrency & capacity invariants (FR-INV-02, FR-BKG-02..03, FR-IDM-03..04, FR-DSP-03, NFR-PERF-01..02)", () => {
  it.todo("TC-CON-01 [FR-INV-02, NFR-PERF-01, NFR-PERF-02]: 500 concurrent 1-pallet bookings on 10 slots -> 10x201, 490x409, no 5xx, p95 < 1s (10 runs)");
  it.todo("TC-CON-02 [FR-BKG-02, FR-BKG-03]: 20 concurrent 6-pallet bookings on 20 slots over 2 trucks -> 3 succeed, 2 free (10 runs)");
  it.todo("TC-CON-03 [FR-IDM-03]: 20 concurrent bookings with same key -> one shipment (10 runs)");
  it.todo("TC-CON-04 [FR-IDM-04]: 20 concurrent alerts with same eventId -> one incident (10 runs)");
  it.todo("TC-CON-05 [FR-DSP-03]: two concurrent approvals on same version -> one 200, one 409 (10 runs)");
  it.todo("TC-CON-06 [FR-INV-02, FR-DSP-02]: rescue approval racing against new bookings -> no oversell, no deadlock (10 runs)");
  it.todo("TC-CON-07 [FR-BKG-02]: concurrent bookings across overlapping compartments -> no deadlock error (10 runs)");
});
