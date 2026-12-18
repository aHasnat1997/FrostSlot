/**
 * Concurrency & capacity invariant tests (`TC-CON-01`, `TC-CON-02`, `TC-CON-07`, `TC-CON-08`).
 * Each Slice 1 concurrency test executes 10 consecutive runs and runs `assertInvariants(pool)`
 * in `afterEach`.
 */

import {
  assertInvariants,
  createTestPool,
  FleetFactory,
  httpBurst,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const CONCURRENCY_RUNS = 10;

async function bulkCreatePartners(pool: Pool, count: number): Promise<string[]> {
  const res = await pool.query<{ code: string }>(
    `INSERT INTO partner (code, name, rate_limit_per_sec)
     SELECT 'P-CON-' || g, 'Concurrent Partner ' || g, 1000
     FROM generate_series(1, $1) AS g
     RETURNING code`,
    [count],
  );
  return res.rows.map((r) => r.code);
}

describe("Concurrency & capacity invariants (FR-INV-02, FR-BKG-02..03, FR-IDM-03..04, FR-DSP-03, NFR-PERF-01..02)", () => {
  let pool: Pool;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let clock: TestClock;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";

    pool = createTestPool(25);
    clock = new TestClock("2026-12-18T12:00:00.000Z");

    const { createApp } = await import("../../app.factory");
    const app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await closeApp?.();
    await pool?.end();
  });

  afterEach(async () => {
    await assertInvariants(pool);
  });

  async function resetWithClock(): Promise<FleetFactory> {
    clock.reset("2026-12-18T12:00:00.000Z");
    await resetDatabaseSchema(pool);
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: clock.iso() }),
    });
    return new FleetFactory(pool, clock);
  }

  it("TC-CON-01 [FR-INV-02, NFR-PERF-01, NFR-PERF-02]: 500 concurrent 1-pallet bookings on 10 slots -> 10x201, 490x409, no 5xx, p95 < 1s (10 runs)", async () => {
    const p50Runs: number[] = [];
    const p95Runs: number[] = [];
    const maxRuns: number[] = [];
    const inFlightRuns: number[] = [];

    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partnerCodes = await bulkCreatePartners(pool, 500);

      const trk = await factory.createTruck("TRK-CON-01");
      const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
      await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 10,
      });

      const deliverBy = clock.plusMinutes(400).toISOString();
      const summary = await httpBurst(baseUrl, 500, (idx) => ({
        method: "POST",
        path: "/api/bookings",
        headers: {
          "X-Partner-Id": partnerCodes[idx]!,
          "Idempotency-Key": `con01-r${run}-${idx}`,
        },
        body: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 1,
          deliverBy,
          externalRef: `EXT-CON01-R${run}-${idx}`,
        },
      }));

      const okCount = summary.results.filter((r) => r.status === 201).length;
      const conflictCount = summary.results.filter((r) => r.status === 409).length;
      const serverErrCount = summary.results.filter(
        (r) => !r.ok || r.status === null || r.status >= 500,
      ).length;

      expect(serverErrCount).toBe(0);
      expect(okCount).toBe(10);
      expect(conflictCount).toBe(490);
      expect(summary.p95Ms).toBeLessThan(1_000);

      await assertInvariants(pool);

      p50Runs.push(summary.p50Ms);
      p95Runs.push(summary.p95Ms);
      maxRuns.push(summary.maxMs);
      if (summary.observedMaxInFlight !== null) {
        inFlightRuns.push(summary.observedMaxInFlight);
      }
    }

    console.log(
      `[TC-CON-01 x10] p50Max=${Math.max(...p50Runs).toFixed(2)}ms p95Max=${Math.max(...p95Runs).toFixed(2)}ms maxLatency=${Math.max(...maxRuns).toFixed(2)}ms observedMaxInFlight=${Math.max(...inFlightRuns)}`,
    );
  });

  it("TC-CON-02 [FR-BKG-02, FR-BKG-03]: 20 concurrent 6-pallet bookings on 20 slots over 2 trucks -> 3 succeed, 2 free (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partnerCodes = await bulkCreatePartners(pool, 20);

      const trk1 = await factory.createTruck("TRK-C02-A");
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
        capacity: 10,
      });

      const trk2 = await factory.createTruck("TRK-C02-B");
      const trip2 = await factory.createTrip({
        truckId: trk2.id,
        laneId: lane.id,
        departsOffsetMin: 90,
        durationMin: 150,
      });
      await factory.createCompartment({
        tripId: trip2.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 10,
      });

      const deliverBy = clock.plusMinutes(400).toISOString();
      const summary = await httpBurst(baseUrl, 20, (idx) => ({
        method: "POST",
        path: "/api/bookings",
        headers: {
          "X-Partner-Id": partnerCodes[idx]!,
          "Idempotency-Key": `con02-r${run}-${idx}`,
        },
        body: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 6,
          deliverBy,
          externalRef: `EXT-CON02-R${run}-${idx}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
      expect(summary.results.filter((r) => r.status === 201)).toHaveLength(3);
      expect(summary.results.filter((r) => r.status === 409)).toHaveLength(17);

      const capState = await pool.query<{ total_reserved: string; total_free: string }>(
        `SELECT SUM(reserved) AS total_reserved, SUM(capacity - reserved) AS total_free FROM trip_compartment`,
      );
      expect(capState.rows[0]).toEqual({ total_reserved: "18", total_free: "2" });

      await assertInvariants(pool);
    }
  });

  it.todo("TC-CON-03 [FR-IDM-03]: 20 concurrent bookings with same key -> one shipment (10 runs)");
  it.todo("TC-CON-04 [FR-IDM-04]: 20 concurrent alerts with same eventId -> one incident (10 runs)");
  it.todo("TC-CON-05 [FR-DSP-03]: two concurrent approvals on same version -> one 200, one 409 (10 runs)");
  it.todo("TC-CON-06 [FR-INV-02, FR-DSP-02]: competing rescue approvals racing against bookings -> no oversell, no deadlock (10 runs)");

  it("TC-CON-07 [FR-BKG-02]: 200 concurrent bookings where naive ETA candidate order differs from id order -> zero deadlocks (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partnerCodes = await bulkCreatePartners(pool, 200);

      // Compartment 1 has smaller id, LATER ETA (T+300)
      const trk1 = await factory.createTruck("TRK-C07-LATE-ID1");
      const trip1 = await factory.createTrip({
        truckId: trk1.id,
        laneId: lane.id,
        departsOffsetMin: 60,
        durationMin: 240,
      });
      await factory.createCompartment({
        tripId: trip1.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 15,
      });

      // Compartment 2 has larger id, EARLIER ETA (T+150)
      const trk2 = await factory.createTruck("TRK-C07-EARLY-ID2");
      const trip2 = await factory.createTrip({
        truckId: trk2.id,
        laneId: lane.id,
        departsOffsetMin: 30,
        durationMin: 120,
      });
      await factory.createCompartment({
        tripId: trip2.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 15,
      });

      const summary = await httpBurst(baseUrl, 200, (idx) => ({
        method: "POST",
        path: "/api/bookings",
        headers: {
          "X-Partner-Id": partnerCodes[idx]!,
          "Idempotency-Key": `con07-r${run}-${idx}`,
        },
        body: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: idx % 2 === 0 ? 2 : 3,
          deliverBy: clock.plusMinutes(idx % 2 === 0 ? 350 : 200).toISOString(),
          externalRef: `EXT-CON07-R${run}-${idx}`,
        },
      }));

      const badResponses = summary.results.filter(
        (r) => !r.ok || r.status === null || (r.status !== 201 && r.status !== 409),
      );
      expect(badResponses).toHaveLength(0);

      await assertInvariants(pool);
    }
  });

  it("TC-CON-08 [FR-BKG-02, FR-BKG-03]: concurrent mixed pallet sizes (1, 2, 3, 6) leave zero partial placements (10 runs)", async () => {
    const sizes = [6, 1, 3, 2, 6, 3, 1, 2, 3, 6, 2, 1, 3, 6, 2, 1];
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partnerCodes = await bulkCreatePartners(pool, sizes.length);

      for (let t = 0; t < 3; t++) {
        const trk = await factory.createTruck(`TRK-C08-${t}`);
        const trip = await factory.createTrip({
          truckId: trk.id,
          laneId: lane.id,
          departsOffsetMin: 60 + t * 20,
          durationMin: 150,
        });
        await factory.createCompartment({
          tripId: trip.id,
          laneId: lane.id,
          zone: "CHILLED",
          capacity: 7,
        });
      }

      const deliverBy = clock.plusMinutes(400).toISOString();
      const summary = await httpBurst(baseUrl, sizes.length, (idx) => ({
        method: "POST",
        path: "/api/bookings",
        headers: {
          "X-Partner-Id": partnerCodes[idx]!,
          "Idempotency-Key": `con08-r${run}-${idx}`,
        },
        body: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: sizes[(idx + run) % sizes.length]!,
          deliverBy,
          externalRef: `EXT-CON08-R${run}-${idx}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
      expect(
        summary.results.every((r) => r.status === 201 || r.status === 409),
      ).toBe(true);

      await assertInvariants(pool);
    }
  });
});
