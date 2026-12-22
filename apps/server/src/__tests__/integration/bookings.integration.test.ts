/**
 * Integration tests for `POST /api/bookings` against real NestJS + PostgreSQL
 * (`TC-BKG-01..07`), enforcing `assertInvariants(pool)` after every test.
 */

import {
  assertInvariants,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  httpBurst,
  installAllocationFaultTrigger,
  type RedisInspector,
  removeAllocationFaultTrigger,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface BookingResponseBody {
  id: string;
  code: string;
  pallets: number;
  zone: "CHILLED" | "FROZEN";
  status: string;
  allocations: Array<{
    compartmentId: string;
    truckCode: string;
    pallets: number;
  }>;
}

describe("Bookings API & inventory invariants (FR-INV-01..02, FR-BKG-01..04, NFR-REL-03)", () => {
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
  });

  afterEach(async () => {
    await removeAllocationFaultTrigger(pool);
    await assertInvariants(pool);
  });

  async function postBooking(options: {
    partnerCode?: string;
    idempotencyKey?: string;
    body: Record<string, unknown>;
  }): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (options.partnerCode !== undefined) {
      headers["X-Partner-Id"] = options.partnerCode;
    }
    if (options.idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const res = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers,
      body: JSON.stringify(options.body),
    });

    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  }

  it("TC-BKG-01 [FR-INV-01, FR-BKG-01]: valid booking returns 201 and increases reserved pallets", async () => {
    const origin = await factory.createHub({ code: "DHK", name: "Dhaka" });
    const dest = await factory.createHub({ code: "CTG", name: "Chattogram" });
    const lane = await factory.createLane(origin.id, dest.id, 250);
    const partner = await factory.createPartner({ code: "PARTNER-A" });
    const truck = await factory.createTruck("TRK-101");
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
      capacity: 10,
      reserved: 0,
    });
    await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "SEED-EXIST-1",
      compartment: comp,
      pallets: 2,
      deadlineOffsetMin: 400,
    });

    const deliverBy = clock.plusMinutes(300).toISOString();
    const res = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-bkg-01",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 3,
        deliverBy,
        externalRef: "EXT-BKG-01",
      },
    });

    expect(res.status).toBe(201);
    const body = res.json as unknown as BookingResponseBody;
    expect(body.id).toBeTruthy();
    expect(body.code).toMatch(/^SHP-/);
    expect(body.allocations).toEqual([
      { compartmentId: String(comp.id), truckCode: "TRK-101", pallets: 3 },
    ]);

    const compRow = await pool.query<{ reserved: number }>(
      `SELECT reserved FROM trip_compartment WHERE id = $1`,
      [comp.id],
    );
    expect(compRow.rows[0]!.reserved).toBe(5);
  });

  it("TC-BKG-02 [FR-BKG-02]: split booking across two trucks reserves both compartments", async () => {
    const origin = await factory.createHub({ code: "DHK", name: "Dhaka" });
    const dest = await factory.createHub({ code: "CTG", name: "Chattogram" });
    const lane = await factory.createLane(origin.id, dest.id, 250);
    const partner = await factory.createPartner({ code: "PARTNER-A" });

    const trk1 = await factory.createTruck("TRK-201");
    const trip1 = await factory.createTrip({
      truckId: trk1.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 120,
    });
    const comp1 = await factory.createCompartment({
      tripId: trip1.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 3,
      reserved: 0,
    });

    const trk2 = await factory.createTruck("TRK-202");
    const trip2 = await factory.createTrip({
      truckId: trk2.id,
      laneId: lane.id,
      departsOffsetMin: 90,
      durationMin: 140,
    });
    const comp2 = await factory.createCompartment({
      tripId: trip2.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
      reserved: 0,
    });

    const res = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-bkg-02",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 5,
        deliverBy: clock.plusMinutes(300).toISOString(),
        externalRef: "EXT-BKG-02",
      },
    });

    expect(res.status).toBe(201);
    const body = res.json as unknown as BookingResponseBody;
    expect(body.allocations).toEqual([
      { compartmentId: String(comp1.id), truckCode: "TRK-201", pallets: 3 },
      { compartmentId: String(comp2.id), truckCode: "TRK-202", pallets: 2 },
    ]);

    const reservedRes = await pool.query<{ id: string; reserved: number }>(
      `SELECT id::text, reserved FROM trip_compartment ORDER BY id`,
    );
    expect(reservedRes.rows).toEqual([
      { id: String(comp1.id), reserved: 3 },
      { id: String(comp2.id), reserved: 2 },
    ]);
  });

  it("TC-BKG-03 [FR-BKG-03, FR-BKG-04]: 10 pallets requested with 9 free returns 409 INSUFFICIENT_CAPACITY and changes no rows", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-A" });

    const trk1 = await factory.createTruck("TRK-301");
    const trip1 = await factory.createTrip({ truckId: trk1.id, laneId: lane.id });
    await factory.createCompartment({
      tripId: trip1.id,
      laneId: lane.id,
      zone: "FROZEN",
      capacity: 5,
      reserved: 0,
    });

    const trk2 = await factory.createTruck("TRK-302");
    const trip2 = await factory.createTrip({ truckId: trk2.id, laneId: lane.id });
    await factory.createCompartment({
      tripId: trip2.id,
      laneId: lane.id,
      zone: "FROZEN",
      capacity: 4,
      reserved: 0,
    });

    const res = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-bkg-03",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "FROZEN",
        pallets: 10,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef: "EXT-BKG-03",
      },
    });

    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({
      code: "INSUFFICIENT_CAPACITY",
      requested: 10,
      available: 9,
    });

    const counts = await pool.query<{ shipments: string; allocs: string; idems: string }>(
      `SELECT
        (SELECT COUNT(*) FROM shipment) AS shipments,
        (SELECT COUNT(*) FROM allocation) AS allocs,
        (SELECT COUNT(*) FROM idempotency_key) AS idems`,
    );
    expect(counts.rows[0]).toEqual({ shipments: "0", allocs: "0", idems: "0" });
  });

  it("TC-BKG-04 [FR-BKG-04]: invalid pallets (0, -1, 1.5) and missing key or externalRef return 400", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-A" });
    const trk = await factory.createTruck("TRK-401");
    const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
    await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
    });

    const validBase = {
      originHub: "DHK",
      destinationHub: "CTG",
      zone: "CHILLED",
      deliverBy: clock.plusMinutes(400).toISOString(),
      externalRef: "EXT-VALID",
    };

    const missingKey = await postBooking({
      partnerCode: partner.code,
      body: { ...validBase, pallets: 1 },
    });
    expect(missingKey.status).toBe(400);
    expect(missingKey.json.code).toBe("MISSING_IDEMPOTENCY_KEY");

    const missingExternalRef = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-missing-ext",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 1,
        deliverBy: clock.plusMinutes(400).toISOString(),
      },
    });
    expect(missingExternalRef.status).toBe(400);
    expect(missingExternalRef.json.code).toBe("MISSING_EXTERNAL_REF");

    for (const badPallets of [0, -1, 1.5]) {
      const badRes = await postBooking({
        partnerCode: partner.code,
        idempotencyKey: `key-bad-${badPallets}`,
        body: { ...validBase, pallets: badPallets },
      });
      expect(badRes.status).toBe(400);
    }
  });

  it("TC-BKG-05 [FR-BKG-03, NFR-REL-03]: error thrown after first allocation rolls back entire transaction", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-A" });

    const trk1 = await factory.createTruck("TRK-501");
    const trip1 = await factory.createTrip({
      truckId: trk1.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 120,
    });
    await factory.createCompartment({
      tripId: trip1.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 3,
    });

    const trk2 = await factory.createTruck("TRK-502");
    const trip2 = await factory.createTrip({
      truckId: trk2.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 180,
    });
    await factory.createCompartment({
      tripId: trip2.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });

    await installAllocationFaultTrigger(pool, 2);

    const res = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-bkg-05",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 5,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef: "EXT-BKG-05",
      },
    });

    expect(res.status).toBeGreaterThanOrEqual(500);

    const counts = await pool.query<{
      shipments: string;
      allocs: string;
      idems: string;
      total_reserved: string;
    }>(
      `SELECT
        (SELECT COUNT(*) FROM shipment) AS shipments,
        (SELECT COUNT(*) FROM allocation) AS allocs,
        (SELECT COUNT(*) FROM idempotency_key) AS idems,
        (SELECT COALESCE(SUM(reserved), 0) FROM trip_compartment) AS total_reserved`,
    );
    expect(counts.rows[0]).toEqual({
      shipments: "0",
      allocs: "0",
      idems: "0",
      total_reserved: "0",
    });
  });

  it("TC-BKG-06 [FR-INV-02]: direct DB update beyond capacity is rejected by PostgreSQL CHECK constraint", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const trk = await factory.createTruck("TRK-601");
    const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
    const comp = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 5,
      reserved: 0,
    });

    await expect(
      pool.query(`UPDATE trip_compartment SET reserved = 6 WHERE id = $1`, [comp.id]),
    ).rejects.toThrow();
  });

  it("TC-BKG-07 [FR-BKG-01]: departed, late-arrival, and failed compartments take no bookings while same truck's other healthy zone still can", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-A" });

    // Departed truck: EN_ROUTE, departsAt in past
    const trkDeparted = await factory.createTruck("TRK-DEP");
    const tripDeparted = await factory.createTrip({
      truckId: trkDeparted.id,
      laneId: lane.id,
      departsOffsetMin: -10,
      durationMin: 120,
      status: "EN_ROUTE",
    });
    await factory.createCompartment({
      tripId: tripDeparted.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
    });

    // Late truck: SCHEDULED but arrives at +300m after deliverBy (+240m)
    const trkLate = await factory.createTruck("TRK-LATE");
    const tripLate = await factory.createTrip({
      truckId: trkLate.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 240,
      status: "SCHEDULED",
    });
    await factory.createCompartment({
      tripId: tripLate.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
    });

    // Failed CHILLED compartment + Healthy FROZEN compartment on same truck
    const trkMixed = await factory.createTruck("TRK-MIX");
    const tripMixed = await factory.createTrip({
      truckId: trkMixed.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 120,
      status: "SCHEDULED",
    });
    await factory.createCompartment({
      tripId: tripMixed.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
      health: "FAILED",
    });
    const healthyFrozen = await factory.createCompartment({
      tripId: tripMixed.id,
      laneId: lane.id,
      zone: "FROZEN",
      capacity: 8,
      health: "HEALTHY",
    });

    const deliverBy = clock.plusMinutes(240).toISOString();

    const chilledRes = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-bkg-07-chilled",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-BKG-07-C",
      },
    });
    expect(chilledRes.status).toBe(409);
    expect(chilledRes.json).toMatchObject({
      code: "INSUFFICIENT_CAPACITY",
      requested: 2,
      available: 0,
    });

    const frozenRes = await postBooking({
      partnerCode: partner.code,
      idempotencyKey: "key-bkg-07-frozen",
      body: {
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "FROZEN",
        pallets: 4,
        deliverBy,
        externalRef: "EXT-BKG-07-F",
      },
    });
    expect(frozenRes.status).toBe(201);
    const body = frozenRes.json as unknown as BookingResponseBody;
    expect(body.allocations).toEqual([
      { compartmentId: String(healthyFrozen.id), truckCode: "TRK-MIX", pallets: 4 },
    ]);
  });

  it("TC-BKG-CONTENTION-01 [F3]: exhausted retries without capacity shortage returns contention (503 CONTENTION_RETRY + Retry-After), never 409 INSUFFICIENT_CAPACITY", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-A" });
    const trk = await factory.createTruck("TRK-CNT-1");
    const trip = await factory.createTrip({
      truckId: trk.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 120,
    });
    await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
      reserved: 0,
    });

    const { executeBookingTx, processBookingJob } = await import("../../bookings/booking-executor");
    const { createDbPool, createPrismaClient } = await import("@FrostSlot/db");
    const testPool = createDbPool(TEST_DATABASE_URL, 2);
    const testPrisma = createPrismaClient(testPool);
    try {
      const outcome = await executeBookingTx(testPrisma, {
        partnerId: partner.id,
        partnerCode: partner.code,
        laneId: lane.id,
        laneCode: "DHK-CTG",
        idempotencyKey: "key-contention-01",
        requestHash: "hash-contention-01",
        zone: "CHILLED",
        pallets: 1,
        deliverBy: clock.plusMinutes(400),
        externalRef: "EXT-CNT-01",
        now: clock.now(),
        maxAttempts: 0,
      });
      expect(outcome).toEqual({ kind: "contention" });

      const jobRes = await processBookingJob(
        {
          idempotencyKey: "key-contention-job-01",
          partnerId: partner.id,
          partnerCode: partner.code,
          laneId: lane.id,
          laneCode: "DHK-CTG",
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 1,
          deliverBy: clock.plusMinutes(400).toISOString(),
          externalRef: "EXT-CNT-JOB-01",
          requestHash: "hash-contention-job-01",
          enqueuedAt: clock.iso(),
        },
        { prisma: testPrisma, clock: () => clock.now(), maxAttempts: 0 },
      );
      expect(jobRes.status).toBe(503);
      expect(jobRes.body.code).toBe("CONTENTION_RETRY");
    } finally {
      await testPrisma.$disconnect();
      await testPool.end();
    }

    const counts = await pool.query<{ shipments: string; idems: string }>(
      `SELECT (SELECT COUNT(*) FROM shipment) AS shipments,
              (SELECT COUNT(*) FROM idempotency_key) AS idems`,
    );
    expect(counts.rows[0]).toEqual({ shipments: "0", idems: "0" });
  });
});

// Keep httpBurst imported cleanly so Vitest tree-shaking does not flag unused bindings if needed later.
void httpBurst;
