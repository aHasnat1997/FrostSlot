/**
 * Dispatcher decision & audit integration tests.
 * Slice 3 implements `TC-DSP-03` (stale plan) and `TC-DSP-06` (partial confirmation).
 * Slice 4 implements `TC-DSP-01`, `TC-DSP-02`, `TC-DSP-04`, `TC-DSP-05`, `TC-DSP-07`.
 */

import {
  assertInvariants,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  installAuditFaultTrigger,
  type QueueInspector,
  type RedisInspector,
  removeAuditFaultTrigger,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

describe("Dispatcher decisions & audit trail (FR-DSP-01..05, FR-AUD-01)", () => {
  let pool: Pool;
  let redis: RedisInspector;
  let alertQueue: QueueInspector;
  let rescueQueue: QueueInspector;
  let dlq: QueueInspector;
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
    await worker?.stop().catch(() => {});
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
    await worker?.stop().catch(() => {});
    worker = null;
    await removeAuditFaultTrigger(pool);
    await assertInvariants(pool);
  });

  async function startWorker() {
    const { FrostSlotWorkerRuntime } = await import("../../alerts/worker-runtime");
    worker = new FrostSlotWorkerRuntime({
      databaseUrl: TEST_DATABASE_URL,
      redisUrl: TEST_REDIS_URL,
      clock: () => clock.now(),
      outboxPollMs: 40,
      backoffMs: 40,
    });
    await worker.start();
  }

  async function pollUntil<T>(fn: () => Promise<T | null>, timeoutMs = 8_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val !== null) return val;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
  }

  async function setupTwoOptionIncident(factoryRef: FleetFactory) {
    const origin = await factoryRef.createHub({ code: "DHK" });
    const dest = await factoryRef.createHub({ code: "CTG" });
    const lane = await factoryRef.createLane(origin.id, dest.id);
    const partner = await factoryRef.createPartner({ code: "PARTNER-DSP", rateLimitPerSec: 200 });

    const trk1 = await factoryRef.createTruck("TRK-DSP-1");
    const trip1 = await factoryRef.createTrip({
      truckId: trk1.id,
      laneId: lane.id,
      departsOffsetMin: -30,
      durationMin: 180,
      status: "EN_ROUTE",
    });
    await factoryRef.createCompartment({
      tripId: trip1.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 6,
    });

    const trk2 = await factoryRef.createTruck("TRK-DSP-2");
    const trip2 = await factoryRef.createTrip({
      truckId: trk2.id,
      laneId: lane.id,
      departsOffsetMin: -20,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    await factoryRef.createCompartment({
      tripId: trip2.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 6,
    });

    const trkFail = await factoryRef.createTruck("TRK-DSP-FAIL");
    const tripFail = await factoryRef.createTrip({
      truckId: trkFail.id,
      laneId: lane.id,
      departsOffsetMin: -40,
      durationMin: 180,
      status: "EN_ROUTE",
    });
    const compFail = await factoryRef.createCompartment({
      tripId: tripFail.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 6,
    });
    const { shipment } = await factoryRef.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-DSP-SRC",
      compartment: compFail,
      pallets: 6,
      deadlineOffsetMin: 400,
    });

    await startWorker();
    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: `evt-dsp-${Math.random().toString(36).slice(2, 8)}`,
        truckId: trkFail.code,
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 45,
        occurredAt: clock.iso(),
      }),
    });
    expect(alertRes.status).toBe(202);

    const ready = await pollUntil(async () => {
      const incRes = await pool.query<{ id: string; version: number }>(
        `SELECT id::text AS id, version FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
      );
      if (incRes.rows.length === 0) return null;
      const plansRes = await pool.query<{ id: string; strategy: string; rank: number }>(
        `SELECT id::text AS id, strategy, rank
         FROM rescue_plan
         WHERE incident_id = $1::bigint AND status = 'PROPOSED'
         ORDER BY rank`,
        [incRes.rows[0]!.id],
      );
      if (plansRes.rows.length < 2) return null;
      return { incident: incRes.rows[0]!, plans: plansRes.rows };
    });

    return { lane, partner, shipment, compFail, ...ready };
  }

  it("TC-DSP-01 [FR-DSP-01, FR-DSP-02, FR-AUD-01]: approving a valid plan moves cargo and writes audit event atomically; audit fault rolls back everything", async () => {
    const { incident, plans } = await setupTwoOptionIncident(factory);

    const beforeTotal = await pool.query<{ total: string }>(
      `SELECT SUM(reserved)::text AS total FROM trip_compartment`,
    );

    // Part A: inject DB audit fault -> entire approve rolls back.
    await installAuditFaultTrigger(pool);
    const faultRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[0]!.id,
        expectedVersion: incident.version,
        actor: "mgr-1",
      }),
    });
    expect(faultRes.status).toBeGreaterThanOrEqual(500);

    const afterFault = await pool.query<{
      inc_status: string;
      plan_status: string;
      audits: string;
      total_reserved: string;
    }>(
      `SELECT
         (SELECT status FROM incident WHERE id = $1::bigint) AS inc_status,
         (SELECT status FROM rescue_plan WHERE id = $2::bigint) AS plan_status,
         (SELECT COUNT(*)::text FROM audit_event WHERE incident_id = $1::bigint AND action = 'RESCUE_APPROVED') AS audits,
         (SELECT SUM(reserved)::text FROM trip_compartment) AS total_reserved`,
      [incident.id, plans[0]!.id],
    );
    expect(afterFault.rows[0]).toEqual({
      inc_status: "AWAITING_APPROVAL",
      plan_status: "PROPOSED",
      audits: "0",
      total_reserved: beforeTotal.rows[0]!.total,
    });

    // Part B: remove fault -> approve succeeds atomically; total reserved unchanged.
    await removeAuditFaultTrigger(pool);
    const okRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[0]!.id,
        expectedVersion: incident.version,
        actor: "mgr-1",
      }),
    });
    expect(okRes.status).toBe(200);

    const afterOk = await pool.query<{
      total_reserved: string;
      moved_allocs: string;
      audit_action: string;
      audit_seq: number;
    }>(
      `SELECT
         (SELECT SUM(reserved)::text FROM trip_compartment) AS total_reserved,
         (SELECT COUNT(*)::text FROM allocation WHERE status = 'MOVED') AS moved_allocs,
         (SELECT action FROM audit_event WHERE incident_id = $1::bigint AND action = 'RESCUE_APPROVED' LIMIT 1) AS audit_action,
         (SELECT seq FROM audit_event WHERE incident_id = $1::bigint AND action = 'RESCUE_APPROVED' LIMIT 1) AS audit_seq`,
      [incident.id],
    );
    expect(afterOk.rows[0]).toEqual({
      total_reserved: beforeTotal.rows[0]!.total,
      moved_allocs: "1",
      audit_action: "RESCUE_APPROVED",
      audit_seq: 3,
    });
  });

  it("TC-DSP-02 [FR-DSP-03]: stale expectedVersion returns 409 VERSION_CONFLICT, changes nothing, and writes RESCUE_CONFLICT audit row", async () => {
    const { incident, plans } = await setupTwoOptionIncident(factory);

    const res = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[0]!.id,
        expectedVersion: incident.version + 99,
        actor: "mgr-stale",
      }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("VERSION_CONFLICT");

    const check = await pool.query<{ status: string; version: number; audit_action: string }>(
      `SELECT i.status, i.version, ae.action AS audit_action
       FROM incident i
       JOIN audit_event ae ON ae.incident_id = i.id AND ae.action = 'RESCUE_CONFLICT'
       WHERE i.id = $1::bigint`,
      [incident.id],
    );
    expect(check.rows[0]).toEqual({
      status: "AWAITING_APPROVAL",
      version: incident.version,
      audit_action: "RESCUE_CONFLICT",
    });
  });

  it("TC-DSP-03 [FR-DSP-02]: second incident approved first consumes TRK-01 chilled slots; first incident gets 409 PLAN_STALE, rolls back, logs RESCUE_STALE, and triggers replan", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-STALE" });

    // Shared target compartment: TRK-01 CHILLED with 4 free slots
    const trk01 = await factory.createTruck("TRK-01");
    const trip01 = await factory.createTrip({
      truckId: trk01.id,
      laneId: lane.id,
      departsOffsetMin: -30,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    await factory.createCompartment({
      tripId: trip01.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });

    // Two failing trucks each carrying 4 chilled pallets
    const trkA = await factory.createTruck("TRK-FAIL-A");
    const tripA = await factory.createTrip({
      truckId: trkA.id,
      laneId: lane.id,
      departsOffsetMin: -40,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    const compA = await factory.createCompartment({
      tripId: tripA.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });
    await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-STALE-A",
      compartment: compA,
      pallets: 4,
      deadlineOffsetMin: 400,
    });

    const trkB = await factory.createTruck("TRK-FAIL-B");
    const tripB = await factory.createTrip({
      truckId: trkB.id,
      laneId: lane.id,
      departsOffsetMin: -20,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    const compB = await factory.createCompartment({
      tripId: tripB.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });
    await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-STALE-B",
      compartment: compB,
      pallets: 4,
      deadlineOffsetMin: 400,
    });

    await startWorker();

    for (const [evt, truckCode] of [
      ["evt-stale-a", "TRK-FAIL-A"],
      ["evt-stale-b", "TRK-FAIL-B"],
    ] as const) {
      const r = await fetch(`${baseUrl}/api/alerts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: evt,
          truckId: truckCode,
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 45,
          occurredAt: clock.iso(),
        }),
      });
      expect(r.status).toBe(202);
    }

    const readyIncidents = await pollUntil(async () => {
      const res = await pool.query<{
        id: string;
        version: number;
        truck_code: string;
        plan_id: string;
      }>(
        `SELECT i.id::text AS id, i.version, tr.code AS truck_code, rp.id::text AS plan_id
         FROM incident i
         JOIN trip_compartment tc ON tc.id = i.trip_compartment_id
         JOIN trip t ON t.id = tc.trip_id
         JOIN truck tr ON tr.id = t.truck_id
         JOIN rescue_plan rp ON rp.incident_id = i.id AND rp.status = 'PROPOSED' AND rp.rank = 1
         WHERE i.status = 'AWAITING_APPROVAL'
         ORDER BY tr.code`,
      );
      return res.rows.length === 2 ? res.rows : null;
    });

    const incA = readyIncidents.find((r) => r.truck_code === "TRK-FAIL-A")!;
    const incB = readyIncidents.find((r) => r.truck_code === "TRK-FAIL-B")!;

    // Approve Incident B FIRST -> consumes TRK-01 chilled slots.
    const approveB = await fetch(`${baseUrl}/api/incidents/${incB.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: incB.plan_id,
        expectedVersion: incB.version,
        actor: "dispatcher-b",
      }),
    });
    expect(approveB.status).toBe(200);

    // Approve Incident A's now-stale plan -> 409 PLAN_STALE.
    const approveA = await fetch(`${baseUrl}/api/incidents/${incA.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: incA.plan_id,
        expectedVersion: incA.version,
        actor: "dispatcher-a",
      }),
    });
    expect(approveA.status).toBe(409);
    const bodyA = (await approveA.json()) as { code?: string };
    expect(bodyA.code).toBe("PLAN_STALE");

    const planARow = await pool.query<{ status: string }>(
      `SELECT status FROM rescue_plan WHERE id = $1::bigint`,
      [incA.plan_id],
    );
    expect(planARow.rows[0]!.status).toBe("STALE");

    const auditARow = await pool.query<{ action: string; outcome: string; seq: number }>(
      `SELECT action, outcome, seq FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
      [incA.id],
    );
    expect(auditARow.rows).toEqual([
      { action: "INCIDENT_OPENED", outcome: "OPENED", seq: 1 },
      { action: "PLANS_GENERATED", outcome: "READY", seq: 2 },
      { action: "RESCUE_STALE", outcome: "REJECTED", seq: 3 },
    ]);

    // Replan job ran and marked Incident A NO_CAPACITY (0 free slots left).
    await pollUntil(async () => {
      const res = await pool.query<{ status: string }>(
        `SELECT status FROM incident WHERE id = $1::bigint`,
        [incA.id],
      );
      return res.rows[0]!.status === "NO_CAPACITY" ? true : null;
    });
  });

  it("TC-DSP-04 [FR-DSP-04]: override before pickup releases old plan space and reserves new plan space atomically", async () => {
    const { incident, plans } = await setupTwoOptionIncident(factory);

    const approveRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[0]!.id,
        expectedVersion: incident.version,
        actor: "mgr-1",
      }),
    });
    expect(approveRes.status).toBe(200);
    const approvedBody = (await approveRes.json()) as { version: number };

    const totalBefore = await pool.query<{ total: string }>(
      `SELECT SUM(reserved)::text AS total FROM trip_compartment`,
    );

    const overrideRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/override`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[1]!.id,
        expectedVersion: approvedBody.version,
        actor: "mgr-2",
      }),
    });
    expect(overrideRes.status).toBe(200);

    const state = await pool.query<{
      old_status: string;
      new_status: string;
      released: string;
      total_after: string;
    }>(
      `SELECT
         (SELECT status FROM rescue_plan WHERE id = $1::bigint) AS old_status,
         (SELECT status FROM rescue_plan WHERE id = $2::bigint) AS new_status,
         (SELECT COUNT(*)::text FROM allocation WHERE created_by_plan_id = $1::bigint AND status = 'RELEASED') AS released,
         (SELECT SUM(reserved)::text FROM trip_compartment) AS total_after`,
      [plans[0]!.id, plans[1]!.id],
    );
    expect(state.rows[0]!.old_status).toBe("SUPERSEDED");
    expect(state.rows[0]!.new_status).toBe("APPROVED");
    expect(Number(state.rows[0]!.released)).toBeGreaterThanOrEqual(1);
    expect(state.rows[0]!.total_after).toBe(totalBefore.rows[0]!.total);
  });

  it("TC-DSP-05 [FR-DSP-04]: override after pickup returns 409 ALREADY_PICKED_UP and logs OVERRIDE_BLOCKED", async () => {
    const { incident, plans } = await setupTwoOptionIncident(factory);

    const approveRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[0]!.id,
        expectedVersion: incident.version,
        actor: "mgr-1",
      }),
    });
    expect(approveRes.status).toBe(200);
    const approvedBody = (await approveRes.json()) as { version: number };

    const pickupRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/pickup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedVersion: approvedBody.version,
        actor: "dock-lead",
      }),
    });
    expect(pickupRes.status).toBe(200);
    const pickupBody = (await pickupRes.json()) as { version: number };

    const blockedRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/override`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: plans[1]!.id,
        expectedVersion: pickupBody.version,
        actor: "mgr-late",
      }),
    });
    expect(blockedRes.status).toBe(409);
    const blockedBody = (await blockedRes.json()) as { code?: string };
    expect(blockedBody.code).toBe("ALREADY_PICKED_UP");

    const auditActions = await pool.query<{ action: string; seq: number }>(
      `SELECT action, seq FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
      [incident.id],
    );
    expect(auditActions.rows).toEqual([
      { action: "INCIDENT_OPENED", seq: 1 },
      { action: "PLANS_GENERATED", seq: 2 },
      { action: "RESCUE_APPROVED", seq: 3 },
      { action: "PICKUP_COMPLETED", seq: 4 },
      { action: "OVERRIDE_BLOCKED", seq: 5 },
    ]);
  });

  it("TC-DSP-06 [FR-DSP-05]: approving a partial rescue plan without explicit confirmation is rejected; with confirmation succeeds", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-PARTIAL" });

    // Only 2 free slots for 5 failing pallets -> partial plan (2 placed, 3 stranded)
    const targetTrk = await factory.createTruck("TRK-TGT-2");
    const targetTrip = await factory.createTrip({
      truckId: targetTrk.id,
      laneId: lane.id,
      departsOffsetMin: -25,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    await factory.createCompartment({
      tripId: targetTrip.id,
      laneId: lane.id,
      zone: "FROZEN",
      capacity: 2,
    });

    const failTrk = await factory.createTruck("TRK-FAIL-P");
    const failTrip = await factory.createTrip({
      truckId: failTrk.id,
      laneId: lane.id,
      departsOffsetMin: -30,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    const failComp = await factory.createCompartment({
      tripId: failTrip.id,
      laneId: lane.id,
      zone: "FROZEN",
      capacity: 5,
    });
    const { shipment } = await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-PARTIAL-1",
      compartment: failComp,
      pallets: 5,
      deadlineOffsetMin: 400,
    });

    await startWorker();
    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-partial-1",
        truckId: "TRK-FAIL-P",
        zone: "FROZEN",
        type: "COOLING_FAILURE",
        holdMinutes: 30,
        occurredAt: clock.iso(),
      }),
    });
    expect(alertRes.status).toBe(202);

    const ready = await pollUntil(async () => {
      const res = await pool.query<{ id: string; version: number; plan_id: string }>(
        `SELECT i.id::text AS id, i.version, rp.id::text AS plan_id
         FROM incident i
         JOIN rescue_plan rp ON rp.incident_id = i.id AND rp.status = 'PROPOSED'
         WHERE i.status = 'AWAITING_APPROVAL'
         LIMIT 1`,
      );
      return res.rows[0] ?? null;
    });

    // Without confirmPartial -> rejected 400, zero state change.
    const unconfirmed = await fetch(`${baseUrl}/api/incidents/${ready.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: ready.plan_id,
        expectedVersion: ready.version,
        actor: "dispatcher-p",
      }),
    });
    expect(unconfirmed.status).toBe(400);
    const unconfirmedBody = (await unconfirmed.json()) as { code?: string };
    expect(unconfirmedBody.code).toBe("PARTIAL_CONFIRMATION_REQUIRED");

    const stillAtRisk = await pool.query<{ status: string }>(
      `SELECT status FROM shipment WHERE id = $1::bigint`,
      [shipment.id],
    );
    expect(stillAtRisk.rows[0]!.status).toBe("AT_RISK");

    // With confirmPartial: true -> approved, placed 2 on target, shipment marked STRANDED.
    const confirmed = await fetch(`${baseUrl}/api/incidents/${ready.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        planId: ready.plan_id,
        expectedVersion: ready.version,
        actor: "dispatcher-p",
        confirmPartial: true,
      }),
    });
    expect(confirmed.status).toBe(200);

    const shpAfter = await pool.query<{ status: string }>(
      `SELECT status FROM shipment WHERE id = $1::bigint`,
      [shipment.id],
    );
    expect(shpAfter.rows[0]!.status).toBe("STRANDED");
  });

  it("TC-DSP-07 [FR-SHP-01]: shipment lifecycle transitions BOOKED -> AT_RISK -> RESCUE_APPROVED -> RESCUED atomically; rejected booking never stored", async () => {
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-LC", rateLimitPerSec: 200 });

    const trkSrc = await factory.createTruck("TRK-LC-SRC");
    const tripSrc = await factory.createTrip({
      truckId: trkSrc.id,
      laneId: lane.id,
      departsOffsetMin: 30,
      durationMin: 180,
      status: "SCHEDULED",
    });
    await factory.createCompartment({
      tripId: tripSrc.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });

    const trkTgt = await factory.createTruck("TRK-LC-TGT");
    const tripTgt = await factory.createTrip({
      truckId: trkTgt.id,
      laneId: lane.id,
      departsOffsetMin: -20,
      durationMin: 180,
      status: "EN_ROUTE",
    });
    await factory.createCompartment({
      tripId: tripTgt.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 4,
    });

    // Rejected booking is never stored
    const rejected = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Partner-Id": partner.code,
        "Idempotency-Key": "lc-reject",
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 9,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef: "EXT-LC-REJ",
      }),
    });
    expect(rejected.status).toBe(409);
    expect((await pool.query(`SELECT COUNT(*)::int AS c FROM shipment`)).rows[0]!.c).toBe(0);

    // Valid booking -> BOOKED
    const booked = await fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Partner-Id": partner.code,
        "Idempotency-Key": "lc-ok",
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 4,
        deliverBy: clock.plusMinutes(400).toISOString(),
        externalRef: "EXT-LC-OK",
      }),
    });
    expect(booked.status).toBe(201);
    const shipmentId = ((await booked.json()) as { id: string }).id;
    const statusOf = async () =>
      (await pool.query<{ status: string }>(`SELECT status FROM shipment WHERE id = $1::bigint`, [shipmentId])).rows[0]!.status;
    expect(await statusOf()).toBe("BOOKED");

    // Cooling failure -> AT_RISK
    await startWorker();
    await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-lc-1",
        truckId: trkSrc.code,
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 40,
        occurredAt: clock.iso(),
      }),
    });
    const ready = await pollUntil(async () => {
      const res = await pool.query<{ id: string; version: number; plan_id: string }>(
        `SELECT i.id::text AS id, i.version, rp.id::text AS plan_id
         FROM incident i
         JOIN rescue_plan rp ON rp.incident_id = i.id AND rp.status = 'PROPOSED'
         WHERE i.status = 'AWAITING_APPROVAL' LIMIT 1`,
      );
      return res.rows[0] ?? null;
    });
    expect(await statusOf()).toBe("AT_RISK");

    // Approve -> RESCUE_APPROVED
    const approveRes = await fetch(`${baseUrl}/api/incidents/${ready.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: ready.plan_id, expectedVersion: ready.version, actor: "mgr" }),
    });
    expect(approveRes.status).toBe(200);
    const appVer = ((await approveRes.json()) as { version: number }).version;
    expect(await statusOf()).toBe("RESCUE_APPROVED");

    // Pickup -> RESCUED
    const pickRes = await fetch(`${baseUrl}/api/incidents/${ready.id}/pickup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: appVer, actor: "dock" }),
    });
    expect(pickRes.status).toBe(200);
    expect(await statusOf()).toBe("RESCUED");
  });

  it("TC-AUD-01 [FR-AUD-01]: audit sequence per incident is contiguous across conflicts, approve, override, pickup, and blocked override", async () => {
    const { incident, plans } = await setupTwoOptionIncident(factory);

    await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: plans[0]!.id, expectedVersion: 99, actor: "mgr-bad" }),
    });
    const appRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: plans[0]!.id, expectedVersion: incident.version, actor: "mgr-1" }),
    });
    const v1 = ((await appRes.json()) as { version: number }).version;

    const ovRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/override`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: plans[1]!.id, expectedVersion: v1, actor: "mgr-2" }),
    });
    const v2 = ((await ovRes.json()) as { version: number }).version;

    const pickRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/pickup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: v2, actor: "dock" }),
    });
    const v3 = ((await pickRes.json()) as { version: number }).version;

    await fetch(`${baseUrl}/api/incidents/${incident.id}/override`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: plans[0]!.id, expectedVersion: v3, actor: "mgr-late" }),
    });

    const seqs = await pool.query<{ seq: number; action: string }>(
      `SELECT seq, action FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
      [incident.id],
    );
    expect(seqs.rows).toEqual([
      { seq: 1, action: "INCIDENT_OPENED" },
      { seq: 2, action: "PLANS_GENERATED" },
      { seq: 3, action: "RESCUE_CONFLICT" },
      { seq: 4, action: "RESCUE_APPROVED" },
      { seq: 5, action: "RESCUE_OVERRIDDEN" },
      { seq: 6, action: "PICKUP_COMPLETED" },
      { seq: 7, action: "OVERRIDE_BLOCKED" },
    ]);
  });

  it("TC-AUD-02 [FR-AUD-01]: audit_event rows cannot be updated or deleted", async () => {
    const { incident, plans } = await setupTwoOptionIncident(factory);
    const appRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: plans[0]!.id, expectedVersion: incident.version, actor: "mgr" }),
    });
    expect(appRes.status).toBe(200);

    await expect(
      pool.query(`UPDATE audit_event SET actor = 'tampered' WHERE incident_id = $1::bigint`, [
        incident.id,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      pool.query(`DELETE FROM audit_event WHERE incident_id = $1::bigint`, [incident.id]),
    ).rejects.toThrow(/append-only/);
  });

  it("TC-DSP-02 malformed ID returns 400 INVALID_ID instead of 500 (D2)", async () => {
    const getBad = await fetch(`${baseUrl}/api/incidents/not-a-number`);
    expect(getBad.status).toBe(400);
    expect(((await getBad.json()) as { code: string }).code).toBe("INVALID_ID");

    const postBad = await fetch(`${baseUrl}/api/incidents/abc/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: "1", expectedVersion: 1, actor: "mgr" }),
    });
    expect(postBad.status).toBe(400);
    expect(((await postBad.json()) as { code: string }).code).toBe("INVALID_ID");

    const badPlan = await fetch(`${baseUrl}/api/incidents/1/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: "bad-id", expectedVersion: 1, actor: "mgr" }),
    });
    expect(badPlan.status).toBe(400);
    expect(((await badPlan.json()) as { code: string }).code).toBe("INVALID_ID");
  });
});
