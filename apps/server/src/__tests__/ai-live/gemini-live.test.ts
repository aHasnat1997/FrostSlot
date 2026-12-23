import { applyAdvisorSafely, type RescuePlanDraft } from "@FrostSlot/domain";
import { describe, expect, it } from "vitest";

import {
  createPlanAdvisor,
  DEFAULT_GEMINI_MODEL,
} from "../../rescue/ai/advisor-factory";

const hasGeminiKey = Boolean(process.env.GEMINI_API_KEY?.trim());

describe.skipIf(!hasGeminiKey)("Live Gemini advisor smoke test (manual only, never CI)", () => {
  it("ranks two validated rescue plans via live Gemini with one-sentence explanations", async () => {
    const deadline = new Date("2026-12-21T12:38:00.000Z");
    const plans: RescuePlanDraft[] = [
      {
        planKey: "FASTEST:TRK-01:6|TRK-04:2",
        strategy: "FASTEST",
        advisor: "RULES",
        trucksUsed: ["TRK-01", "TRK-04"],
        palletsTotal: 8,
        palletsPlaced: 8,
        palletsStranded: 0,
        fullRescue: true,
        doneBy: new Date("2026-12-21T12:18:00.000Z"),
        spareSlots: 2,
        score: 790.5,
        explanation: "Deterministic fastest plan",
        moves: [
          { fromAllocationId: "1", shipmentId: "1", toCompartmentId: "1", toTruckCode: "TRK-01", pallets: 6 },
          { fromAllocationId: "2", shipmentId: "2", toCompartmentId: "4", toTruckCode: "TRK-04", pallets: 2 },
        ],
      },
      {
        planKey: "BALANCED:TRK-01:4|TRK-04:4",
        strategy: "BALANCED",
        advisor: "RULES",
        trucksUsed: ["TRK-01", "TRK-04"],
        palletsTotal: 8,
        palletsPlaced: 8,
        palletsStranded: 0,
        fullRescue: true,
        doneBy: new Date("2026-12-21T12:22:00.000Z"),
        spareSlots: 2,
        score: 787.2,
        explanation: "Deterministic balanced plan",
        moves: [
          { fromAllocationId: "1", shipmentId: "1", toCompartmentId: "1", toTruckCode: "TRK-01", pallets: 4 },
          { fromAllocationId: "2", shipmentId: "2", toCompartmentId: "4", toTruckCode: "TRK-04", pallets: 4 },
        ],
      },
    ];

    const advisor = await createPlanAdvisor({
      AI_PROVIDER: "gemini",
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GEMINI_MODEL: process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL,
      AI_TIMEOUT_MS: Number(process.env.AI_TIMEOUT_MS ?? 8_000),
    });

    const ranked = await applyAdvisorSafely({
      plans,
      advisor,
      timeoutMs: Number(process.env.AI_TIMEOUT_MS ?? 8_000),
      spoilageDeadline: deadline,
    });

    expect(ranked.map((p) => p.planKey).sort()).toEqual(plans.map((p) => p.planKey).sort());
    expect(ranked.every((p) => p.advisor === "LLM")).toBe(true);
    expect(ranked.every((p) => Boolean(p.advisorModel?.startsWith("gemini/")))).toBe(true);
    expect(ranked.every((p) => p.explanation.length > 0)).toBe(true);
  });
});
