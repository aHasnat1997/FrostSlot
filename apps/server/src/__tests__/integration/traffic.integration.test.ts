import { describe, it } from "vitest";

describe("Traffic control & Redis fail-open resilience (FR-TRF-01..03, NFR-REL-01, NFR-REL-05)", () => {
  it.todo("TC-TRF-01 [FR-TRF-01]: requests over partner rate limit return 429 RATE_LIMITED with Retry-After");
  it.todo("TC-TRF-02 [FR-TRF-02]: cached sold-out lane returns 409 without opening a booking transaction");
  it.todo("TC-TRF-03 [FR-TRF-02]: freeing capacity invalidates sold-out cache and allows booking");
  it.todo("TC-TRF-04 [NFR-REL-01, NFR-REL-05]: with Redis stopped, booking still works via PostgreSQL and fails fast");
});
