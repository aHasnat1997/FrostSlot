import { describe, it } from "vitest";

describe("Alerts, outbox & worker orchestration (FR-IDM-04, FR-ALT-01..05, NFR-REL-02, NFR-REL-04)", () => {
  it.todo("TC-ALT-01 [FR-ALT-01]: valid alert returns 202 and stores alert and outbox rows in one transaction");
  it.todo("TC-ALT-02 [FR-IDM-04]: same eventId submitted twice creates one incident");
  it.todo("TC-ALT-03 [FR-ALT-04]: two different alerts for one truck keep one open incident");
  it.todo("TC-ALT-04 [FR-ALT-02, NFR-REL-02]: queue unavailable then restored processes stored alert");
  it.todo("TC-ALT-05 [FR-ALT-02, NFR-REL-04]: job delivered twice produces one set of plans");
  it.todo("TC-ALT-06 [FR-ALT-03]: job that always fails is retried with backoff then dead-lettered");
  it.todo("TC-ALT-07 [FR-ALT-05]: cooling failure blocks new bookings on that truck");
});
