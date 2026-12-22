/**
 * Integration and performance tests for the end-to-end rescue planning pipeline
 * (`POST /api/alerts` -> `outbox` -> `alert-processing` -> `rescue-planning` -> DB plans)
 * (`TC-PLN-INT-01..03`, `TC-PLN-PERF-01`).
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  assertInvariants,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  loadDemoSeed,
  type QueueInspector,
  type RedisInspector,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
} from "@FrostSlot/qa";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { PlanAdvisor } from "@FrostSlot/domain";
import Redis from "ioredis";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..", "..");
const PERF_REPORT_PATH = path.join(REPO_ROOT, "packages", "qa", "reports", "perf.json");

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

describe("Rescue planning pipeline & performance (FR-PLN-01..05, NFR-PERF-03)", () => {
  let pool: Pool;
  let redis: RedisInspector;
  let alertQueue: QueueInspector;
  let rescueQueue: QueueInspector;
  let dlq: QueueInspector;
  let baseUrl: string;
  let closeApp: () => Promise<void>;
  let clock: TestClock;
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
    clock = new TestClock(new Date());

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
    clock.set(new Date());
    await resetDatabaseSchema(pool);
    await alertQueue.obliterate().catch(() => {});
    await rescueQueue.obliterate().catch(() => {});
    await dlq.obliterate().catch(() => {});
    await redis.flushAll();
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

  async function startWorker(extra?: { advisor?: PlanAdvisor; advisorTimeoutMs?: number; advisorBackgroundTimeoutMs?: number }) {
    const { FrostSlotWorkerRuntime } = await import("../../alerts/worker-runtime");
    worker = new FrostSlotWorkerRuntime({
      databaseUrl: TEST_DATABASE_URL,
      redisUrl: TEST_REDIS_URL,
      clock: () => new Date(),
      outboxPollMs: 40,
      backoffMs: 40,
      ...extra,
    });
    await worker.start();
  }

  async function pollUntil<T>(fn: () => Promise<T | null>, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await fn();
      if (val !== null) return val;
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for rescue plans`);
  }

  it("TC-PLN-INT-01 [FR-PLN-01, FR-PLN-02, FR-ALT-05]: breaking TRK-03 chilled on demo seed generates 2 full-rescue plans (fastest before balanced) and keeps TRK-03 frozen healthy", async () => {
    await loadDemoSeed(pool);
    await startWorker();

    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-demo-trk03-chilled",
        truckId: "TRK-03",
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 38,
        occurredAt: new Date().toISOString(),
      }),
    });
    expect(alertRes.status).toBe(202);

    const incident = await pollUntil(async () => {
      const res = await pool.query<{ id: string; status: string }>(
        `SELECT id::text AS id, status FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
      );
      return res.rows[0] ?? null;
    });

    const plansRes = await pool.query<{
      rank: number;
      strategy: string;
      pallets_total: number;
      pallets_placed: number;
      pallets_stranded: number;
      full_rescue: boolean;
      done_by: Date;
    }>(
      `SELECT rank, strategy, pallets_total, pallets_placed, pallets_stranded, full_rescue, done_by
       FROM rescue_plan
       WHERE incident_id = $1::bigint
       ORDER BY rank`,
      [incident.id],
    );

    expect(plansRes.rows.length).toBeGreaterThanOrEqual(2);
    expect(plansRes.rows[0]!.strategy).toBe("FASTEST");
    expect(plansRes.rows[1]!.strategy).toBe("BALANCED");
    expect(
      plansRes.rows.every((p) => p.full_rescue && p.pallets_total === 8 && p.pallets_placed === 8 && p.pallets_stranded === 0),
    ).toBe(true);
    expect(plansRes.rows[0]!.done_by.getTime()).toBeLessThanOrEqual(
      plansRes.rows[1]!.done_by.getTime(),
    );

    const zonesRes = await pool.query<{ zone: string; health: string }>(
      `SELECT tc.zone, tc.health
       FROM trip_compartment tc
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       WHERE tr.code = 'TRK-03'
       ORDER BY tc.zone`,
    );
    expect(zonesRes.rows).toEqual([
      { zone: "CHILLED", health: "FAILED" },
      { zone: "FROZEN", health: "HEALTHY" },
    ]);
  });

  it("TC-PLN-INT-02 [FR-PLN-05]: breaking TRK-04 frozen on demo seed produces 1 partial plan with 3 pallets stranded", async () => {
    await loadDemoSeed(pool);
    await startWorker();

    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-demo-trk04-frozen",
        truckId: "TRK-04",
        zone: "FROZEN",
        type: "COOLING_FAILURE",
        holdMinutes: 21,
        occurredAt: new Date().toISOString(),
      }),
    });
    expect(alertRes.status).toBe(202);

    const incident = await pollUntil(async () => {
      const res = await pool.query<{ id: string }>(
        `SELECT id::text AS id FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
      );
      return res.rows[0] ?? null;
    });

    const plansRes = await pool.query<{
      strategy: string;
      pallets_total: number;
      pallets_placed: number;
      pallets_stranded: number;
      full_rescue: boolean;
    }>(
      `SELECT strategy, pallets_total, pallets_placed, pallets_stranded, full_rescue
       FROM rescue_plan
       WHERE incident_id = $1::bigint`,
      [incident.id],
    );
    expect(plansRes.rows).toEqual([
      {
        strategy: "PARTIAL",
        pallets_total: 5,
        pallets_placed: 2,
        pallets_stranded: 3,
        full_rescue: false,
      },
    ]);
  });

  it("TC-PLN-INT-03 [FR-PLN-05, FR-SHP-01]: no eligible candidate sets incident NO_CAPACITY and marks shipment STRANDED", async () => {
    const factory = new FleetFactory(pool, clock);
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-NC" });
    const trk = await factory.createTruck("TRK-ALONE");
    const trip = await factory.createTrip({
      truckId: trk.id,
      laneId: lane.id,
      departsOffsetMin: -20,
      durationMin: 200,
      status: "EN_ROUTE",
    });
    const comp = await factory.createCompartment({
      tripId: trip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 6,
    });
    const { shipment } = await factory.createShipmentWithAllocation({
      partnerId: partner.id,
      externalRef: "EXT-NC-1",
      compartment: comp,
      pallets: 4,
      deadlineOffsetMin: 300,
    });

    await startWorker();
    const alertRes = await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-no-cap-1",
        truckId: "TRK-ALONE",
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 30,
        occurredAt: clock.iso(),
      }),
    });
    expect(alertRes.status).toBe(202);

    await pollUntil(async () => {
      const res = await pool.query<{ status: string }>(
        `SELECT status FROM incident WHERE status = 'NO_CAPACITY' LIMIT 1`,
      );
      return res.rows[0] ?? null;
    });

    const shpRes = await pool.query<{ status: string }>(
      `SELECT status FROM shipment WHERE id = $1::bigint`,
      [shipment.id],
    );
    expect(shpRes.rows[0]!.status).toBe("STRANDED");
  });

  it("TC-PLN-PERF-01 [NFR-PERF-03]: 50 alert-to-plans runs complete under 60s hard gate and p95 < 5s (writes packages/qa/reports/perf.json)", async () => {
    const factory = new FleetFactory(pool, clock);
    const origin = await factory.createHub({ code: "DHK" });
    const dest = await factory.createHub({ code: "CTG" });
    const lane = await factory.createLane(origin.id, dest.id);
    const partner = await factory.createPartner({ code: "PARTNER-PERF" });

    // Create 1 healthy receiving truck with plenty of capacity
    const targetTrk = await factory.createTruck("TRK-PERF-TGT");
    const targetTrip = await factory.createTrip({
      truckId: targetTrk.id,
      laneId: lane.id,
      departsOffsetMin: -30,
      durationMin: 240,
      status: "EN_ROUTE",
    });
    await factory.createCompartment({
      tripId: targetTrip.id,
      laneId: lane.id,
      zone: "CHILLED",
      capacity: 500,
    });

    const truckCodes: string[] = [];
    for (let i = 1; i <= 50; i++) {
      const trk = await factory.createTruck(`TRK-PERF-${i}`);
      truckCodes.push(trk.code);
      const trip = await factory.createTrip({
        truckId: trk.id,
        laneId: lane.id,
        departsOffsetMin: -20,
        durationMin: 240,
        status: "EN_ROUTE",
      });
      const comp = await factory.createCompartment({
        tripId: trip.id,
        laneId: lane.id,
        zone: "CHILLED",
        capacity: 4,
      });
      await factory.createShipmentWithAllocation({
        partnerId: partner.id,
        externalRef: `EXT-PERF-${i}`,
        compartment: comp,
        pallets: 2,
        deadlineOffsetMin: 400,
      });
    }

    await startWorker();

    const durationsMs: number[] = [];
    for (let i = 0; i < 50; i++) {
      const startNs = process.hrtime.bigint();
      const res = await fetch(`${baseUrl}/api/alerts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: `evt-perf-${i + 1}`,
          truckId: truckCodes[i]!,
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 40,
          occurredAt: new Date().toISOString(),
        }),
      });
      expect(res.status).toBe(202);

      await pollUntil(async () => {
        const incRes = await pool.query<{ ready: string }>(
          `SELECT COUNT(*)::text AS ready
           FROM incident
           WHERE status = 'AWAITING_APPROVAL'`,
        );
        return Number(incRes.rows[0]!.ready) >= i + 1 ? true : null;
      }, 60_000);

      durationsMs.push(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    }

    const sorted = [...durationsMs].sort((a, b) => a - b);
    const p50Ms = Number(percentile(sorted, 50).toFixed(2));
    const p95Ms = Number(percentile(sorted, 95).toFixed(2));
    const maxMs = Number(sorted[sorted.length - 1]!.toFixed(2));
    const passed = maxMs < 60_000 && p95Ms < 5_000;

    writeFileSync(
      PERF_REPORT_PATH,
      `${JSON.stringify(
        {
          metric: "alert-to-plans-ready",
          runs: durationsMs.length,
          p50Ms,
          p95Ms,
          maxMs,
          hardGateMs: 60_000,
          nfrTargetP95Ms: 5_000,
          passed,
          measuredAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    console.log(`[TC-PLN-PERF-01] runs=50 p50Ms=${p50Ms}ms p95Ms=${p95Ms}ms maxMs=${maxMs}ms`);
    expect(maxMs).toBeLessThan(60_000);
    expect(p95Ms).toBeLessThan(5_000);
  });

  it("TC-AI-RERANK-01 [F1]: publishes RULES plans immediately, then reranks via background AI CAS transaction and emits plans:reranked", async () => {
    await loadDemoSeed(pool);

    const { REALTIME_CHANNEL } = await import("../../common/redis.service");
    const receivedEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
    const sub = new Redis(TEST_REDIS_URL, { maxRetriesPerRequest: 1 });
    await sub.subscribe(REALTIME_CHANNEL);
    sub.on("message", (_ch, raw) => {
      try {
        receivedEvents.push(JSON.parse(raw) as { type: string; payload?: Record<string, unknown> });
      } catch {
        // ignore malformed
      }
    });

    let releaseAi!: () => void;
    let aiStarted!: () => void;
    const aiStartedPromise = new Promise<void>((resolve) => { aiStarted = resolve; });
    const aiGate = new Promise<void>((resolve) => { releaseAi = resolve; });

    const fakeOllamaAdvisor: PlanAdvisor = {
      kind: "LLM",
      provider: "ollama",
      modelName: "qwen2.5:1.5b",
      async rank({ plans }) {
        aiStarted();
        await aiGate;
        const reversed = [...plans].reverse();
        return {
          rankedPlanIds: reversed.map((p) => p.planKey),
          explanations: reversed.map((p, idx) => ({
            planKey: p.planKey,
            explanation: `AI rank #${idx + 1} prioritizes ${p.strategy}.`,
          })),
        };
      },
    };

    try {
      await startWorker({ advisor: fakeOllamaAdvisor, advisorBackgroundTimeoutMs: 5_000 });

      const alertRes = await fetch(`${baseUrl}/api/alerts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: "evt-f1-rerank-01",
          truckId: "TRK-03",
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 38,
          occurredAt: new Date().toISOString(),
        }),
      });
      expect(alertRes.status).toBe(202);

      // Plans MUST be published immediately as RULES while AI is still blocked.
      const incident = await pollUntil(async () => {
        const res = await pool.query<{ id: string; status: string }>(
          `SELECT id::text AS id, status FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
        );
        return res.rows[0] ?? null;
      }, 3_000);

      const initialPlans = await pool.query<{ id: string; rank: number; strategy: string; advisor: string; advisor_model: string | null }>(
        `SELECT id::text AS id, rank, strategy, advisor, advisor_model
         FROM rescue_plan WHERE incident_id = $1::bigint ORDER BY rank`,
        [incident.id],
      );
      expect(initialPlans.rows.length).toBeGreaterThanOrEqual(2);
      expect(initialPlans.rows[0]!.strategy).toBe("FASTEST");
      expect(initialPlans.rows.every((p) => p.advisor === "RULES" && p.advisor_model === null)).toBe(true);

      await aiStartedPromise;
      releaseAi();

      // Wait for background rerank to update rows in place and emit plans:reranked.
      await pollUntil(async () => {
        const res = await pool.query<{ advisor: string }>(
          `SELECT advisor FROM rescue_plan WHERE incident_id = $1::bigint AND rank = 1`,
          [incident.id],
        );
        return res.rows[0]?.advisor === "LLM" ? true : null;
      }, 5_000);

      const rerankedPlans = await pool.query<{
        id: string;
        rank: number;
        strategy: string;
        advisor: string;
        advisor_model: string | null;
        explanation: string;
      }>(
        `SELECT id::text AS id, rank, strategy, advisor, advisor_model, explanation
         FROM rescue_plan WHERE incident_id = $1::bigint ORDER BY rank`,
        [incident.id],
      );
      expect(rerankedPlans.rows[0]!.id).toBe(initialPlans.rows[initialPlans.rows.length - 1]!.id);
      expect(rerankedPlans.rows[0]!.advisor).toBe("LLM");
      expect(rerankedPlans.rows[0]!.advisor_model).toBe("ollama/qwen2.5:1.5b");
      expect(rerankedPlans.rows[0]!.explanation).toContain("AI rank #1");

      const auditRes = await pool.query<{ action: string }>(
        `SELECT action FROM audit_event WHERE incident_id = $1::bigint ORDER BY seq`,
        [incident.id],
      );
      expect(auditRes.rows.some((r) => r.action === "PLANS_RERANKED")).toBe(true);

      await pollUntil(
        async () => (receivedEvents.some((ev) => ev.type === "plans:reranked") ? true : null),
        3_000,
      );
      const rerankEvent = receivedEvents.find((ev) => ev.type === "plans:reranked");
      expect(rerankEvent?.payload?.advisorModel).toBe("ollama/qwen2.5:1.5b");
    } finally {
      releaseAi();
      sub.disconnect();
    }
  });

  it("TC-AI-RERANK-02 [F1]: discards background AI rerank when incident is already APPROVED (version changed)", async () => {
    await loadDemoSeed(pool);

    let releaseAi!: () => void;
    let aiStarted!: () => void;
    let aiFinished!: () => void;
    const aiStartedPromise = new Promise<void>((resolve) => { aiStarted = resolve; });
    const aiFinishedPromise = new Promise<void>((resolve) => { aiFinished = resolve; });
    const aiGate = new Promise<void>((resolve) => { releaseAi = resolve; });

    const slowAdvisor: PlanAdvisor = {
      kind: "LLM",
      provider: "ollama",
      modelName: "qwen2.5:1.5b",
      async rank({ plans }) {
        aiStarted();
        await aiGate;
        const reversed = [...plans].reverse();
        try {
          return {
            rankedPlanIds: reversed.map((p) => p.planKey),
            explanations: reversed.map((p) => ({ planKey: p.planKey, explanation: "Should be discarded." })),
          };
        } finally {
          aiFinished();
        }
      },
    };

    try {
      await startWorker({ advisor: slowAdvisor, advisorBackgroundTimeoutMs: 5_000 });

      await fetch(`${baseUrl}/api/alerts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          eventId: "evt-f1-rerank-02",
          truckId: "TRK-03",
          zone: "CHILLED",
          type: "COOLING_FAILURE",
          holdMinutes: 38,
          occurredAt: new Date().toISOString(),
        }),
      });

      const incident = await pollUntil(async () => {
        const res = await pool.query<{ id: string; version: number }>(
          `SELECT id::text AS id, version FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
        );
        return res.rows[0] ?? null;
      }, 3_000);

      await aiStartedPromise;

      const plan1 = await pool.query<{ id: string }>(
        `SELECT id::text AS id FROM rescue_plan WHERE incident_id = $1::bigint AND rank = 1`,
        [incident.id],
      );
      const approveRes = await fetch(`${baseUrl}/api/incidents/${incident.id}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: plan1.rows[0]!.id, expectedVersion: incident.version, actor: "dispatcher-1" }),
      });
      expect(approveRes.status).toBe(200);

      releaseAi();
      await aiFinishedPromise;
      await new Promise<void>((r) => setTimeout(r, 250));

      const afterPlans = await pool.query<{ rank: number; advisor: string; advisor_model: string | null }>(
        `SELECT rank, advisor, advisor_model FROM rescue_plan WHERE incident_id = $1::bigint ORDER BY rank`,
        [incident.id],
      );
      expect(afterPlans.rows.every((p) => p.advisor === "RULES" && p.advisor_model === null)).toBe(true);

      const auditRes = await pool.query<{ action: string }>(
        `SELECT action FROM audit_event WHERE incident_id = $1::bigint AND action = 'PLANS_RERANKED'`,
        [incident.id],
      );
      expect(auditRes.rows.length).toBe(0);
    } finally {
      releaseAi();
    }
  });

  it("TC-AI-RERANK-03 [F1]: invalid AI output leaves RULES ranking and metadata untouched", async () => {
    await loadDemoSeed(pool);

    let aiDone!: () => void;
    const aiDonePromise = new Promise<void>((resolve) => { aiDone = resolve; });

    const invalidAdvisor: PlanAdvisor = {
      kind: "LLM",
      provider: "ollama",
      modelName: "qwen2.5:1.5b",
      async rank() {
        try {
          return { rankedPlanIds: ["unknown-plan-id"] };
        } finally {
          aiDone();
        }
      },
    };

    await startWorker({ advisor: invalidAdvisor, advisorBackgroundTimeoutMs: 5_000 });

    await fetch(`${baseUrl}/api/alerts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventId: "evt-f1-rerank-03",
        truckId: "TRK-03",
        zone: "CHILLED",
        type: "COOLING_FAILURE",
        holdMinutes: 38,
        occurredAt: new Date().toISOString(),
      }),
    });

    const incident = await pollUntil(async () => {
      const res = await pool.query<{ id: string }>(
        `SELECT id::text AS id FROM incident WHERE status = 'AWAITING_APPROVAL' LIMIT 1`,
      );
      return res.rows[0] ?? null;
    }, 3_000);

    await aiDonePromise;
    await new Promise<void>((r) => setTimeout(r, 250));

    const plansRes = await pool.query<{ rank: number; strategy: string; advisor: string; advisor_model: string | null }>(
      `SELECT rank, strategy, advisor, advisor_model FROM rescue_plan WHERE incident_id = $1::bigint ORDER BY rank`,
      [incident.id],
    );
    expect(plansRes.rows[0]!.strategy).toBe("FASTEST");
    expect(plansRes.rows.every((p) => p.advisor === "RULES" && p.advisor_model === null)).toBe(true);

    const auditRes = await pool.query<{ action: string }>(
      `SELECT action FROM audit_event WHERE incident_id = $1::bigint AND action = 'PLANS_RERANKED'`,
      [incident.id],
    );
    expect(auditRes.rows.length).toBe(0);
  });
});
