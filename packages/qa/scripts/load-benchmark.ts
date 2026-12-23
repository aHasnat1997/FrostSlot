/**
 * Real-host load benchmark measuring actual observed throughput and latency
 * across FrostSlot's edge-shedding and peak-queue layers:
 * 1. Per-partner Redis rate-limit `429` shedding (`FR-TRF-01`)
 * 2. Redis sold-out cache `409` fast-path rejection
 * 3. Async BullMQ `POST /api/bookings/async` (`202`) surge ingestion + drain check
 *
 * Writes real measured results to `packages/qa/reports/load-bench.json`.
 * Zero mocked numbers — reports exact single-host measurements honestly.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  assertInvariants,
  createQueueInspector,
  createRedisInspector,
  createTestPool,
  FleetFactory,
  resetDatabaseSchema,
  TEST_DATABASE_URL,
  TEST_REDIS_URL,
  TestClock,
} from "../lib/index";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const REPORT_PATH = path.join(REPO_ROOT, "packages", "qa", "reports", "load-bench.json");
const BENCH_PORT = 5056;
const BENCH_URL = `http://127.0.0.1:${BENCH_PORT}`;

async function waitForHttp(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Still starting up.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

async function runHttpBurst(
  baseUrl: string,
  total: number,
  concurrency: number,
  makeReq: (i: number) => { method: string; path: string; headers?: Record<string, string>; body?: string },
) {
  const url = new URL(baseUrl);
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const latencies: number[] = [];
  const statuses: Record<number, number> = {};
  let nextIdx = 0;

  const startedAt = performance.now();

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= total) return;
      const spec = makeReq(idx);
      const t0 = performance.now();
      const status = await new Promise<number>((resolve) => {
        const req = http.request(
          {
            hostname: url.hostname,
            port: url.port,
            method: spec.method,
            path: spec.path,
            agent,
            headers: {
              ...(spec.body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(spec.body) } : {}),
              ...spec.headers,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", () => resolve(0));
        if (spec.body) req.write(spec.body);
        req.end();
      });
      latencies.push(performance.now() - t0);
      statuses[status] = (statuses[status] ?? 0) + 1;
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const durationMs = performance.now() - startedAt;
  agent.destroy();

  latencies.sort((a, b) => a - b);
  return {
    total,
    concurrency,
    durationMs: Number(durationMs.toFixed(2)),
    rps: Number(((total / durationMs) * 1000).toFixed(1)),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    statuses,
  };
}

async function main() {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.REDIS_URL = TEST_REDIS_URL;
  process.env.DEMO_MODE = "true";
  process.env.CORS_ORIGIN = "http://localhost:5173";
  process.env.OUTBOX_POLL_MS = "100";
  process.env.WORKER_BACKOFF_MS = "50";

  const pool = createTestPool(25);
  const redis = createRedisInspector(TEST_REDIS_URL);
  const bookingQueue = createQueueInspector("booking-processing", TEST_REDIS_URL);
  const clock = new TestClock("2026-12-19T12:00:00.000Z");

  await resetDatabaseSchema(pool);
  await bookingQueue.obliterate().catch(() => {});
  await redis.flushAll();

  const factory = new FleetFactory(pool, clock);
  const origin = await factory.createHub({ code: "DHK" });
  const dest = await factory.createHub({ code: "CTG" });
  const lane = await factory.createLane(origin.id, dest.id);
  const partner = await factory.createPartner({ code: "BENCH-PARTNER", rateLimitPerSec: 100_000 });
  const limitedPartner = await factory.createPartner({ code: "BENCH-LIMITED", rateLimitPerSec: 50 });
  const trk = await factory.createTruck("TRK-BENCH-1");
  const trip = await factory.createTrip({ truckId: trk.id, laneId: lane.id });
  await factory.createCompartment({ tripId: trip.id, laneId: lane.id, zone: "CHILLED", capacity: 10 });

  const serverEnv: Record<string, string> = {
    ...process.env as Record<string, string>,
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    PORT: String(BENCH_PORT),
    CORS_ORIGIN: "http://localhost:5173",
    DEMO_MODE: "true",
    OUTBOX_POLL_MS: "100",
    WORKER_BACKOFF_MS: "50",
    PG_POOL_MAX: "25",
    BOOKING_CONCURRENCY_LIMIT: "20",
  };

  const apiProc: ChildProcess = spawn("bun", ["run", "--cwd", "apps/server", "start"], {
    cwd: REPO_ROOT,
    env: serverEnv,
    stdio: "ignore",
  });
  const workerProc: ChildProcess = spawn("bun", ["run", "apps/server/dist/worker.mjs"], {
    cwd: REPO_ROOT,
    env: serverEnv,
    stdio: "ignore",
  });

  const baseUrl = BENCH_URL;

  try {
    await waitForHttp(`${baseUrl}/api/health`, 20_000);
    await fetch(`${baseUrl}/api/test/clock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ set: clock.iso() }),
    });

    // 1. Per-partner Redis rate-limit fast-path shedding (single partner capped at 50 req/s)
    const deliverBy = new Date(Date.parse(clock.iso()) + 600 * 60_000).toISOString();
    const partnerRateLimitResult = await runHttpBurst(baseUrl, 2_000, 100, (i) => ({
      method: "POST",
      path: "/api/bookings",
      headers: {
        "X-Partner-Id": limitedPartner.code,
        "Idempotency-Key": `bench-rl-${i}`,
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 1,
        deliverBy,
        externalRef: `EXT-BENCH-RL-${i}`,
      }),
    }));

    // Reset DB and Redis before async peak burst so 10 real slots remain free.
    await resetDatabaseSchema(pool);
    await bookingQueue.obliterate().catch(() => {});
    await redis.flushAll();
    const f2 = new FleetFactory(pool, clock);
    const o2 = await f2.createHub({ code: "DHK" });
    const d2 = await f2.createHub({ code: "CTG" });
    const l2 = await f2.createLane(o2.id, d2.id);
    await f2.createPartner({ code: "BENCH-PARTNER", rateLimitPerSec: 100_000 });
    const t2 = await f2.createTruck("TRK-BENCH-1");
    const tr2 = await f2.createTrip({ truckId: t2.id, laneId: l2.id });
    await f2.createCompartment({ tripId: tr2.id, laneId: l2.id, zone: "CHILLED", capacity: 10 });

    // 2. Async BullMQ peak booking burst (500 requests -> 10 real slots)
    const asyncBookingResult = await runHttpBurst(baseUrl, 500, 100, (i) => ({
      method: "POST",
      path: "/api/bookings/async",
      headers: {
        "X-Partner-Id": partner.code,
        "Idempotency-Key": `bench-async-${i}`,
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 1,
        deliverBy,
        externalRef: `EXT-BENCH-${i}`,
      }),
    }));

    // Wait for BullMQ worker to drain all 500 jobs and verify zero overselling.
    const drainStart = performance.now();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const counts = await bookingQueue.getCounts();
      if (counts.waiting === 0 && counts.active === 0) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    const drainMs = Number((performance.now() - drainStart).toFixed(2));
    const dbSummary = (
      await pool.query<{ shipments: string; reserved: string }>(
        `SELECT
           (SELECT COUNT(*) FROM shipment)::text AS shipments,
           (SELECT SUM(reserved) FROM trip_compartment)::text AS reserved`,
      )
    ).rows[0]!;
    await assertInvariants(pool);

    // 3. Sold-out cache fast-path rejection (now that all 10 slots are reserved)
    const soldOutResult = await runHttpBurst(baseUrl, 1_000, 100, (i) => ({
      method: "POST",
      path: "/api/bookings",
      headers: {
        "X-Partner-Id": partner.code,
        "Idempotency-Key": `bench-soldout-${i}`,
      },
      body: JSON.stringify({
        originHub: "DHK",
        destinationHub: "CTG",
        zone: "CHILLED",
        pallets: 1,
        deliverBy,
        externalRef: `EXT-SOLDOUT-${i}`,
      }),
    }));

    const report = {
      measuredAt: new Date().toISOString(),
      environment: "single-host separate API & worker Bun processes (dist/*.mjs) + Docker Postgres 16 + Redis 7",
      partnerRateLimitShedding: partnerRateLimitResult,
      asyncBookingQueue: {
        ...asyncBookingResult,
        workerDrainMs: drainMs,
        persistedShipments: Number(dbSummary.shipments),
        reservedPallets: Number(dbSummary.reserved),
        oversold: Number(dbSummary.reserved) > 10,
      },
      soldOutCacheShedding: soldOutResult,
    };

    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    for (const proc of [workerProc, apiProc]) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore already exited processes.
      }
    }
    await bookingQueue.close();
    await redis.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Load benchmark failed:", err);
  process.exit(1);
});
