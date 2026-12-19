import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { env } from "@FrostSlot/env/server";
import {
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Post,
  Query,
} from "@nestjs/common";
import { Queue } from "bullmq";
import Redis from "ioredis";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { InFlightTracker } from "./in-flight.middleware";

function resolveSeedSqlPath(): string {
  const candidates = [
    process.env.SEED_SQL_PATH,
    path.resolve(import.meta.dirname, "..", "..", "..", "docs", "frostslot-seed.sql"),
    path.resolve(import.meta.dirname, "..", "..", "..", "..", "docs", "frostslot-seed.sql"),
    path.resolve(process.cwd(), "docs", "frostslot-seed.sql"),
    path.resolve(process.cwd(), "..", "..", "docs", "frostslot-seed.sql"),
  ].filter((p): p is string => Boolean(p));

  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(`Could not locate docs/frostslot-seed.sql in: ${candidates.join(", ")}`);
  }
  return found;
}

function assertDemoMode(): void {
  if (env.DEMO_MODE !== "true") {
    throw new NotFoundException("Test endpoints are disabled outside DEMO_MODE=true");
  }
}

/**
 * Test & demo control endpoints (`SEAM-02`, `SEAM-03`, `SEAM-04`).
 * Enabled ONLY when `DEMO_MODE=true`; returns 404 otherwise.
 */
@Controller("api/test")
export class TestSupportController {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
    @Inject(InFlightTracker) private readonly inFlight: InFlightTracker,
  ) {}

  @Get("metrics")
  getMetrics() {
    assertDemoMode();
    return this.inFlight.snapshot();
  }

  @Post("metrics/reset")
  resetMetrics() {
    assertDemoMode();
    this.inFlight.reset();
    return { ok: true };
  }

  @Get("slow-probe")
  async slowProbe(@Query("delayMs") delayMsRaw?: string) {
    assertDemoMode();
    const delayMs = Math.min(2_000, Math.max(10, Number(delayMsRaw ?? 150)));
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    return { ok: true, delayMs };
  }

  @Post("clock")
  setClock(
    @Body() body: { set?: string; advanceMinutes?: number; reset?: boolean },
  ) {
    assertDemoMode();
    if (body?.reset) {
      this.clock.reset();
    } else if (body?.set) {
      this.clock.set(body.set);
    } else if (typeof body?.advanceMinutes === "number") {
      this.clock.advanceMinutes(body.advanceMinutes);
    }
    return { now: this.clock.now().toISOString() };
  }

  @Post("reset")
  async resetDemo() {
    assertDemoMode();
    this.clock.reset();
    this.inFlight.reset();

    await this.db.pool.query(`
      TRUNCATE TABLE
        audit_event,
        outbox,
        job_failure,
        rescue_plan_move,
        rescue_plan,
        alert,
        incident,
        idempotency_key,
        allocation,
        shipment,
        trip_compartment,
        trip,
        truck,
        partner,
        lane,
        hub
      RESTART IDENTITY CASCADE
    `);

    const seedSql = readFileSync(resolveSeedSqlPath(), "utf8");
    await this.db.pool.query(seedSql);

    try {
      const redis = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 500,
        enableOfflineQueue: false,
      });
      redis.on("error", () => {});
      const queueNames = [
        "alert-processing",
        "rescue-planning",
        "booking-processing",
        "dead-letter",
      ];
      for (const name of queueNames) {
        const queueConn = new Redis(env.REDIS_URL, {
          maxRetriesPerRequest: null,
          connectTimeout: 500,
          enableOfflineQueue: false,
        });
        queueConn.on("error", () => {});
        const queue = new Queue(name, { connection: queueConn });
        try {
          await queue.obliterate({ force: true });
        } catch {
          // Ignore if queue does not exist yet or Redis is unavailable.
        } finally {
          await queue.close().catch(() => {});
          await queueConn.quit().catch(() => {});
        }
      }
      const workerHeartbeat = await redis.get("frostslot:worker:heartbeat").catch(() => null);
      await redis.flushall();
      if (workerHeartbeat) {
        await redis.set("frostslot:worker:heartbeat", workerHeartbeat, "EX", 8).catch(() => {});
      }
      await redis.publish("frostslot:realtime:events", JSON.stringify({ type: "demo:reset" })).catch(() => {});
      await redis.quit();
    } catch {
      // Fail-open if Redis is intentionally stopped during chaos tests.
    }

    return { ok: true, now: this.clock.now().toISOString() };
  }
}
