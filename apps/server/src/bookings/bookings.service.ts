import { createHash } from "node:crypto";
import { allocatePallets, type CandidateCompartment } from "@FrostSlot/domain";
import { env } from "@FrostSlot/env/server";
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  type OnModuleDestroy,
  UnprocessableEntityException,
} from "@nestjs/common";
import { Queue } from "bullmq";
import Redis from "ioredis";
import * as z from "zod";

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { RedisService } from "../common/redis.service";
import { InFlightTracker } from "../test-support/in-flight.middleware";
import type { AsyncBookingJobPayload } from "./booking-executor";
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

export interface CreateBookingResult {
  status: number;
  replay: boolean;
  body: BookingResponse;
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
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
}

/**
 * Core booking service implementing Appendix B flow order:
 * 1. Validate request headers & body (`400`).
 * 2. Check Redis rate limit per partner (`429`, fail-open).
 * 3. Check stored idempotency result (`201` replay / `422 KEY_REUSED`) BEFORE sold-out cache.
 * 4. Check Redis sold-out cache (`avail:{lane}:{zone} === "0"` -> `409`, never grants capacity).
 * 5. Execute atomic PostgreSQL transaction with `FOR UPDATE OF tc` row locks.
 */
@Injectable()
export class BookingsService implements OnModuleDestroy {
  private readonly semaphore = new BoundedSemaphore(env.BOOKING_CONCURRENCY_LIMIT);
  private bookingQueueConn: Redis | null = null;
  private bookingQueue: Queue<AsyncBookingJobPayload> | null = null;

  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(ClockService) private readonly clock: ClockService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(InFlightTracker) private readonly metrics: InFlightTracker,
  ) {}

  private getBookingQueue(): Queue<AsyncBookingJobPayload> {
    if (!this.bookingQueue) {
      this.bookingQueueConn = new Redis(env.REDIS_URL, {
        maxRetriesPerRequest: null,
        connectTimeout: 800,
      });
      this.bookingQueueConn.on("error", () => {});
      this.bookingQueue = new Queue<AsyncBookingJobPayload>("booking-processing", {
        connection: this.bookingQueueConn,
      });
    }
    return this.bookingQueue;
  }

  async onModuleDestroy(): Promise<void> {
    await this.bookingQueue?.close().catch(() => {});
    this.bookingQueueConn?.disconnect();
  }

  /**
   * Queues a booking request onto BullMQ (`booking-processing`) for peak-surge
   * absorption. Returns `202 Accepted` immediately; workers execute atomically
   * and push the result to Socket.IO via Redis Pub/Sub.
   */
  async enqueueBookingAsync(input: CreateBookingInput & { clientId?: string }) {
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
        message: parsed.error.issues.map((issue) => issue.message).join("; "),
      });
    }
    const data = parsed.data;
    if (!Number.isInteger(data.pallets) || data.pallets <= 0) {
      throw new BadRequestException({
        code: "INVALID_PALLETS",
        message: "pallets must be a positive integer",
      });
    }
    if (!data.externalRef) {
      throw new BadRequestException({
        code: "MISSING_EXTERNAL_REF",
        message: "externalRef is required",
      });
    }
    const deliverByDate = new Date(data.deliverBy);
    if (Number.isNaN(deliverByDate.getTime())) {
      throw new BadRequestException({
        code: "INVALID_DELIVER_BY",
        message: "deliverBy must be a valid ISO timestamp",
      });
    }

    const laneCode = `${data.originHub}-${data.destinationHub}`;
    const cachedAvail = await this.redis.getAvailability(laneCode, data.zone);
    if (cachedAvail === "0") {
      throw new ConflictException({
        code: "INSUFFICIENT_CAPACITY",
        message: `Lane ${laneCode} (${data.zone}) is currently sold out`,
        requested: data.pallets,
        available: 0,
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

    const now = this.clock.now();
    const lookup = await this.semaphore.withPermit(async () => {
      const partnerRes = await this.db.pool.query<{
        id: number;
        code: string;
        rate_limit_per_sec: number;
      }>(
        `SELECT id, code, rate_limit_per_sec
         FROM partner
         WHERE code = $1 OR id::text = $1
         LIMIT 1`,
        [partnerHeader],
      );
      if (partnerRes.rows.length === 0) {
        throw new BadRequestException({
          code: "UNKNOWN_PARTNER",
          message: `Unknown partner: ${partnerHeader}`,
        });
      }
      const partner = partnerRes.rows[0]!;

      const laneRes = await this.db.pool.query<{ id: number }>(
        `SELECT l.id
         FROM lane l
         JOIN hub oh ON oh.id = l.origin_hub_id
         JOIN hub dh ON dh.id = l.destination_hub_id
         WHERE oh.code = $1 AND dh.code = $2
         LIMIT 1`,
        [data.originHub, data.destinationHub],
      );
      if (laneRes.rows.length === 0) {
        throw new BadRequestException({
          code: "UNKNOWN_LANE",
          message: `Unknown lane: ${data.originHub} -> ${data.destinationHub}`,
        });
      }
      return { partner, laneId: laneRes.rows[0]!.id };
    });

    const rateLimit = await this.redis.checkRateLimit(
      lookup.partner.code,
      lookup.partner.rate_limit_per_sec,
      Math.floor(now.getTime() / 1_000),
    );
    if (!rateLimit.allowed) {
      throw new HttpException(
        {
          code: "RATE_LIMITED",
          message: `Rate limit exceeded for partner ${lookup.partner.code}`,
          retryAfter: rateLimit.retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const jobId = `bkg-${lookup.partner.code}-${idempotencyKey}`;
    await this.getBookingQueue().add(
      "process-booking",
      {
        idempotencyKey,
        partnerId: lookup.partner.id,
        partnerCode: lookup.partner.code,
        laneId: lookup.laneId,
        laneCode,
        originHub: data.originHub,
        destinationHub: data.destinationHub,
        zone: data.zone,
        pallets: data.pallets,
        deliverBy: deliverByDate.toISOString(),
        externalRef: data.externalRef,
        requestHash,
        clientId: input.clientId?.trim() || undefined,
        enqueuedAt: now.toISOString(),
      },
      {
        jobId,
        attempts: 3,
        backoff: { type: "exponential", delay: env.WORKER_BACKOFF_MS },
        removeOnComplete: 1_000,
        removeOnFail: 500,
      },
    );

    return {
      accepted: true,
      status: "QUEUED",
      queue: "booking-processing",
      jobId,
    };
  }

  /** Invalidates the cached lane+zone availability key after capacity changes. */
  async invalidateAvailability(laneCode: string, zone: string): Promise<void> {
    await this.redis.invalidateAvailability(laneCode, zone);
  }

  /**
   * Validates headers and payload, checks rate limit, idempotency, and sold-out
   * cache, then executes a single PostgreSQL transaction inside the bounded semaphore.
   */
  async createBooking(input: CreateBookingInput): Promise<CreateBookingResult> {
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

    const laneCode = `${data.originHub}-${data.destinationHub}`;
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

    const now = this.clock.now();

    // Resolve partner & lane (throttled through the semaphore so 500-way bursts never starve pool).
    const preflight = await this.semaphore.withPermit(async () => {
      const partnerRes = await this.db.pool.query<{
        id: number;
        code: string;
        rate_limit_per_sec: number;
      }>(
        `SELECT id, code, rate_limit_per_sec
         FROM partner
         WHERE code = $1 OR id::text = $1
         LIMIT 1`,
        [partnerHeader],
      );
      if (partnerRes.rows.length === 0) {
        throw new BadRequestException({
          code: "UNKNOWN_PARTNER",
          message: `Unknown partner: ${partnerHeader}`,
        });
      }
      const partner = partnerRes.rows[0]!;

      const laneRes = await this.db.pool.query<{ id: number }>(
        `SELECT l.id
         FROM lane l
         JOIN hub oh ON oh.id = l.origin_hub_id
         JOIN hub dh ON dh.id = l.destination_hub_id
         WHERE oh.code = $1 AND dh.code = $2
         LIMIT 1`,
        [data.originHub, data.destinationHub],
      );
      if (laneRes.rows.length === 0) {
        throw new BadRequestException({
          code: "UNKNOWN_LANE",
          message: `Unknown lane: ${data.originHub} -> ${data.destinationHub}`,
        });
      }
      const laneId = laneRes.rows[0]!.id;

      // 2. Rate limit per partner (`FR-TRF-01`, fail-open when Redis is down).
      const rateLimit = await this.redis.checkRateLimit(
        partner.code,
        partner.rate_limit_per_sec,
        Math.floor(now.getTime() / 1_000),
      );
      if (!rateLimit.allowed) {
        throw new HttpException(
          {
            code: "RATE_LIMITED",
            message: `Rate limit exceeded for partner ${partner.code}`,
            retryAfter: rateLimit.retryAfterSec,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      // 3. Stored idempotent result check (`FR-TRF-03`) BEFORE sold-out cache.
      const existingRes = await this.db.pool.query<StoredIdempotencyRow>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_key
         WHERE partner_id = $1 AND key = $2 AND expires_at > $3`,
        [partner.id, idempotencyKey, now],
      );
      if (existingRes.rows.length > 0) {
        const stored = existingRes.rows[0]!;
        if (stored.request_hash !== requestHash) {
          throw new UnprocessableEntityException({
            code: "KEY_REUSED",
            message: "Idempotency-Key was already used with a different request payload",
          });
        }
        if (stored.response_status !== null && stored.response_body !== null) {
          return {
            partnerId: partner.id,
            laneId,
            replay: {
              status: stored.response_status,
              replay: true,
              body: stored.response_body,
            } satisfies CreateBookingResult,
          };
        }
      }

      return { partnerId: partner.id, partnerCode: partner.code, laneId, replay: null };
    });

    if (preflight.replay) {
      return preflight.replay;
    }

    // 4. Sold-out early rejection via Redis (`FR-TRF-02`). NEVER grants capacity.
    const cachedAvail = await this.redis.getAvailability(laneCode, data.zone);
    if (cachedAvail === "0") {
      throw new ConflictException({
        code: "INSUFFICIENT_CAPACITY",
        message: `Lane ${laneCode} (${data.zone}) is currently sold out`,
        requested: data.pallets,
        available: 0,
      });
    }

    // 5. Locked PostgreSQL transaction (`FOR UPDATE OF tc` in ascending `tc.id` order).
    return this.semaphore.withPermit(() =>
      this.executeBookingTransaction({
        partnerId: preflight.partnerId,
        partnerCode: preflight.partnerCode ?? "",
        laneId: preflight.laneId,
        laneCode,
        idempotencyKey,
        requestHash,
        zone: data.zone,
        pallets: data.pallets,
        deliverBy: deliverByDate,
        externalRef: data.externalRef!,
        now,
      }),
    );
  }

  private async executeBookingTransaction(params: {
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
  }): Promise<CreateBookingResult> {
    this.metrics.recordBookingTx();
    const client = await this.db.pool.connect();
    let inTx = false;

    try {
      await client.query("BEGIN");
      inTx = true;

      const expiresAt = new Date(params.now.getTime() + 24 * 60 * 60 * 1000);

      // Remove any expired row for this (partner_id, key) before attempting claim.
      await client.query(
        `DELETE FROM idempotency_key
         WHERE partner_id = $1 AND key = $2 AND expires_at <= $3`,
        [params.partnerId, params.idempotencyKey, params.now],
      );

      // Claim idempotency key; a concurrent duplicate waits on the PK lock until commit/rollback.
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
          // Concurrent winner rolled back; retry claim once.
          continue;
        }

        const stored = existingRes.rows[0]!;
        if (stored.request_hash !== params.requestHash) {
          throw new UnprocessableEntityException({
            code: "KEY_REUSED",
            message: "Idempotency-Key was already used with a different request payload",
          });
        }
        if (stored.response_status !== null && stored.response_body !== null) {
          await client.query("ROLLBACK");
          inTx = false;
          return {
            status: stored.response_status,
            replay: true,
            body: stored.response_body,
          };
        }
      }

      if (!claimed) {
        throw new ConflictException({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Could not claim idempotency key after concurrent conflict",
        });
      }

      // Check duplicate externalRef under another key (backed by UNIQUE (partner_id, external_ref)).
      const dupExtRes = await client.query<{ id: string }>(
        `SELECT id::text AS id
         FROM shipment
         WHERE partner_id = $1 AND external_ref = $2
         LIMIT 1`,
        [params.partnerId, params.externalRef],
      );
      if (dupExtRes.rows.length > 0) {
        throw new ConflictException({
          code: "DUPLICATE_EXTERNAL_REF",
          message: `Duplicate externalRef: ${params.externalRef}`,
        });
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
        // Check if the entire lane+zone is completely sold out before caching "0".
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

        if (totalFree === 0) {
          await this.redis.setSoldOut(params.laneCode, params.zone, env.AVAIL_CACHE_TTL_SEC);
        }

        throw new ConflictException({
          code: "INSUFFICIENT_CAPACITY",
          message: `Requested ${allocationResult.requested} pallets, only ${allocationResult.available} available`,
          requested: allocationResult.requested,
          available: allocationResult.available,
        });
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

      await client.query(
        `INSERT INTO audit_event (
           occurred_at, shipment_id, actor, action, outcome, details
         )
         VALUES ($1, $2::bigint, $3, 'BOOKING_CREATED', 'ACCEPTED', $4::jsonb)`,
        [
          params.now,
          shipment.id,
          params.partnerCode,
          JSON.stringify({
            shipmentCode: shipment.code,
            pallets: Number(shipment.pallets),
            zone: shipment.zone,
            allocations: responseBody.allocations,
          }),
        ],
      );

      await client.query(
        `UPDATE idempotency_key
         SET response_status = 201, response_body = $1::jsonb, shipment_id = $2::bigint
         WHERE partner_id = $3 AND key = $4`,
        [JSON.stringify(responseBody), shipment.id, params.partnerId, params.idempotencyKey],
      );

      await client.query("COMMIT");
      inTx = false;
      void this.redis.publishRealtimeEvent({
        type: "booking:created",
        payload: { shipmentCode: shipment.code, zone: shipment.zone, pallets: Number(shipment.pallets) },
      });
      return { status: 201, replay: false, body: responseBody };
    } catch (err) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback cleanup failures when forwarding the original error.
        }
      }
      if (isPgUniqueViolation(err)) {
        throw new ConflictException({
          code: "DUPLICATE_EXTERNAL_REF",
          message: `Duplicate externalRef: ${params.externalRef}`,
        });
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
