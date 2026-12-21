import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import * as z from "zod";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { isPrismaUniqueViolation } from "../common/prisma-errors";
import { RedisService } from "../common/redis.service";
import { assertPositiveBigIntId } from "../common/validation";

const alertBodySchema = z.object({
  eventId: z.string().trim().min(1),
  truckId: z.string().trim().min(1),
  zone: z.enum(["CHILLED", "FROZEN"]).optional(),
  type: z.enum(["COOLING_FAILURE", "DELAY"]),
  delayMinutes: z.number().int().positive().optional(),
  holdMinutes: z.number().int().positive().optional(),
  occurredAt: z.string().trim().min(1),
});

export interface AlertIngestResponse {
  accepted: true;
  eventId: string;
  duplicate: boolean;
}

/**
 * Ingests IoT sensor alerts strictly into PostgreSQL (`alert` + `outbox`) in a
 * single Prisma transaction before replying `202`. Never touches Redis/BullMQ directly.
 */
@Injectable()
export class AlertsService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  async ingestAlert(rawBody: unknown): Promise<AlertIngestResponse> {
    const parsed = alertBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: "INVALID_ALERT_PAYLOAD",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      });
    }

    const data = parsed.data;
    if (data.type === "COOLING_FAILURE") {
      if (!data.zone) {
        throw new BadRequestException({ code: "MISSING_ZONE", message: "zone is required for COOLING_FAILURE alerts" });
      }
      if (!data.holdMinutes) {
        throw new BadRequestException({ code: "MISSING_HOLD_MINUTES", message: "holdMinutes is required for COOLING_FAILURE alerts" });
      }
    } else if (!data.delayMinutes) {
      throw new BadRequestException({ code: "MISSING_DELAY_MINUTES", message: "delayMinutes is required for DELAY alerts" });
    }

    const occurredAt = new Date(data.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new BadRequestException({ code: "INVALID_OCCURRED_AT", message: "occurredAt must be a valid ISO timestamp" });
    }

    const numericId = /^\d+$/.test(data.truckId) ? Number(data.truckId) : null;
    const truck = await this.db.prisma.truck.findFirst({
      where: {
        OR: [
          { code: data.truckId },
          ...(numericId !== null && Number.isSafeInteger(numericId) && numericId <= 2_147_483_647
            ? [{ id: numericId }]
            : []),
        ],
      },
      select: { id: true, code: true },
    });
    if (!truck) {
      throw new NotFoundException({ code: "TRUCK_NOT_FOUND", message: `Unknown truck: ${data.truckId}` });
    }

    const comp = await this.db.prisma.trip_compartment.findFirst({
      where: {
        ...(data.zone ? { zone: data.zone } : {}),
        trip: {
          truck_id: truck.id,
          status: { in: ["SCHEDULED", "EN_ROUTE"] },
        },
      },
      orderBy: [{ trip: { departs_at: "desc" } }, { id: "asc" }],
      select: { id: true },
    });
    if (!comp) {
      throw new NotFoundException({
        code: "COMPARTMENT_NOT_FOUND",
        message: `No active compartment found for truck ${truck.code}${data.zone ? ` (${data.zone})` : ""}`,
      });
    }

    const now = this.clock.now();
    try {
      await this.db.prisma.$transaction(async (tx) => {
        const alert = await tx.alert.create({
          data: {
            event_id: data.eventId,
            trip_compartment_id: comp.id,
            type: data.type,
            delay_minutes: data.delayMinutes ?? null,
            hold_minutes: data.holdMinutes ?? null,
            occurred_at: occurredAt,
            received_at: now,
            payload: data as object,
          },
          select: { id: true },
        });

        await tx.outbox.create({
          data: {
            topic: "alert-processing",
            status: "PENDING",
            created_at: now,
            payload: {
              alertId: alert.id.toString(),
              eventId: data.eventId,
              tripCompartmentId: comp.id.toString(),
              truckCode: truck.code,
              zone: data.zone ?? null,
              type: data.type,
              delayMinutes: data.delayMinutes ?? null,
              holdMinutes: data.holdMinutes ?? null,
              occurredAt: occurredAt.toISOString(),
            },
          },
        });
      });
    } catch (err) {
      if (isPrismaUniqueViolation(err)) {
        return { accepted: true, eventId: data.eventId, duplicate: true };
      }
      throw err;
    }

    void this.redis.publishRealtimeEvent({
      type: "alert:ingested",
      payload: { eventId: data.eventId, truckId: truck.code, zone: data.zone ?? null },
    });
    return { accepted: true, eventId: data.eventId, duplicate: false };
  }

  async getIncident(id: string) {
    const validId = BigInt(assertPositiveBigIntId(id, "incidentId"));
    const incident = await this.db.prisma.incident.findUnique({
      where: { id: validId },
      include: {
        compartment: {
          include: { trip: { include: { truck: { select: { code: true } } } } },
        },
        rescue_plans: {
          orderBy: [{ generation: "desc" }, { rank: "asc" }],
          include: {
            moves: {
              orderBy: { id: "asc" },
              include: {
                to_compartment: {
                  include: { trip: { include: { truck: { select: { code: true } } } } },
                },
              },
            },
          },
        },
        audit_events: {
          orderBy: { seq: "asc" },
        },
      },
    });
    if (!incident) {
      throw new NotFoundException({ code: "INCIDENT_NOT_FOUND", message: `Incident ${id} not found` });
    }

    return {
      id: incident.id.toString(),
      tripCompartmentId: incident.trip_compartment_id.toString(),
      kind: incident.kind,
      status: incident.status,
      version: incident.version,
      auditSeq: incident.audit_seq,
      spoilageDeadline: incident.spoilage_deadline,
      openedAt: incident.opened_at,
      resolvedAt: incident.resolved_at,
      zone: incident.compartment.zone,
      compartmentHealth: incident.compartment.health,
      truckCode: incident.compartment.trip.truck.code,
      plans: incident.rescue_plans.map((p) => ({
        id: p.id.toString(),
        generation: p.generation,
        rank: p.rank,
        strategy: p.strategy,
        advisor: p.advisor,
        advisorModel: p.advisor_model,
        palletsTotal: p.pallets_total,
        palletsPlaced: p.pallets_placed,
        palletsStranded: p.pallets_stranded,
        fullRescue: p.full_rescue,
        doneBy: p.done_by,
        spareSlots: p.spare_slots,
        score: p.score !== null ? Number(p.score) : null,
        explanation: p.explanation,
        status: p.status,
        createdAt: p.created_at,
        moves: p.moves.map((m) => ({
          planId: m.plan_id.toString(),
          fromAllocationId: m.from_allocation_id.toString(),
          toCompartmentId: m.to_trip_compartment_id.toString(),
          toTruckCode: m.to_compartment.trip.truck.code,
          pallets: m.pallets,
        })),
      })),
      auditEvents: incident.audit_events.map((a) => ({
        id: a.id.toString(),
        seq: a.seq,
        actor: a.actor,
        action: a.action,
        outcome: a.outcome,
        requestId: a.request_id,
        details: a.details,
        occurredAt: a.occurred_at,
      })),
    };
  }
}
