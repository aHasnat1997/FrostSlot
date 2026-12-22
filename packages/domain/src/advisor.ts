/**
 * Strict AI advisor validation boundary (`FR-PLN-04`).
 * An advisor may ONLY reorder already-validated deterministic plans (strict
 * 1-to-1 permutation of `planKey`s) and attach one-sentence explanations. Any
 * timeout, invalid JSON, extra field, unknown ID, or move injection is
 * discarded and deterministic `RULES` ranking is used.
 */

import * as z from "zod";

import type { RescuePlanDraft } from "./planner";

export const advisorExplanationItemSchema = z
  .object({
    planKey: z.string().min(1),
    explanation: z.string().min(1),
  })
  .strict();

export const advisorResponseSchema = z
  .object({
    rankedPlanIds: z.array(z.string().min(1)).min(1),
    explanations: z.array(advisorExplanationItemSchema).optional(),
  })
  .strict();

export type AdvisorResponse = z.infer<typeof advisorResponseSchema>;
export type AdvisorProvider = "gemini" | "ollama" | "rules";

export interface PlanAdvisor {
  readonly kind?: "RULES" | "LLM";
  readonly provider?: AdvisorProvider;
  readonly modelName?: string;
  rank(input: {
    plans: RescuePlanDraft[];
    spoilageDeadline: Date;
    signal?: AbortSignal;
  }): Promise<unknown>;
  warmup?(): Promise<void>;
  dispose?(): void;
}

/** Default local deterministic advisor requiring zero external API keys (`CON-04`). */
export const LocalDeterministicAdvisor: PlanAdvisor = {
  kind: "RULES",
  provider: "rules",
  async rank({ plans }) {
    return { rankedPlanIds: plans.map((p) => p.planKey) };
  },
};

function rulesFallback(plans: RescuePlanDraft[]): RescuePlanDraft[] {
  return plans.map((p) => ({
    ...p,
    advisor: "RULES",
    advisorModel: undefined,
  }));
}

export async function applyAdvisorSafely(input: {
  plans: RescuePlanDraft[];
  advisor: PlanAdvisor;
  timeoutMs?: number;
  spoilageDeadline: Date;
}): Promise<RescuePlanDraft[]> {
  const { plans, advisor, spoilageDeadline } = input;
  const timeoutMs = input.timeoutMs ?? 2_000;

  if (plans.length === 0) {
    return [];
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raw: unknown;
  try {
    raw = await Promise.race([
      advisor.rank({ plans, spoilageDeadline, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Advisor timed out"));
        }, timeoutMs);
      }),
    ]);
  } catch {
    return rulesFallback(plans);
  } finally {
    if (timer) clearTimeout(timer);
    controller.abort();
  }

  const parsed = advisorResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return rulesFallback(plans);
  }

  const byKey = new Map(plans.map((p) => [p.planKey, p]));
  const ids = parsed.data.rankedPlanIds;
  if (ids.length !== plans.length) {
    return rulesFallback(plans);
  }

  const explanationByKey = new Map(
    (parsed.data.explanations ?? []).map((item) => [item.planKey, item.explanation]),
  );

  const effectiveKind = advisor.kind ?? "LLM";
  const advisorModel =
    effectiveKind === "LLM" && advisor.provider && advisor.modelName
      ? `${advisor.provider}/${advisor.modelName}`
      : undefined;

  const seen = new Set<string>();
  const reordered: RescuePlanDraft[] = [];
  for (const id of ids) {
    if (seen.has(id) || !byKey.has(id)) {
      return rulesFallback(plans);
    }
    seen.add(id);
    const plan = byKey.get(id)!;
    reordered.push({
      ...plan,
      advisor: effectiveKind,
      ...(advisorModel ? { advisorModel } : { advisorModel: undefined }),
      explanation: explanationByKey.get(id) ?? plan.explanation,
    });
  }

  return reordered;
}
