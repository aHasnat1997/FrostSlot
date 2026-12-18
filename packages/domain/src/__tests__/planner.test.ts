import { describe, it } from "vitest";

describe("Rescue planner & advisor validation rules (FR-PLN-01..05)", () => {
  it.todo("TC-PLN-01 [FR-PLN-01]: failed truck with mixed candidates proposes only compatible healthy deadline-safe compartments");
  it.todo("TC-PLN-02 [FR-PLN-02, FR-PLN-03]: several valid options returns at most 3 ranked plans with an explanation each");
  it.todo("TC-PLN-03 [FR-PLN-05]: capacity for 6 of 10 pallets returns partial plan with 4 stranded");
  it.todo("TC-PLN-04 [FR-PLN-05]: no candidate compartment returns no plan and NO_CAPACITY");
  it.todo("TC-PLN-05 [FR-PLN-04]: advisor naming unknown truck is discarded and default ranking used");
  it.todo("TC-PLN-06 [FR-PLN-04]: advisor timeout or bad JSON falls back to default ranking");
});
