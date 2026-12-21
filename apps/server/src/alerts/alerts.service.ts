import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import * as z from "zod";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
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
 * single transaction before replying `202`. Never touches Redis/BullMQ directly.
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
        throw new BadRequestException({
          code: "MISSING_ZONE",
          message: "zone is required for COOLING_FAILURE alerts",
        });
      }
      if (!data.holdMinutes) {
        throw new BadRequestException({
          code: "MISSING_HOLD_MINUTES",
          message: "holdMinutes is required for COOLING_FAILURE alerts",
        });
      }
    } else if (!data.delayMinutes) {
      throw new BadRequestException({
        code: "MISSING_DELAY_MINUTES",
        message: "delayMinutes is required for DELAY alerts",
      });
    }

    const occurredAt = new Date(data.occurredAt);
    if (Number.isNaN(occurredAt.getTime())) {
      throw new BadRequestException({
        code: "INVALID_OCCURRED_AT",
        message: "occurredAt must be a valid ISO timestamp",
      });
    }

    const client = await this.db.pool.connect();
    let inTx = false;
    try {
      await client.query("BEGIN");
      inTx = true;

      const truckRes = await client.query<{ id: number; code: string }>(
        `SELECT id, code FROM truck WHERE code = $1 OR id::text = $1 LIMIT 1`,
        [data.truckId],
      );
      if (truckRes.rows.length === 0) {
        throw new NotFoundException({
          code: "TRUCK_NOT_FOUND",
          message: `Unknown truck: ${data.truckId}`,
        });
      }
      const truck = truckRes.rows[0]!;

      const compRes = await client.query<{ id: string }>(
        `SELECT tc.id::text AS id
         FROM trip_compartment tc
         JOIN trip t ON t.id = tc.trip_id
         WHERE t.truck_id = $1
           AND t.status IN ('SCHEDULED', 'EN_ROUTE')
           ${data.zone ? "AND tc.zone = $2" : ""}
         ORDER BY t.departs_at DESC, tc.id ASC
         LIMIT 1`,
        data.zone ? [truck.id, data.zone] : [truck.id],
      );
      if (compRes.rows.length === 0) {
        throw new NotFoundException({
          code: "COMPARTMENT_NOT_FOUND",
          message: `No active compartment found for truck ${truck.code}${data.zone ? ` (${data.zone})` : ""}`,
        });
      }
      const tripCompartmentId = compRes.rows[0]!.id;
      const now = this.clock.now();

      // Atomic alert + outbox write (`DATABASE.md §6.2`).
      const insertAlertRes = await client.query<{ id: string }>(
        `INSERT INTO alert (
           event_id, trip_compartment_id, type, delay_minutes, hold_minutes,
           occurred_at, received_at, payload
         )
         VALUES ($1, $2::bigint, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING id::text AS id`,
        [
          data.eventId,
          tripCompartmentId,
          data.type,
          data.delayMinutes ?? null,
          data.holdMinutes ?? null,
          occurredAt,
          now,
          JSON.stringify(data),
        ],
      );

      if (insertAlertRes.rows.length === 0) {
        await client.query("COMMIT");
        inTx = false;
        return { accepted: true, eventId: data.eventId, duplicate: true };
      }

      const alertId = insertAlertRes.rows[0]!.id;
      await client.query(
        `INSERT INTO outbox (topic, payload, created_at)
         VALUES ('alert-processing', $1::jsonb, $2)`,
        [
          JSON.stringify({
            alertId,
            eventId: data.eventId,
            tripCompartmentId,
            truckCode: truck.code,
            zone: data.zone ?? null,
            type: data.type,
            delayMinutes: data.delayMinutes ?? null,
            holdMinutes: data.holdMinutes ?? null,
            occurredAt: occurredAt.toISOString(),
          }),
          now,
        ],
      );

      await client.query("COMMIT");
      inTx = false;
      void this.redis.publishRealtimeEvent({
        type: "alert:ingested",
        payload: { eventId: data.eventId, truckId: truck.code, zone: data.zone ?? null },
      });
      return { accepted: true, eventId: data.eventId, duplicate: false };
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
  }

  async getIncident(id: string) {
    const validId = assertPositiveBigIntId(id, "incidentId");
    const res = await this.db.pool.query(
      `SELECT
         i.id::text AS id,
         i.trip_compartment_id::text AS "tripCompartmentId",
         i.kind,
         i.status,
         i.version,
         i.audit_seq AS "auditSeq",
         i.spoilage_deadline AS "spoilageDeadline",
         i.opened_at AS "openedAt",
         i.resolved_at AS "resolvedAt",
         tc.zone,
         tc.health AS "compartmentHealth",
         tr.code AS "truckCode"
       FROM incident i
       JOIN trip_compartment tc ON tc.id = i.trip_compartment_id
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       WHERE i.id = $1::bigint`,
      [validId],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException({
        code: "INCIDENT_NOT_FOUND",
        message: `Incident ${id} not found`,
      });
    }

    const plansRes = await this.db.pool.query(
      `SELECT
         rp.id::text AS id,
         rp.generation,
         rp.rank,
         rp.strategy,
         rp.advisor,
         rp.advisor_model AS "advisorModel",
         rp.pallets_total AS "palletsTotal",
         rp.pallets_placed AS "palletsPlaced",
         rp.pallets_stranded AS "palletsStranded",
         rp.full_rescue AS "fullRescue",
         rp.done_by AS "doneBy",
         rp.spare_slots AS "spareSlots",
         rp.score,
         rp.explanation,
         rp.status,
         rp.created_at AS "createdAt"
       FROM rescue_plan rp
       WHERE rp.incident_id = $1::bigint
       ORDER BY rp.generation DESC, rp.rank ASC`,
      [validId],
    );

    const movesRes = await this.db.pool.query(
      `SELECT
         m.plan_id::text AS "planId",
         m.from_allocation_id::text AS "fromAllocationId",
         m.to_trip_compartment_id::text AS "toCompartmentId",
         tr.code AS "toTruckCode",
         m.pallets
       FROM rescue_plan_move m
       JOIN rescue_plan rp ON rp.id = m.plan_id
       JOIN trip_compartment tc ON tc.id = m.to_trip_compartment_id
       JOIN trip t ON t.id = tc.trip_id
       JOIN truck tr ON tr.id = t.truck_id
       WHERE rp.incident_id = $1::bigint
       ORDER BY m.plan_id ASC, m.id ASC`,
      [validId],
    );

    const movesByPlan = new Map<string, Array<Record<string, unknown>>>();
    for (const m of movesRes.rows as Array<Record<string, unknown> & { planId: string }>) {
      const list = movesByPlan.get(m.planId) ?? [];
      list.push(m);
      movesByPlan.set(m.planId, list);
    }

    const auditRes = await this.db.pool.query(
      `SELECT
         id::text AS id,
         seq,
         actor,
         action,
         outcome,
         request_id AS "requestId",
         details,
         occurred_at AS "occurredAt"
       FROM audit_event
       WHERE incident_id = $1::bigint
       ORDER BY seq ASC`,
      [validId],
    );

    return {
      ...res.rows[0]!,
      plans: plansRes.rows.map((p: Record<string, unknown> & { id: string }) => ({
        ...p,
        moves: movesByPlan.get(p.id) ?? [],
      })),
      auditEvents: auditRes.rows,
    };
  }
}
