import {
  LocalDeterministicAdvisor,
  type PlanAdvisor,
  type RescuePlanDraft,
} from "@FrostSlot/domain";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOllama } from "@langchain/ollama";

import { LangChainAdvisor } from "./langchain-advisor";

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_OLLAMA_MODEL = "qwen2.5:1.5b";
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
export const DEFAULT_AI_TIMEOUT_MS = 4_000;
export const DEFAULT_OLLAMA_KEEP_ALIVE = "15m";
const OLLAMA_PROBE_TIMEOUT_MS = 1_000;
const OLLAMA_WARMUP_TIMEOUT_MS = 25_000;
const DEFAULT_REPROBE_INTERVAL_MS = 60_000;

export interface AdvisorEnvConfig {
  AI_PROVIDER?: "auto" | "gemini" | "ollama" | "rules";
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  OLLAMA_URL?: string;
  OLLAMA_MODEL?: string;
  AI_TIMEOUT_MS?: number;
}

export interface CreatePlanAdvisorDeps {
  fetchFn?: typeof fetch;
  logger?: (message: string) => void;
  reprobeIntervalMs?: number;
}

function modelMatches(candidate: string | undefined, target: string): boolean {
  if (!candidate) return false;
  if (candidate === target) return true;
  if (!target.includes(":") && candidate.startsWith(`${target}:`)) return true;
  return false;
}

/**
 * Probes an Ollama server (`GET /api/tags`) within `timeoutMs` (default 1 s)
 * to confirm both connectivity and that the requested model is downloaded.
 */
export async function probeOllamaReady(
  ollamaUrl: string,
  modelName: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = OLLAMA_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const endpoint = `${ollamaUrl.replace(/\/+$/, "")}/api/tags`;
    const res = await fetchFn(endpoint, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    if (!Array.isArray(data.models)) return true;
    return data.models.some(
      (entry) => modelMatches(entry.name, modelName) || modelMatches(entry.model, modelName),
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function createGeminiAdvisor(
  apiKey: string,
  modelName: string,
  timeoutMs: number,
): LangChainAdvisor {
  const model = new ChatGoogleGenerativeAI({
    apiKey,
    model: modelName,
    temperature: 0,
    maxRetries: 0,
  });
  return new LangChainAdvisor(model, "gemini", modelName, timeoutMs);
}

/**
 * Sends a tiny non-blocking `/api/chat` call so Ollama loads the model into
 * memory with `keep_alive: "15m"` before the first real incident arrives.
 */
export async function warmOllamaModel(
  ollamaUrl: string,
  modelName: string,
  fetchFn: typeof fetch = fetch,
  logger: (message: string) => void = (msg) => console.log(msg),
  timeoutMs = OLLAMA_WARMUP_TIMEOUT_MS,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const endpoint = `${ollamaUrl.replace(/\/+$/, "")}/api/chat`;
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: modelName,
        messages: [{ role: "user", content: "ok" }],
        options: { num_predict: 1 },
        keep_alive: DEFAULT_OLLAMA_KEEP_ALIVE,
        stream: false,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return false;
    logger(`AI advisor: warmed Ollama model ${modelName} (keep_alive=${DEFAULT_OLLAMA_KEEP_ALIVE})`);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function createOllamaAdvisor(
  baseUrl: string,
  modelName: string,
  timeoutMs: number,
  fetchFn: typeof fetch = fetch,
  logger: (message: string) => void = (msg) => console.log(msg),
): LangChainAdvisor {
  const model = new ChatOllama({
    baseUrl,
    model: modelName,
    temperature: 0,
    maxRetries: 0,
    keepAlive: DEFAULT_OLLAMA_KEEP_ALIVE,
  });
  const advisor = new LangChainAdvisor(model, "ollama", modelName, timeoutMs);
  advisor.warmup = async () => {
    await warmOllamaModel(baseUrl, modelName, fetchFn, logger);
  };
  return advisor;
}

class ReloadablePlanAdvisor implements PlanAdvisor {
  private active: PlanAdvisor = LocalDeterministicAdvisor;
  private timer: ReturnType<typeof setInterval> | null = null;
  private probing = false;

  constructor(
    private readonly ollamaUrl: string,
    private readonly ollamaModel: string,
    private readonly timeoutMs: number,
    private readonly fetchFn: typeof fetch,
    private readonly logger: (message: string) => void,
    reprobeIntervalMs: number,
  ) {
    this.timer = setInterval(() => {
      if (this.probing) return;
      this.probing = true;
      void probeOllamaReady(this.ollamaUrl, this.ollamaModel, this.fetchFn)
        .then((ready) => {
          if (!ready || !this.timer) return;
          this.active = createOllamaAdvisor(
            this.ollamaUrl,
            this.ollamaModel,
            this.timeoutMs,
            this.fetchFn,
            this.logger,
          );
          this.logger(`AI advisor: ollama (${this.ollamaModel})`);
          void warmOllamaModel(this.ollamaUrl, this.ollamaModel, this.fetchFn, this.logger);
          this.dispose();
        })
        .finally(() => {
          this.probing = false;
        });
    }, reprobeIntervalMs);
    this.timer.unref?.();
  }

  get kind(): "RULES" | "LLM" {
    return this.active.kind ?? "RULES";
  }

  get provider(): "gemini" | "ollama" | "rules" {
    return this.active.provider ?? "rules";
  }

  get modelName(): string | undefined {
    return this.active.modelName;
  }

  rank(input: {
    plans: RescuePlanDraft[];
    spoilageDeadline: Date;
    signal?: AbortSignal;
  }): Promise<unknown> {
    return this.active.rank(input);
  }

  async warmup(): Promise<void> {
    await this.active.warmup?.();
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Selects the active `PlanAdvisor` from env config:
 * - `rules`: always deterministic `LocalDeterministicAdvisor`.
 * - `gemini`: requires `GEMINI_API_KEY` (else falls back to `RULES`).
 * - `ollama`: probes `OLLAMA_URL/api/tags` within 1 s; falls back to `RULES`
 *   and re-probes every 60 s so background `ollama pull` promotes cleanly.
 * - `auto` (default): Gemini if key present -> else Ollama if ready -> else
 *   `RULES` with 60 s background Ollama re-probe.
 */
export async function createPlanAdvisor(
  envConfig: AdvisorEnvConfig,
  deps: CreatePlanAdvisorDeps = {},
): Promise<PlanAdvisor> {
  const mode = envConfig.AI_PROVIDER ?? "auto";
  const geminiKey = envConfig.GEMINI_API_KEY?.trim();
  const geminiModel = envConfig.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const ollamaUrl = envConfig.OLLAMA_URL?.trim() || DEFAULT_OLLAMA_URL;
  const ollamaModel = envConfig.OLLAMA_MODEL?.trim() || DEFAULT_OLLAMA_MODEL;
  const timeoutMs = envConfig.AI_TIMEOUT_MS ?? DEFAULT_AI_TIMEOUT_MS;
  const fetchFn = deps.fetchFn ?? fetch;
  const logger = deps.logger ?? ((msg: string) => console.log(msg));
  const reprobeIntervalMs = deps.reprobeIntervalMs ?? DEFAULT_REPROBE_INTERVAL_MS;

  if (mode === "rules") {
    logger("AI advisor: rules (forced by AI_PROVIDER=rules)");
    return LocalDeterministicAdvisor;
  }

  if (mode === "gemini") {
    if (!geminiKey) {
      logger("AI advisor: rules (AI_PROVIDER=gemini but GEMINI_API_KEY is unset)");
      return LocalDeterministicAdvisor;
    }
    logger(`AI advisor: gemini (${geminiModel})`);
    return createGeminiAdvisor(geminiKey, geminiModel, timeoutMs);
  }

  if (mode === "auto" && geminiKey) {
    logger(`AI advisor: gemini (${geminiModel})`);
    return createGeminiAdvisor(geminiKey, geminiModel, timeoutMs);
  }

  const ollamaReady = await probeOllamaReady(ollamaUrl, ollamaModel, fetchFn);
  if (ollamaReady) {
    logger(`AI advisor: ollama (${ollamaModel})`);
    return createOllamaAdvisor(ollamaUrl, ollamaModel, timeoutMs, fetchFn, logger);
  }

  logger(`AI advisor: rules (ollama unavailable at ${ollamaUrl}; re-probing every ${Math.round(reprobeIntervalMs / 1000)}s)`);
  return new ReloadablePlanAdvisor(
    ollamaUrl,
    ollamaModel,
    timeoutMs,
    fetchFn,
    logger,
    reprobeIntervalMs,
  );
}
