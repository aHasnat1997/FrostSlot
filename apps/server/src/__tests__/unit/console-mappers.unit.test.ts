import { describe, expect, it } from "vitest";

import { formatAllocationSummary, formatAuditSummary } from "../../console/console-mappers";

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

  it("U9: formats single and split booking allocations without (+N) suffix", () => {
    expect(formatAllocationSummary([{ truckCode: "TRK-06", pallets: 1 }])).toBe("on TRK-06");
    expect(
      formatAllocationSummary([
        { truckCode: "TRK-01", pallets: 6 },
        { truckCode: "TRK-04", pallets: 2 },
      ]),
    ).toBe("split TRK-01 ×6, TRK-04 ×2");

    const single = formatAuditSummary(
      "BOOKING_CREATED",
      { shipmentCode: "SHP-2001", pallets: 1, zone: "CHILLED", allocations: [{ truckCode: "TRK-06", pallets: 1 }] },
      null,
    );
    expect(single).toBe("Booked SHP-2001 (1 CHILLED pallet) on TRK-06.");
    expect(single).not.toContain("(+");

    const split = formatAuditSummary(
      "BOOKING_CREATED",
      {
        shipmentCode: "SHP-2002",
        pallets: 8,
        zone: "CHILLED",
        allocations: [
          { truckCode: "TRK-01", pallets: 6 },
          { truckCode: "TRK-04", pallets: 2 },
        ],
      },
      null,
    );
    expect(split).toBe("Booked SHP-2002 (8 CHILLED pallets) split TRK-01 ×6, TRK-04 ×2.");
    expect(split).not.toContain("(+");
  });
});
