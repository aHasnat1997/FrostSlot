import { Inject, Injectable, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";

import { ClockService } from "./clock.service";
import { RedisService } from "./redis.service";

export const TOKEN_BUCKET_CAPACITY = 10;
export const TOKEN_BUCKET_REFILL_INTERVAL_MS = 10_000;
export const TOKEN_BUCKET_REFILL_SECONDS = 10;

/**
 * Per-browser Token Bucket rate limiter (`max = 10`, `cost = 1`, refill `+1 / 10s`).
 *
 * Scoped strictly to requests carrying `X-Client-Id` (browser sessions), skipping
 * `/api/health` and `/api/test/*`, so partner-simulated bursts and existing
 * per-partner rate-limit tests continue to work independently.
 */
@Injectable()
export class TokenBucketMiddleware implements NestMiddleware {
  constructor(
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(ClockService) private readonly clock: ClockService,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    const url = req.originalUrl ?? req.url ?? "";
    if (
      req.method === "OPTIONS" ||
      url.startsWith("/api/health") ||
      url.startsWith("/api/test/") ||
      url.startsWith("/api-docs")
    ) {
      next();
      return;
    }

    const rawClientId = req.header("x-client-id");
    const clientId = rawClientId?.trim();
    if (!clientId) {
      next();
      return;
    }

    const result = await this.redis.consumeTokenBucket(clientId, {
      capacity: TOKEN_BUCKET_CAPACITY,
      refillIntervalMs: TOKEN_BUCKET_REFILL_INTERVAL_MS,
      nowMs: this.clock.now().getTime(),
      cost: 1,
    });

    res.setHeader("X-RateLimit-Limit", String(TOKEN_BUCKET_CAPACITY));
    res.setHeader("X-RateLimit-Remaining", String(result.remaining));
    res.setHeader("X-RateLimit-Refill-Seconds", String(TOKEN_BUCKET_REFILL_SECONDS));

    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfterSec));
      res.status(429).json({
        code: "RATE_LIMITED",
        message: `Token bucket empty (${TOKEN_BUCKET_CAPACITY} max, +1 token every ${TOKEN_BUCKET_REFILL_SECONDS}s). Retry after ${result.retryAfterSec}s.`,
        retryAfter: result.retryAfterSec,
        limit: TOKEN_BUCKET_CAPACITY,
        remaining: 0,
      });
      return;
    }

    next();
  }
}
