import { createHash } from "node:crypto";
import { allocatePallets, type CandidateCompartment } from "@FrostSlot/domain";
import type { Pool } from "pg";

import type { BookingResponse } from "./bookings.service";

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

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "23505"
  );
}

/**
 * Executes a queued async booking job inside one atomic PostgreSQL transaction
 * using the exact same `ORDER BY tc.id FOR UPDATE OF tc` locking, idempotency
 * claim, `external_ref` uniqueness, and `BOOKING_CREATED` audit invariants as
 * the synchronous `POST /api/bookings` path.
 */
export async function processBookingJob(
  payload: AsyncBookingJobPayload,
  options: { pool: Pool; clock: () => Date },
): Promise<AsyncBookingJobResult> {
  const now = options.clock();
  const deliverBy = new Date(payload.deliverBy);
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1_000);
  const requestHash =
    payload.requestHash ||
    createHash("sha256")
      .update(
        JSON.stringify({
          partnerCode: payload.partnerCode,
          originHub: payload.originHub,
          destinationHub: payload.destinationHub,
          zone: payload.zone,
          pallets: payload.pallets,
          deliverBy: deliverBy.toISOString(),
          externalRef: payload.externalRef,
        }),
      )
      .digest("hex");

  const client = await options.pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;

    await client.query(
      `DELETE FROM idempotency_key
       WHERE partner_id = $1 AND key = $2 AND expires_at <= $3`,
      [payload.partnerId, payload.idempotencyKey, now],
    );

    const claimRes = await client.query<{ key: string }>(
      `INSERT INTO idempotency_key (partner_id, key, request_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (partner_id, key) DO NOTHING
       RETURNING key`,
      [payload.partnerId, payload.idempotencyKey, requestHash, now, expiresAt],
    );

    if (claimRes.rows.length === 0) {
      const existing = await client.query<{
        request_hash: string;
        response_status: number | null;
        response_body: BookingResponse | null;
      }>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_key
         WHERE partner_id = $1 AND key = $2
         FOR UPDATE`,
        [payload.partnerId, payload.idempotencyKey],
      );
      const row = existing.rows[0];
      if (!row || row.request_hash !== requestHash) {
        await client.query("ROLLBACK");
        inTx = false;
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
      }
      if (row.response_status !== null && row.response_body !== null) {
        await client.query("ROLLBACK");
        inTx = false;
        return {
          status: row.response_status,
          replay: true,
          clientId: payload.clientId,
          laneCode: payload.laneCode,
          zone: payload.zone,
          body: row.response_body as unknown as Record<string, unknown>,
        };
      }
    }

    const dupExtRes = await client.query<{ id: string }>(
      `SELECT id::text AS id
       FROM shipment
       WHERE partner_id = $1 AND external_ref = $2
       LIMIT 1`,
      [payload.partnerId, payload.externalRef],
    );
    if (dupExtRes.rows.length > 0) {
      await client.query("ROLLBACK");
      inTx = false;
      return {
        status: 409,
        replay: false,
        clientId: payload.clientId,
        laneCode: payload.laneCode,
        zone: payload.zone,
        body: {
          code: "DUPLICATE_EXTERNAL_REF",
          message: `Duplicate externalRef: ${payload.externalRef}`,
        },
      };
    }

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
      [payload.laneId, now, deliverBy, payload.zone],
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
      laneId: String(payload.laneId),
      zone: payload.zone,
      pallets: payload.pallets,
      now,
      deliverBy,
      candidates: domainCandidates,
    });

    if (!allocationResult.ok) {
      const freeRes = await client.query<{ free: string }>(
        `SELECT COALESCE(SUM(tc.capacity - tc.reserved), 0)::text AS free
         FROM trip t
         JOIN trip_compartment tc ON tc.trip_id = t.id
         WHERE t.lane_id = $1
           AND t.status = 'SCHEDULED'
           AND t.departs_at > $2
           AND tc.zone = $3
           AND tc.health = 'HEALTHY'`,
        [payload.laneId, now, payload.zone],
      );
      const totalFree = Number(freeRes.rows[0]?.free ?? "0");
      await client.query("ROLLBACK");
      inTx = false;
      return {
        status: 409,
        replay: false,
        soldOut: totalFree === 0,
        clientId: payload.clientId,
        laneCode: payload.laneCode,
        zone: payload.zone,
        body: {
          code: "INSUFFICIENT_CAPACITY",
          message: `Only ${allocationResult.available} of ${payload.pallets} ${payload.zone.toLowerCase()} pallets can arrive before deadline. Nothing was reserved.`,
          requested: payload.pallets,
          available: allocationResult.available,
        },
      };
    }

    const shipmentRes = await client.query<{
      id: string;
      code: string;
      pallets: number;
      zone: "CHILLED" | "FROZEN";
      status: string;
    }>(
      `INSERT INTO shipment (
         partner_id, external_ref, lane_id, zone, pallets, deliver_by, status, booked_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'BOOKED', $7)
       RETURNING id::text AS id, code, pallets, zone, status`,
      [
        payload.partnerId,
        payload.externalRef,
        payload.laneId,
        payload.zone,
        payload.pallets,
        deliverBy,
        now,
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
        [shipment.id, alloc.compartmentId, payload.zone, payload.laneId, alloc.pallets, now],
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
      `INSERT INTO audit_event (
         occurred_at, shipment_id, actor, action, outcome, details
       )
       VALUES ($1, $2::bigint, $3, 'BOOKING_CREATED', 'ACCEPTED', $4::jsonb)`,
      [
        now,
        shipment.id,
        payload.partnerCode,
        JSON.stringify({
          shipmentCode: shipment.code,
          pallets: Number(shipment.pallets),
          zone: shipment.zone,
          allocations: responseBody.allocations,
          async: true,
        }),
      ],
    );

    await client.query(
      `UPDATE idempotency_key
       SET response_status = 201, response_body = $1::jsonb, shipment_id = $2::bigint
       WHERE partner_id = $3 AND key = $4`,
      [JSON.stringify(responseBody), shipment.id, payload.partnerId, payload.idempotencyKey],
    );

    await client.query("COMMIT");
    inTx = false;
    return {
      status: 201,
      replay: false,
      clientId: payload.clientId,
      laneCode: payload.laneCode,
      zone: payload.zone,
      body: responseBody as unknown as Record<string, unknown>,
    };
  } catch (err) {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => {});
    }
    if (isPgUniqueViolation(err)) {
      return {
        status: 409,
        replay: false,
        clientId: payload.clientId,
        laneCode: payload.laneCode,
        zone: payload.zone,
        body: {
          code: "DUPLICATE_EXTERNAL_REF",
          message: `Duplicate externalRef: ${payload.externalRef}`,
        },
      };
    }
    throw err;
  } finally {
    client.release();
  }
}
