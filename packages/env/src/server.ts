import "dotenv/config";
import { createEnv } from "@t3-oss/env-core";
import * as z from "zod";

export const env = createEnv({
  server: {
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
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  },
  runtimeEnv: process.env,
  emptyStringAsUndefined: true,
});
