import type { RescuePlanDraft } from "@FrostSlot/domain";
import { ChatPromptTemplate } from "@langchain/core/prompts";

/**
 * Deterministic prompt instructing the LLM to ONLY reorder already-validated
 * rescue plans and write a concise one-sentence explanation per plan.
 * The model never receives mutation capability and never computes moves.
 */
export const ADVISOR_PROMPT_TEMPLATE = ChatPromptTemplate.fromMessages([
  [
    "system",
    [
      "You are a cold-chain rescue plan ranker for FrostSlot.",
      "Every candidate plan in the input JSON has already been deterministically validated for truck capacity, zone compatibility, lane, health, and ETA.",
      "You must ONLY reorder the provided planKey values and provide a one-sentence explanation for each plan.",
      "Never invent, omit, duplicate, or modify any planKey, truck, pallet count, or move.",
      "Ranking priority:",
      "1. Lowest spoilage risk first (fewest palletsStranded, then earliest doneBy relative to spoilageDeadline).",
      "2. Fewer trucks used.",
      "3. Most remaining spare capacity (spareSlots).",
      "Return strictly rankedPlanIds (an exact 1-to-1 permutation of the input planKey values) and explanations (one {{ planKey, explanation }} entry per plan).",
    ].join("\n"),
  ],
  ["human", "{inputPayload}"],
]);

/**
 * Builds a deterministic JSON payload containing only the fields needed to
 * rank and explain validated plans (`planKey`, `strategy`, `moves`, `doneBy`,
 * `spareSlots`, `palletsStranded`) plus the incident `spoilageDeadline`.
 */
export function buildAdvisorPromptPayload(input: {
  plans: RescuePlanDraft[];
  spoilageDeadline: Date;
}): string {
  const payload = {
    spoilageDeadline: input.spoilageDeadline.toISOString(),
    plans: input.plans.map((plan) => ({
      planKey: plan.planKey,
      strategy: plan.strategy,
      moves: plan.moves.map((move) => ({
        toTruckCode: move.toTruckCode,
        pallets: move.pallets,
      })),
      doneBy: plan.doneBy.toISOString(),
      spareSlots: plan.spareSlots,
      palletsStranded: plan.palletsStranded,
    })),
  };

  return JSON.stringify(payload);
}
