import { describe, it } from "vitest";

describe("Dispatcher decisions & audit trail (FR-DSP-01..05, FR-AUD-01)", () => {
  it.todo("TC-DSP-01 [FR-DSP-01, FR-DSP-02, FR-AUD-01]: approving a valid plan moves cargo and writes audit event in same transaction");
  it.todo("TC-DSP-02 [FR-DSP-03]: stale expectedVersion returns 409 VERSION_CONFLICT and changes nothing");
  it.todo("TC-DSP-03 [FR-DSP-02]: target compartment filled after planning returns 409 PLAN_STALE, rolls back, and triggers replan");
  it.todo("TC-DSP-04 [FR-DSP-04]: override before pickup releases old space and reserves new space atomically");
  it.todo("TC-DSP-05 [FR-DSP-04]: override after pickup returns 409 ALREADY_PICKED_UP");
  it.todo("TC-DSP-06 [FR-DSP-05]: approving a partial rescue plan without explicit confirmation is rejected");
});
