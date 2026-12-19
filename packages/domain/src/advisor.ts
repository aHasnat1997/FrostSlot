/**
 * Strict AI advisor validation boundary (`FR-PLN-04`).
 * An advisor may ONLY reorder already-validated deterministic plans (strict
 * 1-to-1 permutation of `planKey`s). Any timeout, invalid JSON, extra field,
 * unknown ID, or move injection is discarded and deterministic `RULES` ranking is used.
 */

import * as z from "zod";

import type { RescuePlanDraft } from "./planner";

const advisorResponseSchema = z
  .object({
    rankedPlanIds: z.array(z.string().min(1)).min(1),
    explanations: z.record(z.string(), z.string().min(1)).optional(),
  })
  .strict();

export interface PlanAdvisor {
  readonly kind?: "RULES" | "LLM";
  rank(input: { plans: RescuePlanDraft[]; spoilageDeadline: Date }): Promise<unknown>;
}

/** Default local deterministic advisor requiring zero external API keys (`CON-04`). */
export const LocalDeterministicAdvisor: PlanAdvisor = {
  kind: "RULES",
  async rank({ plans }) {
    return { rankedPlanIds: plans.map((p) => p.planKey) };
  },
};

export async function applyAdvisorSafely(input: {
  plans: RescuePlanDraft[];
  advisor: PlanAdvisor;
  timeoutMs?: number;
  spoilageDeadline: Date;
}): Promise<RescuePlanDraft[]> {
  const { plans, advisor, spoilageDeadline } = input;
  const timeoutMs = input.timeoutMs ?? 2_000;

  if (plans.length <= 1) {
    return plans.map((p) => ({ ...p, advisor: "RULES" }));
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let raw: unknown;
  try {
    raw = await Promise.race([
      advisor.rank({ plans, spoilageDeadline }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Advisor timed out")), timeoutMs);
      }),
    ]);
  } catch {
    return plans.map((p) => ({ ...p, advisor: "RULES" }));
  } finally {
    if (timer) clearTimeout(timer);
  }

  const parsed = advisorResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return plans.map((p) => ({ ...p, advisor: "RULES" }));
  }

  const byKey = new Map(plans.map((p) => [p.planKey, p]));
  const ids = parsed.data.rankedPlanIds;
  if (ids.length !== plans.length) {
    return plans.map((p) => ({ ...p, advisor: "RULES" }));
  }

  const seen = new Set<string>();
  const reordered: RescuePlanDraft[] = [];
  for (const id of ids) {
    if (seen.has(id) || !byKey.has(id)) {
      return plans.map((p) => ({ ...p, advisor: "RULES" }));
    }
    seen.add(id);
    const plan = byKey.get(id)!;
    reordered.push({
      ...plan,
      advisor: advisor.kind ?? "LLM",
      explanation: parsed.data.explanations?.[id] ?? plan.explanation,
    });
  }

  return reordered;
}
