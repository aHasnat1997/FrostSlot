import {
  advisorResponseSchema,
  type PlanAdvisor,
  type RescuePlanDraft,
} from "@FrostSlot/domain";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

import {
  ADVISOR_PROMPT_TEMPLATE,
  buildAdvisorPromptPayload,
} from "./advisor-prompt";

const REDACT_GOOGLE_KEY_RE = new RegExp("AI" + "za[0-9A-Za-z_-]+", "g");

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/key=[^&\s"']+/gi, "key=[REDACTED]")
    .replace(REDACT_GOOGLE_KEY_RE, "[REDACTED]")
    .slice(0, 200);
}

/**
 * LangChain-backed `PlanAdvisor` using `ChatPromptTemplate` +
 * `model.withStructuredOutput(advisorResponseSchema)`.
 * LangChain is strictly a convenience layer; all outputs still pass through
 * `applyAdvisorSafely()`'s Zod + permutation guard before persistence.
 */
export class LangChainAdvisor implements PlanAdvisor {
  readonly kind = "LLM" as const;
  warmup?: () => Promise<void>;

  constructor(
    private readonly model: BaseChatModel,
    readonly provider: "gemini" | "ollama",
    readonly modelName: string,
    private readonly timeoutMs = 1_500,
    private readonly warn: (message: string) => void = (msg) => console.warn(msg),
  ) {}

  async rank(input: {
    plans: RescuePlanDraft[];
    spoilageDeadline: Date;
    signal?: AbortSignal;
  }): Promise<unknown> {
    const childController = new AbortController();
    const onParentAbort = () => childController.abort();
    if (input.signal) {
      if (input.signal.aborted) {
        childController.abort();
      } else {
        input.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      childController.abort();
    }, this.timeoutMs);

    try {
      const inputPayload = buildAdvisorPromptPayload({
        plans: input.plans,
        spoilageDeadline: input.spoilageDeadline,
      });
      const structuredModel =
        this.provider === "ollama"
          ? this.model.withStructuredOutput(advisorResponseSchema, { method: "jsonSchema" })
          : this.model.withStructuredOutput(advisorResponseSchema);
      const chain = ADVISOR_PROMPT_TEMPLATE.pipe(structuredModel);
      return await chain.invoke(
        { inputPayload },
        { signal: childController.signal },
      );
    } catch (err) {
      this.warn(
        `AI advisor (${this.provider}/${this.modelName}) failed; falling back to RULES: ${sanitizeErrorMessage(err)}`,
      );
      throw err;
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener("abort", onParentAbort);
      }
    }
  }
}
