import { env } from "@FrostSlot/env/server";
import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import Redis from "ioredis";

export const REALTIME_CHANNEL = "frostslot:realtime:events";

/**
 * Atomic Redis Lua Token Bucket script (`KEYS[1] = tb:{clientId}`).
 * ARGV: [capacity, refillIntervalMs, nowMs, cost]
 * Returns: [allowed (0|1), remainingTokens, retryAfterSec]
 *
 * - Initializes bucket at `capacity` (max tokens, e.g. 10).
 * - Refills `floor(elapsed / refillIntervalMs)` tokens, strictly capped at `capacity`.
 * - Consumes `cost` (e.g. 1) atomically when enough tokens exist.
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

local data = redis.call("HMGET", key, "tokens", "last_refill_ms")
local tokens = tonumber(data[1])
local last_refill_ms = tonumber(data[2])

if tokens == nil or last_refill_ms == nil then
  tokens = capacity
  last_refill_ms = now_ms
else
  local elapsed = now_ms - last_refill_ms
  if elapsed > 0 then
    local refill_count = math.floor(elapsed / refill_ms)
    if refill_count > 0 then
      tokens = math.min(capacity, tokens + refill_count)
      last_refill_ms = last_refill_ms + (refill_count * refill_ms)
    end
  end
end

local allowed = 0
local retry_after_sec = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  local needed_ms = refill_ms - (now_ms - last_refill_ms)
  if needed_ms < 1000 then
    needed_ms = 1000
  end
  retry_after_sec = math.ceil(needed_ms / 1000)
end

local ttl_sec = math.max(60, math.ceil((capacity * refill_ms) / 1000) + 60)
redis.call("HMSET", key, "tokens", tokens, "last_refill_ms", last_refill_ms)
redis.call("EXPIRE", key, ttl_sec)

return { allowed, tokens, retry_after_sec }
`;

export interface TokenBucketResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface RealtimeDomainEvent {
  type: string;
  clientId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Fail-fast, fail-open Redis wrapper for per-partner rate limiting (`FR-TRF-01`),
 * atomic per-browser Token Bucket rate limiting, sold-out early rejection
 * (`FR-TRF-02`), and Socket.IO Pub/Sub event broadcasting. Never grants capacity.
 */
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly client: Redis;

  constructor() {
    this.client = new Redis(env.REDIS_URL, {
      connectTimeout: 500,
      commandTimeout: 300,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy(times) {
        return Math.min(times * 100, 1_000);
      },
    });
    // Prevent unhandled error events when Redis is intentionally stopped during chaos tests.
    this.client.on("error", () => {});
  }

  private async ensureReady(): Promise<boolean> {
    if (this.client.status === "ready") {
      return true;
    }
    return false;
  }

  /**
   * Fixed 1-second window rate limiter per partner (`rl:{partner}:{epochSec}`).
   * Fails open (`allowed: true`) when Redis is unreachable (`NFR-REL-01`, `NFR-REL-05`).
   */
  async checkRateLimit(
    partnerCode: string,
    limitPerSec: number,
    epochSec: number,
  ): Promise<{ allowed: boolean; retryAfterSec: number }> {
    if (!(await this.ensureReady())) {
      return { allowed: true, retryAfterSec: 0 };
    }
    try {
      const key = `rl:${partnerCode}:${epochSec}`;
      const results = await this.client.multi().incr(key).expire(key, 2).exec();
      const countRaw = results?.[0]?.[1];
      const count = typeof countRaw === "number" ? countRaw : 0;
      if (count > limitPerSec) {
        return { allowed: false, retryAfterSec: 1 };
      }
      return { allowed: true, retryAfterSec: 0 };
    } catch {
      return { allowed: true, retryAfterSec: 0 };
    }
  }

  /**
   * Reads the cached lane+zone availability indicator (`avail:{lane}:{zone}`).
   * Only `"0"` is used to reject early; all other values fall through to PostgreSQL.
   */
  async getAvailability(laneCode: string, zone: string): Promise<string | null> {
    if (!(await this.ensureReady())) {
      return null;
    }
    try {
      return await this.client.get(`avail:${laneCode}:${zone}`);
    } catch {
      return null;
    }
  }

  /** Marks a lane+zone as sold out in Redis with a short TTL (`AVAIL_CACHE_TTL_SEC`). */
  async setSoldOut(
    laneCode: string,
    zone: string,
    ttlSec = env.AVAIL_CACHE_TTL_SEC,
  ): Promise<void> {
    if (!(await this.ensureReady())) {
      return;
    }
    try {
      await this.client.set(`avail:${laneCode}:${zone}`, "0", "EX", ttlSec);
    } catch {
      // Fail-open cache write.
    }
  }

  /** Invalidates the cached lane+zone availability indicator. */
  async invalidateAvailability(laneCode: string, zone: string): Promise<void> {
    if (!(await this.ensureReady())) {
      return;
    }
    try {
      await this.client.del(`avail:${laneCode}:${zone}`);
    } catch {
      // Fail-open cache invalidation.
    }
  }

  /**
   * Atomic Redis Lua Token Bucket check keyed by browser/client identity (`tb:{clientId}`).
   * Fails open (`allowed: true`) when Redis is unreachable (`NFR-REL-01`).
   */
  async consumeTokenBucket(
    clientId: string,
    opts: {
      capacity: number;
      refillIntervalMs: number;
      nowMs: number;
      cost?: number;
    },
  ): Promise<TokenBucketResult> {
    const cost = opts.cost ?? 1;
    if (!(await this.ensureReady())) {
      return { allowed: true, remaining: opts.capacity, retryAfterSec: 0 };
    }
    try {
      const res = (await this.client.eval(
        TOKEN_BUCKET_LUA,
        1,
        `tb:${clientId}`,
        String(opts.capacity),
        String(opts.refillIntervalMs),
        String(opts.nowMs),
        String(cost),
      )) as [number, number, number];
      return {
        allowed: Number(res[0]) === 1,
        remaining: Number(res[1]),
        retryAfterSec: Number(res[2]),
      };
    } catch {
      return { allowed: true, remaining: opts.capacity, retryAfterSec: 0 };
    }
  }

  /**
   * Publishes a domain event to Redis Pub/Sub so every Socket.IO API replica
   * pushes live updates to connected browsers. Fail-open when Redis is down.
   */
  async publishRealtimeEvent(event: RealtimeDomainEvent): Promise<void> {
    if (!(await this.ensureReady())) {
      return;
    }
    try {
      await this.client.publish(REALTIME_CHANNEL, JSON.stringify(event));
    } catch {
      // Fail-open realtime notification.
    }
  }

  async onModuleDestroy(): Promise<void> {
    try {
      this.client.disconnect();
    } catch {
      // Ignore shutdown errors when Redis was already stopped.
    }
  }
}
