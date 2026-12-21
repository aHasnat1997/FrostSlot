/**
 * Integration tests for:
 * - TC-TB-01: Per-browser atomic Redis Lua Token Bucket (max=10, cost=1, +1/10s, fail-open)
 * - TC-ASYNC-01: BullMQ async booking queue (POST /api/bookings/async -> 202 -> zero oversell)
 * - TC-RT-01: Socket.IO real-time push updates (zero HTTP polling)
 */

import {
  assertInvariants,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  type QueueInspector,
  type RedisInspector,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
  withServiceDown,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { io as ioClient, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

describe("Realtime Socket.IO, Token Bucket & Async Booking Queue", () => {
  let pool: Pool;
  let redis: RedisInspector;
  let bookingQueue: QueueInspector;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let clock: TestClock;
  let factory: FleetFactory;
  let worker: { start(): Promise<void>; stop(): Promise<void> } | null = null;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";
    process.env.OUTBOX_POLL_MS = "40";
    process.env.WORKER_BACKOFF_MS = "40";

    pool = createTestPool(20);
    redis = createRedisInspector(TEST_REDIS_URL);
    bookingQueue = createQueueInspector("booking-processing", TEST_REDIS_URL);
    clock = new TestClock("2026-12-19T12:00:00.000Z");

    const { createApp } = await import("../../app.factory");
    const app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await closeApp?.();
    await bookingQueue?.close();
    await redis?.close();
    await pool?.end();
  });

  beforeEach(async () => {
    clock.reset("2026-12-19T12:00:00.000Z");
    await resetDatabaseSchema(pool);
    await bookingQueue.obliterate().catch(() => {});
    await redis.flushAll();
    factory = new FleetFactory(pool, clock);
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: clock.iso() }),
    });
  });

  afterEach(async () => {
    await worker?.stop().catch(() => {});
    worker = null;
    await assertInvariants(pool);
  });

  it("TC-TB-01 [FR-TRF-01, NFR-REL-01]: per-browser Token Bucket allows 10 requests, rejects #11 with 429, refills +1/10s capped at 10, isolates clients, and fails open without Redis", async () => {
    const clientA = "browser-client-A";
    const clientB = "browser-client-B";

    // Drain 10 tokens for client A.
    for (let i = 1; i <= 10; i++) {
      const res = await fetch(`${baseUrl}/api/trucks`, {
        headers: { "X-Client-Id": clientA },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-ratelimit-limit")).toBe("10");
      expect(res.headers.get("x-ratelimit-remaining")).toBe(String(10 - i));
    }

    // 11th request must be rejected with 429 + Retry-After.
    const blocked = await fetch(`${baseUrl}/api/trucks`, {
      headers: { "X-Client-Id": clientA },
    });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(blocked.headers.get("x-ratelimit-remaining")).toBe("0");

    // Client B has an independent bucket of 10 tokens.
    const otherClient = await fetch(`${baseUrl}/api/trucks`, {
      headers: { "X-Client-Id": clientB },
    });
    expect(otherClient.status).toBe(200);
    expect(otherClient.headers.get("x-ratelimit-remaining")).toBe("9");

    // Advance clock by 10s -> exactly +1 token refills.
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: new Date(Date.parse(clock.iso()) + 10_000).toISOString() }),
    });
    const afterOneRefill = await fetch(`${baseUrl}/api/trucks`, {
      headers: { "X-Client-Id": clientA },
    });
    expect(afterOneRefill.status).toBe(200);
    expect(afterOneRefill.headers.get("x-ratelimit-remaining")).toBe("0");

    // Advance clock by 300s (30 refill intervals) -> strictly capped at 10 (9 left after 1 spend).
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: new Date(Date.parse(clock.iso()) + 310_000).toISOString() }),
    });
    const afterCap = await fetch(`${baseUrl}/api/trucks`, {
      headers: { "X-Client-Id": clientA },
    });
    expect(afterCap.status).toBe(200);
    expect(afterCap.headers.get("x-ratelimit-remaining")).toBe("9");

    // Fail-open when Redis is stopped.
    await withServiceDown("test-redis", async () => {
      const failOpenRes = await fetch(`${baseUrl}/api/trucks`, {
        headers: { "X-Client-Id": clientA },
      });
      expect(failOpenRes.status).toBe(200);
    });
  });

  it("TC-ASYNC-01 [FR-BKG-01, FR-INV-02]: POST /api/bookings/async returns 202 and BullMQ worker fulfills atomically with zero oversell", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-ASYNC", rateLimitPerSec: 100 });
    const trk = await factory.createTruck("TRK-ASYNC-1");
    const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
    await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });

    const { FrostSlotWorkerRuntime } = await import("../../alerts/worker-runtime");
    worker = new FrostSlotWorkerRuntime({
      databaseUrl: TEST_DATABASE_URL,
      redisUrl: TEST_REDIS_URL,
      clock: () => clock.now(),
      outboxPollMs: 40,
      backoffMs: 40,
    });
    await worker.start();

    const deliverBy = new Date(Date.parse(clock.iso()) + 600 * 60_000).toISOString();

    // Queue 8 one-pallet bookings against 4 real slots -> exactly 4 shipments persisted, 0 oversell.
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fetch(`${baseUrl}/api/bookings/async`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Partner-Id": partner.code,
            "Idempotency-Key": `async-key-${idx}`,
          },
          body: JSON.stringify({
            originHub: "DHK",
            destinationHub: "CTG",
            zone: "CHILLED",
            pallets: 1,
            deliverBy,
            externalRef: `EXT-ASYNC-${idx}`,
          }),
        }),
      ),
    );
    expect(responses.every((r) => r.status === 202)).toBe(true);

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const q = await pool.query<{ reserved: string; shipments: string }>(
        `SELECT
           (SELECT SUM(reserved) FROM trip_compartment)::text AS reserved,
           (SELECT COUNT(*) FROM shipment)::text AS shipments`,
      );
      if (q.rows[0]!.shipments === "4") {
        expect(q.rows[0]).toEqual({ reserved: "4", shipments: "4" });
        return;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for BullMQ async booking worker to drain");
  });

  it("TC-ASYNC-02 [FR-TRF-02, FR-INV-02]: async booking worker sets Redis sold-out cache using AVAIL_CACHE_TTL_SEC when lane hits 0 free", async () => {
    const prevTtl = process.env.AVAIL_CACHE_TTL_SEC;
    process.env.AVAIL_CACHE_TTL_SEC = "15";
    const { env } = await import("@FrostSlot/env/server");
    const mutableEnv = env as { AVAIL_CACHE_TTL_SEC: number };
    const origEnvTtl = mutableEnv.AVAIL_CACHE_TTL_SEC;
    mutableEnv.AVAIL_CACHE_TTL_SEC = 15;

    try {
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partner = await factory.createPartner({ code: "PARTNER-ASYNC-SO", rateLimitPerSec: 100 });
      const trk = await factory.createTruck("TRK-ASYNC-SO");
      const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
      const comp = await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 1,
        reserved: 0,
      });
      await factory.createShipmentWithAllocation({
        partnerId: partner.id,
        externalRef: "EXT-ASYNC-SO-FILL",
        compartment: comp,
        pallets: 1,
      });

      const { FrostSlotWorkerRuntime } = await import("../../alerts/worker-runtime");
      worker = new FrostSlotWorkerRuntime({
        databaseUrl: TEST_DATABASE_URL,
        redisUrl: TEST_REDIS_URL,
        clock: () => clock.now(),
        outboxPollMs: 40,
        backoffMs: 40,
      });
      await worker.start();

      const res = await fetch(`${baseUrl}/api/bookings/async`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Partner-Id": partner.code,
          "Idempotency-Key": "async-so-1",
        },
        body: JSON.stringify({
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 1,
          deliverBy: new Date(Date.parse(clock.iso()) + 600 * 60_000).toISOString(),
          externalRef: "EXT-ASYNC-SO-1",
        }),
      });
      expect(res.status).toBe(202);

      const deadline = Date.now() + 5_000;
      let cached: string | null = null;
      while (Date.now() < deadline) {
        cached = await redis.get("avail:DHK-CTG:CHILLED");
        if (cached === "0") break;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      expect(cached).toBe("0");
      const ttl = await redis.client.ttl("avail:DHK-CTG:CHILLED");
      expect(ttl).toBeGreaterThan(2);
      expect(ttl).toBeLessThanOrEqual(15);
    } finally {
      mutableEnv.AVAIL_CACHE_TTL_SEC = origEnvTtl;
      if (prevTtl === undefined) {
        delete process.env.AVAIL_CACHE_TTL_SEC;
      } else {
        process.env.AVAIL_CACHE_TTL_SEC = prevTtl;
      }
    }
  });

  it("TC-RT-01 [FR-UI-01]: Socket.IO client receives initial console:snapshot and live push on booking without polling", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-RT", rateLimitPerSec: 100 });
    const trk = await factory.createTruck("TRK-RT-1");
    const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
    await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 6,
    });

    const socket: Socket = ioClient(baseUrl, {
      path: "/socket.io",
      transports: ["websocket"],
      auth: { clientId: "rt-test-client" },
    });

    const snapshots: Array<{ trucks: Array<{ compartments: Array<{ reservedPallets: number }> }> }> =
      [];

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for initial snapshot")), 5_000);
        socket.on("console:snapshot", (snap) => {
          snapshots.push(snap);
          if (snapshots.length === 1) {
            clearTimeout(timer);
            resolve();
          }
        });
        socket.on("connect_error", reject);
      });

      expect(snapshots[0]!.trucks[0]!.compartments[0]!.reservedPallets).toBe(0);

      const updatedPromise = new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for pushed update")), 5_000);
        socket.on("console:snapshot", (snap) => {
          const reserved = snap.trucks[0]?.compartments[0]?.reservedPallets ?? -1;
          if (reserved === 2) {
            clearTimeout(timer);
            resolve(reserved);
          }
        });
      });

      const bookRes = await fetch(`${baseUrl}/api/bookings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Partner-Id": partner.code,
          "Idempotency-Key": "rt-book-1",
        },
        body: JSON.stringify({
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 2,
          deliverBy: new Date(Date.parse(clock.iso()) + 600 * 60_000).toISOString(),
          externalRef: "EXT-RT-1",
        }),
      });
      expect(bookRes.status).toBe(201);

      const pushedReserved = await updatedPromise;
      expect(pushedReserved).toBe(2);
    } finally {
      socket.disconnect();
    }
  });
});
