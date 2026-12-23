import { applyAdvisorSafely, type RescuePlanDraft } from "@FrostSlot/domain";
import { RunnableLambda } from "@langchain/core/runnables";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { describe, expect, it } from "vitest";

import { LangChainAdvisor } from "../../rescue/ai/langchain-advisor";

const DEADLINE = new Date("2026-12-21T12:38:00.000Z");

const PLANS: RescuePlanDraft[] = [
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

function makeFakeModel(handler: (input: unknown, signal?: AbortSignal) => Promise<unknown>) {
  const base = new FakeListChatModel({ responses: ["stub"] });
  return Object.assign(base, {
    withStructuredOutput: () =>
      RunnableLambda.from(async (input: unknown, config?: { signal?: AbortSignal }) =>
        handler(input, config?.signal),
      ),
  });
}

describe("LangChainAdvisor safety boundary (A6)", () => {
  it("accepts a valid permutation, labels LLM + provider/model, and preserves deterministic moves", async () => {
    const reversed = [PLANS[1]!.planKey, PLANS[0]!.planKey];
    const model = makeFakeModel(async () => ({
      rankedPlanIds: reversed,
      explanations: [
        {
          planKey: PLANS[1]!.planKey,
          explanation: "Splits cargo evenly with low single-truck risk before spoilage.",
        },
        {
          planKey: PLANS[0]!.planKey,
          explanation: "Completes transfer earliest using TRK-01 primarily.",
        },
      ],
    }));

    const advisor = new LangChainAdvisor(model, "ollama", "qwen2.5:1.5b", 1_500);
    const result = await applyAdvisorSafely({
      plans: PLANS,
      advisor,
      timeoutMs: 1_500,
      spoilageDeadline: DEADLINE,
    });

    expect(result.map((p) => p.planKey)).toEqual(reversed);
    expect(result.every((p) => p.advisor === "LLM")).toBe(true);
    expect(result.every((p) => p.advisorModel === "ollama/qwen2.5:1.5b")).toBe(true);
    expect(result[0]!.explanation).toBe(
      "Splits cargo evenly with low single-truck risk before spoilage.",
    );
    expect(result[0]!.moves).toEqual(PLANS[1]!.moves);
    expect(result[1]!.moves).toEqual(PLANS[0]!.moves);
  });

  const invalidCases: Array<{ name: string; output: unknown }> = [
    {
      name: "injected extra move",
      output: {
        rankedPlanIds: PLANS.map((p) => p.planKey),
        moves: [{ toTruckCode: "TRK-GHOST", pallets: 99 }],
      },
    },
    {
      name: "injected extra field",
      output: {
        rankedPlanIds: PLANS.map((p) => p.planKey),
        overrideCapacity: true,
      },
    },
    {
      name: "unknown planKey",
      output: {
        rankedPlanIds: [PLANS[0]!.planKey, "UNKNOWN-KEY"],
      },
    },
    {
      name: "duplicate planKey",
      output: {
        rankedPlanIds: [PLANS[0]!.planKey, PLANS[0]!.planKey],
      },
    },
    {
      name: "missing planKey",
      output: {
        rankedPlanIds: [PLANS[0]!.planKey],
      },
    },
    {
      name: "schema-invalid output",
      output: "not-a-structured-object",
    },
  ];

  for (const tc of invalidCases) {
    it(`falls back to RULES on ${tc.name}`, async () => {
      const model = makeFakeModel(async () => tc.output);
      const advisor = new LangChainAdvisor(model, "gemini", "gemini-3.8-flash", 1_500);
      const result = await applyAdvisorSafely({
        plans: PLANS,
        advisor,
        timeoutMs: 1_500,
        spoilageDeadline: DEADLINE,
      });

      expect(result.map((p) => p.planKey)).toEqual(PLANS.map((p) => p.planKey));
      expect(result.every((p) => p.advisor === "RULES")).toBe(true);
      expect(result.every((p) => p.advisorModel === undefined)).toBe(true);
      expect(result.map((p) => p.moves)).toEqual(PLANS.map((p) => p.moves));
    });
  }

  it("falls back to RULES on timeout and aborts the model call", async () => {
    let aborted = false;
    const model = makeFakeModel(
      (_input, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    );

    const warnings: string[] = [];
    const advisor = new LangChainAdvisor(model, "gemini", "gemini-3.8-flash", 40, (m) =>
      warnings.push(m),
    );
    const result = await applyAdvisorSafely({
      plans: PLANS,
      advisor,
      timeoutMs: 200,
      spoilageDeadline: DEADLINE,
    });

    expect(aborted).toBe(true);
    expect(result.map((p) => p.planKey)).toEqual(PLANS.map((p) => p.planKey));
    expect(result.every((p) => p.advisor === "RULES")).toBe(true);
    expect(warnings.length).toBeGreaterThanOrEqual(1);
  });

  it("falls back to RULES on thrown errors without leaking secrets", async () => {
    const warnings: string[] = [];
    const fakeLeak = `${"AI"}zaFakeSecretForRedactionTest12345`;
    const model = makeFakeModel(async () => {
      throw new Error(`upstream error key=${fakeLeak}`);
    });

    const advisor = new LangChainAdvisor(model, "gemini", "gemini-3.8-flash", 1_500, (m) =>
      warnings.push(m),
    );
    const result = await applyAdvisorSafely({
      plans: PLANS,
      advisor,
      timeoutMs: 1_500,
      spoilageDeadline: DEADLINE,
    });

    expect(result.every((p) => p.advisor === "RULES")).toBe(true);
    expect(warnings[0]).toContain("[REDACTED]");
    expect(warnings[0]).not.toContain(fakeLeak);
  });

  it("falls back to RULES on 429 rate-limit / quota error and logs a warning", async () => {
    const warnings: string[] = [];
    const model = makeFakeModel(async () => {
      const err = new Error("429 RESOURCE_EXHAUSTED: free-tier quota exceeded") as Error & {
        status?: number;
      };
      err.status = 429;
      throw err;
    });

    const advisor = new LangChainAdvisor(model, "gemini", "gemini-3.8-flash", 1_500, (m) =>
      warnings.push(m),
    );
    const result = await applyAdvisorSafely({
      plans: PLANS,
      advisor,
      timeoutMs: 1_500,
      spoilageDeadline: DEADLINE,
    });

    expect(result.map((p) => p.planKey)).toEqual(PLANS.map((p) => p.planKey));
    expect(result.every((p) => p.advisor === "RULES")).toBe(true);
    expect(warnings.some((w) => w.includes("429"))).toBe(true);
  });

  it("requests jsonSchema structured output for ollama and default options for gemini", async () => {
    const calls: Array<{ provider: string; opts: unknown }> = [];
    const makeSpyModel = (provider: string) => {
      const base = new FakeListChatModel({ responses: ["stub"] });
      return Object.assign(base, {
        withStructuredOutput: (_schema: unknown, opts?: unknown) => {
          calls.push({ provider, opts });
          return RunnableLambda.from(async () => ({
            rankedPlanIds: PLANS.map((p) => p.planKey),
            explanations: PLANS.map((p) => ({
              planKey: p.planKey,
              explanation: "Valid ranking.",
            })),
          }));
        },
      });
    };

    const ollamaAdvisor = new LangChainAdvisor(
      makeSpyModel("ollama"),
      "ollama",
      "qwen2.5:1.5b",
      1_500,
    );
    await ollamaAdvisor.rank({ plans: PLANS, spoilageDeadline: DEADLINE });

    const geminiAdvisor = new LangChainAdvisor(
      makeSpyModel("gemini"),
      "gemini",
      "gemini-3.8-flash",
      1_500,
    );
    await geminiAdvisor.rank({ plans: PLANS, spoilageDeadline: DEADLINE });

    expect(calls).toEqual([
      { provider: "ollama", opts: { method: "jsonSchema" } },
      { provider: "gemini", opts: undefined },
    ]);
  });
});
