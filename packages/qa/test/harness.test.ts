/**
 * Phase 1 QA Harness Self-Tests against real PostgreSQL 16 and Redis 7 (`compose.test.yml`).
 * Covers:
 * - HARNESS-01..07: schema reset, seed, constraints, factory, burst, Redis/BullMQ
 * - HARNESS-INV-01..08: negative tests for every single global invariant
 * - HARNESS-BURST-02: burst(100) overlap proof (all started before first finished)
 * - HARNESS-FAULT-02: Nth-insert trigger reset & isolation proof
 * - HARNESS-CHAOS-01: compose service stop/start/health-wait with finally restoration
 */

import type { Pool, PoolClient } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  assertInvariants,
  burst,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  installAllocationFaultTrigger,
  installAuditFaultTrigger,
  InvariantViolationError,
  loadDemoSeed,
  removeAllocationFaultTrigger,
  removeAuditFaultTrigger,
  resetDatabaseSchema,
  TestClock,
  withServiceDown,
  type QueueInspector,
  type RedisInspector,
} from "../lib/index";

/** Helper running a negative-invariant test inside a rolled-back transaction. */
async function withRolledBackTx(
  pool: Pool,
  fn: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("QA Harness Self-Tests (real PostgreSQL + Redis + BullMQ)", () => {
  let pool: Pool;
  let redis: RedisInspector;
  let queue: QueueInspector;

  beforeAll(async () => {
    pool = createTestPool(120);
    redis = createRedisInspector();
    queue = createQueueInspector("qa-harness-probe");
  });

  beforeEach(async () => {
    await resetDatabaseSchema(pool);
    await redis.flushAll();
    await queue.obliterate();
  });

  afterEach(async () => {
    await removeAllocationFaultTrigger(pool);
    await removeAuditFaultTrigger(pool);
  });

  afterAll(async () => {
    await queue.close();
    await redis.close();
    await pool.end();
  });

  it("HARNESS-01: resetDatabaseSchema + loadDemoSeed matches exact seed totals and passes invariants", async () => {
    await loadDemoSeed(pool);

    const truckCount = await pool.query<{ cnt: string }>("SELECT COUNT(*) AS cnt FROM truck");
    const totals = await pool.query<{
      compartments: string;
      reserved: string;
      capacity: string;
    }>(
      `SELECT COUNT(*) AS compartments,
              SUM(reserved) AS reserved,
              SUM(capacity) AS capacity
       FROM trip_compartment`,
    );

    expect(Number(truckCount.rows[0]?.cnt)).toBe(6);
    expect(Number(totals.rows[0]?.compartments)).toBe(12);
    expect(Number(totals.rows[0]?.reserved)).toBe(48);
    expect(Number(totals.rows[0]?.capacity)).toBe(86);

    await assertInvariants(pool);
  });

  it("HARNESS-INV-01: assertInvariants catches compartment bounds violation (reserved > capacity)", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      const conRes = await client.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
         WHERE conrelid = 'trip_compartment'::regclass
           AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%reserved%'`,
      );
      for (const row of conRes.rows) {
        await client.query(`ALTER TABLE trip_compartment DROP CONSTRAINT "${row.conname}"`);
      }

      await client.query(
        "UPDATE trip_compartment SET reserved = capacity + 1 WHERE id = (SELECT min(id) FROM trip_compartment)",
      );

      await expect(assertInvariants(client)).rejects.toThrow(/Compartment bounds violated/);
    });
  });

  it("HARNESS-INV-02: assertInvariants catches reserved <> SUM(ACTIVE allocation.pallets)", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      await client.query("DELETE FROM allocation WHERE id = (SELECT min(id) FROM allocation)");
      await expect(assertInvariants(client)).rejects.toThrow(
        /Compartment reserved <> active allocations/,
      );
    });
  });

  it("HARNESS-INV-03: assertInvariants catches non-STRANDED shipment partial placement", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      await client.query(
        "UPDATE shipment SET pallets = pallets + 2 WHERE code = 'SHP-1037'",
      );
      await expect(assertInvariants(client)).rejects.toThrow(
        /Non-STRANDED shipment placement mismatch/,
      );
    });
  });

  it("HARNESS-INV-04: assertInvariants catches Invariant 3 (active allocation trip.eta > shipment.deliver_by)", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      await client.query(
        "UPDATE shipment SET deliver_by = booked_at + interval '1 minute' WHERE code = 'SHP-1037'",
      );
      await expect(assertInvariants(client)).rejects.toThrow(/violates deliver_by/);
    });
  });

  it("HARNESS-INV-05: assertInvariants catches duplicate (partner_id, external_ref)", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      const conRes = await client.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
         WHERE conrelid = 'shipment'::regclass
           AND contype = 'u'
           AND pg_get_constraintdef(oid) LIKE '%external_ref%'`,
      );
      for (const row of conRes.rows) {
        await client.query(`ALTER TABLE shipment DROP CONSTRAINT "${row.conname}"`);
      }

      await client.query(
        "UPDATE shipment SET external_ref = 'EXT-SHARED' WHERE code IN ('SHP-1042', 'SHP-1029')",
      );
      await expect(assertInvariants(client)).rejects.toThrow(
        /Duplicate \(partner_id, external_ref\)/,
      );
    });
  });

  it("HARNESS-INV-06: assertInvariants catches multiple open incidents per compartment", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      await client.query("DROP INDEX uq_incident_open");
      const compId = (
        await client.query<{ id: string }>("SELECT min(id) AS id FROM trip_compartment")
      ).rows[0]!.id;

      await client.query(
        `INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
         VALUES ($1, 'COOLING_FAILURE', now() + interval '38 minutes', now()),
                ($1, 'DELAY', now() + interval '38 minutes', now())`,
        [compId],
      );
      await expect(assertInvariants(client)).rejects.toThrow(
        /Multiple open incidents per compartment/,
      );
    });
  });

  it("HARNESS-INV-07: assertInvariants catches multiple APPROVED plans per incident", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      await client.query("DROP INDEX uq_plan_approved");
      const incRes = await client.query<{ id: string }>(
        `INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
         SELECT id, 'COOLING_FAILURE', now() + interval '38 minutes', now()
         FROM trip_compartment ORDER BY id LIMIT 1
         RETURNING id`,
      );
      const incId = incRes.rows[0]!.id;

      await client.query(
        `INSERT INTO rescue_plan (incident_id, rank, strategy, pallets_total, pallets_placed, done_by, spare_slots, explanation, status, created_at)
         VALUES ($1, 1, 'FASTEST', 8, 8, now(), 2, 'x', 'APPROVED', now()),
                ($1, 2, 'BALANCED', 8, 8, now(), 2, 'x', 'APPROVED', now())`,
        [incId],
      );
      await expect(assertInvariants(client)).rejects.toThrow(
        /Multiple APPROVED plans per incident/,
      );
    });
  });

  it("HARNESS-INV-08: assertInvariants catches audit_event.seq gaps/duplicates per incident", async () => {
    await loadDemoSeed(pool);

    await withRolledBackTx(pool, async (client) => {
      const incRes = await client.query<{ id: string }>(
        `INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
         SELECT id, 'COOLING_FAILURE', now() + interval '38 minutes', now()
         FROM trip_compartment ORDER BY id LIMIT 1
         RETURNING id`,
      );
      const incId = incRes.rows[0]!.id;

      await client.query(
        `INSERT INTO audit_event (occurred_at, incident_id, seq, actor, action, outcome)
         VALUES (now(), $1, 1, 'qa', 'INCIDENT_OPENED', 'OK'),
                (now(), $1, 3, 'qa', 'RESCUE_APPROVED', 'OK')`,
        [incId],
      );

      await expect(assertInvariants(client)).rejects.toThrow(InvariantViolationError);
      await expect(assertInvariants(client)).rejects.toThrow(/Audit sequence gap/);
    });
  });

  it("HARNESS-03: schema enforces CHECK, composite FK, partial UNIQUE, trigger immutability, and generated columns", async () => {
    await loadDemoSeed(pool);

    await expect(
      pool.query(
        "UPDATE trip_compartment SET reserved = capacity + 1 WHERE id = (SELECT min(id) FROM trip_compartment)",
      ),
    ).rejects.toThrow(/check/i);

    const shp = await pool.query<{ id: string; lane_id: number }>(
      "SELECT id, lane_id FROM shipment WHERE code = 'SHP-1037'",
    );
    const frozenComp = await pool.query<{ id: string }>(
      `SELECT tc.id FROM trip_compartment tc
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck k ON k.id = t.truck_id
       WHERE k.code = 'TRK-01' AND tc.zone = 'FROZEN'`,
    );
    await expect(
      pool.query(
        `INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, created_at)
         VALUES ($1, $2, 'FROZEN', $3, 1, now())`,
        [shp.rows[0]!.id, frozenComp.rows[0]!.id, shp.rows[0]!.lane_id],
      ),
    ).rejects.toThrow(/foreign key/i);

    const compId = (await pool.query<{ id: string }>("SELECT min(id) AS id FROM trip_compartment"))
      .rows[0]!.id;
    const inc = await pool.query<{ id: string }>(
      `INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
       VALUES ($1, 'COOLING_FAILURE', now() + interval '38 minutes', now())
       RETURNING id`,
      [compId],
    );
    await expect(
      pool.query(
        `INSERT INTO incident (trip_compartment_id, kind, spoilage_deadline, opened_at)
         VALUES ($1, 'COOLING_FAILURE', now() + interval '38 minutes', now())`,
        [compId],
      ),
    ).rejects.toThrow(/uq_incident_open/i);

    await pool.query(
      `INSERT INTO rescue_plan (incident_id, rank, strategy, pallets_total, pallets_placed, done_by, spare_slots, explanation, status, created_at)
       VALUES ($1, 1, 'PARTIAL', 8, 6, now(), 0, 'partial', 'APPROVED', now())`,
      [inc.rows[0]!.id],
    );
    const gen = await pool.query<{ pallets_stranded: number; full_rescue: boolean }>(
      "SELECT pallets_stranded, full_rescue FROM rescue_plan WHERE incident_id = $1",
      [inc.rows[0]!.id],
    );
    expect(gen.rows[0]).toEqual({ pallets_stranded: 2, full_rescue: false });

    await expect(
      pool.query(
        `INSERT INTO rescue_plan (incident_id, rank, strategy, pallets_total, pallets_placed, done_by, spare_slots, explanation, status, created_at)
         VALUES ($1, 2, 'BALANCED', 8, 8, now(), 2, 'dup', 'APPROVED', now())`,
        [inc.rows[0]!.id],
      ),
    ).rejects.toThrow(/uq_plan_approved/i);

    await pool.query(
      "INSERT INTO audit_event (occurred_at, actor, action, outcome) VALUES (now(), 'qa', 'TEST', 'OK')",
    );
    await expect(pool.query("UPDATE audit_event SET actor = 'tampered'")).rejects.toThrow(
      /append-only/i,
    );

    await assertInvariants(pool);
  });

  it("HARNESS-04: FleetFactory + TestClock create valid transactional fixtures", async () => {
    const clock = new TestClock("2026-12-18T10:00:00.000Z");
    const factory = new FleetFactory(pool, clock);

    const dhk = await factory.createHub({ code: "DHK", name: "Dhaka" });
    const ctg = await factory.createHub({ code: "CTG", name: "Chattogram" });
    const lane = await factory.createLane(dhk.id, ctg.id, 250);
    const partner = await factory.createPartner({ code: "P-TEST" });
    const truck = await factory.createTruck("TRK-T1");
    const trip = await factory.createTrip({ truckId: truck.id, laneId: lane.id });
    const comp = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
    });

    await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-001",
      compartment: comp,
      pallets: 4,
    });

    const updated = await pool.query<{ reserved: number }>(
      "SELECT reserved FROM trip_compartment WHERE id = $1",
      [comp.id],
    );
    expect(updated.rows[0]?.reserved).toBe(4);
    await assertInvariants(pool);
  });

  it("HARNESS-05: DB fault triggers fail on Nth allocation insert and audit insert, rolling back cleanly", async () => {
    const clock = new TestClock();
    const factory = new FleetFactory(pool, clock);
    const h1 = await factory.createHub({ code: "H1" });
    const h2 = await factory.createHub({ code: "H2" });
    const lane = await factory.createLane(h1.id, h2.id);
    const partner = await factory.createPartner({ code: "P-FLT" });
    const t1 = await factory.createTruck("TRK-F1");
    const t2 = await factory.createTruck("TRK-F2");
    const trip1 = await factory.createTrip({ truckId: t1.id, laneId: lane.id });
    const trip2 = await factory.createTrip({ truckId: t2.id, laneId: lane.id });
    const c1 = await factory.createCompartment({
      tripId: trip1.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 5,
    });
    const c2 = await factory.createCompartment({
      tripId: trip2.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 5,
    });

    await installAllocationFaultTrigger(pool, 2);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const shp = await client.query<{ id: string }>(
        `INSERT INTO shipment (partner_id, lane_id, zone, pallets, deliver_by, booked_at)
         VALUES ($1, $2, 'CHILLED', 6, $3, $4) RETURNING id`,
        [partner.id, lane.id, clock.plusMinutes(300), clock.now()],
      );
      await client.query(
        "UPDATE trip_compartment SET reserved = reserved + 3 WHERE id = $1",
        [c1.id],
      );
      await client.query(
        `INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, created_at)
         VALUES ($1, $2, 'CHILLED', $3, 3, $4)`,
        [shp.rows[0]!.id, c1.id, lane.id, clock.now()],
      );

      await expect(
        client.query(
          `INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, created_at)
           VALUES ($1, $2, 'CHILLED', $3, 3, $4)`,
          [shp.rows[0]!.id, c2.id, lane.id, clock.now()],
        ),
      ).rejects.toThrow(/QA_INJECTED_ALLOCATION_FAULT/);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    await removeAllocationFaultTrigger(pool);

    const remaining = await pool.query<{ cnt: string }>("SELECT COUNT(*) AS cnt FROM shipment");
    expect(Number(remaining.rows[0]?.cnt)).toBe(0);

    await installAuditFaultTrigger(pool);
    await expect(
      pool.query(
        "INSERT INTO audit_event (occurred_at, actor, action, outcome) VALUES (now(), 'qa', 'TEST', 'OK')",
      ),
    ).rejects.toThrow(/QA_INJECTED_AUDIT_FAULT/);
    await removeAuditFaultTrigger(pool);

    await assertInvariants(pool);
  });

  it("HARNESS-FAULT-02: fault trigger sequence resets cleanly across reinstalls and does not leak", async () => {
    const clock = new TestClock();
    const factory = new FleetFactory(pool, clock);
    const h1 = await factory.createHub({ code: "HF1" });
    const h2 = await factory.createHub({ code: "HF2" });
    const lane = await factory.createLane(h1.id, h2.id);
    const partner = await factory.createPartner({ code: "P-RST" });
    const trk = await factory.createTruck("TRK-RST");
    const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
    const comp = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 10,
    });

    // Run 1: fail on 2nd insert, then remove.
    await installAllocationFaultTrigger(pool, 2);
    await factory.createShipmentWithAllocation({ partnerId: partner.id, compartment: comp, pallets: 1 });
    await expect(
      factory.createShipmentWithAllocation({ partnerId: partner.id, compartment: comp, pallets: 1 }),
    ).rejects.toThrow(/QA_INJECTED_ALLOCATION_FAULT on insert #2/);
    await removeAllocationFaultTrigger(pool);

    // Run 2: reinstall with N=2 -> counter must start back at 1 (1st succeeds, 2nd fails again).
    await installAllocationFaultTrigger(pool, 2);
    await factory.createShipmentWithAllocation({ partnerId: partner.id, compartment: comp, pallets: 1 });
    await expect(
      factory.createShipmentWithAllocation({ partnerId: partner.id, compartment: comp, pallets: 1 }),
    ).rejects.toThrow(/QA_INJECTED_ALLOCATION_FAULT on insert #2/);
    await removeAllocationFaultTrigger(pool);

    // After removal, further inserts succeed with zero trigger leakage.
    await factory.createShipmentWithAllocation({ partnerId: partner.id, compartment: comp, pallets: 1 });
    await factory.createShipmentWithAllocation({ partnerId: partner.id, compartment: comp, pallets: 1 });
    await assertInvariants(pool);
  });

  it("HARNESS-06: burst(50) releases 50 parallel DB queries with tight startSpreadMs (< 25ms)", async () => {
    const summary = await burst(50, async (i) => {
      const res = await pool.query<{ idx: number }>("SELECT $1::int AS idx", [i]);
      return { status: 200, idx: res.rows[0]?.idx };
    });

    console.log(
      `[HARNESS-06] startSpreadMs=${summary.startSpreadMs.toFixed(3)}ms p50Ms=${summary.p50Ms.toFixed(3)}ms p95Ms=${summary.p95Ms.toFixed(3)}ms maxMs=${summary.maxMs.toFixed(3)}ms`,
    );

    expect(summary.total).toBe(50);
    expect(summary.results.every((r) => r.ok && r.status === 200)).toBe(true);
    expect(summary.startSpreadMs).toBeLessThan(25);
    expect(summary.p50Ms).toBeGreaterThan(0);
    expect(summary.p95Ms).toBeGreaterThanOrEqual(summary.p50Ms);
  });

  it("HARNESS-BURST-02: burst(100) against slow handler proves all 100 start before the first finishes", async () => {
    const summary = await burst(100, async (i) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 150));
      return { status: 200, i };
    });

    console.log(
      `[HARNESS-BURST-02] startSpreadMs=${summary.startSpreadMs.toFixed(3)}ms allStartedBeforeFirstFinished=${summary.allStartedBeforeFirstFinished} p50Ms=${summary.p50Ms.toFixed(3)}ms`,
    );

    expect(summary.total).toBe(100);
    expect(summary.results.every((r) => r.ok && r.status === 200)).toBe(true);
    expect(summary.allStartedBeforeFirstFinished).toBe(true);
    expect(summary.startSpreadMs).toBeLessThan(25);
  });

  it("HARNESS-07: RedisInspector and QueueInspector operate against real Redis 7 & BullMQ", async () => {
    expect(await redis.ping()).toBe("PONG");

    await redis.poisonAvailability("DHK-CTG", "CHILLED", 999);
    expect(await redis.get("avail:DHK-CTG:CHILLED")).toBe("999");

    await queue.addJob("rescue-job", { incidentId: 42 }, "qa-job-1");
    const counts = await queue.getCounts();
    expect(counts.waiting + counts.delayed).toBeGreaterThanOrEqual(1);

    await queue.drain();
    const afterDrain = await queue.getCounts();
    expect(afterDrain.waiting).toBe(0);
  });

  it("HARNESS-CHAOS-01: withServiceDown stops test-redis, runs action while down, and restores healthy in finally", async () => {
    await withServiceDown("test-redis", async () => {
      const probe = createRedisInspector();
      await expect(probe.ping()).rejects.toThrow();
      probe.client.disconnect();
    });

    const restored = createRedisInspector();
    try {
      expect(await restored.ping()).toBe("PONG");
    } finally {
      await restored.close();
    }
  });
});
