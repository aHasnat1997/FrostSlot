import { createHash } from "node:crypto";
import { allocatePallets, type CandidateCompartment } from "@FrostSlot/domain";
import { env } from "@FrostSlot/env/server";
import { BadRequestException } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import * as z from "zod";

import type { BookingResponse, CreateBookingInput } from "./bookings.service";

const bookingBodySchema = z.object({
  originHub: z.string().trim().min(1),
  destinationHub: z.string().trim().min(1),
  zone: z.enum(["CHILLED", "FROZEN"]),
  pallets: z.number(),
  deliverBy: z.string().trim().min(1),
  externalRef: z.string().trim().min(1).optional(),
});

/**
 * Computes the canonical idempotency request hash keyed by the resolved numeric
 * `partner.id` so `"1"` and `"PARTNER-A"` normalize identically (`C4`).
 */
export function computeBookingRequestHash(params: {
  partnerId: number;
  originHub: string;
  destinationHub: string;
  zone: "CHILLED" | "FROZEN";
  pallets: number;
  deliverBy: Date;
  externalRef: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        partnerId: params.partnerId,
        originHub: params.originHub,
        destinationHub: params.destinationHub,
        zone: params.zone,
        pallets: params.pallets,
        deliverBy: params.deliverBy.toISOString(),
        externalRef: params.externalRef,
      }),
    )
    .digest("hex");
}

export interface ParsedBookingRequest {
  idempotencyKey: string;
  partnerHeader: string;
  originHub: string;
  destinationHub: string;
  laneCode: string;
  zone: "CHILLED" | "FROZEN";
  pallets: number;
  deliverBy: Date;
  externalRef: string;
}

/**
 * Shared validation for synchronous (`POST /api/bookings`) and async
 * (`POST /api/bookings/async`) booking endpoints.
 */
export function parseBookingRequest(input: CreateBookingInput): ParsedBookingRequest {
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

  const deliverBy = new Date(data.deliverBy);
  if (Number.isNaN(deliverBy.getTime())) {
    throw new BadRequestException({
      code: "INVALID_DELIVER_BY",
      message: "deliverBy must be a valid ISO timestamp",
    });
  }

  return {
    idempotencyKey,
    partnerHeader,
    originHub: data.originHub,
    destinationHub: data.destinationHub,
    laneCode: `${data.originHub}-${data.destinationHub}`,
    zone: data.zone,
    pallets: data.pallets,
    deliverBy,
    externalRef: data.externalRef,
  };
}

export interface ExecuteBookingTxParams {
  partnerId: number;
  partnerCode: string;
  laneId: number;
  laneCode: string;
  idempotencyKey: string;
  requestHash: string;
  zone: "CHILLED" | "FROZEN";
  pallets: number;
  deliverBy: Date;
  externalRef: string;
  now: Date;
  async?: boolean;
}

export type BookingTxOutcome =
  | { kind: "created"; body: BookingResponse }
  | { kind: "replay"; status: number; body: BookingResponse }
  | { kind: "key_reused" }
  | { kind: "duplicate_ref"; externalRef: string }
  | { kind: "idempotency_conflict" }
  | { kind: "insufficient"; requested: number; available: number; soldOut: boolean };

export interface AsyncBookingJobPayload {
  idempotencyKey: string;
  partnerId: number;
  partnerCode: string;
  laneId: number;
  laneCode: string;
  originHub: string;
  destinationHub: string;
  zone: "CHILLED" | "FROZEN";
  pallets: number;
  deliverBy: string;
  externalRef: string;
  requestHash: string;
  clientId?: string;
  enqueuedAt: string;
}

export interface AsyncBookingJobResult {
  status: number;
  replay: boolean;
  body: Record<string, unknown>;
  clientId?: string;
  soldOut?: boolean;
  laneCode: string;
  zone: "CHILLED" | "FROZEN";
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

interface StoredIdempotencyRow {
  request_hash: string;
  response_status: number | null;
  response_body: BookingResponse | null;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "23505"
  );
}

/**
 * Single authoritative PostgreSQL booking transaction shared by both sync
 * (`POST /api/bookings`) and async (`booking-processing` BullMQ worker) paths.
 */
export async function executeBookingTx(
  client: PoolClient,
  params: ExecuteBookingTxParams,
): Promise<BookingTxOutcome> {
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    const expiresAt = new Date(params.now.getTime() + 24 * 60 * 60 * 1_000);

    await client.query(
      `DELETE FROM idempotency_key
       WHERE partner_id = $1 AND key = $2 AND expires_at <= $3`,
      [params.partnerId, params.idempotencyKey, params.now],
    );

    let claimed = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const claimRes = await client.query<{ partner_id: number }>(
        `INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (partner_id, key) DO NOTHING
         RETURNING partner_id`,
        [params.partnerId, params.idempotencyKey, params.requestHash, params.now, expiresAt],
      );

      if (claimRes.rows.length > 0) {
        claimed = true;
        break;
      }

      const existingRes = await client.query<StoredIdempotencyRow>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_key
         WHERE partner_id = $1 AND key = $2`,
        [params.partnerId, params.idempotencyKey],
      );

      if (existingRes.rows.length === 0) {
        continue;
      }

      const stored = existingRes.rows[0]!;
      if (stored.request_hash !== params.requestHash) {
        await client.query("ROLLBACK");
        inTx = false;
        return { kind: "key_reused" };
      }
      if (stored.response_status !== null && stored.response_body !== null) {
        await client.query("ROLLBACK");
        inTx = false;
        return {
          kind: "replay",
          status: stored.response_status,
          body: stored.response_body,
        };
      }
    }

    if (!claimed) {
      await client.query("ROLLBACK");
      inTx = false;
      return { kind: "idempotency_conflict" };
    }

    const dupExtRes = await client.query<{ id: string }>(
      `SELECT id::text AS id
       FROM shipment
       WHERE partner_id = $1 AND external_ref = $2
       LIMIT 1`,
      [params.partnerId, params.externalRef],
    );
    if (dupExtRes.rows.length > 0) {
      await client.query("ROLLBACK");
      inTx = false;
      return { kind: "duplicate_ref", externalRef: params.externalRef };
    }

    // Lock candidate compartments in ascending tc.id order (FOR UPDATE OF tc).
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
      [params.laneId, params.now, params.deliverBy, params.zone],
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
      laneId: String(params.laneId),
      zone: params.zone,
      pallets: params.pallets,
      now: params.now,
      deliverBy: params.deliverBy,
      candidates: domainCandidates,
    });

    if (!allocationResult.ok) {
      const totalFreeRes = await client.query<{ free: string }>(
        `SELECT COALESCE(SUM(tc.capacity - tc.reserved), 0)::text AS free
         FROM trip t
         JOIN trip_compartment tc ON tc.trip_id = t.id
         WHERE t.lane_id = $1
           AND t.status = 'SCHEDULED'
           AND t.departs_at > $2
           AND tc.zone = $3
           AND tc.health = 'HEALTHY'`,
        [params.laneId, params.now, params.zone],
      );
      const totalFree = Number(totalFreeRes.rows[0]?.free ?? "0");
      await client.query("ROLLBACK");
      inTx = false;
      return {
        kind: "insufficient",
        requested: allocationResult.requested,
        available: allocationResult.available,
        soldOut: totalFree === 0,
      };
    }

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
      [
        params.partnerId,
        params.externalRef,
        params.laneId,
        params.zone,
        params.pallets,
        params.deliverBy,
        params.now,
      ],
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
        [shipment.id, alloc.compartmentId, params.zone, params.laneId, alloc.pallets, params.now],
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

    const auditDetails: Record<string, unknown> = {
      shipmentCode: shipment.code,
      pallets: Number(shipment.pallets),
      zone: shipment.zone,
      allocations: responseBody.allocations,
    };
    if (params.async) auditDetails.async = true;

    await client.query(
      `INSERT INTO audit_event (occurred_at, shipment_id, actor, action, outcome, details)
       VALUES ($1, $2::bigint, $3, 'BOOKING_CREATED', 'ACCEPTED', $4::jsonb)`,
      [params.now, shipment.id, params.partnerCode, JSON.stringify(auditDetails)],
    );

    await client.query(
      `UPDATE idempotency_key
       SET response_status = 201, response_body = $1::jsonb, shipment_id = $2::bigint
       WHERE partner_id = $3 AND key = $4`,
      [JSON.stringify(responseBody), shipment.id, params.partnerId, params.idempotencyKey],
    );

    await client.query("COMMIT");
    inTx = false;
    return { kind: "created", body: responseBody };
  } catch (err) {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    if (isPgUniqueViolation(err)) {
      return { kind: "duplicate_ref", externalRef: params.externalRef };
    }
    throw err;
  }
}

export async function processBookingJob(
  payload: AsyncBookingJobPayload,
  options: {
    pool: Pool;
    clock: () => Date;
    setSoldOut?: (laneCode: string, zone: string, ttlSec: number) => Promise<void>;
  },
): Promise<AsyncBookingJobResult> {
  const now = options.clock();
  const deliverBy = new Date(payload.deliverBy);
  const requestHash =
    payload.requestHash ||
    computeBookingRequestHash({
      partnerId: payload.partnerId,
      originHub: payload.originHub,
      destinationHub: payload.destinationHub,
      zone: payload.zone,
      pallets: payload.pallets,
      deliverBy,
      externalRef: payload.externalRef,
    });

  const client = await options.pool.connect();
  try {
    const outcome = await executeBookingTx(client, {
      partnerId: payload.partnerId,
      partnerCode: payload.partnerCode,
      laneId: payload.laneId,
      laneCode: payload.laneCode,
      idempotencyKey: payload.idempotencyKey,
      requestHash,
      zone: payload.zone,
      pallets: payload.pallets,
      deliverBy,
      externalRef: payload.externalRef,
      now,
      async: true,
    });

    switch (outcome.kind) {
      case "created":
        return {
          status: 201,
          replay: false,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: outcome.body as unknown as Record<string, unknown>,
        };
      case "replay":
        return {
          status: outcome.status,
          replay: true,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: outcome.body as unknown as Record<string, unknown>,
        };
      case "key_reused":
        return {
          status: 422,
          replay: false,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: {
            code: "KEY_REUSED",
            message: "Idempotency-Key was already used with a different request payload",
          },
        };
      case "duplicate_ref":
        return {
          status: 409,
          replay: false,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: {
            code: "DUPLICATE_EXTERNAL_REF",
            message: `Duplicate externalRef: ${outcome.externalRef}`,
          },
        };
      case "idempotency_conflict":
        return {
          status: 409,
          replay: false,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Could not claim idempotency key after concurrent conflict",
          },
        };
      case "insufficient":
        if (outcome.soldOut && options.setSoldOut) {
          await options.setSoldOut(payload.laneCode, payload.zone, env.AVAIL_CACHE_TTL_SEC);
        }
        return {
          status: 409,
          replay: false,
          soldOut: outcome.soldOut,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: {
            code: "INSUFFICIENT_CAPACITY",
            message: `Only ${outcome.available} of ${outcome.requested} ${payload.zone.toLowerCase()} pallets can arrive before deadline. Nothing was reserved.`,
            requested: outcome.requested,
            available: outcome.available,
          },
        };
    }
  } finally {
    client.release();
  }
}
