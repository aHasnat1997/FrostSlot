import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPlanAdvisor,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OLLAMA_MODEL,
} from "../../rescue/ai/advisor-factory";

describe("createPlanAdvisor factory (A3)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses Gemini when AI_PROVIDER=auto and GEMINI_API_KEY is set", async () => {
    const logs: string[] = [];
    const advisor = await createPlanAdvisor(
      {
        AI_PROVIDER: "auto",
        GEMINI_API_KEY: "test-placeholder-key-not-real",
        OLLAMA_URL: "http://127.0.0.1:11434",
      },
      { logger: (m) => logs.push(m) },
    );

    expect(advisor.kind).toBe("LLM");
    expect(advisor.provider).toBe("gemini");
    expect(advisor.modelName).toBe(DEFAULT_GEMINI_MODEL);
    expect(logs).toContain(`AI advisor: gemini (${DEFAULT_GEMINI_MODEL})`);
    advisor.dispose?.();
  });

  it("uses Ollama when AI_PROVIDER=auto, no Gemini key, and /api/tags reports model ready", async () => {
    const logs: string[] = [];
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify({ models: [{ name: DEFAULT_OLLAMA_MODEL }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const advisor = await createPlanAdvisor(
      {
        AI_PROVIDER: "auto",
        OLLAMA_URL: "http://127.0.0.1:11434",
      },
      { fetchFn, logger: (m) => logs.push(m) },
    );

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(advisor.kind).toBe("LLM");
    expect(advisor.provider).toBe("ollama");
    expect(advisor.modelName).toBe(DEFAULT_OLLAMA_MODEL);
    expect(logs).toContain(`AI advisor: ollama (${DEFAULT_OLLAMA_MODEL})`);
    advisor.dispose?.();
  });

  it("falls back to RULES when neither Gemini key nor Ollama is reachable, then re-probes every 60s", async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    let ollamaUp = false;
    const fetchFn = vi.fn(async () => {
      if (!ollamaUp) {
        throw new Error("ECONNREFUSED");
      }
      return new Response(JSON.stringify({ models: [{ name: DEFAULT_OLLAMA_MODEL }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const advisor = await createPlanAdvisor(
      {
        AI_PROVIDER: "auto",
        OLLAMA_URL: "http://127.0.0.1:11434",
      },
      { fetchFn, logger: (m) => logs.push(m), reprobeIntervalMs: 60_000 },
    );

    expect(advisor.kind).toBe("RULES");
    expect(advisor.provider).toBe("rules");
    expect(logs[0]).toContain("AI advisor: rules");

    ollamaUp = true;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(advisor.kind).toBe("LLM");
    expect(advisor.provider).toBe("ollama");
    expect(advisor.modelName).toBe(DEFAULT_OLLAMA_MODEL);
    expect(logs).toContain(`AI advisor: ollama (${DEFAULT_OLLAMA_MODEL})`);
    advisor.dispose?.();
  });

  it("always returns RULES when AI_PROVIDER=rules even if GEMINI_API_KEY is set", async () => {
    const logs: string[] = [];
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const advisor = await createPlanAdvisor(
      {
        AI_PROVIDER: "rules",
        GEMINI_API_KEY: "test-placeholder-key-not-real",
        OLLAMA_URL: "http://127.0.0.1:11434",
      },
      { fetchFn, logger: (m) => logs.push(m) },
    );

    expect(advisor.kind).toBe("RULES");
    expect(advisor.provider).toBe("rules");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(logs).toContain("AI advisor: rules (forced by AI_PROVIDER=rules)");
    advisor.dispose?.();
  });
});
