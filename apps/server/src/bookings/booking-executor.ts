import type { PrismaClient } from "@FrostSlot/db";
import { allocatePallets, type CandidateCompartment } from "@FrostSlot/domain";
import { env } from "@FrostSlot/env/server";

import { isPgCheckViolation, isPrismaUniqueViolation } from "../common/prisma-errors";
import { computeBookingRequestHash } from "./booking-request";
import type { BookingResponse } from "./bookings.service";

export { computeBookingRequestHash, parseBookingRequest, type ParsedBookingRequest } from "./booking-request";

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
  maxAttempts?: number;
}

export type BookingTxOutcome =
  | { kind: "created"; body: BookingResponse; soldOut: boolean }
  | { kind: "replay"; status: number; body: BookingResponse }
  | { kind: "key_reused" }
  | { kind: "duplicate_ref"; externalRef: string }
  | { kind: "in_progress" }
  | { kind: "contention" }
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

class StaleCapacityError extends Error {
  constructor() {
    super("Stale compartment capacity version during optimistic reservation");
  }
}

class LeaseLostError extends Error {
  constructor() {
    super("Idempotency lease lost to another request");
  }
}

export const IDEMPOTENCY_LEASE_MS = 30_000;

async function claimIdempotencyKey(
  prisma: PrismaClient,
  params: ExecuteBookingTxParams,
): Promise<{ claimed: true; leaseExpiresAt: Date } | { claimed: false; outcome: BookingTxOutcome }> {
  const expiresAt = new Date(params.now.getTime() + 24 * 60 * 60 * 1_000);
  const leaseExpiresAt = new Date(params.now.getTime() + IDEMPOTENCY_LEASE_MS);
  const pollDeadline = Date.now() + 2_500;

  while (Date.now() <= pollDeadline) {
    try {
      await prisma.idempotency_key.create({
        data: {
          partner_id: params.partnerId,
          key: params.idempotencyKey,
          request_hash: params.requestHash,
          created_at: params.now,
          expires_at: expiresAt,
          lease_expires_at: leaseExpiresAt,
        },
      });
      return { claimed: true, leaseExpiresAt };
    } catch (err) {
      if (!isPrismaUniqueViolation(err)) throw err;
    }

    const existing = await prisma.idempotency_key.findUnique({
      where: {
        partner_id_key: { partner_id: params.partnerId, key: params.idempotencyKey },
      },
      select: {
        request_hash: true,
        response_status: true,
        response_body: true,
        expires_at: true,
        lease_expires_at: true,
      },
    });

    if (!existing) {
      continue;
    }
    if (existing.expires_at.getTime() <= params.now.getTime()) {
      await prisma.idempotency_key.deleteMany({
        where: {
          partner_id: params.partnerId,
          key: params.idempotencyKey,
          expires_at: { lte: params.now },
        },
      });
      continue;
    }
    if (existing.request_hash !== params.requestHash) {
      return { claimed: false, outcome: { kind: "key_reused" } };
    }
    if (existing.response_status !== null && existing.response_body !== null) {
      return {
        claimed: false,
        outcome: {
          kind: "replay",
          status: existing.response_status,
          body: existing.response_body as unknown as BookingResponse,
        },
      };
    }
    if (
      existing.response_status === null &&
      existing.lease_expires_at !== null &&
      existing.lease_expires_at.getTime() <= params.now.getTime()
    ) {
      const newLeaseExpiresAt = new Date(params.now.getTime() + IDEMPOTENCY_LEASE_MS);
      const reclaimed = await prisma.idempotency_key.updateMany({
        where: {
          partner_id: params.partnerId,
          key: params.idempotencyKey,
          response_status: null,
          lease_expires_at: existing.lease_expires_at,
        },
        data: {
          lease_expires_at: newLeaseExpiresAt,
          expires_at: expiresAt,
        },
      });
      if (reclaimed.count === 1) {
        return { claimed: true, leaseExpiresAt: newLeaseExpiresAt };
      }
      continue;
    }

    // Pending claim from a concurrent identical request (`TC-CON-03`); wait briefly.
    await new Promise<void>((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 15)));
  }

  return { claimed: false, outcome: { kind: "in_progress" } };
}

/**
 * Single authoritative Prisma booking transaction (P1 OCC + ascending BigInt ID
 * update order, P2 short idempotency claim tx, success-only key storage).
 */
export async function executeBookingTx(
  prisma: PrismaClient,
  params: ExecuteBookingTxParams,
): Promise<BookingTxOutcome> {
  const claim = await claimIdempotencyKey(prisma, params);
  if (!claim.claimed) return claim.outcome;

  const maxAttempts =
    params.maxAttempts !== undefined
      ? Math.max(0, params.maxAttempts)
      : Math.max(3, env.BOOKING_CONCURRENCY_LIMIT);
  let releaseClaim = true;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const outcome = await prisma.$transaction(
          async (tx): Promise<BookingTxOutcome> => {
            const dupExt = await tx.shipment.findFirst({
              where: { partner_id: params.partnerId, external_ref: params.externalRef },
              select: { id: true },
            });
            if (dupExt) {
              return { kind: "duplicate_ref", externalRef: params.externalRef };
            }

            const rows = await tx.trip_compartment.findMany({
              where: {
                lane_id: params.laneId,
                zone: params.zone,
                health: "HEALTHY",
                trip: {
                  lane_id: params.laneId,
                  status: "SCHEDULED",
                  departs_at: { gt: params.now },
                },
              },
              include: { trip: { include: { truck: { select: { code: true } } } } },
              orderBy: { id: "asc" },
            });

            const versionById = new Map<string, { version: number; capacity: number; truckCode: string }>();
            const candidates: CandidateCompartment[] = [];
            let totalFreeOnLane = 0;
            for (const row of rows) {
              const free = Math.max(0, row.capacity - row.reserved);
              totalFreeOnLane += free;
              const idStr = row.id.toString();
              versionById.set(idStr, {
                version: row.version,
                capacity: row.capacity,
                truckCode: row.trip.truck.code,
              });
              if (free > 0 && row.trip.eta.getTime() <= params.deliverBy.getTime()) {
                candidates.push({
                  id: idStr,
                  truckId: row.trip.truck.code,
                  laneId: String(row.lane_id),
                  zone: row.zone,
                  capacity: row.capacity,
                  reserved: row.reserved,
                  health: row.health,
                  tripStatus: row.trip.status,
                  departsAt: row.trip.departs_at,
                  eta: row.trip.eta,
                });
              }
            }

            const allocResult = allocatePallets({
              laneId: String(params.laneId),
              zone: params.zone,
              pallets: params.pallets,
              now: params.now,
              deliverBy: params.deliverBy,
              candidates,
            });

            if (!allocResult.ok) {
              return {
                kind: "insufficient",
                requested: allocResult.requested,
                available: allocResult.available,
                soldOut: totalFreeOnLane === 0,
              };
            }

            // Lock/update rows strictly in ascending numeric BigInt id order to prevent deadlocks.
            const sortedAllocs = [...allocResult.allocations].sort((a, b) =>
              BigInt(a.compartmentId) < BigInt(b.compartmentId)
                ? -1
                : BigInt(a.compartmentId) > BigInt(b.compartmentId)
                  ? 1
                  : 0,
            );

            const freeAfterById = new Map<string, number>();
            for (const row of rows) {
              freeAfterById.set(row.id.toString(), Math.max(0, row.capacity - row.reserved));
            }
            for (const alloc of sortedAllocs) {
              const meta = versionById.get(alloc.compartmentId)!;
              const updated = await tx.trip_compartment.updateManyAndReturn({
                where: {
                  id: BigInt(alloc.compartmentId),
                  health: "HEALTHY",
                  reserved: { lte: meta.capacity - alloc.pallets },
                },
                data: {
                  reserved: { increment: alloc.pallets },
                  version: { increment: 1 },
                },
                select: { id: true, capacity: true, reserved: true },
              });
              if (updated.length !== 1) {
                throw new StaleCapacityError();
              }
              const post = updated[0]!;
              freeAfterById.set(post.id.toString(), Math.max(0, post.capacity - post.reserved));
            }
            let totalFreeAfter = 0;
            for (const free of freeAfterById.values()) {
              totalFreeAfter += free;
            }

            const shipment = await tx.shipment.create({
              data: {
                partner_id: params.partnerId,
                external_ref: params.externalRef,
                lane_id: params.laneId,
                zone: params.zone,
                pallets: params.pallets,
                deliver_by: params.deliverBy,
                status: "BOOKED",
                booked_at: params.now,
              },
              select: { id: true, code: true, pallets: true, zone: true, status: true },
            });

            // Insert one row at a time so DB fault-injection trigger (`TC-BKG-05`) fires accurately.
            for (const alloc of allocResult.allocations) {
              await tx.allocation.create({
                data: {
                  shipment_id: shipment.id,
                  trip_compartment_id: BigInt(alloc.compartmentId),
                  zone: params.zone,
                  lane_id: params.laneId,
                  pallets: alloc.pallets,
                  status: "ACTIVE",
                  created_at: params.now,
                },
              });
            }

            const responseBody: BookingResponse = {
              id: shipment.id.toString(),
              code: shipment.code,
              pallets: shipment.pallets,
              zone: shipment.zone,
              status: shipment.status,
              allocations: allocResult.allocations.map((alloc) => ({
                compartmentId: alloc.compartmentId,
                truckCode: versionById.get(alloc.compartmentId)?.truckCode ?? alloc.truckId,
                pallets: alloc.pallets,
              })),
            };

            const details: Record<string, unknown> = {
              shipmentCode: shipment.code,
              pallets: shipment.pallets,
              zone: shipment.zone,
              allocations: responseBody.allocations,
            };
            if (params.async) details.async = true;

            await tx.audit_event.create({
              data: {
                occurred_at: params.now,
                shipment_id: shipment.id,
                actor: params.partnerCode,
                action: "BOOKING_CREATED",
                outcome: "ACCEPTED",
                details: details as object,
              },
            });

            const finalized = await tx.idempotency_key.updateMany({
              where: {
                partner_id: params.partnerId,
                key: params.idempotencyKey,
                response_status: null,
                lease_expires_at: claim.leaseExpiresAt,
              },
              data: {
                response_status: 201,
                response_body: responseBody as unknown as object,
                shipment_id: shipment.id,
                lease_expires_at: null,
              },
            });
            if (finalized.count !== 1) {
              throw new LeaseLostError();
            }

            return {
              kind: "created",
              body: responseBody,
              soldOut: totalFreeAfter <= 0,
            };
          },
          { isolationLevel: "ReadCommitted", maxWait: 10_000, timeout: 15_000 },
        );

        if (outcome.kind === "created") {
          releaseClaim = false;
        }
        return outcome;
      } catch (err) {
        if (err instanceof LeaseLostError) {
          releaseClaim = false;
          const current = await prisma.idempotency_key.findUnique({
            where: {
              partner_id_key: { partner_id: params.partnerId, key: params.idempotencyKey },
            },
            select: { response_status: true, response_body: true },
          });
          if (current && current.response_status !== null && current.response_body !== null) {
            return {
              kind: "replay",
              status: current.response_status,
              body: current.response_body as unknown as BookingResponse,
            };
          }
          return { kind: "in_progress" };
        }
        if (err instanceof StaleCapacityError) {
          if (attempt < maxAttempts) {
            if (attempt >= 2) {
              await new Promise<void>((r) => setTimeout(r, 1 + Math.floor(Math.random() * 4)));
            }
            continue;
          }
          return { kind: "contention" };
        }
        if (isPrismaUniqueViolation(err)) {
          return { kind: "duplicate_ref", externalRef: params.externalRef };
        }
        if (isPgCheckViolation(err)) {
          return { kind: "insufficient", requested: params.pallets, available: 0, soldOut: false };
        }
        throw err;
      }
    }
    return { kind: "contention" };
  } finally {
    if (releaseClaim) {
      await prisma.idempotency_key
        .deleteMany({
          where: {
            partner_id: params.partnerId,
            key: params.idempotencyKey,
            response_status: null,
            lease_expires_at: claim.leaseExpiresAt,
          },
        })
        .catch(() => {});
    }
  }
}

export async function processBookingJob(
  payload: AsyncBookingJobPayload,
  options: {
    prisma: PrismaClient;
    clock: () => Date;
    setSoldOut?: (laneCode: string, zone: string, ttlSec: number) => Promise<void>;
    maxAttempts?: number;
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

  const outcome = await executeBookingTx(options.prisma, {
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
    maxAttempts: options.maxAttempts,
  });

  switch (outcome.kind) {
    case "created":
      if (outcome.soldOut && options.setSoldOut) {
        await options.setSoldOut(payload.laneCode, payload.zone, env.AVAIL_CACHE_TTL_SEC);
      }
      return {
        status: 201,
        replay: false,
        soldOut: outcome.soldOut,
        clientId: payload.clientId,
        laneCode: payload.laneCode,
        zone: payload.zone,
        body: outcome.body as unknown as Record<string, unknown>,
      };
    case "replay":
      return { status: outcome.status, replay: true, clientId: payload.clientId, laneCode: payload.laneCode, zone: payload.zone, body: outcome.body as unknown as Record<string, unknown> };
    case "key_reused":
      return { status: 422, replay: false, clientId: payload.clientId, laneCode: payload.laneCode, zone: payload.zone, body: { code: "KEY_REUSED", message: "Idempotency-Key was already used with a different request payload" } };
    case "duplicate_ref":
      return { status: 409, replay: false, clientId: payload.clientId, laneCode: payload.laneCode, zone: payload.zone, body: { code: "DUPLICATE_EXTERNAL_REF", message: `Duplicate externalRef: ${outcome.externalRef}` } };
    case "in_progress":
      return { status: 409, replay: false, clientId: payload.clientId, laneCode: payload.laneCode, zone: payload.zone, body: { code: "IN_PROGRESS", message: "Booking with this Idempotency-Key is currently in progress" } };
    case "contention":
      return {
        status: 503,
        replay: false,
        clientId: payload.clientId,
        laneCode: payload.laneCode,
        zone: payload.zone,
        body: {
          code: "CONTENTION_RETRY",
          message: "High contention on compartment capacity; please retry",
          retryAfter: 1,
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
}
