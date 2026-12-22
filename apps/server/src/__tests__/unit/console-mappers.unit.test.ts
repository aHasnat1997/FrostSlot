import { describe, expect, it } from "vitest";

import { formatAuditSummary } from "../../console/console-mappers";

describe("console-mappers audit summary formatting", () => {
  it("U7: formats aggregated IDEMPOTENT_REPLAY_BATCH audit row", () => {
    expect(
      formatAuditSummary(
        "IDEMPOTENT_REPLAY_BATCH",
        { idempotencyKey: "bk-retry-123", replayCount: 9 },
        null,
      ),
    ).toBe("Idempotent replays ×9 for key bk-retry-123.");
  });
});
