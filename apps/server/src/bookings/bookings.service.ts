import { createHash } from "node:crypto";
import { allocatePallets, type CandidateCompartment } from "@FrostSlot/domain";
import { env } from "@FrostSlot/env/server";
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
} from "@nestjs/common";
import * as z from "zod";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { BoundedSemaphore } from "./semaphore";

const bookingBodySchema = z.object({
  originHub: z.string().trim().min(1),
  destinationHub: z.string().trim().min(1),
  zone: z.enum(["CHILLED", "FROZEN"]),
  pallets: z.number(),
  deliverBy: z.string().trim().min(1),
  externalRef: z.string().trim().min(1).optional(),
});

export interface CreateBookingInput {
  idempotencyKey?: string;
  partnerHeader?: string;
  body: unknown;
}

export interface BookingResponse {
  id: string;
  code: string;
  pallets: number;
  zone: "CHILLED" | "FROZEN";
  status: string;
  allocations: Array<{
    compartmentId: string;
    truckCode: string;
    pallets: number;
  }>;
}

interface CandidateRow {
  id: string;
  truckCode: string;
  laneId: number;
  zone: "CHILLED" | "FROZEN";
  capacity: number;
  reserved: number;
  health: "HEALTHY" | "FAILED";
  tripStatus: "SCHEDULED" | "EN_ROUTE" | "COMPLETED" | "CANCELLED";
  departsAt: Date;
  eta: Date;
}

/**
 * Core booking service implementing deterministic, atomic all-or-nothing pallet
 * reservations backed exclusively by PostgreSQL `FOR UPDATE OF tc` row locks.
 */
@Injectable()
export class BookingsService {
  private readonly semaphore = new BoundedSemaphore(env.BOOKING_CONCURRENCY_LIMIT);

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
  ) {}

  /**
   * Validates headers and payload, then executes a single PostgreSQL transaction
   * inside the bounded concurrency semaphore.
   */
  async createBooking(input: CreateBookingInput): Promise<BookingResponse> {
    const idempotencyKey = input.idempotencyKey?.trim();
    if (!idempotencyKey) {
      throw new BadRequestException({
        code: "MISSING_IDEMPOTENCY_KEY",
        message: "Idempotency-Key header is required",
      });
    }

    const partnerHeader = input.partnerHeader?.trim();
    if (!partnerHeader) {
      throw new BadRequestException({
        code: "MISSING_PARTNER_ID",
        message: "X-Partner-Id header is required",
      });
    }

    const parsed = bookingBodySchema.safeParse(input.body);
    if (!parsed.success) {
      throw new BadRequestException({
        code: "INVALID_BOOKING_PAYLOAD",
        message: parsed.error.issues.map((i) => i.message).join("; "),
      });
    }

    const data = parsed.data;
    if (!data.externalRef) {
      throw new BadRequestException({
        code: "MISSING_EXTERNAL_REF",
        message: "externalRef is required",
      });
    }

    if (!Number.isInteger(data.pallets) || data.pallets <= 0) {
      throw new BadRequestException({
        code: "INVALID_PALLETS",
        message: "pallets must be a positive integer",
      });
    }

    const deliverByDate = new Date(data.deliverBy);
    if (Number.isNaN(deliverByDate.getTime())) {
      throw new BadRequestException({
        code: "INVALID_DELIVER_BY",
        message: "deliverBy must be a valid ISO timestamp",
      });
    }

    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          partnerHeader,
          originHub: data.originHub,
          destinationHub: data.destinationHub,
          zone: data.zone,
          pallets: data.pallets,
          deliverBy: deliverByDate.toISOString(),
          externalRef: data.externalRef,
        }),
      )
      .digest("hex");

    return this.semaphore.withPermit(() =>
      this.executeBookingTransaction({
        idempotencyKey,
        partnerHeader,
        requestHash,
        originHub: data.originHub,
        destinationHub: data.destinationHub,
        zone: data.zone,
        pallets: data.pallets,
        deliverBy: deliverByDate,
        externalRef: data.externalRef!,
      }),
    );
  }

  private async executeBookingTransaction(params: {
    idempotencyKey: string;
    partnerHeader: string;
    requestHash: string;
    originHub: string;
    destinationHub: string;
    zone: "CHILLED" | "FROZEN";
    pallets: number;
    deliverBy: Date;
    externalRef: string;
  }): Promise<BookingResponse> {
    const client = await this.db.pool.connect();
    let inTx = false;
    try {
      await client.query("BEGIN");
      inTx = true;

      const partnerRes = await client.query<{ id: number }>(
        `SELECT id FROM partner WHERE code = $1 OR id::text = $1 LIMIT 1`,
        [params.partnerHeader],
      );
      if (partnerRes.rows.length === 0) {
        throw new BadRequestException({
          code: "UNKNOWN_PARTNER",
          message: `Unknown partner: ${params.partnerHeader}`,
        });
      }
      const partnerId = partnerRes.rows[0]!.id;

      const laneRes = await client.query<{ id: number }>(
        `SELECT l.id
         FROM lane l
         JOIN hub oh ON oh.id = l.origin_hub_id
         JOIN hub dh ON dh.id = l.destination_hub_id
         WHERE oh.code = $1 AND dh.code = $2
         LIMIT 1`,
        [params.originHub, params.destinationHub],
      );
      if (laneRes.rows.length === 0) {
        throw new BadRequestException({
          code: "UNKNOWN_LANE",
          message: `Unknown lane: ${params.originHub} -> ${params.destinationHub}`,
        });
      }
      const laneId = laneRes.rows[0]!.id;

      const now = this.clock.now();
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      // 1. Claim idempotency key inside the booking transaction (DATABASE.md §6.1).
      await client.query(
        `INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING RETURNING partner_id`,
        [partnerId, params.idempotencyKey, params.requestHash, now, expiresAt],
      );

      // 2. Lock candidate compartments in ascending tc.id order (FOR UPDATE OF tc).
      const candidatesRes = await client.query<CandidateRow>(
        `SELECT
           tc.id::text AS id,
           tr.code AS "truckCode",
           tc.lane_id AS "laneId",
           tc.zone AS zone,
           tc.capacity AS capacity,
           tc.reserved AS reserved,
           tc.health AS health,
           t.status AS "tripStatus",
           t.departs_at AS "departsAt",
           t.eta AS eta
         FROM trip t
         JOIN truck tr ON tr.id = t.truck_id
         JOIN trip_compartment tc ON tc.trip_id = t.id
         WHERE t.lane_id = $1
           AND t.status = 'SCHEDULED'
           AND t.departs_at > $2
           AND t.eta <= $3
           AND tc.zone = $4
           AND tc.health = 'HEALTHY'
           AND tc.reserved < tc.capacity
         ORDER BY tc.id
         FOR UPDATE OF tc`,
        [laneId, now, params.deliverBy, params.zone],
      );

      const truckCodeByCompId = new Map<string, string>();
      const domainCandidates: CandidateCompartment[] = candidatesRes.rows.map((row) => {
        truckCodeByCompId.set(row.id, row.truckCode);
        return {
          id: row.id,
          truckId: row.truckCode,
          laneId: String(row.laneId),
          zone: row.zone,
          capacity: Number(row.capacity),
          reserved: Number(row.reserved),
          health: row.health,
          tripStatus: row.tripStatus,
          departsAt: new Date(row.departsAt),
          eta: new Date(row.eta),
        };
      });

      const allocationResult = allocatePallets({
        laneId: String(laneId),
        zone: params.zone,
        pallets: params.pallets,
        now,
        deliverBy: params.deliverBy,
        candidates: domainCandidates,
      });

      // 3. Reject if free slots are insufficient (ROLLBACK removes idempotency row).
      if (!allocationResult.ok) {
        await client.query("ROLLBACK");
        inTx = false;
        throw new ConflictException({
          code: "INSUFFICIENT_CAPACITY",
          message: `Requested ${allocationResult.requested} pallets, only ${allocationResult.available} available`,
          requested: allocationResult.requested,
          available: allocationResult.available,
        });
      }

      // 4. Reserve capacity, insert shipment, insert allocations, finalize idempotency key.
      const shipmentRes = await client.query<{
        id: string;
        code: string;
        pallets: number;
        zone: "CHILLED" | "FROZEN";
        status: string;
      }>(
        `INSERT INTO shipment (partner_id, external_ref, lane_id, zone, pallets, deliver_by, status, booked_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'BOOKED', $7)
         RETURNING id::text AS id, code, pallets, zone, status`,
        [partnerId, params.externalRef, laneId, params.zone, params.pallets, params.deliverBy, now],
      );
      const shipment = shipmentRes.rows[0]!;

      for (const alloc of allocationResult.allocations) {
        await client.query(
          `UPDATE trip_compartment
           SET reserved = reserved + $1, version = version + 1
           WHERE id = $2::bigint`,
          [alloc.pallets, alloc.compartmentId],
        );

        await client.query(
          `INSERT INTO allocation (shipment_id, trip_compartment_id, zone, lane_id, pallets, status, created_at)
           VALUES ($1::bigint, $2::bigint, $3, $4, $5, 'ACTIVE', $6)`,
          [shipment.id, alloc.compartmentId, params.zone, laneId, alloc.pallets, now],
        );
      }

      const responseBody: BookingResponse = {
        id: shipment.id,
        code: shipment.code,
        pallets: Number(shipment.pallets),
        zone: shipment.zone,
        status: shipment.status,
        allocations: allocationResult.allocations.map((alloc) => ({
          compartmentId: alloc.compartmentId,
          truckCode: truckCodeByCompId.get(alloc.compartmentId) ?? alloc.truckId,
          pallets: alloc.pallets,
        })),
      };

      await client.query(
        `UPDATE idempotency_key
         SET response_status = 201, response_body = $1::jsonb, shipment_id = $2::bigint
         WHERE partner_id = $3 AND key = $4`,
        [JSON.stringify(responseBody), shipment.id, partnerId, params.idempotencyKey],
      );

      await client.query("COMMIT");
      inTx = false;
      return responseBody;
    } catch (err) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback cleanup failures when forwarding the original error.
        }
      }
      if (err instanceof HttpException) {
        throw err;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
