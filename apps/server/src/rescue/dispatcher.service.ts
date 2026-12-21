import { env } from "@FrostSlot/env/server";
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import * as z from "zod";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { RedisService } from "../common/redis.service";
import { BoundedSemaphore } from "../common/semaphore";
import { assertPositiveBigIntId } from "../common/validation";
import {
  type IncidentRecord,
  PlanStaleRollbackError,
  revalidateAndApplyPlan,
  StaleCompartmentVersionError,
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

class VersionConflictSignal extends Error {
  constructor(readonly incident: IncidentRecord) {
    super("VERSION_CONFLICT");
  }
}

class AlreadyPickedUpSignal extends Error {
  constructor(readonly incident: IncidentRecord) {
    super("ALREADY_PICKED_UP");
  }
}

/**
 * Dispatcher decision service using Prisma compare-and-swap (`updateMany`) on
 * `incident` (`version`, `status`, `audit_seq`) and ascending versioned updates
 * on `trip_compartment` inside `ReadCommitted` transactions (`C2`, `C7`).
 */
@Injectable()
export class DispatcherService {
  private readonly semaphore = new BoundedSemaphore(env.BOOKING_CONCURRENCY_LIMIT);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  private parseApproveInput(incidentId: string, rawBody: unknown, code: string) {
    const validId = BigInt(assertPositiveBigIntId(incidentId, "incidentId"));
    const parsed = approveSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code, message: parsed.error.issues.map((i) => i.message).join("; ") });
    }
    return {
      incidentId: validId,
      input: { ...parsed.data, planId: BigInt(assertPositiveBigIntId(parsed.data.planId, "planId")) },
      now: this.clock.now(),
    };
  }

  private async rejectConflict(
    incident: IncidentRecord,
    params: { actor: string; requestId?: string; planId?: bigint; expectedVersion: number; now: Date },
  ): Promise<never> {
    await writeConflictAudit(this.db.prisma, {
      incidentId: incident.id,
      actor: params.actor,
      action: "RESCUE_CONFLICT",
      requestId: params.requestId,
      now: params.now,
      details: {
        ...(params.planId !== undefined ? { planId: params.planId.toString() } : {}),
        expectedVersion: params.expectedVersion,
        actualVersion: incident.version,
        actualStatus: incident.status,
      },
    });
    throw new ConflictException({
      code: "VERSION_CONFLICT",
      message: `Incident ${incident.id.toString()} is at version ${incident.version} (${incident.status})`,
      actualVersion: incident.version,
      actualStatus: incident.status,
    });
  }

  private async rejectStale(
    incident: IncidentRecord,
    planId: bigint,
    reason: string,
    params: { actor: string; requestId?: string; now: Date },
  ): Promise<never> {
    await writeConflictAudit(this.db.prisma, {
      incidentId: incident.id,
      actor: params.actor,
      action: "RESCUE_STALE",
      requestId: params.requestId,
      now: params.now,
      details: { planId: planId.toString(), reason },
      stalePlanId: planId,
      replanPayload: {
        incidentId: incident.id.toString(),
        tripCompartmentId: incident.trip_compartment_id.toString(),
        kind: incident.kind,
        spoilageDeadline: incident.spoilage_deadline.toISOString(),
      },
    });
    throw new ConflictException({ code: "PLAN_STALE", message: reason });
  }

  private async runWithVersionRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof StaleCompartmentVersionError && attempt < 6) {
          await new Promise<void>((r) => setTimeout(r, 3 + Math.floor(Math.random() * 12)));
          continue;
        }
        throw err;
      }
    }
    throw new ConflictException({ code: "PLAN_STALE", message: "Concurrent capacity contention" });
  }

  async approvePlan(incidentIdStr: string, rawBody: unknown) {
    const { incidentId, input, now } = this.parseApproveInput(incidentIdStr, rawBody, "INVALID_APPROVE_PAYLOAD");

    return this.semaphore.withPermit(async () => {
      let cachedIncident: IncidentRecord | null = null;
      try {
        const result = await this.runWithVersionRetry(() =>
          this.db.prisma.$transaction(async (tx) => {
            const incident = await tx.incident.findUnique({ where: { id: incidentId } });
            if (!incident) throw new NotFoundException({ code: "INCIDENT_NOT_FOUND", message: `Incident ${incidentIdStr} not found` });
            cachedIncident = incident;
            const cas = await tx.incident.updateMany({
              where: { id: incidentId, version: input.expectedVersion, status: "AWAITING_APPROVAL" },
              data: { status: "APPROVED", version: { increment: 1 }, audit_seq: { increment: 1 } },
            });
            if (cas.count !== 1) throw new VersionConflictSignal((await tx.incident.findUnique({ where: { id: incidentId } })) ?? incident);
            const updatedInc = await tx.incident.findUniqueOrThrow({ where: { id: incidentId } });
            const plan = await tx.rescue_plan.findFirst({ where: { id: input.planId, incident_id: incident.id } });
            if (!plan) throw new NotFoundException({ code: "PLAN_NOT_FOUND", message: `Plan ${input.planId.toString()} not found for incident ${incident.id.toString()}` });
            if (!plan.full_rescue && input.confirmPartial !== true) {
              throw new BadRequestException({ code: "PARTIAL_CONFIRMATION_REQUIRED", message: "Approving a partial rescue plan requires confirmPartial: true", palletsStranded: plan.pallets_stranded });
            }
            const applied = await revalidateAndApplyPlan(tx, {
              mode: "APPROVE", incident, plan, newVersion: updatedInc.version, newSeq: updatedInc.audit_seq, actor: input.actor, requestId: input.requestId, now,
            });
            return { applied, plan, incident };
          }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 15_000 }),
        );
        if (result.applied.invalidateKey) await this.redis.invalidateAvailability(result.applied.invalidateKey.laneCode, result.applied.invalidateKey.zone);
        void this.redis.publishRealtimeEvent({ type: "rescue:decision", payload: { incidentId: result.incident.id.toString(), action: "RESCUE_APPROVED", planId: result.plan.id.toString() } });
        return {
          incidentId: result.incident.id.toString(), planId: result.plan.id.toString(), status: "APPROVED",
          version: result.applied.version, auditSeq: result.applied.auditSeq,
          fullRescue: result.plan.full_rescue, palletsPlaced: result.plan.pallets_placed, palletsStranded: result.plan.pallets_stranded,
        };
      } catch (err) {
        if (err instanceof VersionConflictSignal) await this.rejectConflict(err.incident, { ...input, now });
        if (err instanceof PlanStaleRollbackError && cachedIncident) await this.rejectStale(cachedIncident, input.planId, err.reason, { ...input, now });
        throw err;
      }
    });
  }

  async completePickup(incidentIdStr: string, rawBody: unknown) {
    const incidentId = BigInt(assertPositiveBigIntId(incidentIdStr, "incidentId"));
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
      try {
        const result = await this.db.prisma.$transaction(async (tx) => {
          const incident = await tx.incident.findUnique({ where: { id: incidentId } });
          if (!incident) {
            throw new NotFoundException({ code: "INCIDENT_NOT_FOUND", message: `Incident ${incidentIdStr} not found` });
          }

          const cas = await tx.incident.updateMany({
            where: { id: incidentId, version: input.expectedVersion, status: "APPROVED" },
            data: { status: "COMPLETED", resolved_at: now, version: { increment: 1 }, audit_seq: { increment: 1 } },
          });
          if (cas.count !== 1) {
            const latest = (await tx.incident.findUnique({ where: { id: incidentId } })) ?? incident;
            if (latest.status === "COMPLETED") throw new AlreadyPickedUpSignal(latest);
            throw new VersionConflictSignal(latest);
          }

          const updatedInc = await tx.incident.findUniqueOrThrow({ where: { id: incidentId } });
          const activePlanAllocs = await tx.allocation.findMany({
            where: {
              status: "ACTIVE",
              created_by_plan: { incident_id: incidentId, status: "APPROVED" },
            },
            select: { shipment_id: true },
          });
          const shipmentIds = [...new Set(activePlanAllocs.map((a) => a.shipment_id))];
          if (shipmentIds.length > 0) {
            await tx.shipment.updateMany({
              where: { id: { in: shipmentIds }, status: "RESCUE_APPROVED" },
              data: { status: "RESCUED", version: { increment: 1 } },
            });
          }

          await tx.audit_event.create({
            data: {
              occurred_at: now,
              incident_id: incidentId,
              seq: updatedInc.audit_seq,
              actor: input.actor,
              action: "PICKUP_COMPLETED",
              outcome: "APPROVED",
              request_id: input.requestId ?? null,
              details: {},
            },
          });
          return updatedInc;
        });

        void this.redis.publishRealtimeEvent({
          type: "rescue:decision",
          payload: { incidentId: incidentId.toString(), action: "PICKUP_COMPLETED" },
        });
        return {
          incidentId: incidentId.toString(),
          status: "COMPLETED",
          version: result.version,
          auditSeq: result.audit_seq,
        };
      } catch (err) {
        if (err instanceof AlreadyPickedUpSignal) {
          await writeConflictAudit(this.db.prisma, {
            incidentId: err.incident.id,
            actor: input.actor,
            action: "RESCUE_CONFLICT",
            requestId: input.requestId,
            now,
            details: { expectedVersion: input.expectedVersion, actualStatus: err.incident.status },
          });
          throw new ConflictException({
            code: "ALREADY_PICKED_UP",
            message: `Incident ${err.incident.id.toString()} is already COMPLETED`,
          });
        }
        if (err instanceof VersionConflictSignal) {
          await this.rejectConflict(err.incident, { ...input, now });
        }
        throw err;
      }
    });
  }

  async overridePlan(incidentIdStr: string, rawBody: unknown) {
    const { incidentId, input, now } = this.parseApproveInput(incidentIdStr, rawBody, "INVALID_OVERRIDE_PAYLOAD");

    return this.semaphore.withPermit(async () => {
      let cachedIncident: IncidentRecord | null = null;
      try {
        const result = await this.runWithVersionRetry(() =>
          this.db.prisma.$transaction(async (tx) => {
            const incident = await tx.incident.findUnique({ where: { id: incidentId } });
            if (!incident) {
              throw new NotFoundException({ code: "INCIDENT_NOT_FOUND", message: `Incident ${incidentIdStr} not found` });
            }
            cachedIncident = incident;

            const cas = await tx.incident.updateMany({
              where: { id: incidentId, version: input.expectedVersion, status: "APPROVED" },
              data: { version: { increment: 1 }, audit_seq: { increment: 1 } },
            });
            if (cas.count !== 1) {
              const latest = (await tx.incident.findUnique({ where: { id: incidentId } })) ?? incident;
              if (latest.status === "COMPLETED") throw new AlreadyPickedUpSignal(latest);
              throw new VersionConflictSignal(latest);
            }

            const updatedInc = await tx.incident.findUniqueOrThrow({ where: { id: incidentId } });
            const oldPlan = await tx.rescue_plan.findFirst({
              where: { incident_id: incidentId, status: "APPROVED" },
              select: { id: true },
            });
            if (!oldPlan) {
              throw new ConflictException({
                code: "VERSION_CONFLICT",
                message: `No approved plan found for incident ${incidentId.toString()}`,
              });
            }
            const resolvedNewPlan = await tx.rescue_plan.findFirst({
              where: { id: input.planId, incident_id: incidentId, NOT: { id: oldPlan.id } },
            });
            if (!resolvedNewPlan) {
              throw new NotFoundException({
                code: "PLAN_NOT_FOUND",
                message: `Replacement plan ${input.planId.toString()} not found for incident ${incidentId.toString()}`,
              });
            }
            if (!resolvedNewPlan.full_rescue && input.confirmPartial !== true) {
              throw new BadRequestException({
                code: "PARTIAL_CONFIRMATION_REQUIRED",
                message: "Overriding with a partial rescue plan requires confirmPartial: true",
                palletsStranded: resolvedNewPlan.pallets_stranded,
              });
            }

            const oldAllocs = await tx.allocation.findMany({
              where: { created_by_plan_id: oldPlan.id, status: "ACTIVE" },
              select: { id: true, trip_compartment_id: true, pallets: true },
            });

            const applied = await revalidateAndApplyPlan(tx, {
              mode: "OVERRIDE",
              incident,
              plan: resolvedNewPlan,
              oldPlanId: oldPlan.id,
              oldAllocs,
              newVersion: updatedInc.version,
              newSeq: updatedInc.audit_seq,
              actor: input.actor,
              requestId: input.requestId,
              now,
            });
            return { applied, oldPlanId: oldPlan.id, newPlan: resolvedNewPlan };
          }, { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 15_000 }),
        );

        if (result.applied.invalidateKey) {
          await this.redis.invalidateAvailability(result.applied.invalidateKey.laneCode, result.applied.invalidateKey.zone);
        }
        void this.redis.publishRealtimeEvent({
          type: "rescue:decision",
          payload: { incidentId: incidentId.toString(), action: "RESCUE_OVERRIDDEN", planId: result.newPlan.id.toString() },
        });
        return {
          incidentId: incidentId.toString(),
          oldPlanId: result.oldPlanId.toString(),
          planId: result.newPlan.id.toString(),
          status: "APPROVED",
          version: result.applied.version,
          auditSeq: result.applied.auditSeq,
        };
      } catch (err) {
        if (err instanceof AlreadyPickedUpSignal) {
          await writeConflictAudit(this.db.prisma, {
            incidentId: err.incident.id,
            actor: input.actor,
            action: "OVERRIDE_BLOCKED",
            requestId: input.requestId,
            now,
            details: { planId: input.planId.toString(), reason: "ALREADY_PICKED_UP" },
          });
          throw new ConflictException({
            code: "ALREADY_PICKED_UP",
            message: `Incident ${err.incident.id.toString()} is already COMPLETED; override blocked`,
          });
        }
        if (err instanceof VersionConflictSignal) {
          await this.rejectConflict(err.incident, { ...input, now });
        }
        if (err instanceof PlanStaleRollbackError && cachedIncident) {
          await this.rejectStale(cachedIncident, input.planId, err.reason, { ...input, now });
        }
        throw err;
      }
    });
  }
}
