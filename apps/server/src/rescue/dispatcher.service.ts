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
import {
  type IncidentRecord,
  type PlanRecord,
  type ReleasedAllocationRow,
  revalidateAndApplyPlan,
  writeConflictAudit,
} from "./plan-revalidator";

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

/**
 * Dispatcher decision service providing thin atomic wrappers (`approvePlan`,
 * `overridePlan`, `completePickup`) around `revalidateAndApplyPlan` with strict
 * lock ordering: incident first, then compartments by ascending numeric ID.
 */
@Injectable()
export class DispatcherService {
  private readonly semaphore = new BoundedSemaphore(env.BOOKING_CONCURRENCY_LIMIT);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  private async lockIncident(client: PoolClient, incidentId: string): Promise<IncidentRecord> {
    const res = await client.query<IncidentRecord>(
      `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id,
              kind, status, version, spoilage_deadline
       FROM incident
       WHERE id = $1::bigint
       FOR UPDATE`,
      [incidentId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException({
        code: "INCIDENT_NOT_FOUND",
        message: `Incident ${incidentId} not found`,
      });
    }
    return res.rows[0]!;
  }

  private async rejectVersionConflict(
    client: PoolClient,
    incident: IncidentRecord,
    params: { actor: string; requestId?: string; planId?: string; expectedVersion: number; now: Date },
  ): Promise<never> {
    await writeConflictAudit(client, {
      incidentId: incident.id,
      actor: params.actor,
      action: "RESCUE_CONFLICT",
      requestId: params.requestId,
      now: params.now,
      details: {
        ...(params.planId ? { planId: params.planId } : {}),
        expectedVersion: params.expectedVersion,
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

  private async rejectStalePlan(
    client: PoolClient,
    incident: IncidentRecord,
    planId: string,
    reason: string,
    params: { actor: string; requestId?: string; now: Date },
  ): Promise<never> {
    await writeConflictAudit(client, {
      incidentId: incident.id,
      actor: params.actor,
      action: "RESCUE_STALE",
      requestId: params.requestId,
      now: params.now,
      details: { planId, reason },
      stalePlanId: planId,
      replanPayload: {
        incidentId: incident.id,
        tripCompartmentId: incident.trip_compartment_id,
        kind: incident.kind,
        spoilageDeadline: new Date(incident.spoilage_deadline).toISOString(),
      },
    });
    throw new ConflictException({ code: "PLAN_STALE", message: reason });
  }

  private async withDecisionTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.semaphore.withPermit(async () => {
      const client = await this.db.pool.connect();
      try {
        return await fn(client);
      } finally {
        client.release();
      }
    });
  }

  private parseApproveInput(incidentId: string, rawBody: unknown, code: string) {
    const validIncidentId = assertPositiveBigIntId(incidentId, "incidentId");
    const parsed = approveSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code, message: parsed.error.issues.map((i) => i.message).join("; ") });
    }
    return {
      validIncidentId,
      input: { ...parsed.data, planId: assertPositiveBigIntId(parsed.data.planId, "planId") },
      now: this.clock.now(),
    };
  }

  async approvePlan(incidentId: string, rawBody: unknown) {
    const { validIncidentId, input, now } = this.parseApproveInput(incidentId, rawBody, "INVALID_APPROVE_PAYLOAD");
    return this.withDecisionTx(async (client) => {
      let inTx = false;
      try {
        await client.query("BEGIN");
        inTx = true;

        const incident = await this.lockIncident(client, validIncidentId);
        if (incident.version !== input.expectedVersion || incident.status !== "AWAITING_APPROVAL") {
          await client.query("ROLLBACK");
          inTx = false;
          await this.rejectVersionConflict(client, incident, { ...input, now });
        }

        const planRes = await client.query<PlanRecord>(
          `SELECT id::text AS id, status, full_rescue, pallets_total, pallets_placed,
                  pallets_stranded, done_by, strategy
           FROM rescue_plan WHERE id = $1::bigint AND incident_id = $2::bigint`,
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

        const outcome = await revalidateAndApplyPlan(client, {
          mode: "APPROVE",
          incident,
          plan,
          actor: input.actor,
          requestId: input.requestId,
          now,
        });
        if (outcome.kind === "stale") {
          await client.query("ROLLBACK");
          inTx = false;
          await this.rejectStalePlan(client, incident, plan.id, outcome.reason, { ...input, now });
        }

        await client.query("COMMIT");
        inTx = false;
        if (outcome.invalidateKey) {
          await this.redis.invalidateAvailability(outcome.invalidateKey.laneCode, outcome.invalidateKey.zone);
        }
        void this.redis.publishRealtimeEvent({
          type: "rescue:decision",
          payload: { incidentId: incident.id, action: "RESCUE_APPROVED", planId: plan.id },
        });
        return {
          incidentId: incident.id,
          planId: plan.id,
          status: "APPROVED",
          version: outcome.version,
          auditSeq: outcome.auditSeq,
          fullRescue: plan.full_rescue,
          palletsPlaced: plan.pallets_placed,
          palletsStranded: plan.pallets_stranded,
        };
      } catch (err) {
        if (inTx) await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    });
  }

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

    return this.withDecisionTx(async (client) => {
      let inTx = false;
      try {
        await client.query("BEGIN");
        inTx = true;
        const incident = await this.lockIncident(client, validIncidentId);
        if (incident.status === "COMPLETED") {
          await client.query("ROLLBACK");
          inTx = false;
          await writeConflictAudit(client, {
            incidentId: incident.id,
            actor: input.actor,
            action: "RESCUE_CONFLICT",
            requestId: input.requestId,
            now,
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
          await this.rejectVersionConflict(client, incident, { ...input, now });
        }

        await client.query(
          `UPDATE shipment s SET status = 'RESCUED', version = s.version + 1
           FROM allocation a JOIN rescue_plan rp ON rp.id = a.created_by_plan_id
           WHERE rp.incident_id = $1::bigint AND rp.status = 'APPROVED'
             AND a.shipment_id = s.id AND a.status = 'ACTIVE' AND s.status = 'RESCUE_APPROVED'`,
          [incident.id],
        );
        const updatedIncRes = await client.query<{ version: number; audit_seq: number }>(
          `UPDATE incident SET status = 'COMPLETED', resolved_at = $1, version = version + 1, audit_seq = audit_seq + 1
           WHERE id = $2::bigint RETURNING version, audit_seq`,
          [now, incident.id],
        );
        const { version: newVersion, audit_seq: newSeq } = updatedIncRes.rows[0]!;
        await client.query(
          `INSERT INTO audit_event (occurred_at, incident_id, seq, actor, action, outcome, request_id, details)
           VALUES ($1, $2::bigint, $3, $4, 'PICKUP_COMPLETED', 'APPROVED', $5, '{}'::jsonb)`,
          [now, incident.id, newSeq, input.actor, input.requestId ?? null],
        );
        await client.query("COMMIT");
        inTx = false;
        void this.redis.publishRealtimeEvent({
          type: "rescue:decision",
          payload: { incidentId: incident.id, action: "PICKUP_COMPLETED" },
        });
        return { incidentId: incident.id, status: "COMPLETED", version: newVersion, auditSeq: newSeq };
      } catch (err) {
        if (inTx) await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    });
  }

  async overridePlan(incidentId: string, rawBody: unknown) {
    const { validIncidentId, input, now } = this.parseApproveInput(incidentId, rawBody, "INVALID_OVERRIDE_PAYLOAD");
    return this.withDecisionTx(async (client) => {
      let inTx = false;
      try {
        await client.query("BEGIN");
        inTx = true;
        const incident = await this.lockIncident(client, validIncidentId);
        if (incident.status === "COMPLETED") {
          await client.query("ROLLBACK");
          inTx = false;
          await writeConflictAudit(client, {
            incidentId: incident.id,
            actor: input.actor,
            action: "OVERRIDE_BLOCKED",
            requestId: input.requestId,
            now,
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
          await this.rejectVersionConflict(client, incident, { ...input, now });
        }

        const oldPlanRes = await client.query<{ id: string }>(
          `SELECT id::text AS id FROM rescue_plan WHERE incident_id = $1::bigint AND status = 'APPROVED' LIMIT 1`,
          [incident.id],
        );
        if (oldPlanRes.rows.length === 0) {
          throw new ConflictException({
            code: "VERSION_CONFLICT",
            message: `No approved plan found for incident ${incident.id}`,
          });
        }
        const oldPlanId = oldPlanRes.rows[0]!.id;
        const newPlanRes = await client.query<PlanRecord>(
          `SELECT id::text AS id, status, full_rescue, pallets_total, pallets_placed,
                  pallets_stranded, done_by, strategy
           FROM rescue_plan WHERE id = $1::bigint AND incident_id = $2::bigint AND id <> $3::bigint`,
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

        const oldAllocsRes = await client.query<ReleasedAllocationRow>(
          `SELECT id::text AS id, trip_compartment_id::text AS trip_compartment_id, pallets
           FROM allocation WHERE created_by_plan_id = $1::bigint AND status = 'ACTIVE'`,
          [oldPlanId],
        );
        const outcome = await revalidateAndApplyPlan(client, {
          mode: "OVERRIDE",
          incident,
          plan: newPlan,
          oldPlanId,
          oldAllocs: oldAllocsRes.rows,
          actor: input.actor,
          requestId: input.requestId,
          now,
        });
        if (outcome.kind === "stale") {
          await client.query("ROLLBACK");
          inTx = false;
          await this.rejectStalePlan(client, incident, newPlan.id, outcome.reason, { ...input, now });
        }

        await client.query("COMMIT");
        inTx = false;
        if (outcome.invalidateKey) {
          await this.redis.invalidateAvailability(outcome.invalidateKey.laneCode, outcome.invalidateKey.zone);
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
          version: outcome.version,
          auditSeq: outcome.auditSeq,
        };
      } catch (err) {
        if (inTx) await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    });
  }
}
