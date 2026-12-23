import type { PrismaClient } from "@FrostSlot/db/client";
import { env } from "@FrostSlot/env/server";
import { Queue } from "bullmq";
import Redis from "ioredis";

export interface RedisQueueProbeResult {
  redisStatus: "HEALTHY" | "DEGRADED";
  redisLatencyMs: number;
  redisDetail: string;
  workerAlive: boolean;
  queues: Array<{
    name:
      | "alert-processing"
      | "rescue-planning"
      | "booking-processing"
      | "outbox-relay"
      | "dead-letter";
    waiting: number;
    active: number;
    completed: number;
    failed: number;
  }>;
}

export interface ConsoleInvariantsResult {
  ok: boolean;
  oversold: number;
  duplicateBookings: number;
  auditGaps: number;
  checkedAt: string;
}

/**
 * Probes Redis liveness, the planner worker heartbeat, and BullMQ queue counts.
 * Fails open (`DEGRADED`) without throwing when Redis is unreachable.
 */
export async function probeRedisAndQueues(pendingOutbox: number): Promise<RedisQueueProbeResult> {
  const start = Date.now();
  let redisStatus: "HEALTHY" | "DEGRADED" = "DEGRADED";
  let redisLatencyMs = 0;
  let redisDetail = "Redis unreachable (fail-open active)";
  let workerHeartbeat: string | null = null;
  const queueNames = [
    "alert-processing",
    "rescue-planning",
    "booking-processing",
    "dead-letter",
  ] as const;
  const queueCounts = new Map<
    (typeof queueNames)[number],
    { waiting: number; active: number; completed: number; failed: number }
  >();
  for (const name of queueNames) {
    queueCounts.set(name, { waiting: 0, active: 0, completed: 0, failed: 0 });
  }

  const pingConn = new Redis(env.REDIS_URL, {
    connectTimeout: 400,
    commandTimeout: 300,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    lazyConnect: true,
  });
  pingConn.on("error", () => {});

  try {
    await pingConn.connect();
    await pingConn.ping();
    workerHeartbeat = await pingConn.get("frostslot:worker:heartbeat");
    redisStatus = "HEALTHY";
    redisLatencyMs = Date.now() - start;
    redisDetail = "Connected (rate limit & sold-out cache active)";

    for (const name of queueNames) {
      const qConn = new Redis(env.REDIS_URL, {
        connectTimeout: 400,
        maxRetriesPerRequest: null,
        enableOfflineQueue: false,
      });
      qConn.on("error", () => {});
      const queue = new Queue(name, { connection: qConn });
      try {
        const counts = await queue.getJobCounts("waiting", "active", "completed", "failed");
        queueCounts.set(name, {
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          completed: counts.completed ?? 0,
          failed: counts.failed ?? 0,
        });
      } finally {
        await queue.close().catch(() => {});
        qConn.disconnect();
      }
    }
  } catch {
    redisLatencyMs = Date.now() - start;
  } finally {
    pingConn.disconnect();
  }

  return {
    redisStatus,
    redisLatencyMs,
    redisDetail,
    workerAlive: Boolean(workerHeartbeat),
    queues: [
      { name: "alert-processing", ...queueCounts.get("alert-processing")! },
      { name: "rescue-planning", ...queueCounts.get("rescue-planning")! },
      { name: "booking-processing", ...queueCounts.get("booking-processing")! },
      { name: "outbox-relay", waiting: pendingOutbox, active: 0, completed: 0, failed: 0 },
      { name: "dead-letter", ...queueCounts.get("dead-letter")! },
    ],
  };
}

/**
 * Computes live PostgreSQL integrity counts using pure Prisma queries (zero raw SQL):
 * oversold/mismatched compartments, duplicate non-null `(partner_id, external_ref)` bookings,
 * and contiguous `audit_seq` sequences per incident.
 */
export async function computeConsoleInvariants(
  prisma: PrismaClient,
  now: Date,
): Promise<ConsoleInvariantsResult> {
  const [compartments, activeAllocs, dupGroups, auditSeqRows] = await Promise.all([
    prisma.trip_compartment.findMany({
      select: { id: true, capacity: true, reserved: true },
    }),
    prisma.allocation.groupBy({
      by: ["trip_compartment_id"],
      where: { status: "ACTIVE" },
      _sum: { pallets: true },
    }),
    prisma.shipment.groupBy({
      by: ["partner_id", "external_ref"],
      where: { external_ref: { not: null } },
      _count: { id: true },
      having: { id: { _count: { gt: 1 } } },
    }),
    prisma.audit_event.findMany({
      where: { incident_id: { not: null }, seq: { not: null } },
      select: { incident_id: true, seq: true },
    }),
  ]);

  const allocSumByComp = new Map<string, number>();
  for (const row of activeAllocs) {
    allocSumByComp.set(row.trip_compartment_id.toString(), row._sum.pallets ?? 0);
  }

  let oversold = 0;
  for (const c of compartments) {
    const allocSum = allocSumByComp.get(c.id.toString()) ?? 0;
    if (c.reserved > c.capacity || c.reserved < 0 || c.reserved !== allocSum) {
      oversold += 1;
    }
  }

  const seqsByIncident = new Map<string, number[]>();
  for (const row of auditSeqRows) {
    if (row.incident_id === null || row.seq === null) continue;
    const key = row.incident_id.toString();
    const list = seqsByIncident.get(key) ?? [];
    list.push(row.seq);
    seqsByIncident.set(key, list);
  }

  let auditGaps = 0;
  for (const seqs of seqsByIncident.values()) {
    const unique = new Set(seqs);
    let min = Infinity;
    let max = -Infinity;
    for (const s of seqs) {
      if (s < min) min = s;
      if (s > max) max = s;
    }
    if (unique.size !== seqs.length || min !== 1 || max !== seqs.length) {
      auditGaps += 1;
    }
  }

  const duplicateBookings = dupGroups.length;
  return {
    ok: oversold === 0 && duplicateBookings === 0 && auditGaps === 0,
    oversold,
    duplicateBookings,
    auditGaps,
    checkedAt: now.toISOString(),
  };
}
