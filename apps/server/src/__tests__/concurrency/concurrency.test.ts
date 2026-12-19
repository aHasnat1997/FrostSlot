/**
 * Concurrency & capacity invariant tests (`TC-CON-01`, `TC-CON-02`, `TC-CON-07`, `TC-CON-08`).
 * Each Slice 1 concurrency test executes 10 consecutive runs and runs `assertInvariants(pool)`
 * in `afterEach`.
 */

import {
  assertInvariants,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  httpBurst,
  type QueueInspector,
  type RedisInspector,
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
  let redis: RedisInspector;
  let alertQueue: QueueInspector;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let clock: TestClock;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";
    process.env.OUTBOX_POLL_MS = "50";
    process.env.WORKER_BACKOFF_MS = "50";

    pool = createTestPool(25);
    redis = createRedisInspector(TEST_REDIS_URL);
    alertQueue = createQueueInspector("alert-processing", TEST_REDIS_URL);
    clock = new TestClock("2026-12-18T12:00:00.000Z");

    const { createApp } = await import("../../app.factory");
    const app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    closeApp = () => app.close();
  });

  afterAll(async () => {
    await closeApp?.();
    await alertQueue?.close();
    await redis?.close();
    await pool?.end();
  });

  afterEach(async () => {
    await assertInvariants(pool);
  });

  async function resetWithClock(): Promise<FleetFactory> {
    clock.reset("2026-12-18T12:00:00.000Z");
    await resetDatabaseSchema(pool);
    await alertQueue.obliterate().catch(() => {});
    await redis.flushAll();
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

  it("TC-CON-03 [FR-IDM-03]: 20 concurrent bookings with same key -> one shipment and 20 identical 201s (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partner = await factory.createPartner({ code: "PARTNER-C03", rateLimitPerSec: 1000 });
      const trk = await factory.createTruck("TRK-C03");
      const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
      await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 10,
      });

      const deliverBy = clock.plusMinutes(400).toISOString();
      const summary = await httpBurst(baseUrl, 20, () => ({
        method: "POST",
        path: "/api/bookings",
        headers: {
          "X-Partner-Id": partner.code,
          "Idempotency-Key": `con03-same-key-r${run}`,
        },
        body: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 3,
          deliverBy,
          externalRef: `EXT-CON03-R${run}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || r.status !== 201)).toHaveLength(0);
      const ids = new Set(
        summary.results.map((r) => (r.value?.body as { id?: string } | undefined)?.id),
      );
      expect(ids.size).toBe(1);

      const dbRes = await pool.query<{ shipments: string; reserved: string }>(
        `SELECT (SELECT COUNT(*) FROM shipment)::text AS shipments,
                (SELECT SUM(reserved) FROM trip_compartment)::text AS reserved`,
      );
      expect(dbRes.rows[0]).toEqual({ shipments: "1", reserved: "3" });

      await assertInvariants(pool);
    }
  });

  it("TC-CON-04 [FR-IDM-04]: 20 concurrent alerts with same eventId -> one alert, one outbox, one incident (10 runs)", async () => {
    const { FrostSlotWorkerRuntime } = await import("../../alerts/worker-runtime");
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const trk = await factory.createTruck("TRK-C04");
      const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
      await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 8,
      });

      const worker = new FrostSlotWorkerRuntime({
        databaseUrl: TEST_DATABASE_URL,
        redisUrl: TEST_REDIS_URL,
        clock: () => clock.now(),
        outboxPollMs: 50,
        backoffMs: 50,
      });
      await worker.start();
      try {
        const eventId = `evt-con04-r${run}`;
        const summary = await httpBurst(baseUrl, 20, () => ({
          method: "POST",
          path: "/api/alerts",
          body: {
            eventId,
            truckId: trk.code,
            zone: "CHILLED",
            type: "COOLING_FAILURE",
            holdMinutes: 38,
            occurredAt: clock.iso(),
          },
        }));

        expect(summary.results.filter((r) => !r.ok || r.status !== 202)).toHaveLength(0);

        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const check = await pool.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM incident`,
          );
          if (check.rows[0]!.count === "1") break;
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }

        const counts = await pool.query<{
          alerts: string;
          outbox_alerts: string;
          incidents: string;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM alert)::text AS alerts,
             (SELECT COUNT(*) FROM outbox WHERE topic = 'alert-processing')::text AS outbox_alerts,
             (SELECT COUNT(*) FROM incident)::text AS incidents`,
        );
        expect(counts.rows[0]).toEqual({
          alerts: "1",
          outbox_alerts: "1",
          incidents: "1",
        });

        await assertInvariants(pool);
      } finally {
        await worker.stop();
      }
    }
  });

  it("TC-CON-12 [FR-IDM-01]: 20 concurrent bookings with different keys and same externalRef -> 1x201, 19x409 DUPLICATE_EXTERNAL_REF (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partner = await factory.createPartner({ code: "PARTNER-C12", rateLimitPerSec: 1000 });
      const trk = await factory.createTruck("TRK-C12");
      const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
      await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 10,
      });

      const deliverBy = clock.plusMinutes(400).toISOString();
      const summary = await httpBurst(baseUrl, 20, (idx) => ({
        method: "POST",
        path: "/api/bookings",
        headers: {
          "X-Partner-Id": partner.code,
          "Idempotency-Key": `con12-r${run}-k${idx}`,
        },
        body: {
          originHub: "DHK",
          destinationHub: "CTG",
          zone: "CHILLED",
          pallets: 1,
          deliverBy,
          externalRef: `EXT-SAME-R${run}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
      expect(summary.results.filter((r) => r.status === 201)).toHaveLength(1);
      const conflicts = summary.results.filter((r) => r.status === 409);
      expect(conflicts).toHaveLength(19);
      expect(
        conflicts.every(
          (r) => (r.value?.body as { code?: string } | undefined)?.code === "DUPLICATE_EXTERNAL_REF",
        ),
      ).toBe(true);

      const dbRes = await pool.query<{ shipments: string }>(
        `SELECT COUNT(*)::text AS shipments FROM shipment`,
      );
      expect(dbRes.rows[0]!.shipments).toBe("1");

      await assertInvariants(pool);
    }
  });

  async function setupConcurrencyIncident(opts: {
    targetCount?: number;
    targetCapacity?: number;
    targetStatus?: "EN_ROUTE" | "SCHEDULED";
    failPallets?: number;
    truckSuffix: string;
  }) {
    const factory = await resetWithClock();
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: `P-${opts.truckSuffix}`, rateLimitPerSec: 1000 });
    const count = opts.targetCount ?? 2;
    const cap = opts.targetCapacity ?? 6;
    const status = opts.targetStatus ?? "EN_ROUTE";

    for (let i = 1; i <= count; i++) {
      const trk = await factory.createTruck(`TRK-TGT-${opts.truckSuffix}-${i}`);
      const trip = await factory.createTrip({
        truckId: trk.id,
        laneId: lane.id,
        departsOffsetMin: status === "SCHEDULED" ? 60 + i * 10 : -30 + i * 5,
        durationMin: 180 + i * 10,
        status,
      });
      await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: cap,
      });
    }

    const failTrk = await factory.createTruck(`TRK-FAIL-${opts.truckSuffix}`);
    const failTrip = await factory.createTrip({
      truckId: failTrk.id,
      laneId: lane.id,
      departsOffsetMin: -40,
      durationMin: 180,
      status: "EN_ROUTE",
    });
    const failComp = await factory.createCompartment({
      tripId: failTrip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: opts.failPallets ?? 6,
    });
    await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: `EXT-FAIL-${opts.truckSuffix}`,
      compartment: failComp,
      pallets: opts.failPallets ?? 6,
      deadlineOffsetMin: 400,
    });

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
      const alertRes = await fetch(`${baseUrl}/api/alerts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: `evt-con-${opts.truckSuffix}`,
          truckId: failTrk.code,
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 45,
          occurredAt: clock.iso(),
        }),
      });
      expect(alertRes.status).toBe(202);

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const incRes = await pool.query<{ id: string; version: number }>(
          `SELECT id::text AS id, version FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
        );
        if (incRes.rows.length > 0) {
          const plansRes = await pool.query<{ id: string }>(
            `SELECT id::text AS id FROM rescue_plan WHERE incident_id = $1::bigint AND status = 'PROPOSED' ORDER BY rank`,
            [incRes.rows[0]!.id],
          );
          if (plansRes.rows.length >= 2) {
            return {
              factory,
              lane,
              partner,
              incident: incRes.rows[0]!,
              planIds: plansRes.rows.map((p) => p.id),
            };
          }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for incident plans (${opts.truckSuffix})`);
    } finally {
      await worker.stop();
    }
  }

  it("TC-CON-05 [FR-DSP-03]: two concurrent approvals on same version -> one 200, one 409 VERSION_CONFLICT (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const { incident, planIds } = await setupConcurrencyIncident({ truckSuffix: `C05-${run}` });

      const summary = await httpBurst(baseUrl, 2, (idx) => ({
        method: "POST",
        path: `/api/incidents/${incident.id}/approve`,
        body: {
          planId: planIds[idx]!,
          expectedVersion: incident.version,
          actor: `mgr-${idx}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
      expect(summary.results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(summary.results.filter((r) => r.status === 409)).toHaveLength(1);

      const audits = await pool.query<{ seq: number }>(
        `SELECT seq FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
        [incident.id],
      );
      expect(audits.rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
      await assertInvariants(pool);
    }
  });

  it("TC-CON-06 [FR-INV-02, FR-DSP-02]: competing rescue approvals on 2 shared SCHEDULED compartments racing 20 bookings -> no oversell, no deadlock (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const factory = await resetWithClock();
      const origin = await factory.createHub({ code: "DHK" });
      const dest = await factory.createHub({ code: "CTG" });
      const lane = await factory.createLane(origin.id, dest.id);
      const partnerCodes = await bulkCreatePartners(pool, 22);

      // Two shared undeparted SCHEDULED target trucks (4 free slots each = 8 total)
      const trkT1 = await factory.createTruck("TRK-C06-T1");
      const tripT1 = await factory.createTrip({
        truckId: trkT1.id,
        laneId: lane.id,
        departsOffsetMin: 60,
        durationMin: 180,
        status: "SCHEDULED",
      });
      await factory.createCompartment({
        tripId: tripT1.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 4,
      });

      const trkT2 = await factory.createTruck("TRK-C06-T2");
      const tripT2 = await factory.createTrip({
        truckId: trkT2.id,
        laneId: lane.id,
        departsOffsetMin: 90,
        durationMin: 180,
        status: "SCHEDULED",
      });
      await factory.createCompartment({
        tripId: tripT2.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 4,
      });

      // Two failing trucks each needing 6 pallets (spanning BOTH TRK-C06-T1 and TRK-C06-T2!)
      const failIncidents: Array<{ id: string; version: number; planId: string }> = [];
      for (const suffix of ["A", "B"]) {
        const failTrk = await factory.createTruck(`TRK-C06-F-${suffix}`);
        const failTrip = await factory.createTrip({
          truckId: failTrk.id,
          laneId: lane.id,
          departsOffsetMin: -20,
          durationMin: 180,
          status: "EN_ROUTE",
        });
        const failComp = await factory.createCompartment({
          tripId: failTrip.id,
          laneId: lane.id,
          zone: "CHILLED",
          capacity: 6,
        });
        const pRow = await pool.query<{ id: number }>(`SELECT id FROM partner WHERE code = $1`, [
          suffix === "A" ? partnerCodes[20]! : partnerCodes[21]!,
        ]);
        await factory.createShipmentWithAllocation({
          partnerId: pRow.rows[0]!.id,
          externalRef: `EXT-C06-${run}-${suffix}`,
          compartment: failComp,
          pallets: 6,
          deadlineOffsetMin: 400,
        });
      }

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
        for (const suffix of ["A", "B"]) {
          const res = await fetch(`${baseUrl}/api/alerts`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              eventId: `evt-c06-${run}-${suffix}`,
              truckId: `TRK-C06-F-${suffix}`,
              zone: "CHILLED",
              type: "COOLING_FAILURE",
              holdMinutes: 45,
              occurredAt: clock.iso(),
            }),
          });
          expect(res.status).toBe(202);
        }

        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const res = await pool.query<{ id: string; version: number; plan_id: string }>(
            `SELECT i.id::text AS id, i.version, rp.id::text AS plan_id
             FROM incident i
             JOIN rescue_plan rp ON rp.incident_id = i.id AND rp.status = 'PROPOSED' AND rp.rank = 1
             WHERE i.status = 'AWAITING_APPROVAL'
             ORDER BY i.id`,
          );
          if (res.rows.length === 2) {
            failIncidents.push(
              ...res.rows.map((r) => ({ id: r.id, version: r.version, planId: r.plan_id })),
            );
            break;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        expect(failIncidents).toHaveLength(2);
      } finally {
        await worker.stop();
      }

      const deliverBy = clock.plusMinutes(400).toISOString();
      // Burst 22 requests simultaneously: 2 competing approvals + 20 3-pallet bookings
      const summary = await httpBurst(baseUrl, 22, (idx) => {
        if (idx < 2) {
          const target = failIncidents[idx]!;
          return {
            method: "POST",
            path: `/api/incidents/${target.id}/approve`,
            body: {
              planId: target.planId,
              expectedVersion: target.version,
              actor: `mgr-c06-${idx}`,
            },
          };
        }
        const bIdx = idx - 2;
        return {
          method: "POST",
          path: "/api/bookings",
          headers: {
            "X-Partner-Id": partnerCodes[bIdx]!,
            "Idempotency-Key": `c06-bkg-r${run}-${bIdx}`,
          },
          body: {
            originHub: "DHK",
            destinationHub: "CTG",
            zone: "CHILLED",
            pallets: 3,
            deliverBy,
            externalRef: `EXT-C06-BKG-R${run}-${bIdx}`,
          },
        };
      });

      const serverErrors = summary.results.filter(
        (r) => !r.ok || r.status === null || r.status >= 500,
      );
      expect(serverErrors).toHaveLength(0);

      const approvedIncidents = summary.results
        .slice(0, 2)
        .filter((r) => r.status === 200).length;
      expect(approvedIncidents).toBeLessThanOrEqual(1);

      await assertInvariants(pool);
    }
  });

  it("TC-CON-11 [FR-DSP-03, FR-AUD-01]: 20 managers approving across plans at once -> 1x200, 19x409, 20 contiguous audit rows (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const { incident, planIds } = await setupConcurrencyIncident({ truckSuffix: `C11-${run}` });

      const summary = await httpBurst(baseUrl, 20, (idx) => ({
        method: "POST",
        path: `/api/incidents/${incident.id}/approve`,
        body: {
          planId: planIds[idx % planIds.length]!,
          expectedVersion: incident.version,
          actor: `mgr-${idx}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
      expect(summary.results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(summary.results.filter((r) => r.status === 409)).toHaveLength(19);

      const audits = await pool.query<{ seq: number; action: string }>(
        `SELECT seq, action FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
        [incident.id],
      );
      expect(audits.rows.map((r) => r.seq)).toEqual(
        Array.from({ length: 22 }, (_, i) => i + 1),
      );
      expect(audits.rows.filter((r) => r.action === "RESCUE_APPROVED")).toHaveLength(1);
      expect(audits.rows.filter((r) => r.action === "RESCUE_CONFLICT")).toHaveLength(19);

      await assertInvariants(pool);
    }
  });

  it("TC-CON-13 [FR-DSP-04, FR-AUD-01]: 20 concurrent overrides before pickup -> 1x200, 19x409, contiguous audit rows (10 runs)", async () => {
    for (let run = 1; run <= CONCURRENCY_RUNS; run++) {
      const { incident, planIds } = await setupConcurrencyIncident({ truckSuffix: `C13-${run}` });

      const approveRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planId: planIds[0]!,
          expectedVersion: incident.version,
          actor: "mgr-initial",
        }),
      });
      expect(approveRes.status).toBe(200);
      const approvedVer = ((await approveRes.json()) as { version: number }).version;

      const summary = await httpBurst(baseUrl, 20, (idx) => ({
        method: "POST",
        path: `/api/incidents/${incident.id}/override`,
        body: {
          planId: planIds[1]!,
          expectedVersion: approvedVer,
          actor: `mgr-ov-${idx}`,
        },
      }));

      expect(summary.results.filter((r) => !r.ok || (r.status ?? 500) >= 500)).toHaveLength(0);
      expect(summary.results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(summary.results.filter((r) => r.status === 409)).toHaveLength(19);

      const audits = await pool.query<{ seq: number; action: string }>(
        `SELECT seq, action FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
        [incident.id],
      );
      expect(audits.rows.map((r) => r.seq)).toEqual(
        Array.from({ length: 23 }, (_, i) => i + 1),
      );
      expect(audits.rows.filter((r) => r.action === "RESCUE_OVERRIDDEN")).toHaveLength(1);

      await assertInvariants(pool);
    }
  });

  it("TC-CON-14 [FR-DSP-03, NFR-PERF-01]: 100 concurrent managers approving at once -> 1x200, 99x409, zero 5xx, p95 < 2s (D1)", async () => {
    const { incident, planIds } = await setupConcurrencyIncident({ truckSuffix: "C14" });
    const summary = await httpBurst(baseUrl, 100, (idx) => ({
      method: "POST",
      path: `/api/incidents/${incident.id}/approve`,
      body: {
        planId: planIds[idx % planIds.length]!,
        expectedVersion: incident.version,
        actor: `mgr-100-${idx}`,
      },
    }));

    const statuses = summary.results.map((r) => r.status);
    expect(statuses.filter((s) => s === null || s === undefined || s >= 500)).toHaveLength(0);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(99);
    expect(summary.p95Ms).toBeLessThan(2_000);

    const audits = await pool.query<{ seq: number; action: string }>(
      `SELECT seq, action FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
      [incident.id],
    );
    expect(audits.rows.map((r) => r.seq)).toEqual(
      Array.from({ length: 102 }, (_, i) => i + 1),
    );
    expect(audits.rows.filter((r) => r.action === "RESCUE_APPROVED")).toHaveLength(1);
    expect(audits.rows.filter((r) => r.action === "RESCUE_CONFLICT")).toHaveLength(99);

    console.log(
      `[TC-CON-14] total=100 p50Ms=${summary.p50Ms.toFixed(2)}ms p95Ms=${summary.p95Ms.toFixed(2)}ms maxMs=${summary.maxMs.toFixed(2)}ms`,
    );
    await assertInvariants(pool);
  });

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
