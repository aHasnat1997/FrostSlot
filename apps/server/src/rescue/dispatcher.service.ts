import { env } from "@FrostSlot/env/server";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import * as z from "zod";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { RedisService } from "../common/redis.service";
import { BoundedSemaphore } from "../common/semaphore";
import { assertPositiveBigIntId } from "../common/validation";

const approveSchema = z.object({
  planId: z.string().trim().min(1),
  expectedVersion: z.number().int().nonnegative(),
  actor: z.string().trim().min(1).default("dispatcher"),
  confirmPartial: z.boolean().optional(),
  requestId: z.string().trim().min(1).optional(),
});

const pickupSchema = z.object({
  expectedVersion: z.number().int().nonnegative(),
  actor: z.string().trim().min(1).default("dock-lead"),
  requestId: z.string().trim().min(1).optional(),
});

interface LockedCompartmentRow {
  id: string;
  capacity: number;
  reserved: number;
  health: "HEALTHY" | "FAILED";
  zone: "CHILLED" | "FROZEN";
  lane_id: number;
  eta: Date;
  origin_code: string;
  dest_code: string;
}

interface MoveRow {
  from_allocation_id: string;
  to_trip_compartment_id: string;
  pallets: number;
  shipment_id: string;
  deliver_by: Date;
  from_status: string;
  from_pallets: number;
  from_comp_id: string;
}

/**
 * Dispatcher decision service implementing atomic rescue plan approval
 * (`DATABASE.md §6.4`) with strict lock ordering: incident first, then
 * compartments by ascending `id`.
 */
@Injectable()
export class DispatcherService {
  private readonly semaphore = new BoundedSemaphore(env.BOOKING_CONCURRENCY_LIMIT);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  private async writeConflictAudit(
    client: PoolClient,
    params: {
      incidentId: string;
      actor: string;
      action: "RESCUE_CONFLICT" | "RESCUE_STALE" | "OVERRIDE_BLOCKED";
      requestId?: string;
      details: Record<string, unknown>;
      stalePlanId?: string;
      replanPayload?: Record<string, unknown>;
    },
  ): Promise<void> {
    try {
      await client.query("BEGIN");
      const now = this.clock.now();

      if (params.stalePlanId) {
        await client.query(
          `UPDATE rescue_plan SET status = 'STALE' WHERE id = $1::bigint`,
          [params.stalePlanId],
        );
      }

      const seqRes = await client.query<{ audit_seq: number }>(
        `UPDATE incident
         SET audit_seq = audit_seq + 1
         WHERE id = $1::bigint
         RETURNING audit_seq`,
        [params.incidentId],
      );
      const seq = seqRes.rows[0]?.audit_seq ?? 1;

      await client.query(
        `INSERT INTO audit_event (
           occurred_at, incident_id, seq, actor, action, outcome, request_id, details
         )
         VALUES ($1, $2::bigint, $3, $4, $5, 'REJECTED', $6, $7::jsonb)`,
        [
          now,
          params.incidentId,
          seq,
          params.actor,
          params.action,
          params.requestId ?? null,
          JSON.stringify(params.details),
        ],
      );

      if (params.replanPayload) {
        await client.query(
          `INSERT INTO outbox (topic, payload, created_at)
           VALUES ('rescue-planning', $1::jsonb, $2)`,
          [JSON.stringify(params.replanPayload), now],
        );
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  }

  async approvePlan(incidentId: string, rawBody: unknown) {
    const validIncidentId = assertPositiveBigIntId(incidentId, "incidentId");
    const parsed = approveSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: "INVALID_APPROVE_PAYLOAD",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      });
    }
    const input = { ...parsed.data, planId: assertPositiveBigIntId(parsed.data.planId, "planId") };
    const now = this.clock.now();

    return this.semaphore.withPermit(async () => {
    const client = await this.db.pool.connect();
    let inTx = false;
    let invalidateKey: { laneCode: string; zone: string } | null = null;

    try {
      await client.query("BEGIN");
      inTx = true;

      // 1. Lock incident row FIRST.
      const incRes = await client.query<{
        id: string;
        trip_compartment_id: string;
        kind: "COOLING_FAILURE" | "DELAY";
        status: string;
        version: number;
        spoilage_deadline: Date;
      }>(
        `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id,
                kind, status, version, spoilage_deadline
         FROM incident
         WHERE id = $1::bigint
         FOR UPDATE`,
        [validIncidentId],
      );
      if (incRes.rows.length === 0) {
        throw new NotFoundException({
          code: "INCIDENT_NOT_FOUND",
          message: `Incident ${incidentId} not found`,
        });
      }
      const incident = incRes.rows[0]!;

      if (incident.version !== input.expectedVersion || incident.status !== "AWAITING_APPROVAL") {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "RESCUE_CONFLICT",
          requestId: input.requestId,
          details: {
            planId: input.planId,
            expectedVersion: input.expectedVersion,
            actualVersion: incident.version,
            actualStatus: incident.status,
          },
        });
        throw new ConflictException({
          code: "VERSION_CONFLICT",
          message: `Incident ${incident.id} is at version ${incident.version} (${incident.status})`,
          actualVersion: incident.version,
          actualStatus: incident.status,
        });
      }

      const planRes = await client.query<{
        id: string;
        status: string;
        full_rescue: boolean;
        pallets_total: number;
        pallets_placed: number;
        pallets_stranded: number;
        done_by: Date;
        strategy: string;
      }>(
        `SELECT id::text AS id, status, full_rescue, pallets_total, pallets_placed,
                pallets_stranded, done_by, strategy
         FROM rescue_plan
         WHERE id = $1::bigint AND incident_id = $2::bigint`,
        [input.planId, incident.id],
      );
      if (planRes.rows.length === 0) {
        throw new NotFoundException({
          code: "PLAN_NOT_FOUND",
          message: `Plan ${input.planId} not found for incident ${incident.id}`,
        });
      }
      const plan = planRes.rows[0]!;

      if (!plan.full_rescue && input.confirmPartial !== true) {
        throw new BadRequestException({
          code: "PARTIAL_CONFIRMATION_REQUIRED",
          message: "Approving a partial rescue plan requires confirmPartial: true",
          palletsStranded: plan.pallets_stranded,
        });
      }

      const movesRes = await client.query<MoveRow>(
        `SELECT
           m.from_allocation_id::text AS from_allocation_id,
           m.to_trip_compartment_id::text AS to_trip_compartment_id,
           m.pallets,
           a.shipment_id::text AS shipment_id,
           s.deliver_by,
           a.status AS from_status,
           a.pallets AS from_pallets,
           a.trip_compartment_id::text AS from_comp_id
         FROM rescue_plan_move m
         JOIN allocation a ON a.id = m.from_allocation_id
         JOIN shipment s ON s.id = a.shipment_id
         WHERE m.plan_id = $1::bigint
         ORDER BY m.from_allocation_id ASC, m.to_trip_compartment_id ASC`,
        [plan.id],
      );
      const moves = movesRes.rows;

      const compIdSet = new Set<string>([incident.trip_compartment_id]);
      for (const m of moves) {
        compIdSet.add(m.from_comp_id);
        compIdSet.add(m.to_trip_compartment_id);
      }
      const sortedCompIds = [...compIdSet].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));

      // 2. Lock source and target compartments in ascending ID order.
      const compsRes = await client.query<LockedCompartmentRow>(
        `SELECT
           tc.id::text AS id,
           tc.capacity,
           tc.reserved,
           tc.health,
           tc.zone,
           tc.lane_id,
           t.eta,
           oh.code AS origin_code,
           dh.code AS dest_code
         FROM trip_compartment tc
         JOIN trip t ON t.id = tc.trip_id
         JOIN lane l ON l.id = tc.lane_id
         JOIN hub oh ON oh.id = l.origin_hub_id
         JOIN hub dh ON dh.id = l.destination_hub_id
         WHERE tc.id = ANY($1::bigint[])
         ORDER BY tc.id ASC
         FOR UPDATE OF tc`,
        [sortedCompIds],
      );
      const compById = new Map(compsRes.rows.map((c) => [c.id, c]));

      // Revalidate plan: target capacity, target health, transfer deadline, per-shipment ETA, active sources.
      const neededByTarget = new Map<string, number>();
      let staleReason: string | null = null;

      if (new Date(plan.done_by).getTime() > new Date(incident.spoilage_deadline).getTime()) {
        staleReason = "Plan done_by exceeds incident spoilage_deadline";
      }

      if (!staleReason) {
        for (const m of moves) {
          if (m.from_status !== "ACTIVE") {
            staleReason = `Source allocation ${m.from_allocation_id} is no longer ACTIVE`;
            break;
          }
          const target = compById.get(m.to_trip_compartment_id);
          if (!target) {
            staleReason = `Target compartment ${m.to_trip_compartment_id} missing`;
            break;
          }
          if (target.health !== "HEALTHY") {
            staleReason = `Target compartment ${target.id} is no longer HEALTHY`;
            break;
          }
          if (new Date(target.eta).getTime() > new Date(m.deliver_by).getTime()) {
            staleReason = `Target compartment ${target.id} ETA exceeds shipment ${m.shipment_id} deliver_by`;
            break;
          }
          neededByTarget.set(
            target.id,
            (neededByTarget.get(target.id) ?? 0) + Number(m.pallets),
          );
        }
      }

      if (!staleReason) {
        for (const [targetId, needed] of neededByTarget) {
          const target = compById.get(targetId)!;
          const free = Number(target.capacity) - Number(target.reserved);
          if (free < needed) {
            staleReason = `Target compartment ${targetId} has only ${free} free slots, needs ${needed}`;
            break;
          }
        }
      }

      if (staleReason) {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "RESCUE_STALE",
          requestId: input.requestId,
          details: { planId: plan.id, reason: staleReason },
          stalePlanId: plan.id,
          replanPayload: {
            incidentId: incident.id,
            tripCompartmentId: incident.trip_compartment_id,
            kind: incident.kind,
            spoilageDeadline: new Date(incident.spoilage_deadline).toISOString(),
          },
        });
        throw new ConflictException({
          code: "PLAN_STALE",
          message: staleReason,
        });
      }

      // 3. Apply moves atomically (never edit closed history; keep residual active allocation on partial move).
      const movesByFromAlloc = new Map<string, MoveRow[]>();
      for (const m of moves) {
        const list = movesByFromAlloc.get(m.from_allocation_id) ?? [];
        list.push(m);
        movesByFromAlloc.set(m.from_allocation_id, list);
      }

      const shipmentMovedTotals = new Map<string, { moved: number; fromTotal: number }>();

      for (const [fromAllocId, allocMoves] of movesByFromAlloc) {
        const first = allocMoves[0]!;
        const srcComp = compById.get(first.from_comp_id)!;
        const movedSum = allocMoves.reduce((s, m) => s + Number(m.pallets), 0);
        const residual = Number(first.from_pallets) - movedSum;

        await client.query(
          `UPDATE allocation SET status = 'MOVED', closed_at = $1 WHERE id = $2::bigint`,
          [now, fromAllocId],
        );

        await client.query(
          `UPDATE trip_compartment
           SET reserved = reserved - $1, version = version + 1
           WHERE id = $2::bigint`,
          [movedSum, srcComp.id],
        );

        if (residual > 0) {
          await client.query(
            `INSERT INTO allocation (
               shipment_id, trip_compartment_id, zone, lane_id, pallets,
               status, created_by_plan_id, moved_from_id, created_at
             )
             VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6::bigint, $7::bigint, $8)`,
            [
              first.shipment_id,
              srcComp.id,
              srcComp.zone,
              srcComp.lane_id,
              residual,
              plan.id,
              fromAllocId,
              now,
            ],
          );
        }

        for (const m of allocMoves) {
          const targetComp = compById.get(m.to_trip_compartment_id)!;
          await client.query(
            `UPDATE trip_compartment
             SET reserved = reserved + $1, version = version + 1
             WHERE id = $2::bigint`,
            [m.pallets, targetComp.id],
          );
          await client.query(
            `INSERT INTO allocation (
               shipment_id, trip_compartment_id, zone, lane_id, pallets,
               status, created_by_plan_id, moved_from_id, created_at
             )
             VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6::bigint, $7::bigint, $8)`,
            [
              m.shipment_id,
              targetComp.id,
              targetComp.zone,
              targetComp.lane_id,
              m.pallets,
              plan.id,
              fromAllocId,
              now,
            ],
          );
        }

        const prev = shipmentMovedTotals.get(first.shipment_id) ?? { moved: 0, fromTotal: 0 };
        shipmentMovedTotals.set(first.shipment_id, {
          moved: prev.moved + movedSum,
          fromTotal: prev.fromTotal + Number(first.from_pallets),
        });
      }

      // Transition shipments atomically inside the decision transaction (`FR-SHP-01`).
      for (const [shipmentId, totals] of shipmentMovedTotals) {
        const nextStatus = totals.moved < totals.fromTotal ? "STRANDED" : "RESCUE_APPROVED";
        await client.query(
          `UPDATE shipment
           SET status = $1, version = version + 1
           WHERE id = $2::bigint`,
          [nextStatus, shipmentId],
        );
      }

      await client.query(
        `UPDATE rescue_plan SET status = 'APPROVED' WHERE id = $1::bigint`,
        [plan.id],
      );
      await client.query(
        `UPDATE rescue_plan SET status = 'SUPERSEDED'
         WHERE incident_id = $1::bigint AND id <> $2::bigint AND status = 'PROPOSED'`,
        [incident.id, plan.id],
      );

      const updatedIncRes = await client.query<{ version: number; audit_seq: number }>(
        `UPDATE incident
         SET status = 'APPROVED', version = version + 1, audit_seq = audit_seq + 1
         WHERE id = $1::bigint
         RETURNING version, audit_seq`,
        [incident.id],
      );
      const { version: newVersion, audit_seq: newSeq } = updatedIncRes.rows[0]!;

      await client.query(
        `INSERT INTO audit_event (
           occurred_at, incident_id, seq, actor, action, outcome, request_id, details
         )
         VALUES ($1, $2::bigint, $3, $4, 'RESCUE_APPROVED', 'APPROVED', $5, $6::jsonb)`,
        [
          now,
          incident.id,
          newSeq,
          input.actor,
          input.requestId ?? null,
          JSON.stringify({
            planId: plan.id,
            strategy: plan.strategy,
            palletsPlaced: plan.pallets_placed,
            palletsStranded: plan.pallets_stranded,
            fullRescue: plan.full_rescue,
          }),
        ],
      );

      const srcInfo = compById.get(incident.trip_compartment_id);
      if (srcInfo) {
        invalidateKey = {
          laneCode: `${srcInfo.origin_code}-${srcInfo.dest_code}`,
          zone: srcInfo.zone,
        };
      }

      await client.query("COMMIT");
      inTx = false;

      if (invalidateKey) {
        await this.redis.invalidateAvailability(invalidateKey.laneCode, invalidateKey.zone);
      }

      void this.redis.publishRealtimeEvent({
        type: "rescue:decision",
        payload: { incidentId: incident.id, action: "RESCUE_APPROVED", planId: plan.id },
      });

      return {
        incidentId: incident.id,
        planId: plan.id,
        status: "APPROVED",
        version: newVersion,
        auditSeq: newSeq,
        fullRescue: plan.full_rescue,
        palletsPlaced: plan.pallets_placed,
        palletsStranded: plan.pallets_stranded,
      };
    } catch (err) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback cleanup failure.
        }
      }
      throw err;
    } finally {
      client.release();
    }
    });
  }

  /**
   * Completes cargo pickup (`APPROVED` -> `COMPLETED`), transitioning active
   * `RESCUE_APPROVED` shipments to `RESCUED` atomically (`DATABASE.md §6.5`).
   */
  async completePickup(incidentId: string, rawBody: unknown) {
    const validIncidentId = assertPositiveBigIntId(incidentId, "incidentId");
    const parsed = pickupSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: "INVALID_PICKUP_PAYLOAD",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      });
    }
    const input = parsed.data;
    const now = this.clock.now();

    return this.semaphore.withPermit(async () => {
    const client = await this.db.pool.connect();
    let inTx = false;
    try {
      await client.query("BEGIN");
      inTx = true;

      const incRes = await client.query<{
        id: string;
        status: string;
        version: number;
      }>(
        `SELECT id::text AS id, status, version
         FROM incident
         WHERE id = $1::bigint
         FOR UPDATE`,
        [validIncidentId],
      );
      if (incRes.rows.length === 0) {
        throw new NotFoundException({
          code: "INCIDENT_NOT_FOUND",
          message: `Incident ${incidentId} not found`,
        });
      }
      const incident = incRes.rows[0]!;

      if (incident.status === "COMPLETED") {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "RESCUE_CONFLICT",
          requestId: input.requestId,
          details: { expectedVersion: input.expectedVersion, actualStatus: incident.status },
        });
        throw new ConflictException({
          code: "ALREADY_PICKED_UP",
          message: `Incident ${incident.id} is already COMPLETED`,
        });
      }

      if (incident.status !== "APPROVED" || incident.version !== input.expectedVersion) {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "RESCUE_CONFLICT",
          requestId: input.requestId,
          details: {
            expectedVersion: input.expectedVersion,
            actualVersion: incident.version,
            actualStatus: incident.status,
          },
        });
        throw new ConflictException({
          code: "VERSION_CONFLICT",
          message: `Incident ${incident.id} cannot complete pickup at version ${incident.version} (${incident.status})`,
        });
      }

      await client.query(
        `UPDATE shipment s
         SET status = 'RESCUED', version = s.version + 1
         FROM allocation a
         JOIN rescue_plan rp ON rp.id = a.created_by_plan_id
         WHERE rp.incident_id = $1::bigint
           AND rp.status = 'APPROVED'
           AND a.shipment_id = s.id
           AND a.status = 'ACTIVE'
           AND s.status = 'RESCUE_APPROVED'`,
        [incident.id],
      );

      const updatedIncRes = await client.query<{ version: number; audit_seq: number }>(
        `UPDATE incident
         SET status = 'COMPLETED', resolved_at = $1, version = version + 1, audit_seq = audit_seq + 1
         WHERE id = $2::bigint
         RETURNING version, audit_seq`,
        [now, incident.id],
      );
      const { version: newVersion, audit_seq: newSeq } = updatedIncRes.rows[0]!;

      await client.query(
        `INSERT INTO audit_event (
           occurred_at, incident_id, seq, actor, action, outcome, request_id, details
         )
         VALUES ($1, $2::bigint, $3, $4, 'PICKUP_COMPLETED', 'APPROVED', $5, '{}'::jsonb)`,
        [now, incident.id, newSeq, input.actor, input.requestId ?? null],
      );

      await client.query("COMMIT");
      inTx = false;

      void this.redis.publishRealtimeEvent({
        type: "rescue:decision",
        payload: { incidentId: incident.id, action: "PICKUP_COMPLETED" },
      });

      return {
        incidentId: incident.id,
        status: "COMPLETED",
        version: newVersion,
        auditSeq: newSeq,
      };
    } catch (err) {
      if (inTx) {
        await client.query("ROLLBACK").catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
    });
  }

  /**
   * Atomically replaces an `APPROVED` rescue plan before pickup (`DATABASE.md §6.5`),
   * applying net `reserved` deltas in ascending compartment ID order so shared
   * compartments never transiently violate `CHECK (reserved BETWEEN 0 AND capacity)`.
   */
  async overridePlan(incidentId: string, rawBody: unknown) {
    const validIncidentId = assertPositiveBigIntId(incidentId, "incidentId");
    const parsed = approveSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: "INVALID_OVERRIDE_PAYLOAD",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      });
    }
    const input = { ...parsed.data, planId: assertPositiveBigIntId(parsed.data.planId, "planId") };
    const now = this.clock.now();

    return this.semaphore.withPermit(async () => {
    const client = await this.db.pool.connect();
    let inTx = false;
    let invalidateKey: { laneCode: string; zone: string } | null = null;

    try {
      await client.query("BEGIN");
      inTx = true;

      // 1. Lock incident row FIRST.
      const incRes = await client.query<{
        id: string;
        trip_compartment_id: string;
        kind: "COOLING_FAILURE" | "DELAY";
        status: string;
        version: number;
        spoilage_deadline: Date;
      }>(
        `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id,
                kind, status, version, spoilage_deadline
         FROM incident
         WHERE id = $1::bigint
         FOR UPDATE`,
        [validIncidentId],
      );
      if (incRes.rows.length === 0) {
        throw new NotFoundException({
          code: "INCIDENT_NOT_FOUND",
          message: `Incident ${incidentId} not found`,
        });
      }
      const incident = incRes.rows[0]!;

      if (incident.status === "COMPLETED") {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "OVERRIDE_BLOCKED",
          requestId: input.requestId,
          details: { planId: input.planId, reason: "ALREADY_PICKED_UP" },
        });
        throw new ConflictException({
          code: "ALREADY_PICKED_UP",
          message: `Incident ${incident.id} is already COMPLETED; override blocked`,
        });
      }

      if (incident.status !== "APPROVED" || incident.version !== input.expectedVersion) {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "RESCUE_CONFLICT",
          requestId: input.requestId,
          details: {
            planId: input.planId,
            expectedVersion: input.expectedVersion,
            actualVersion: incident.version,
            actualStatus: incident.status,
          },
        });
        throw new ConflictException({
          code: "VERSION_CONFLICT",
          message: `Incident ${incident.id} is at version ${incident.version} (${incident.status})`,
          actualVersion: incident.version,
          actualStatus: incident.status,
        });
      }

      const oldPlanRes = await client.query<{ id: string }>(
        `SELECT id::text AS id
         FROM rescue_plan
         WHERE incident_id = $1::bigint AND status = 'APPROVED'
         LIMIT 1`,
        [incident.id],
      );
      if (oldPlanRes.rows.length === 0) {
        throw new ConflictException({
          code: "VERSION_CONFLICT",
          message: `No approved plan found for incident ${incident.id}`,
        });
      }
      const oldPlanId = oldPlanRes.rows[0]!.id;

      const newPlanRes = await client.query<{
        id: string;
        status: string;
        full_rescue: boolean;
        pallets_total: number;
        pallets_placed: number;
        pallets_stranded: number;
        done_by: Date;
        strategy: string;
      }>(
        `SELECT id::text AS id, status, full_rescue, pallets_total, pallets_placed,
                pallets_stranded, done_by, strategy
         FROM rescue_plan
         WHERE id = $1::bigint AND incident_id = $2::bigint AND id <> $3::bigint`,
        [input.planId, incident.id, oldPlanId],
      );
      if (newPlanRes.rows.length === 0) {
        throw new NotFoundException({
          code: "PLAN_NOT_FOUND",
          message: `Replacement plan ${input.planId} not found for incident ${incident.id}`,
        });
      }
      const newPlan = newPlanRes.rows[0]!;

      if (!newPlan.full_rescue && input.confirmPartial !== true) {
        throw new BadRequestException({
          code: "PARTIAL_CONFIRMATION_REQUIRED",
          message: "Overriding with a partial rescue plan requires confirmPartial: true",
          palletsStranded: newPlan.pallets_stranded,
        });
      }

      const oldAllocsRes = await client.query<{
        id: string;
        trip_compartment_id: string;
        pallets: number;
      }>(
        `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id, pallets
         FROM allocation
         WHERE created_by_plan_id = $1::bigint AND status = 'ACTIVE'`,
        [oldPlanId],
      );
      const oldAllocs = oldAllocsRes.rows;

      const newMovesRes = await client.query<MoveRow>(
        `SELECT
           m.from_allocation_id::text AS from_allocation_id,
           m.to_trip_compartment_id::text AS to_trip_compartment_id,
           m.pallets,
           a.shipment_id::text AS shipment_id,
           s.deliver_by,
           a.status AS from_status,
           a.pallets AS from_pallets,
           a.trip_compartment_id::text AS from_comp_id
         FROM rescue_plan_move m
         JOIN allocation a ON a.id = m.from_allocation_id
         JOIN shipment s ON s.id = a.shipment_id
         WHERE m.plan_id = $1::bigint
         ORDER BY m.from_allocation_id ASC, m.to_trip_compartment_id ASC`,
        [newPlan.id],
      );
      const newMoves = newMovesRes.rows;

      const compIdSet = new Set<string>([incident.trip_compartment_id]);
      for (const a of oldAllocs) compIdSet.add(a.trip_compartment_id);
      for (const m of newMoves) {
        compIdSet.add(m.from_comp_id);
        compIdSet.add(m.to_trip_compartment_id);
      }
      const sortedCompIds = [...compIdSet].sort((a, b) =>
        BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
      );

      // 2. Lock all affected compartments in ascending ID order.
      const compsRes = await client.query<LockedCompartmentRow>(
        `SELECT
           tc.id::text AS id,
           tc.capacity,
           tc.reserved,
           tc.health,
           tc.zone,
           tc.lane_id,
           t.eta,
           oh.code AS origin_code,
           dh.code AS dest_code
         FROM trip_compartment tc
         JOIN trip t ON t.id = tc.trip_id
         JOIN lane l ON l.id = tc.lane_id
         JOIN hub oh ON oh.id = l.origin_hub_id
         JOIN hub dh ON dh.id = l.destination_hub_id
         WHERE tc.id = ANY($1::bigint[])
         ORDER BY tc.id ASC
         FOR UPDATE OF tc`,
        [sortedCompIds],
      );
      const compById = new Map(compsRes.rows.map((c) => [c.id, c]));

      const releasedByComp = new Map<string, number>();
      for (const a of oldAllocs) {
        releasedByComp.set(
          a.trip_compartment_id,
          (releasedByComp.get(a.trip_compartment_id) ?? 0) + Number(a.pallets),
        );
      }

      const movesByFromAlloc = new Map<string, MoveRow[]>();
      for (const m of newMoves) {
        const list = movesByFromAlloc.get(m.from_allocation_id) ?? [];
        list.push(m);
        movesByFromAlloc.set(m.from_allocation_id, list);
      }

      const addedByComp = new Map<string, number>();
      let staleReason: string | null = null;
      if (new Date(newPlan.done_by).getTime() > new Date(incident.spoilage_deadline).getTime()) {
        staleReason = "Replacement plan done_by exceeds incident spoilage_deadline";
      }

      if (!staleReason) {
        for (const m of newMoves) {
          const target = compById.get(m.to_trip_compartment_id);
          if (!target) {
            staleReason = `Target compartment ${m.to_trip_compartment_id} missing`;
            break;
          }
          if (target.health !== "HEALTHY") {
            staleReason = `Target compartment ${target.id} is no longer HEALTHY`;
            break;
          }
          if (new Date(target.eta).getTime() > new Date(m.deliver_by).getTime()) {
            staleReason = `Target compartment ${target.id} ETA exceeds shipment ${m.shipment_id} deliver_by`;
            break;
          }
          addedByComp.set(target.id, (addedByComp.get(target.id) ?? 0) + Number(m.pallets));
        }
      }

      for (const [, allocMoves] of movesByFromAlloc) {
        const first = allocMoves[0]!;
        const movedSum = allocMoves.reduce((s, m) => s + Number(m.pallets), 0);
        const residual = Number(first.from_pallets) - movedSum;
        if (residual > 0) {
          addedByComp.set(
            first.from_comp_id,
            (addedByComp.get(first.from_comp_id) ?? 0) + residual,
          );
        }
      }

      if (!staleReason) {
        for (const [compId, added] of addedByComp) {
          const comp = compById.get(compId)!;
          const virtualReserved = Number(comp.reserved) - (releasedByComp.get(compId) ?? 0);
          const free = Number(comp.capacity) - virtualReserved;
          if (free < added) {
            staleReason = `Compartment ${compId} has only ${free} free slots after release, needs ${added}`;
            break;
          }
        }
      }

      if (staleReason) {
        await client.query("ROLLBACK");
        inTx = false;
        await this.writeConflictAudit(client, {
          incidentId: incident.id,
          actor: input.actor,
          action: "RESCUE_STALE",
          requestId: input.requestId,
          details: { planId: newPlan.id, reason: staleReason },
          stalePlanId: newPlan.id,
          replanPayload: {
            incidentId: incident.id,
            tripCompartmentId: incident.trip_compartment_id,
            kind: incident.kind,
            spoilageDeadline: new Date(incident.spoilage_deadline).toISOString(),
          },
        });
        throw new ConflictException({
          code: "PLAN_STALE",
          message: staleReason,
        });
      }

      // 3. Release old plan's active allocations.
      await client.query(
        `UPDATE allocation SET status = 'RELEASED', closed_at = $1
         WHERE created_by_plan_id = $2::bigint AND status = 'ACTIVE'`,
        [now, oldPlanId],
      );

      // Apply net reserved deltas in ascending compartment ID order.
      for (const compId of sortedCompIds) {
        const delta = (addedByComp.get(compId) ?? 0) - (releasedByComp.get(compId) ?? 0);
        if (delta !== 0) {
          await client.query(
            `UPDATE trip_compartment
             SET reserved = reserved + $1, version = version + 1
             WHERE id = $2::bigint`,
            [delta, compId],
          );
        }
      }

      // Insert new plan allocations (+ residual on source if partial) and update shipment statuses.
      const shipmentMovedTotals = new Map<string, { moved: number; fromTotal: number }>();
      for (const [fromAllocId, allocMoves] of movesByFromAlloc) {
        const first = allocMoves[0]!;
        const srcComp = compById.get(first.from_comp_id)!;
        const movedSum = allocMoves.reduce((s, m) => s + Number(m.pallets), 0);
        const residual = Number(first.from_pallets) - movedSum;

        if (residual > 0) {
          await client.query(
            `INSERT INTO allocation (
               shipment_id, trip_compartment_id, zone, lane_id, pallets,
               status, created_by_plan_id, moved_from_id, created_at
             )
             VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6::bigint, $7::bigint, $8)`,
            [
              first.shipment_id,
              srcComp.id,
              srcComp.zone,
              srcComp.lane_id,
              residual,
              newPlan.id,
              fromAllocId,
              now,
            ],
          );
        }

        for (const m of allocMoves) {
          const targetComp = compById.get(m.to_trip_compartment_id)!;
          await client.query(
            `INSERT INTO allocation (
               shipment_id, trip_compartment_id, zone, lane_id, pallets,
               status, created_by_plan_id, moved_from_id, created_at
             )
             VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6::bigint, $7::bigint, $8)`,
            [
              m.shipment_id,
              targetComp.id,
              targetComp.zone,
              targetComp.lane_id,
              m.pallets,
              newPlan.id,
              fromAllocId,
              now,
            ],
          );
        }

        const prev = shipmentMovedTotals.get(first.shipment_id) ?? { moved: 0, fromTotal: 0 };
        shipmentMovedTotals.set(first.shipment_id, {
          moved: prev.moved + movedSum,
          fromTotal: prev.fromTotal + Number(first.from_pallets),
        });
      }

      for (const [shipmentId, totals] of shipmentMovedTotals) {
        const nextStatus = totals.moved < totals.fromTotal ? "STRANDED" : "RESCUE_APPROVED";
        await client.query(
          `UPDATE shipment SET status = $1, version = version + 1 WHERE id = $2::bigint`,
          [nextStatus, shipmentId],
        );
      }

      // Supersede old approved plan FIRST to satisfy uq_plan_approved partial unique index.
      await client.query(
        `UPDATE rescue_plan SET status = 'SUPERSEDED' WHERE id = $1::bigint`,
        [oldPlanId],
      );
      await client.query(
        `UPDATE rescue_plan SET status = 'APPROVED' WHERE id = $1::bigint`,
        [newPlan.id],
      );

      const updatedIncRes = await client.query<{ version: number; audit_seq: number }>(
        `UPDATE incident
         SET version = version + 1, audit_seq = audit_seq + 1
         WHERE id = $1::bigint
         RETURNING version, audit_seq`,
        [incident.id],
      );
      const { version: newVersion, audit_seq: newSeq } = updatedIncRes.rows[0]!;

      await client.query(
        `INSERT INTO audit_event (
           occurred_at, incident_id, seq, actor, action, outcome, request_id, details
         )
         VALUES ($1, $2::bigint, $3, $4, 'RESCUE_OVERRIDDEN', 'APPROVED', $5, $6::jsonb)`,
        [
          now,
          incident.id,
          newSeq,
          input.actor,
          input.requestId ?? null,
          JSON.stringify({
            oldPlanId,
            newPlanId: newPlan.id,
            strategy: newPlan.strategy,
          }),
        ],
      );

      const srcInfo = compById.get(incident.trip_compartment_id);
      if (srcInfo) {
        invalidateKey = {
          laneCode: `${srcInfo.origin_code}-${srcInfo.dest_code}`,
          zone: srcInfo.zone,
        };
      }

      await client.query("COMMIT");
      inTx = false;

      if (invalidateKey) {
        await this.redis.invalidateAvailability(invalidateKey.laneCode, invalidateKey.zone);
      }

      void this.redis.publishRealtimeEvent({
        type: "rescue:decision",
        payload: { incidentId: incident.id, action: "RESCUE_OVERRIDDEN", planId: newPlan.id },
      });

      return {
        incidentId: incident.id,
        oldPlanId,
        planId: newPlan.id,
        status: "APPROVED",
        version: newVersion,
        auditSeq: newSeq,
      };
    } catch (err) {
      if (inTx) {
        await client.query("ROLLBACK").catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }
    });
  }
}
