import { env } from "@FrostSlot/env/server";
import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import Redis from "ioredis";

export const REALTIME_CHANNEL = "frostslot:realtime:events";

export interface RealtimeDomainEvent {
  type: string;
  clientId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Fail-fast, fail-open Redis wrapper for per-partner rate limiting (`FR-TRF-01`),
 * sold-out early rejection (`FR-TRF-02`), and Socket.IO Pub/Sub event broadcasting.
 * Never grants capacity.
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

  /**
   * Single-round-trip sold-out check that skips previously seen idempotency keys
   * so retries (`TC-IDM-02`, `TC-IDM-03`) always fall through to PostgreSQL.
   * Fail-open (`false`) when Redis is unreachable. NEVER grants capacity.
   */
  async checkFastSoldOut(
    laneCode: string,
    zone: string,
    idempotencyKey: string,
  ): Promise<boolean> {
    if (!(await this.ensureReady())) {
      return false;
    }
    try {
      const results = await this.client
        .pipeline()
        .get(`avail:${laneCode}:${zone}`)
        .exists(`idem:seen:${idempotencyKey}`)
        .exec();
      const avail = results?.[0]?.[1];
      const seen = results?.[1]?.[1];
      return avail === "0" && seen === 0;
    } catch {
      return false;
    }
  }

  /**
   * Atomically records a completed idempotency key marker and, when the booking
   * exhausted the lane's last free slot, marks the lane+zone as sold out.
   */
  async recordBookingCreated(
    idempotencyKey: string,
    soldOutTarget?: { laneCode: string; zone: string; ttlSec: number },
  ): Promise<void> {
    if (!(await this.ensureReady())) {
      return;
    }
    try {
      const tx = this.client
        .multi()
        .set(`idem:seen:${idempotencyKey}`, "1", "EX", 86_400);
      if (soldOutTarget) {
        tx.set(
          `avail:${soldOutTarget.laneCode}:${soldOutTarget.zone}`,
          "0",
          "EX",
          soldOutTarget.ttlSec,
        );
      }
      await tx.exec();
    } catch {
      // Fail-open cache write.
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
