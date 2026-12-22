import { env } from "@FrostSlot/env/server";
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Queue } from "bullmq";
import Redis from "ioredis";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { assertPositiveBigIntId } from "../common/validation";
import { formatAuditSummary, strategyLabelOf } from "./console-mappers";

/**
 * Pure-Prisma read/query service for the Operations Console (`GET /api/trucks`,
 * `GET /api/console/snapshot`, `POST /api/incidents/:id/replan`,
 * and `POST /api/system/jobs/:id/retry`).
 */
@Injectable()
export class ConsoleService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
  ) {}

  async listTrucks() {
    const trucks = await this.db.prisma.truck.findMany({
      include: {
        trips: {
          include: {
            lane: {
              include: {
                origin_hub: { select: { name: true, code: true } },
                destination_hub: { select: { name: true, code: true } },
              },
            },
            compartments: { orderBy: { zone: "asc" } },
          },
          orderBy: { id: "asc" },
        },
      },
      orderBy: { code: "asc" },
    });

    return trucks.flatMap((tr) =>
      tr.trips.map((t) => ({
        id: tr.code,
        originHub: t.lane.origin_hub.name,
        originHubCode: t.lane.origin_hub.code,
        destinationHub: t.lane.destination_hub.name,
        destinationHubCode: t.lane.destination_hub.code,
        departureAt: t.departs_at.toISOString(),
        estimatedArrivalAt: t.eta.toISOString(),
        departed: t.status !== "SCHEDULED",
        compartments: t.compartments.map((c) => ({
          id: `${tr.code}-${c.zone}`,
          truckId: tr.code,
          zone: c.zone,
          capacityPallets: c.capacity,
          reservedPallets: c.reserved,
          status: c.health,
        })),
      })),
    );
  }

  private async probeRedisAndQueues(pendingOutbox: number) {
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
        { name: "alert-processing" as const, ...queueCounts.get("alert-processing")! },
        { name: "rescue-planning" as const, ...queueCounts.get("rescue-planning")! },
        { name: "booking-processing" as const, ...queueCounts.get("booking-processing")! },
        { name: "outbox-relay" as const, waiting: pendingOutbox, active: 0, completed: 0, failed: 0 },
        { name: "dead-letter" as const, ...queueCounts.get("dead-letter")! },
      ],
    };
  }

  async getInvariants() {
    const [compartments, activeAllocs, dupGroups, auditSeqRows] = await Promise.all([
      this.db.prisma.trip_compartment.findMany({
        select: { id: true, capacity: true, reserved: true },
      }),
      this.db.prisma.allocation.groupBy({
        by: ["trip_compartment_id"],
        where: { status: "ACTIVE" },
        _sum: { pallets: true },
      }),
      this.db.prisma.shipment.groupBy({
        by: ["partner_id", "external_ref"],
        where: { external_ref: { not: null } },
        _count: { id: true },
        having: { id: { _count: { gt: 1 } } },
      }),
      this.db.prisma.audit_event.findMany({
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
      checkedAt: this.clock.now().toISOString(),
    };
  }

  async getSnapshot() {
    const dbStart = Date.now();
    const trucks = await this.listTrucks();
    const dbLatencyMs = Date.now() - dbStart;

    const [shipmentRows, incidentRows, auditRows, pendingOutbox, failureRows] = await Promise.all([
      this.db.prisma.shipment.findMany({
        include: {
          partner: { select: { code: true } },
          lane: {
            include: {
              origin_hub: { select: { name: true } },
              destination_hub: { select: { name: true } },
            },
          },
          allocations: {
            where: { status: "ACTIVE" },
            include: {
              compartment: { include: { trip: { include: { truck: { select: { code: true } } } } } },
            },
            orderBy: { id: "asc" },
          },
        },
        orderBy: [{ booked_at: "desc" }, { id: "desc" }],
      }),
      this.db.prisma.incident.findMany({
        include: {
          compartment: {
            include: {
              trip: { include: { truck: { select: { code: true } } } },
              allocations: { where: { status: "ACTIVE" }, select: { pallets: true } },
            },
          },
          rescue_plans: {
            include: {
              moves: {
                include: {
                  to_compartment: {
                    include: { trip: { include: { truck: { select: { code: true } } } } },
                  },
                },
              },
            },
            orderBy: [{ generation: "desc" }, { rank: "asc" }],
          },
        },
        orderBy: [{ opened_at: "desc" }, { id: "desc" }],
      }),
      this.db.prisma.audit_event.findMany({
        orderBy: [{ occurred_at: "desc" }, { id: "desc" }],
        take: 50,
      }),
      this.db.prisma.outbox.count({ where: { published_at: null } }),
      this.db.prisma.job_failure.findMany({
        where: { retried_at: null },
        orderBy: { failed_at: "desc" },
        take: 20,
      }),
    ]);

    const shipments = shipmentRows.map((s) => ({
      id: s.code,
      partnerId: s.partner.code,
      originHub: s.lane.origin_hub.name,
      destinationHub: s.lane.destination_hub.name,
      zone: s.zone,
      pallets: s.pallets,
      spoilageDeadline: s.deliver_by.toISOString(),
      status: s.status,
      allocations: s.allocations.map((a) => ({
        truckId: a.compartment.trip.truck.code,
        compartmentId: `${a.compartment.trip.truck.code}-${a.zone}`,
        pallets: a.pallets,
      })),
      createdAt: s.booked_at.toISOString(),
    }));

    const incidents = incidentRows.map((inc) => {
      const latestGen = inc.rescue_plans.reduce((max, p) => Math.max(max, p.generation), 0);
      const latestPlans = inc.rescue_plans
        .filter((p) => p.generation === latestGen)
        .sort((a, b) => a.rank - b.rank);

      let approvedPlanId: string | null = null;
      const plans = latestPlans.map((p) => {
        if (p.status === "APPROVED") approvedPlanId = p.id.toString();
        const moveAgg = new Map<string, { toTruckId: string; toCompartmentId: string; pallets: number }>();
        for (const m of p.moves) {
          const toTruckId = m.to_compartment.trip.truck.code;
          const key = `${toTruckId}:${m.to_compartment.zone}`;
          const prev = moveAgg.get(key);
          if (prev) {
            prev.pallets += m.pallets;
          } else {
            moveAgg.set(key, {
              toTruckId,
              toCompartmentId: `${toTruckId}-${m.to_compartment.zone}`,
              pallets: m.pallets,
            });
          }
        }
        return {
          id: p.id.toString(),
          incidentId: inc.id.toString(),
          rank: p.rank,
          strategyLabel: strategyLabelOf(p.strategy),
          advisor: p.advisor as "RULES" | "LLM",
          advisorModel: p.advisor_model ?? null,
          status: p.status,
          moves: [...moveAgg.values()].sort((a, b) => a.toTruckId.localeCompare(b.toTruckId)),
          transferDoneBy: p.done_by.toISOString(),
          spareSlotsLeft: p.spare_slots,
          isFullRescue: p.full_rescue,
          strandedPallets: p.pallets_stranded,
          explanation: p.explanation,
        };
      });

      const activePallets = inc.compartment.allocations.reduce((s, a) => s + a.pallets, 0);
      const firstPlanTotal = latestPlans[0]?.pallets_total ?? 0;
      return {
        id: inc.id.toString(),
        truckId: inc.compartment.trip.truck.code,
        zone: inc.compartment.zone,
        compartmentId: `${inc.compartment.trip.truck.code}-${inc.compartment.zone}`,
        palletsAtRisk: activePallets > 0 ? activePallets : firstPlanTotal,
        spoilageDeadline: inc.spoilage_deadline.toISOString(),
        status: inc.status,
        version: inc.version,
        plans,
        approvedPlanId,
        createdAt: inc.opened_at.toISOString(),
      };
    });

    const auditEvents = auditRows.map((row) => ({
      id: row.id.toString(),
      action: row.action,
      actor: row.actor,
      summary: formatAuditSummary(
        row.action,
        (row.details as Record<string, unknown> | null) ?? null,
        row.incident_id?.toString() ?? null,
      ),
      incidentId: row.incident_id?.toString() ?? undefined,
      seq: row.seq ?? undefined,
      createdAt: row.occurred_at.toISOString(),
    }));

    const [redisInfo, invariants] = await Promise.all([
      this.probeRedisAndQueues(pendingOutbox),
      this.getInvariants(),
    ]);

    return {
      serverTime: this.clock.now().toISOString(),
      trucks,
      shipments,
      incidents,
      auditEvents,
      invariants,
      services: [
        { id: "api", name: "API Server", status: "HEALTHY" as const, latencyMs: 1, detail: "NestJS REST & tRPC online" },
        { id: "postgres", name: "PostgreSQL", status: "HEALTHY" as const, latencyMs: dbLatencyMs, detail: "Source of truth active" },
        { id: "redis", name: "Redis", status: redisInfo.redisStatus, latencyMs: redisInfo.redisLatencyMs, detail: redisInfo.redisDetail },
        {
          id: "worker",
          name: "Planner Worker",
          status:
            redisInfo.redisStatus !== "HEALTHY"
              ? ("DEGRADED" as const)
              : redisInfo.workerAlive
                ? ("HEALTHY" as const)
                : ("DOWN" as const),
          latencyMs: redisInfo.redisLatencyMs,
          detail:
            redisInfo.redisStatus !== "HEALTHY"
              ? `Redis unreachable; ${pendingOutbox} outbox event(s) queued in PostgreSQL`
              : redisInfo.workerAlive
                ? `Active (${pendingOutbox} outbox event(s) pending)`
                : `Worker heartbeat missing — planner worker offline (${pendingOutbox} outbox pending)`,
        },
      ],
      queues: redisInfo.queues,
      failedJobs: failureRows.map((f) => ({
        id: f.id.toString(),
        queue: f.queue as "alert-processing" | "rescue-planning" | "outbox-relay" | "dead-letter",
        error: f.error,
        attempts: f.attempts,
        failedAt: f.failed_at.toISOString(),
      })),
    };
  }

  async requestReplan(incidentId: string) {
    const validId = BigInt(assertPositiveBigIntId(incidentId, "incidentId"));
    const inc = await this.db.prisma.incident.findUnique({
      where: { id: validId },
      select: { id: true, trip_compartment_id: true, kind: true, status: true, spoilage_deadline: true },
    });
    if (!inc) {
      throw new NotFoundException({ code: "INCIDENT_NOT_FOUND", message: `Incident ${incidentId} not found` });
    }
    await this.db.prisma.outbox.create({
      data: {
        topic: "rescue-planning",
        status: "PENDING",
        created_at: this.clock.now(),
        payload: {
          incidentId: inc.id.toString(),
          tripCompartmentId: inc.trip_compartment_id.toString(),
          kind: inc.kind,
          spoilageDeadline: inc.spoilage_deadline.toISOString(),
        },
      },
    });
    return { accepted: true, incidentId: inc.id.toString() };
  }

  async retryFailedJob(failureId: string) {
    const validId = BigInt(assertPositiveBigIntId(failureId, "jobFailureId"));
    const row = await this.db.prisma.job_failure.findUnique({ where: { id: validId } });
    if (!row) {
      throw new NotFoundException({ code: "JOB_FAILURE_NOT_FOUND", message: `Job failure ${failureId} not found` });
    }
    const conn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 500 });
    conn.on("error", () => {});
    const queue = new Queue(row.queue, { connection: conn });
    try {
      await queue.add(
        row.queue === "rescue-planning" ? "plan-rescue" : "process-alert",
        row.payload as Record<string, unknown>,
        { jobId: `retry-${row.id.toString()}-${Date.now()}`, attempts: 3 },
      );
    } finally {
      await queue.close().catch(() => {});
      conn.disconnect();
    }
    await this.db.prisma.job_failure.update({
      where: { id: row.id },
      data: { retried_at: this.clock.now() },
    });
    return { retried: true, id: row.id.toString() };
  }

  async recordReplayBatchAudit(body: {
    idempotencyKey?: unknown;
    replayCount?: unknown;
    totalRequests?: unknown;
    shipmentCode?: unknown;
    actor?: unknown;
  }) {
    const idempotencyKey =
      typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    const replayCount = Number(body.replayCount);
    const totalRequests = Number(body.totalRequests ?? replayCount + 1);
    const shipmentCode =
      typeof body.shipmentCode === "string" ? body.shipmentCode.trim() : "";
    const actor =
      typeof body.actor === "string" && body.actor.trim().length > 0
        ? body.actor.trim()
        : "demo-tools";

    if (!idempotencyKey) {
      throw new BadRequestException({
        code: "INVALID_IDEMPOTENCY_KEY",
        message: "idempotencyKey is required",
      });
    }
    if (!Number.isInteger(replayCount) || replayCount < 0) {
      throw new BadRequestException({
        code: "INVALID_REPLAY_COUNT",
        message: "replayCount must be a non-negative integer",
      });
    }

    const row = await this.db.prisma.audit_event.create({
      data: {
        incident_id: null,
        seq: null,
        actor,
        action: "IDEMPOTENT_REPLAY_BATCH",
        outcome: "REPLAYED",
        details: {
          idempotencyKey,
          replayCount,
          totalRequests: Number.isInteger(totalRequests) && totalRequests >= 1 ? totalRequests : replayCount + 1,
          shipmentCode: shipmentCode || null,
        },
        occurred_at: this.clock.now(),
      },
      select: { id: true, action: true, occurred_at: true },
    });

    return {
      recorded: true,
      id: row.id.toString(),
      action: row.action,
      occurredAt: row.occurred_at.toISOString(),
    };
  }
}
