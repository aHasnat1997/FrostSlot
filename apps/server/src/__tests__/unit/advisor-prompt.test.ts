import { applyAdvisorSafely, type RescuePlanDraft } from "@FrostSlot/domain";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { RunnableLambda } from "@langchain/core/runnables";
import { describe, expect, it, vi } from "vitest";

import {
  ADVISOR_PROMPT_TEMPLATE,
  buildAdvisorPromptPayload,
} from "../../rescue/ai/advisor-prompt";
import { LangChainAdvisor } from "../../rescue/ai/langchain-advisor";

const SPOILAGE_DEADLINE = new Date("2026-12-21T12:38:00.000Z");

const SAMPLE_PLANS: RescuePlanDraft[] = [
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

describe("LangChainAdvisor & deterministic prompt (A2)", () => {
  it("builds a byte-identical prompt payload containing only validated plan fields", async () => {
    const first = buildAdvisorPromptPayload({
      plans: SAMPLE_PLANS,
      spoilageDeadline: SPOILAGE_DEADLINE,
    });
    const second = buildAdvisorPromptPayload({
      plans: SAMPLE_PLANS,
      spoilageDeadline: SPOILAGE_DEADLINE,
    });
    expect(first).toBe(second);

    const parsed = JSON.parse(first) as {
      spoilageDeadline: string;
      plans: Array<Record<string, unknown>>;
    };
    expect(parsed.spoilageDeadline).toBe(SPOILAGE_DEADLINE.toISOString());
    expect(parsed.plans).toHaveLength(2);
    for (const p of parsed.plans) {
      expect(Object.keys(p).sort()).toEqual([
        "doneBy",
        "moves",
        "palletsStranded",
        "planKey",
        "spareSlots",
        "strategy",
      ]);
    }

    const msg1 = await ADVISOR_PROMPT_TEMPLATE.formatMessages({ inputPayload: first });
    const msg2 = await ADVISOR_PROMPT_TEMPLATE.formatMessages({ inputPayload: second });
    expect(msg1.map((m) => [m.type, m.content])).toEqual(msg2.map((m) => [m.type, m.content]));

    const systemText = String(msg1[0]!.content).toLowerCase();
    expect(systemText).toContain("spoilage risk");
    expect(systemText).toContain("fewer trucks");
    expect(systemText).toContain("spare capacity");
    expect(systemText).toContain("one-sentence explanation");
  });

  it("pipes prompt through model.withStructuredOutput, forwards AbortSignal, and applies LLM metadata", async () => {
    const reversed = [SAMPLE_PLANS[1]!.planKey, SAMPLE_PLANS[0]!.planKey];
    let seenSignal: AbortSignal | undefined;

    const withStructuredOutput = vi.fn().mockReturnValue(
      RunnableLambda.from(async (_input: unknown, config?: { signal?: AbortSignal }) => {
        seenSignal = config?.signal;
        return {
          rankedPlanIds: reversed,
          explanations: [
            {
              planKey: SAMPLE_PLANS[1]!.planKey,
              explanation: "Balances cargo evenly across two trucks while beating spoilage.",
            },
            {
              planKey: SAMPLE_PLANS[0]!.planKey,
              explanation: "Finishes fastest with heavier loading on TRK-01.",
            },
          ],
        };
      }),
    );

    const fakeModel = { withStructuredOutput } as unknown as BaseChatModel;
    const advisor = new LangChainAdvisor(fakeModel, "gemini", "gemini-3.8-flash", 1_500);

    expect(advisor.kind).toBe("LLM");
    expect(advisor.provider).toBe("gemini");
    expect(advisor.modelName).toBe("gemini-3.8-flash");

    const ranked = await applyAdvisorSafely({
      plans: SAMPLE_PLANS,
      advisor,
      timeoutMs: 1_500,
      spoilageDeadline: SPOILAGE_DEADLINE,
    });

    expect(withStructuredOutput).toHaveBeenCalledTimes(1);
    expect(seenSignal).toBeDefined();
    expect(ranked.map((p) => p.planKey)).toEqual(reversed);
    expect(ranked.every((p) => p.advisor === "LLM")).toBe(true);
    expect(ranked.every((p) => p.advisorModel === "gemini/gemini-3.8-flash")).toBe(true);
    expect(ranked[0]!.explanation).toBe(
      "Balances cargo evenly across two trucks while beating spoilage.",
    );
    expect(ranked[0]!.moves).toEqual(SAMPLE_PLANS[1]!.moves);
  });
});
