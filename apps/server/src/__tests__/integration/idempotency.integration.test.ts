/**
 * Integration tests for booking idempotency, `externalRef` uniqueness,
 * client mid-flight abort retry, and key expiry (`TC-IDM-01..07`).
 */

import http from "node:http";
import {
  assertInvariants,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  type RedisInspector,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface HttpResult {
  status: number;
  headers: Headers;
  json: Record<string, unknown>;
}

describe("Booking idempotency (FR-IDM-01..03, FR-TRF-03)", () => {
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

    pool = createTestPool(20);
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
    await syncServerClock();
  });

  afterEach(async () => {
    await assertInvariants(pool);
  });

  async function syncServerClock(): Promise<void> {
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: clock.iso() }),
    });
  }

  async function setupSingleLane(capacity = 10) {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id, 250);
    const partnerA = await factory.createPartner({ code: "PARTNER-A", rateLimitPerSec: 200 });
    const partnerB = await factory.createPartner({ code: "PARTNER-B", rateLimitPerSec: 200 });
    const truck = await factory.createTruck("TRK-IDM-01");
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
    return { lane, partnerA, partnerB, comp };
  }

  async function postBooking(options: {
    partnerCode: string;
    idempotencyKey: string;
    body: Record<string, unknown>;
  }): Promise<HttpResult> {
    const res = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Partner-Id": options.partnerCode,
        "Idempotency-Key": options.idempotencyKey,
      },
      body: JSON.stringify(options.body),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, headers: res.headers, json };
  }

  async function pollUntil(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
  }

  it("TC-IDM-01 [FR-IDM-01]: same key and body twice returns same shipment and books once", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 3,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-IDM-01",
    };

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-01",
      body,
    });
    expect(first.status).toBe(201);

    const second = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-01",
      body,
    });
    expect(second.status).toBe(201);
    expect(second.headers.get("x-idempotent-replay")).toBe("true");
    expect(second.json.id).toBe(first.json.id);
    expect(second.json.code).toBe(first.json.code);

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 3 });
  });

  it("TC-IDM-02 [FR-IDM-02]: same key with different body returns 422 KEY_REUSED", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const deliverBy = clock.plusMinutes(400).toISOString();

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-02",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-IDM-02",
      },
    });
    expect(first.status).toBe(201);

    const reused = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-02",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 5,
        deliverBy,
        externalRef: "EXT-IDM-02",
      },
    });
    expect(reused.status).toBe(422);
    expect(reused.json.code).toBe("KEY_REUSED");

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 2 });
  });

  it("TC-IDM-03 [FR-IDM-01, FR-TRF-03]: retry after success on a now-full lane returns original 201, not 409", async () => {
    const { partnerA } = await setupSingleLane(4);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 4,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-IDM-03",
    };

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-03",
      body,
    });
    expect(first.status).toBe(201);

    // Populate sold-out cache key in Redis just as a full lane would have.
    await redis.set("avail:DHK-CTG:CHILLED", "0", 30);

    const replay = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-03",
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replay")).toBe("true");
    expect(replay.json.id).toBe(first.json.id);
    expect(replay.json.code).toBe(first.json.code);
  });

  it("TC-IDM-04 [FR-IDM-01]: same key from two different partners creates two shipments", async () => {
    const { comp, partnerA, partnerB } = await setupSingleLane(10);
    const deliverBy = clock.plusMinutes(400).toISOString();

    const resA = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "shared-key",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-IDM-04-A",
      },
    });
    const resB = await postBooking({
      partnerCode: partnerB.code,
      idempotencyKey: "shared-key",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 3,
        deliverBy,
        externalRef: "EXT-IDM-04-B",
      },
    });

    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    expect(resA.json.id).not.toBe(resB.json.id);

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "2", reserved: 5 });
  });

  it("TC-IDM-05 [FR-IDM-01, NFR-REL-03]: client abort mid-flight followed by retry creates exactly one shipment", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 3,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-IDM-05",
    };

    const url = new URL(`${baseUrl}/api/bookings`);
    const payload = JSON.stringify(body);
    await new Promise<void>((resolve) => {
      const req = http.request({
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
          "X-Partner-Id": partnerA.code,
          "Idempotency-Key": "key-idm-05",
        },
      });
      req.on("error", () => resolve());
      req.write(payload);
      req.end();
      // Abort right after flushing request body to simulate client timeout/disconnect.
      queueMicrotask(() => {
        req.destroy();
        resolve();
      });
    });

    // Wait briefly until any in-flight aborted server call has settled cleanly.
    await pollUntil(async () => {
      const metricsRes = await fetch(`${baseUrl}/api/test/metrics`);
      const metrics = (await metricsRes.json()) as { currentInFlight: number };
      return metrics.currentInFlight === 0;
    });

    const retry = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-05",
      body,
    });
    expect(retry.status).toBe(201);

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 3 });
  });

  it("TC-IDM-06 [FR-IDM-01]: duplicate externalRef for same partner under a different key returns 409 DUPLICATE_EXTERNAL_REF", async () => {
    const { partnerA, partnerB } = await setupSingleLane(10);
    const deliverBy = clock.plusMinutes(400).toISOString();

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-ext-1",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "ORDER-999",
      },
    });
    expect(first.status).toBe(201);

    const dupSamePartner = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-ext-2",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "ORDER-999",
      },
    });
    expect(dupSamePartner.status).toBe(409);
    expect(dupSamePartner.json.code).toBe("DUPLICATE_EXTERNAL_REF");

    const sameRefOtherPartner = await postBooking({
      partnerCode: partnerB.code,
      idempotencyKey: "key-ext-3",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "ORDER-999",
      },
    });
    expect(sameRefOtherPartner.status).toBe(201);

    const countRes = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM shipment`,
    );
    expect(countRes.rows[0]!.count).toBe("2");
  });

  it("TC-IDM-07 [FR-IDM-01]: expired idempotency key rejects duplicate externalRef with 409 and allows reuse with new externalRef", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id, 250);
    const partnerA = await factory.createPartner({ code: "PARTNER-A", rateLimitPerSec: 200 });
    const truck = await factory.createTruck("TRK-IDM-EXP");
    const trip = await factory.createTrip({
      truckId: truck.id,
      laneId: lane.id,
      departsOffsetMin: 2_000,
      durationMin: 180,
      status: "SCHEDULED",
    });
    await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
    });

    const deliverBy = clock.plusMinutes(2_500).toISOString();

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-expire-me",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-EXP-1",
      },
    });
    expect(first.status).toBe(201);

    // Advance clock past 24h expiry (25h = 1500 minutes).
    clock.advanceMinutes(1_500);
    await syncServerClock();

    const retrySameExt = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-expire-me",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-EXP-1",
      },
    });
    expect(retrySameExt.status).toBe(409);
    expect(retrySameExt.json.code).toBe("DUPLICATE_EXTERNAL_REF");

    const reuseNewExt = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-expire-me",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-EXP-2",
      },
    });
    expect(reuseNewExt.status).toBe(201);
    expect(reuseNewExt.json.id).not.toBe(first.json.id);
  });

  it("TC-IDM-08 [FR-IDM-01, FR-IDM-02]: same key with partner code then numeric partner.id replays 201 instead of 422 KEY_REUSED", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-IDM-08",
    };

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-idm-08-normalized",
      body,
    });
    expect(first.status).toBe(201);

    const second = await postBooking({
      partnerCode: String(partnerA.id),
      idempotencyKey: "key-idm-08-normalized",
      body,
    });
    expect(second.status).toBe(201);
    expect(second.headers.get("x-idempotent-replay")).toBe("true");
    expect(second.json.id).toBe(first.json.id);

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 2 });
  });

  it("TC-IDM-LEASE-01 [F2, F2b]: reclaims an expired pending idempotency claim with matching request_hash via CAS and books exactly once", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-LEASE-01",
    };

    const { computeBookingRequestHash } = await import("../../bookings/booking-request");
    const matchingHash = computeBookingRequestHash({
      partnerId: partnerA.id,
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: new Date(body.deliverBy),
      externalRef: body.externalRef,
    });

    const expiredLease = clock.plusMinutes(-1);
    const futureExpiry = clock.plusMinutes(60 * 24);
    await pool.query(
      `INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [partnerA.id, "key-lease-crashed", matchingHash, clock.plusMinutes(-2), futureExpiry, expiredLease],
    );

    const retried = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-lease-crashed",
      body,
    });
    expect(retried.status).toBe(201);

    const replay = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-lease-crashed",
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replay")).toBe("true");
    expect(replay.json.id).toBe(retried.json.id);

    const row = await pool.query<{ response_status: number | null; lease_expires_at: Date | null }>(
      `SELECT response_status, lease_expires_at FROM idempotency_key WHERE partner_id = $1 AND key = $2`,
      [partnerA.id, "key-lease-crashed"],
    );
    expect(row.rows[0]).toEqual({ response_status: 201, lease_expires_at: null });

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 2 });
  });

  it("TC-IDM-LEASE-02 [F2]: active (unexpired) pending idempotency claim returns 409 IN_PROGRESS without double-booking", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-LEASE-02",
    };

    const { computeBookingRequestHash } = await import("../../bookings/booking-request");
    const hash = computeBookingRequestHash({
      partnerId: partnerA.id,
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: new Date(body.deliverBy),
      externalRef: body.externalRef,
    });

    await pool.query(
      `INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [partnerA.id, "key-lease-active", hash, clock.now(), clock.plusMinutes(60 * 24), clock.plusMinutes(1)],
    );

    const res = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-lease-active",
      body,
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe("IN_PROGRESS");

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "0", reserved: 0 });
  });

  it("TC-IDM-LEASE-03 [F2b]: expired pending claim with different payload returns 422 KEY_REUSED and never overwrites request_hash", async () => {
    const { comp, partnerA } = await setupSingleLane(10);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-LEASE-03",
    };

    await pool.query(
      `INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        partnerA.id,
        "key-lease-mismatch",
        "different-payload-hash",
        clock.plusMinutes(-2),
        clock.plusMinutes(60 * 24),
        clock.plusMinutes(-1),
      ],
    );

    const res = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-lease-mismatch",
      body,
    });
    expect(res.status).toBe(422);
    expect(res.json.code).toBe("KEY_REUSED");

    const row = await pool.query<{ request_hash: string; response_status: number | null }>(
      `SELECT request_hash, response_status FROM idempotency_key WHERE partner_id = $1 AND key = $2`,
      [partnerA.id, "key-lease-mismatch"],
    );
    expect(row.rows[0]).toEqual({ request_hash: "different-payload-hash", response_status: null });

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "0", reserved: 0 });
  });

  it("TC-IDM-SOLD-01 [F7]: async booking fills lane sold-out, then sync retry with same key replays 201 from Postgres", async () => {
    const { comp, partnerA } = await setupSingleLane(2);
    const { FrostSlotWorkerRuntime } = await import("../../alerts/worker-runtime");
    const worker = new FrostSlotWorkerRuntime({
      databaseUrl: TEST_DATABASE_URL,
      redisUrl: TEST_REDIS_URL,
      clock: () => clock.now(),
      outboxPollMs: 40,
      backoffMs: 40,
    });
    await worker.start();
    try {
      const body = {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef: "EXT-SOLD-ASYNC-01",
      };

      const enqueued = await fetch(`${baseUrl}/api/bookings/async`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Partner-Id": partnerA.code,
          "Idempotency-Key": "key-sold-async-01",
        },
        body: JSON.stringify(body),
      });
      expect(enqueued.status).toBe(202);

      // Wait until worker commits the shipment and marks the lane sold out.
      const deadline = Date.now() + 8_000;
      let createdShipmentId: string | null = null;
      while (Date.now() < deadline) {
        const res = await pool.query<{ id: string }>(
          `SELECT id::text AS id FROM shipment WHERE external_ref = 'EXT-SOLD-ASYNC-01' LIMIT 1`,
        );
        if (res.rows[0]) {
          createdShipmentId = res.rows[0].id;
          break;
        }
        await new Promise<void>((r) => setTimeout(r, 25));
      }
      expect(createdShipmentId).not.toBeNull();
      await redis.set("avail:DHK-CTG:CHILLED", "0", 30);

      const syncRetry = await postBooking({
        partnerCode: partnerA.code,
        idempotencyKey: "key-sold-async-01",
        body,
      });
      expect(syncRetry.status).toBe(201);
      expect(syncRetry.headers.get("x-idempotent-replay")).toBe("true");
      expect(syncRetry.json.id).toBe(createdShipmentId);

      const counts = await pool.query<{ shipments: string; reserved: number }>(
        `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
                (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
        [comp.id],
      );
      expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 2 });
    } finally {
      await worker.stop().catch(() => {});
    }
  });

  it("TC-IDM-SOLD-02 [F7]: when Redis idem:seen marker is missing on a sold-out lane, sync retry still replays 201 and different payload returns 422", async () => {
    const { comp, partnerA } = await setupSingleLane(2);
    const body = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      pallets: 2,
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-SOLD-SYNC-02",
    };

    const first = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-sold-sync-02",
      body,
    });
    expect(first.status).toBe(201);

    await redis.set("avail:DHK-CTG:CHILLED", "0", 30);
    await redis.client.del("idem:seen:key-sold-sync-02");

    const replay = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-sold-sync-02",
      body,
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("x-idempotent-replay")).toBe("true");
    expect(replay.json.id).toBe(first.json.id);

    const mismatched = await postBooking({
      partnerCode: partnerA.code,
      idempotencyKey: "key-sold-sync-02",
      body: { ...body, pallets: 1 },
    });
    expect(mismatched.status).toBe(422);
    expect(mismatched.json.code).toBe("KEY_REUSED");

    const counts = await pool.query<{ shipments: string; reserved: number }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT reserved FROM trip_compartment WHERE id = $1) AS reserved`,
      [comp.id],
    );
    expect(counts.rows[0]).toEqual({ shipments: "1", reserved: 2 });
  });
});
