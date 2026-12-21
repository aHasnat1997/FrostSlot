import { describe, expect, it } from "vitest";

import { parseServerEnv } from "../../../../../packages/env/src/server";

describe("AI advisor server env schema (A4)", () => {
  it("applies safe defaults and maps empty GEMINI_API_KEY to undefined", () => {
    const parsed = parseServerEnv({
      DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:5433/frostslot_test",
      GEMINI_API_KEY: "",
    });

    expect(parsed.AI_PROVIDER).toBe("auto");
    expect(parsed.GEMINI_API_KEY).toBeUndefined();
    expect(parsed.GEMINI_MODEL).toBe("gemini-3.8-flash");
    expect(parsed.OLLAMA_URL).toBe("http://127.0.0.1:11434");
    expect(parsed.OLLAMA_MODEL).toBe("qwen2.5:1.5b");
    expect(parsed.AI_TIMEOUT_MS).toBe(4000);
  });

  it("accepts explicit provider, model, URL, key, and timeout overrides", () => {
    const parsed = parseServerEnv({
      DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:5433/frostslot_test",
      AI_PROVIDER: "ollama",
      GEMINI_API_KEY: "placeholder-only",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
      OLLAMA_URL: "http://ollama:11434",
      OLLAMA_MODEL: "qwen2.5:1.5b",
      AI_TIMEOUT_MS: "2500",
    });

    expect(parsed.AI_PROVIDER).toBe("ollama");
    expect(parsed.GEMINI_API_KEY).toBe("placeholder-only");
    expect(parsed.GEMINI_MODEL).toBe("gemini-3.5-flash-lite");
    expect(parsed.OLLAMA_URL).toBe("http://ollama:11434");
    expect(parsed.OLLAMA_MODEL).toBe("qwen2.5:1.5b");
    expect(parsed.AI_TIMEOUT_MS).toBe(2500);
  });
});
