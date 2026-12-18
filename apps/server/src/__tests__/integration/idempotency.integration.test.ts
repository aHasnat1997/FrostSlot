import { describe, it } from "vitest";

describe("Booking idempotency (FR-IDM-01..03, FR-TRF-03)", () => {
  it.todo("TC-IDM-01 [FR-IDM-01]: same key and body twice returns same shipment and books once");
  it.todo("TC-IDM-02 [FR-IDM-02]: same key with different body returns 422 KEY_REUSED");
  it.todo("TC-IDM-03 [FR-IDM-01, FR-TRF-03]: retry after success on a now-full lane returns original 201, not 409");
  it.todo("TC-IDM-04 [FR-IDM-01]: same key from two different partners creates two shipments");
});
