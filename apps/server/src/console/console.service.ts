import { env } from "@FrostSlot/env/server";
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Queue } from "bullmq";
import Redis from "ioredis";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { assertPositiveBigIntId } from "../common/validation";

interface TruckRow {
  trip_id: string;
  truck_code: string;
  origin_name: string;
  origin_code: string;
  dest_name: string;
  dest_code: string;
  departs_at: Date;
  eta: Date;
  trip_status: string;
  comp_id: string;
  zone: "CHILLED" | "FROZEN";
  capacity: number;
  reserved: number;
  health: "HEALTHY" | "FAILED";
}

function strategyLabelOf(strategy: string): string {
  switch (strategy) {
    case "FASTEST":
      return "Fastest";
    case "BALANCED":
      return "Balanced";
    case "FEWEST_TRUCKS":
      return "Fewest Trucks";
    case "PARTIAL":
      return "Partial Rescue";
    default:
      return strategy;
  }
}

function formatAuditSummary(
  action: string,
  details: Record<string, unknown> | null,
  incidentId: string | null,
): string {
  const d = details ?? {};
  switch (action) {
    case "BOOKING_CREATED": {
      const allocs = Array.isArray(d.allocations)
        ? (d.allocations as Array<{ truckCode?: string; pallets?: number }>)
            .map((a) => `${a.truckCode ?? "?"} (+${a.pallets ?? 0})`)
            .join(", ")
        : "";
      const count = Number(d.pallets ?? 0);
      return `Booked ${String(d.shipmentCode ?? "")} (${count} ${String(d.zone ?? "")} ${count === 1 ? "pallet" : "pallets"})${allocs ? ` on ${allocs}` : ""}.`;
    }
    case "INCIDENT_OPENED":
      return `Incident #${incidentId ?? "?"} opened (${String(d.kind ?? "COOLING_FAILURE")} on ${String(d.zone ?? "compartment")}).`;
    case "PLANS_GENERATED": {
      const rawModel =
        typeof d.advisorModel === "string" && d.advisorModel.length > 0
          ? d.advisorModel.replace(/^(gemini|ollama)\//, "")
          : String(d.advisor ?? "RULES");
      return `Generated ${String(d.planCount ?? 0)} rescue plan(s) for incident #${incidentId ?? "?"} (${rawModel}).`;
    }
    case "NO_CAPACITY":
      return `No rescue capacity available for incident #${incidentId ?? "?"}; affected cargo marked stranded.`;
    case "RESCUE_APPROVED":
      return `Approved ${String(d.strategy ?? "plan")} for incident #${incidentId ?? "?"} (${String(d.palletsPlaced ?? 0)} placed, ${String(d.palletsStranded ?? 0)} stranded).`;
    case "RESCUE_OVERRIDDEN":
      return `Overrode incident #${incidentId ?? "?"} to ${String(d.strategy ?? "plan")} (#${String(d.newPlanId ?? "?")}).`;
    case "RESCUE_CONFLICT":
      return `Conflicting decision rejected (409 VERSION_CONFLICT) on incident #${incidentId ?? "?"}.`;
    case "RESCUE_STALE":
      return `Stale plan rejected (409 PLAN_STALE) on incident #${incidentId ?? "?"}: ${String(d.reason ?? "capacity changed")}.`;
    case "PICKUP_COMPLETED":
      return `Cargo pickup confirmed for incident #${incidentId ?? "?"}.`;
    case "OVERRIDE_BLOCKED":
      return `Override blocked after pickup (409 ALREADY_PICKED_UP) on incident #${incidentId ?? "?"}.`;
    default:
      return action;
  }
}

/**
 * Read/query service for the Operations Console (`GET /api/trucks`,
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
    const res = await this.db.pool.query<TruckRow>(
      `SELECT
         t.id::text AS trip_id,
         tr.code AS truck_code,
         oh.name AS origin_name,
         oh.code AS origin_code,
         dh.name AS dest_name,
         dh.code AS dest_code,
         t.departs_at,
         t.eta,
         t.status AS trip_status,
         tc.id::text AS comp_id,
         tc.zone,
         tc.capacity,
         tc.reserved,
         tc.health
       FROM truck tr
       JOIN trip t ON t.truck_id = tr.id
       JOIN lane l ON l.id = t.lane_id
       JOIN hub oh ON oh.id = l.origin_hub_id
       JOIN hub dh ON dh.id = l.destination_hub_id
       JOIN trip_compartment tc ON tc.trip_id = t.id
       ORDER BY tr.code ASC, tc.zone ASC`,
    );

    const byTruck = new Map<
      string,
      {
        id: string;
        originHub: string;
        originHubCode: string;
        destinationHub: string;
        destinationHubCode: string;
        departureAt: string;
        estimatedArrivalAt: string;
        departed: boolean;
        compartments: Array<{
          id: string;
          truckId: string;
          zone: "CHILLED" | "FROZEN";
          capacityPallets: number;
          reservedPallets: number;
          status: "HEALTHY" | "FAILED";
        }>;
      }
    >();

    for (const row of res.rows) {
      let entry = byTruck.get(row.truck_code);
      if (!entry) {
        entry = {
          id: row.truck_code,
          originHub: row.origin_name,
          originHubCode: row.origin_code,
          destinationHub: row.dest_name,
          destinationHubCode: row.dest_code,
          departureAt: new Date(row.departs_at).toISOString(),
          estimatedArrivalAt: new Date(row.eta).toISOString(),
          departed: row.trip_status !== "SCHEDULED",
          compartments: [],
        };
        byTruck.set(row.truck_code, entry);
      }

      entry.compartments.push({
        id: `${row.truck_code}-${row.zone}`,
        truckId: row.truck_code,
        zone: row.zone,
        capacityPallets: Number(row.capacity),
        reservedPallets: Number(row.reserved),
        status: row.health,
      });
    }

    return [...byTruck.values()];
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

  async getSnapshot() {
    const dbStart = Date.now();
    const trucks = await this.listTrucks();
    const dbLatencyMs = Date.now() - dbStart;

    const shipmentsRes = await this.db.pool.query<{
      id: string;
      code: string;
      partner_code: string;
      origin_name: string;
      dest_name: string;
      zone: "CHILLED" | "FROZEN";
      pallets: number;
      deliver_by: Date;
      status: "BOOKED" | "AT_RISK" | "RESCUE_APPROVED" | "RESCUED" | "STRANDED";
      booked_at: Date;
    }>(
      `SELECT
         s.id::text AS id,
         s.code,
         p.code AS partner_code,
         oh.name AS origin_name,
         dh.name AS dest_name,
         s.zone,
         s.pallets,
         s.deliver_by,
         s.status,
         s.booked_at
       FROM shipment s
       JOIN partner p ON p.id = s.partner_id
       JOIN lane l ON l.id = s.lane_id
       JOIN hub oh ON oh.id = l.origin_hub_id
       JOIN hub dh ON dh.id = l.destination_hub_id
       ORDER BY s.booked_at DESC, s.id DESC`,
    );

    const activeAllocsRes = await this.db.pool.query<{
      shipment_id: string;
      truck_code: string;
      zone: "CHILLED" | "FROZEN";
      pallets: number;
    }>(
      `SELECT
         a.shipment_id::text AS shipment_id,
         tr.code AS truck_code,
         a.zone,
         a.pallets
       FROM allocation a
       JOIN trip_compartment tc ON tc.id = a.trip_compartment_id
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       WHERE a.status = 'ACTIVE'
       ORDER BY a.id ASC`,
    );

    const allocsByShipment = new Map<
      string,
      Array<{ truckId: string; compartmentId: string; pallets: number }>
    >();
    for (const a of activeAllocsRes.rows) {
      const list = allocsByShipment.get(a.shipment_id) ?? [];
      list.push({
        truckId: a.truck_code,
        compartmentId: `${a.truck_code}-${a.zone}`,
        pallets: Number(a.pallets),
      });
      allocsByShipment.set(a.shipment_id, list);
    }

    const shipments = shipmentsRes.rows.map((s) => ({
      id: s.code,
      partnerId: s.partner_code,
      originHub: s.origin_name,
      destinationHub: s.dest_name,
      zone: s.zone,
      pallets: Number(s.pallets),
      spoilageDeadline: new Date(s.deliver_by).toISOString(),
      status: s.status,
      allocations: allocsByShipment.get(s.id) ?? [],
      createdAt: new Date(s.booked_at).toISOString(),
    }));

    const incidentsRes = await this.db.pool.query<{
      id: string;
      truck_code: string;
      zone: "CHILLED" | "FROZEN";
      trip_compartment_id: string;
      status: "OPEN" | "AWAITING_APPROVAL" | "NO_CAPACITY" | "APPROVED" | "COMPLETED";
      version: number;
      spoilage_deadline: Date;
      opened_at: Date;
      pallets_at_risk: string;
    }>(
      `SELECT
         i.id::text AS id,
         tr.code AS truck_code,
         tc.zone,
         i.trip_compartment_id::text AS trip_compartment_id,
         i.status,
         i.version,
         i.spoilage_deadline,
         i.opened_at,
         COALESCE((
           SELECT SUM(a.pallets)
           FROM allocation a
           WHERE a.trip_compartment_id = i.trip_compartment_id
             AND a.status = 'ACTIVE'
         ), 0)::text AS pallets_at_risk
       FROM incident i
       JOIN trip_compartment tc ON tc.id = i.trip_compartment_id
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       ORDER BY i.opened_at DESC, i.id DESC`,
    );

    const plansRes = await this.db.pool.query<{
      id: string;
      incident_id: string;
      generation: number;
      rank: number;
      strategy: string;
      advisor: "RULES" | "LLM";
      advisor_model: string | null;
      status: "PROPOSED" | "APPROVED" | "SUPERSEDED" | "STALE";
      done_by: Date;
      spare_slots: number;
      full_rescue: boolean;
      pallets_total: number;
      pallets_stranded: number;
      explanation: string;
    }>(
      `SELECT
         rp.id::text AS id,
         rp.incident_id::text AS incident_id,
         rp.generation,
         rp.rank,
         rp.strategy,
         rp.advisor,
         rp.advisor_model,
         rp.status,
         rp.done_by,
         rp.spare_slots,
         rp.full_rescue,
         rp.pallets_total,
         rp.pallets_stranded,
         rp.explanation
       FROM rescue_plan rp
       WHERE rp.generation = (
         SELECT MAX(rp2.generation)
         FROM rescue_plan rp2
         WHERE rp2.incident_id = rp.incident_id
       )
       ORDER BY rp.incident_id ASC, rp.rank ASC`,
    );

    const movesRes = await this.db.pool.query<{
      plan_id: string;
      to_truck_code: string;
      zone: "CHILLED" | "FROZEN";
      pallets: number;
    }>(
      `SELECT
         m.plan_id::text AS plan_id,
         tr.code AS to_truck_code,
         tc.zone,
         SUM(m.pallets)::int AS pallets
       FROM rescue_plan_move m
       JOIN trip_compartment tc ON tc.id = m.to_trip_compartment_id
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       GROUP BY m.plan_id, tr.code, tc.zone
       ORDER BY m.plan_id ASC, tr.code ASC`,
    );

    const movesByPlan = new Map<
      string,
      Array<{ toTruckId: string; toCompartmentId: string; pallets: number }>
    >();
    for (const m of movesRes.rows) {
      const list = movesByPlan.get(m.plan_id) ?? [];
      list.push({
        toTruckId: m.to_truck_code,
        toCompartmentId: `${m.to_truck_code}-${m.zone}`,
        pallets: Number(m.pallets),
      });
      movesByPlan.set(m.plan_id, list);
    }

    const plansByIncident = new Map<string, Array<Record<string, unknown>>>();
    let approvedPlanByIncident = new Map<string, string>();
    for (const p of plansRes.rows) {
      const list = plansByIncident.get(p.incident_id) ?? [];
      list.push({
        id: p.id,
        incidentId: p.incident_id,
        rank: Number(p.rank),
        strategyLabel: strategyLabelOf(p.strategy),
        advisor: p.advisor,
        advisorModel: p.advisor_model ?? null,
        status: p.status,
        moves: movesByPlan.get(p.id) ?? [],
        transferDoneBy: new Date(p.done_by).toISOString(),
        spareSlotsLeft: Number(p.spare_slots),
        isFullRescue: Boolean(p.full_rescue),
        strandedPallets: Number(p.pallets_stranded),
        explanation: p.explanation,
      });
      plansByIncident.set(p.incident_id, list);
      if (p.status === "APPROVED") {
        approvedPlanByIncident.set(p.incident_id, p.id);
      }
    }

    const incidents = incidentsRes.rows.map((inc) => {
      const plans = plansByIncident.get(inc.id) ?? [];
      const firstPlanTotal =
        plansRes.rows.find((p) => p.incident_id === inc.id)?.pallets_total ?? 0;
      const activePallets = Number(inc.pallets_at_risk);
      return {
        id: inc.id,
        truckId: inc.truck_code,
        zone: inc.zone,
        compartmentId: `${inc.truck_code}-${inc.zone}`,
        palletsAtRisk: activePallets > 0 ? activePallets : Number(firstPlanTotal),
        spoilageDeadline: new Date(inc.spoilage_deadline).toISOString(),
        status: inc.status,
        version: Number(inc.version),
        plans,
        approvedPlanId: approvedPlanByIncident.get(inc.id) ?? null,
        createdAt: new Date(inc.opened_at).toISOString(),
      };
    });

    const auditRes = await this.db.pool.query<{
      id: string;
      incident_id: string | null;
      seq: number | null;
      actor: string;
      action: string;
      outcome: string;
      details: Record<string, unknown> | null;
      occurred_at: Date;
    }>(
      `SELECT id::text AS id, incident_id::text AS incident_id, seq, actor, action, outcome, details, occurred_at
       FROM audit_event
       ORDER BY occurred_at DESC, id DESC
       LIMIT 50`,
    );

    const auditEvents = auditRes.rows.map((row) => ({
      id: row.id,
      action: row.action,
      actor: row.actor,
      summary: formatAuditSummary(row.action, row.details, row.incident_id),
      incidentId: row.incident_id ?? undefined,
      seq: row.seq ?? undefined,
      createdAt: new Date(row.occurred_at).toISOString(),
    }));

    const outboxRes = await this.db.pool.query<{ pending: string }>(
      `SELECT COUNT(*)::text AS pending FROM outbox WHERE published_at IS NULL`,
    );
    const pendingOutbox = Number(outboxRes.rows[0]?.pending ?? "0");

    const failuresRes = await this.db.pool.query<{
      id: string;
      queue: "alert-processing" | "rescue-planning" | "outbox-relay" | "dead-letter";
      error: string;
      attempts: number;
      failed_at: Date;
    }>(
      `SELECT id::text AS id, queue, error, attempts, failed_at
       FROM job_failure
       WHERE retried_at IS NULL
       ORDER BY failed_at DESC
       LIMIT 20`,
    );

    const redisInfo = await this.probeRedisAndQueues(pendingOutbox);

    return {
      serverTime: this.clock.now().toISOString(),
      trucks,
      shipments,
      incidents,
      auditEvents,
      services: [
        {
          id: "api",
          name: "API Server",
          status: "HEALTHY" as const,
          latencyMs: 1,
          detail: "NestJS REST & tRPC online",
        },
        {
          id: "postgres",
          name: "PostgreSQL",
          status: "HEALTHY" as const,
          latencyMs: dbLatencyMs,
          detail: "Source of truth active",
        },
        {
          id: "redis",
          name: "Redis",
          status: redisInfo.redisStatus,
          latencyMs: redisInfo.redisLatencyMs,
          detail: redisInfo.redisDetail,
        },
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
      failedJobs: failuresRes.rows.map((f) => ({
        id: f.id,
        queue: f.queue,
        error: f.error,
        attempts: Number(f.attempts),
        failedAt: new Date(f.failed_at).toISOString(),
      })),
    };
  }

  async requestReplan(incidentId: string) {
    const validIncidentId = assertPositiveBigIntId(incidentId, "incidentId");
    const incRes = await this.db.pool.query<{
      id: string;
      trip_compartment_id: string;
      kind: string;
      status: string;
      spoilage_deadline: Date;
    }>(
      `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id, kind, status, spoilage_deadline
       FROM incident
       WHERE id = $1::bigint`,
      [validIncidentId],
    );
    if (incRes.rows.length === 0) {
      throw new NotFoundException({ code: "INCIDENT_NOT_FOUND", message: `Incident ${incidentId} not found` });
    }
    const inc = incRes.rows[0]!;
    await this.db.pool.query(
      `INSERT INTO outbox (topic, payload, created_at)
       VALUES ('rescue-planning', $1::jsonb, $2)`,
      [
        JSON.stringify({
          incidentId: inc.id,
          tripCompartmentId: inc.trip_compartment_id,
          kind: inc.kind,
          spoilageDeadline: new Date(inc.spoilage_deadline).toISOString(),
        }),
        this.clock.now(),
      ],
    );
    return { accepted: true, incidentId: inc.id };
  }

  async retryFailedJob(failureId: string) {
    const validFailureId = assertPositiveBigIntId(failureId, "jobFailureId");
    const res = await this.db.pool.query<{
      id: string;
      queue: string;
      job_id: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT id::text AS id, queue, job_id, payload
       FROM job_failure
       WHERE id = $1::bigint`,
      [validFailureId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException({ code: "JOB_FAILURE_NOT_FOUND", message: `Job failure ${failureId} not found` });
    }
    const row = res.rows[0]!;
    const conn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 500 });
    conn.on("error", () => {});
    const queue = new Queue(row.queue, { connection: conn });
    try {
      await queue.add(
        row.queue === "rescue-planning" ? "plan-rescue" : "process-alert",
        row.payload,
        { jobId: `retry-${row.id}-${Date.now()}`, attempts: 3 },
      );
    } finally {
      await queue.close().catch(() => {});
      conn.disconnect();
    }
    await this.db.pool.query(
      `UPDATE job_failure SET retried_at = $1 WHERE id = $2::bigint`,
      [this.clock.now(), row.id],
    );
    return { retried: true, id: row.id };
  }
}
