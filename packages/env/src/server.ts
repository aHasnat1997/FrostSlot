import dotenv from "dotenv";
import path from "node:path";
import { createEnv } from "@t3-oss/env-core";
import * as z from "zod";

dotenv.config({ quiet: true });
dotenv.config({
  path: path.resolve(import.meta.dirname, "../../../.env"),
  quiet: true,
});

const serverEnvShape = {
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  CORS_ORIGIN: z.url().default("http://localhost:5173"),
  PORT: z.coerce.number().int().positive().default(5050),
  DEMO_MODE: z.string().default("false"),
  PG_POOL_MAX: z.coerce.number().int().positive().default(25),
  BOOKING_CONCURRENCY_LIMIT: z.coerce.number().int().positive().default(20),
  OUTBOX_POLL_MS: z.coerce.number().int().positive().default(100),
  WORKER_BACKOFF_MS: z.coerce.number().int().positive().default(100),
  AVAIL_CACHE_TTL_SEC: z.coerce.number().int().positive().default(2),
  AI_PROVIDER: z.enum(["auto", "gemini", "ollama", "rules"]).default("auto"),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).default("gemini-3.8-flash"),
  OLLAMA_URL: z.string().min(1).default("http://127.0.0.1:11434"),
  OLLAMA_MODEL: z.string().min(1).default("qwen2.5:1.5b"),
  AI_TIMEOUT_MS: z.coerce.number().int().positive().default(4000),
  AI_BACKGROUND_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
};

/** Parses a server env object with the same validation and empty-string handling as `env`. */
export function parseServerEnv(runtimeEnv: Record<string, string | undefined>) {
  return createEnv({
    server: serverEnvShape,
    runtimeEnv,
    emptyStringAsUndefined: true,
  });
}

export const env = parseServerEnv(process.env);
