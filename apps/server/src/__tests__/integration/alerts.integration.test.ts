/**
 * Integration tests for alerts ingestion, transactional outbox relay,
 * idempotent BullMQ worker processing, retries/dead-letter queue,
 * compartment-scoped failure isolation, and crash recovery (`TC-ALT-01..09`).
 */

import {
  assertInvariants,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  installOutboxFaultTrigger,
  type QueueInspector,
  type RedisInspector,
  removeOutboxFaultTrigger,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
  withServiceDown,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface WorkerHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
  relayOnce(): Promise<number>;
}

describe("Alerts, outbox & worker orchestration (FR-IDM-04, FR-ALT-01..05, NFR-REL-02, NFR-REL-04)", () => {
  let pool: Pool;
  let redis: RedisInspector;
  let alertQueue: QueueInspector;
  let rescueQueue: QueueInspector;
  let dlq: QueueInspector;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let clock: TestClock;
  let factory: FleetFactory;
  let activeWorkers: WorkerHandle[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    process.env.DEMO_MODE = "true";
    process.env.CORS_ORIGIN = "http://localhost:5173";
    process.env.OUTBOX_POLL_MS = "50";
    process.env.WORKER_BACKOFF_MS = "50";

    pool = createTestPool(20);
    redis = createRedisInspector(TEST_REDIS_URL);
    alertQueue = createQueueInspector("alert-processing", TEST_REDIS_URL);
    rescueQueue = createQueueInspector("rescue-planning", TEST_REDIS_URL);
    dlq = createQueueInspector("dead-letter", TEST_REDIS_URL);
    clock = new TestClock("2026-12-18T12:00:00.000Z");

    const { createApp } = await import("../../app.factory");
    const app = await createApp({ logger: false });
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    closeApp = () => app.close();
  });

  afterAll(async () => {
    for (const w of activeWorkers) {
      await w.stop().catch(() => {});
    }
    await closeApp?.();
    await alertQueue?.close();
    await rescueQueue?.close();
    await dlq?.close();
    await redis?.close();
    await pool?.end();
  });

  beforeEach(async () => {
    clock.reset("2026-12-18T12:00:00.000Z");
    await resetDatabaseSchema(pool);
    await alertQueue.obliterate().catch(() => {});
    await rescueQueue.obliterate().catch(() => {});
    await dlq.obliterate().catch(() => {});
    await redis.flushAll();
    factory = new FleetFactory(pool, clock);
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: clock.iso() }),
    });
  });

  afterEach(async () => {
    for (const w of activeWorkers) {
      await w.stop().catch(() => {});
    }
    activeWorkers = [];
    await removeOutboxFaultTrigger(pool);
    await assertInvariants(pool);
  });

  async function startWorkerRuntime(): Promise<WorkerHandle> {
    const mod = await import("../../alerts/worker-runtime");
    const runtime: WorkerHandle = new mod.FrostSlotWorkerRuntime({
      databaseUrl: TEST_DATABASE_URL,
      redisUrl: TEST_REDIS_URL,
      clock: () => clock.now(),
      outboxPollMs: 50,
      backoffMs: 50,
    });
    await runtime.start();
    activeWorkers.push(runtime);
    return runtime;
  }

  async function pollUntil(predicate: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
  }

  async function setupTruckWithBothZones() {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id, 250);
    const partner = await factory.createPartner({ code: "PARTNER-A", rateLimitPerSec: 200 });
    const truck = await factory.createTruck("TRK-03");
    const trip = await factory.createTrip({
      truckId: truck.id,
      laneId: lane.id,
      departsOffsetMin: 60,
      durationMin: 180,
      status: "SCHEDULED",
    });
    const chilled = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 8,
    });
    const frozen = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "FROZEN",
      capacity: 6,
    });
    return { lane, partner, truck, trip, chilled, frozen };
  }

  async function postAlert(body: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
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

  it("TC-ALT-01 [FR-ALT-01]: valid alert returns 202 and stores alert and outbox rows in one transaction", async () => {
    const { truck } = await setupTruckWithBothZones();

    const bad = await postAlert({ eventId: "bad-1", truckId: truck.code, type: "COOLING_FAILURE" });
    expect(bad.status).toBe(400);

    const unknown = await postAlert({
      eventId: "unk-1",
      truckId: "TRK-UNKNOWN",
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(unknown.status).toBe(404);

    const ok = await postAlert({
      eventId: "evt-alt-01",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(ok.status).toBe(202);

    const counts = await pool.query<{ alerts: string; outbox_rows: string; topic: string }>(
      `SELECT
         (SELECT COUNT(*) FROM alert)::text AS alerts,
         (SELECT COUNT(*) FROM outbox)::text AS outbox_rows,
         (SELECT topic FROM outbox LIMIT 1) AS topic`,
    );
    expect(counts.rows[0]).toEqual({
      alerts: "1",
      outbox_rows: "1",
      topic: "alert-processing",
    });
  });

  it("TC-ALT-02 [FR-IDM-04]: same eventId submitted twice creates one alert, one outbox row, and one incident", async () => {
    const { truck } = await setupTruckWithBothZones();
    const payload = {
      eventId: "evt-alt-02",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    };

    const r1 = await postAlert(payload);
    const r2 = await postAlert(payload);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(202);

    await startWorkerRuntime();
    await pollUntil(async () => {
      const res = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM incident`,
      );
      return res.rows[0]!.count === "1";
    });

    const counts = await pool.query<{ alerts: string; outbox_alerts: string; incidents: string }>(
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
  });

  it("TC-ALT-03 [FR-ALT-04]: 50 different alerts for one truck and zone keep one open incident and one planning event", async () => {
    const { truck } = await setupTruckWithBothZones();
    await startWorkerRuntime();

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, idx) =>
        postAlert({
          eventId: `evt-burst-alt03-${idx}`,
          truckId: truck.code,
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 38,
          occurredAt: clock.iso(),
        }),
      ),
    );
    expect(responses.every((r) => r.status === 202)).toBe(true);

    await pollUntil(async () => {
      const res = await pool.query<{ pending: string }>(
        `SELECT COUNT(*)::text AS pending FROM outbox WHERE topic = 'alert-processing' AND published_at IS NULL`,
      );
      const linked = await pool.query<{ unlinked: string }>(
        `SELECT COUNT(*)::text AS unlinked FROM alert WHERE incident_id IS NULL`,
      );
      return res.rows[0]!.pending === "0" && linked.rows[0]!.unlinked === "0";
    });

    const counts = await pool.query<{
      alerts: string;
      incidents: string;
      rescue_outbox: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM alert)::text AS alerts,
         (SELECT COUNT(*) FROM incident WHERE status <> 'COMPLETED')::text AS incidents,
         (SELECT COUNT(*) FROM outbox WHERE topic = 'rescue-planning')::text AS rescue_outbox`,
    );
    expect(counts.rows[0]).toEqual({
      alerts: "50",
      incidents: "1",
      rescue_outbox: "1",
    });
  });

  it("TC-ALT-04 [FR-ALT-02, NFR-REL-02]: with Redis unavailable, alert is stored and processed after Redis returns", async () => {
    const { truck } = await setupTruckWithBothZones();

    await withServiceDown("test-redis", async () => {
      const res = await postAlert({
        eventId: "evt-alt-04",
        truckId: truck.code,
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 38,
        occurredAt: clock.iso(),
      });
      expect(res.status).toBe(202);

      const stored = await pool.query<{ alerts: string; pending: string }>(
        `SELECT
           (SELECT COUNT(*) FROM alert)::text AS alerts,
           (SELECT COUNT(*) FROM outbox WHERE published_at IS NULL)::text AS pending`,
      );
      expect(stored.rows[0]).toEqual({ alerts: "1", pending: "1" });
    });

    await startWorkerRuntime();
    await pollUntil(async () => {
      const inc = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM incident`,
      );
      return inc.rows[0]!.count === "1";
    });
  });

  it("TC-ALT-05 [FR-ALT-02, NFR-REL-04]: duplicate delivery of alert job creates one incident and one planning outbox row", async () => {
    const { truck, chilled } = await setupTruckWithBothZones();
    const res = await postAlert({
      eventId: "evt-alt-05",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(res.status).toBe(202);

    const alertRow = await pool.query<{ id: string }>(
      `SELECT id::text AS id FROM alert WHERE event_id = 'evt-alt-05'`,
    );

    // Manually enqueue a duplicate delivery with a distinct BullMQ jobId before worker starts.
    await alertQueue.addJob(
      "process-alert",
      {
        alertId: alertRow.rows[0]!.id,
        eventId: "evt-alt-05",
        tripCompartmentId: String(chilled.id),
        type: "COOLING_FAILURE",
        holdMinutes: 38,
        occurredAt: clock.iso(),
      },
      "dup-delivery-1",
    );

    await startWorkerRuntime();
    await pollUntil(async () => {
      const out = await pool.query<{ unpublished: string; rescue: string }>(
        `SELECT
           (SELECT COUNT(*) FROM outbox WHERE topic = 'alert-processing' AND published_at IS NULL)::text AS unpublished,
           (SELECT COUNT(*) FROM outbox WHERE topic = 'rescue-planning')::text AS rescue`,
      );
      return out.rows[0]!.unpublished === "0" && out.rows[0]!.rescue === "1";
    });

    const incRes = await pool.query<{ incidents: string; rescue: string }>(
      `SELECT
         (SELECT COUNT(*) FROM incident)::text AS incidents,
         (SELECT COUNT(*) FROM outbox WHERE topic = 'rescue-planning')::text AS rescue`,
    );
    expect(incRes.rows[0]).toEqual({ incidents: "1", rescue: "1" });
  });

  it("TC-ALT-06 [FR-ALT-03]: job that always fails is retried with backoff then moved to dead-letter queue and job_failure", async () => {
    await startWorkerRuntime();

    await alertQueue.queue.add(
      "process-alert",
      {
        alertId: "999999",
        eventId: "evt-always-fail",
        tripCompartmentId: "999999",
        type: "COOLING_FAILURE",
        holdMinutes: 30,
        occurredAt: clock.iso(),
      },
      {
        jobId: "always-fail-job-1",
        attempts: 3,
        backoff: { type: "exponential", delay: 40 },
      },
    );

    await pollUntil(async () => {
      const dlqCounts = await dlq.getCounts();
      const failureRows = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM job_failure`,
      );
      return dlqCounts.waiting >= 1 && Number(failureRows.rows[0]!.count) >= 1;
    }, 8_000);

    const failureRes = await pool.query<{ queue: string; job_id: string; attempts: number }>(
      `SELECT queue, job_id, attempts FROM job_failure WHERE job_id = 'always-fail-job-1'`,
    );
    expect(failureRes.rows[0]).toEqual({
      queue: "alert-processing",
      job_id: "always-fail-job-1",
      attempts: 3,
    });
  });

  it("TC-ALT-07 [FR-ALT-05, FR-SHP-01]: cooling failure blocks bookings on failed zone, marks shipments AT_RISK, and leaves other healthy zone bookable", async () => {
    const { truck, chilled, partner } = await setupTruckWithBothZones();
    const { shipment } = await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-AT-RISK-1",
      compartment: chilled,
      pallets: 3,
      deadlineOffsetMin: 400,
    });

    await startWorkerRuntime();
    const res = await postAlert({
      eventId: "evt-alt-07",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(res.status).toBe(202);

    await pollUntil(async () => {
      const compRes = await pool.query<{ health: string }>(
        `SELECT health FROM trip_compartment WHERE id = $1`,
        [chilled.id],
      );
      return compRes.rows[0]!.health === "FAILED";
    });

    const shpRes = await pool.query<{ status: string }>(
      `SELECT status FROM shipment WHERE id = $1`,
      [shipment.id],
    );
    expect(shpRes.rows[0]!.status).toBe("AT_RISK");

    const deliverBy = clock.plusMinutes(400).toISOString();
    const chilledBooking = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Partner-Id": partner.code,
        "Idempotency-Key": "key-alt07-chilled",
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 1,
        deliverBy,
        externalRef: "EXT-ALT07-C",
      }),
    });
    expect(chilledBooking.status).toBe(409);

    const frozenBooking = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Partner-Id": partner.code,
        "Idempotency-Key": "key-alt07-frozen",
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "FROZEN",
        pallets: 2,
        deliverBy,
        externalRef: "EXT-ALT07-F",
      }),
    });
    expect(frozenBooking.status).toBe(201);
  });

  it("TC-ALT-08 [FR-ALT-02, NFR-REL-04]: worker stopped before relaying and restarted finishes pending alert once", async () => {
    const { truck } = await setupTruckWithBothZones();
    const firstWorker = await startWorkerRuntime();
    await firstWorker.stop();

    const res = await postAlert({
      eventId: "evt-alt-08",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(res.status).toBe(202);

    await startWorkerRuntime();
    await pollUntil(async () => {
      const incRes = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM incident`,
      );
      return incRes.rows[0]!.count === "1";
    });

    const rescueOut = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM outbox WHERE topic = 'rescue-planning'`,
    );
    expect(rescueOut.rows[0]!.count).toBe("1");
  });

  it("TC-ALT-09 [FR-ALT-01, FR-ALT-02]: outbox fault rolls back alert with zero queue jobs; committed alert relays once worker starts", async () => {
    const { truck } = await setupTruckWithBothZones();
    await installOutboxFaultTrigger(pool);

    const failed = await postAlert({
      eventId: "evt-alt-09-fail",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);

    const afterFail = await pool.query<{ alerts: string; outbox_rows: string }>(
      `SELECT
         (SELECT COUNT(*) FROM alert)::text AS alerts,
         (SELECT COUNT(*) FROM outbox)::text AS outbox_rows`,
    );
    expect(afterFail.rows[0]).toEqual({ alerts: "0", outbox_rows: "0" });
    const queueAfterFail = await alertQueue.getCounts();
    expect(queueAfterFail.waiting + queueAfterFail.active + queueAfterFail.completed).toBe(0);

    await removeOutboxFaultTrigger(pool);

    const committed = await postAlert({
      eventId: "evt-alt-09-ok",
      truckId: truck.code,
      zone: "CHILLED",
      type: "COOLING_FAILURE",
      holdMinutes: 38,
      occurredAt: clock.iso(),
    });
    expect(committed.status).toBe(202);

    await startWorkerRuntime();
    await pollUntil(async () => {
      const pubRes = await pool.query<{ published: string; incidents: string }>(
        `SELECT
           (SELECT COUNT(*) FROM outbox WHERE topic = 'alert-processing' AND published_at IS NOT NULL)::text AS published,
           (SELECT COUNT(*) FROM incident)::text AS incidents`,
      );
      return pubRes.rows[0]!.published === "1" && pubRes.rows[0]!.incidents === "1";
    });
  });
});
