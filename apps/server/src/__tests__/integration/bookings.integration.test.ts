import { describe, it } from "vitest";

describe("Bookings API & inventory invariants (FR-INV-01..02, FR-BKG-01..04, NFR-REL-03)", () => {
  it.todo("TC-BKG-01 [FR-INV-01, FR-BKG-01]: valid booking returns 201 and increases reserved pallets");
  it.todo("TC-BKG-02 [FR-BKG-02]: split booking across two trucks reserves both compartments");
  it.todo("TC-BKG-03 [FR-BKG-03, FR-BKG-04]: 10 pallets requested with 9 free returns 409 INSUFFICIENT_CAPACITY and changes no rows");
  it.todo("TC-BKG-04 [FR-BKG-04]: invalid pallets (0, -1, 1.5) returns 400");
  it.todo("TC-BKG-05 [FR-BKG-03, NFR-REL-03]: error thrown after first allocation rolls back entire transaction");
  it.todo("TC-BKG-06 [FR-INV-02]: direct DB update beyond capacity is rejected by PostgreSQL CHECK constraint");
});
