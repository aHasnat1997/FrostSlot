/**
 * Integration tests for Redis rate limiting, sold-out early rejection,
 * cache invalidation/TTL refresh, fail-open behavior when Redis stops,
 * and poisoned-cache safety (`TC-TRF-01..06`).
 */

import {
  assertInvariants,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  httpBurst,
  type RedisInspector,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
  withServiceDown,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

describe("Traffic control & Redis fail-open resilience (FR-TRF-01..03, NFR-REL-01, NFR-REL-05)", () => {
  let pool: Pool;
  let redis: RedisInspector;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let clock: TestClock;
  let factory: FleetFactory;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";
    process.env.AVAIL_CACHE_TTL_SEC = "1";

    pool = createTestPool(25);
    redis = createRedisInspector(TEST_REDIS_URL);
    clock = new TestClock("2026-12-18T12:00:00.000Z");

    const { createApp } = await import("../../app.factory");
    const app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await closeApp?.();
    await redis?.close();
    await pool?.end();
  });

  beforeEach(async () => {
    clock.reset("2026-12-18T12:00:00.000Z");
    await resetDatabaseSchema(pool);
    await redis.flushAll();
    factory = new FleetFactory(pool, clock);
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: clock.iso() }),
    });
    await fetch(`${baseUrl}/api/test/metrics/reset`, { method: "POST" });
  });

  afterEach(async () => {
    await assertInvariants(pool);
  });

  async function setupFleet(capacity = 10, rateLimitPerSec = 50) {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id, 250);
    const partner = await factory.createPartner({ code: "PARTNER-TRF", rateLimitPerSec });
    const truck = await factory.createTruck("TRK-TRF-01");
    const trip = await factory.createTrip({
      truckId: truck.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 180,
      status: "SCHEDULED",
    });
    const comp = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity,
    });
    return { lane, partner, truck, trip, comp };
  }

  async function postBooking(
    partnerCode: string,
    key: string,
    externalRef: string,
    pallets: number,
  ) {
    const res = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Partner-Id": partnerCode,
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef,
      }),
    });
    const json = (await res.json()) as Record<string, unknown>;
    return { status: res.status, headers: res.headers, json };
  }

  async function pollForBookingSuccess(
    partnerCode: string,
    keyPrefix: string,
    timeoutMs = 4_000,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let attempt = 0;
    while (Date.now() < deadline) {
      attempt += 1;
      const res = await postBooking(
        partnerCode,
        `${keyPrefix}-${attempt}`,
        `EXT-${keyPrefix}-${attempt}`,
        1,
      );
      if (res.status === 201) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  it("TC-TRF-01 [FR-TRF-01]: requests over partner rate limit return 429 RATE_LIMITED with Retry-After", async () => {
    const { partner } = await setupFleet(20, 2);

    const results = [];
    for (let i = 1; i <= 5; i++) {
      results.push(await postBooking(partner.code, `rl-key-${i}`, `EXT-RL-${i}`, 1));
    }

    const limited = results.find((r) => r.status === 429);
    expect(limited).toBeDefined();
    expect(limited!.json.code).toBe("RATE_LIMITED");
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(results.filter((r) => r.status === 201).length).toBeLessThanOrEqual(2);
  });

  it("TC-TRF-02 [FR-TRF-02]: cached sold-out lane returns 409 without opening a booking transaction", async () => {
    const { partner } = await setupFleet(10, 50);
    await redis.set("avail:DHK-CTG:CHILLED", "0", 30);

    const res = await postBooking(partner.code, "trf-02-key", "EXT-TRF-02", 1);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("INSUFFICIENT_CAPACITY");

    const metricsRes = await fetch(`${baseUrl}/api/test/metrics`);
    const metrics = (await metricsRes.json()) as { bookingTxCount: number };
    expect(metrics.bookingTxCount).toBe(0);
  });

  it("TC-TRF-03 [FR-TRF-02]: freeing capacity allows booking after stale sold-out cache refreshes/invalidates", async () => {
    const { partner, lane, trip } = await setupFleet(2, 50);

    // Fill the lane completely and trigger sold-out cache entry.
    const fill = await postBooking(partner.code, "trf-03-fill", "EXT-TRF-03-FILL", 2);
    expect(fill.status).toBe(201);

    const soldOut = await postBooking(partner.code, "trf-03-sold", "EXT-TRF-03-SOLD", 1);
    expect(soldOut.status).toBe(409);

    // Free capacity by adding a new healthy compartment on the lane (or releasing pallets via extra truck).
    const trk2 = await factory.createTruck("TRK-TRF-02");
    const trip2 = await factory.createTrip({
      truckId: trk2.id,
      laneId: lane.id,
      departsOffsetMin: 90,
      durationMin: 180,
      status: "SCHEDULED",
    });
    await factory.createCompartment({
      tripId: trip2.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });
    void trip;

    const recovered = await pollForBookingSuccess(partner.code, "trf-03-recover", 4_000);
    expect(recovered).toBe(true);
  });

  it("TC-TRF-04 [NFR-REL-01, NFR-REL-05]: with Redis stopped, booking still works via PostgreSQL and fails fast", async () => {
    const { partner, comp } = await setupFleet(10, 1);

    await withServiceDown("test-redis", async () => {
      const start = Date.now();
      const first = await postBooking(partner.code, "trf-04-a", "EXT-TRF-04-A", 2);
      const second = await postBooking(partner.code, "trf-04-b", "EXT-TRF-04-B", 2);
      const elapsedMs = Date.now() - start;

      expect(first.status).toBe(201);
      // Rate limiter is skipped (fail-open) while Redis is down.
      expect(second.status).toBe(201);
      expect(elapsedMs).toBeLessThan(1_500);
    });

    const row = await pool.query<{ reserved: number }>(
      `SELECT reserved FROM trip_compartment WHERE id = $1`,
      [comp.id],
    );
    expect(row.rows[0]!.reserved).toBe(4);
  });

  it("TC-TRF-05 [FR-TRF-02, FR-INV-02]: poisoned high Redis availability cache never oversells PostgreSQL capacity", async () => {
    const { comp } = await setupFleet(2, 200);
    await pool.query(
      `INSERT INTO partner (code, name, rate_limit_per_sec)
       SELECT 'P-TRF5-' || g, 'TRF5 Partner ' || g, 200
       FROM generate_series(1, 10) AS g`,
    );

    // Poison Redis cache with a huge fake free slot count.
    await redis.poisonAvailability("DHK-CTG", "CHILLED", 9999, 30);

    const summary = await httpBurst(baseUrl, 10, (idx) => ({
      method: "POST",
      path: "/api/bookings",
      headers: {
        "X-Partner-Id": `P-TRF5-${idx + 1}`,
        "Idempotency-Key": `trf05-key-${idx}`,
      },
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 1,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef: `EXT-TRF05-${idx}`,
      },
    }));

    expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
    expect(summary.results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(summary.results.filter((r) => r.status === 409)).toHaveLength(8);

    const row = await pool.query<{ reserved: number }>(
      `SELECT reserved FROM trip_compartment WHERE id = $1`,
      [comp.id],
    );
    expect(row.rows[0]!.reserved).toBe(2);
  });
});
