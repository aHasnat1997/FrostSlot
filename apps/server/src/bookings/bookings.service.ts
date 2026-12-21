import { createHash } from "node:crypto";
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

import { ClockService } from "../common/clock.service";
import { DatabaseService } from "../common/database.service";
import { RedisService } from "../common/redis.service";
import { InFlightTracker } from "../test-support/in-flight.middleware";
import {
  type AsyncBookingJobPayload,
  executeBookingTx,
  parseBookingRequest,
} from "./booking-executor";
import { BoundedSemaphore } from "./semaphore";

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

interface StoredIdempotencyRow {
  request_hash: string;
  response_status: number | null;
  response_body: BookingResponse | null;
}

function buildRequestHash(params: {
  partnerHeader: string;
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
        partnerHeader: params.partnerHeader,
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

/**
 * Core booking service implementing Appendix B flow order:
 * 1. Validate request headers & body (`400`).
 * 2. Check Redis rate limit per partner (`429`, fail-open).
 * 3. Check stored idempotency result (`201` replay / `422 KEY_REUSED`) BEFORE sold-out cache.
 * 4. Check Redis sold-out cache (`avail:{lane}:{zone} === "0"` -> `409`, never grants capacity).
 * 5. Execute shared atomic PostgreSQL transaction via `executeBookingTx`.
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

  private async resolvePartnerAndLane(req: {
    partnerHeader: string;
    originHub: string;
    destinationHub: string;
  }) {
    const partnerRes = await this.db.pool.query<{
      id: number;
      code: string;
      rate_limit_per_sec: number;
    }>(
      `SELECT id, code, rate_limit_per_sec
       FROM partner
       WHERE code = $1 OR id::text = $1
       LIMIT 1`,
      [req.partnerHeader],
    );
    if (partnerRes.rows.length === 0) {
      throw new BadRequestException({
        code: "UNKNOWN_PARTNER",
        message: `Unknown partner: ${req.partnerHeader}`,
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
      [req.originHub, req.destinationHub],
    );
    if (laneRes.rows.length === 0) {
      throw new BadRequestException({
        code: "UNKNOWN_LANE",
        message: `Unknown lane: ${req.originHub} -> ${req.destinationHub}`,
      });
    }
    return { partner, laneId: laneRes.rows[0]!.id };
  }

  /**
   * Queues a booking request onto BullMQ (`booking-processing`) for peak-surge
   * absorption. Returns `202 Accepted` immediately; workers execute atomically
   * and push the result to Socket.IO via Redis Pub/Sub.
   */
  async enqueueBookingAsync(input: CreateBookingInput & { clientId?: string }) {
    const req = parseBookingRequest(input);

    const cachedAvail = await this.redis.getAvailability(req.laneCode, req.zone);
    if (cachedAvail === "0") {
      throw new ConflictException({
        code: "INSUFFICIENT_CAPACITY",
        message: `Lane ${req.laneCode} (${req.zone}) is currently sold out`,
        requested: req.pallets,
        available: 0,
      });
    }

    const requestHash = buildRequestHash(req);
    const now = this.clock.now();
    const lookup = await this.semaphore.withPermit(() => this.resolvePartnerAndLane(req));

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

    const jobId = `bkg-${lookup.partner.code}-${req.idempotencyKey}`;
    await this.getBookingQueue().add(
      "process-booking",
      {
        idempotencyKey: req.idempotencyKey,
        partnerId: lookup.partner.id,
        partnerCode: lookup.partner.code,
        laneId: lookup.laneId,
        laneCode: req.laneCode,
        originHub: req.originHub,
        destinationHub: req.destinationHub,
        zone: req.zone,
        pallets: req.pallets,
        deliverBy: req.deliverBy.toISOString(),
        externalRef: req.externalRef,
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
   * cache, then executes `executeBookingTx` inside the bounded semaphore.
   */
  async createBooking(input: CreateBookingInput): Promise<CreateBookingResult> {
    const req = parseBookingRequest(input);
    const requestHash = buildRequestHash(req);
    const now = this.clock.now();

    const preflight = await this.semaphore.withPermit(async () => {
      const { partner, laneId } = await this.resolvePartnerAndLane(req);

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

      const existingRes = await this.db.pool.query<StoredIdempotencyRow>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_key
         WHERE partner_id = $1 AND key = $2 AND expires_at > $3`,
        [partner.id, req.idempotencyKey, now],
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
            partnerCode: partner.code,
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
    const cachedAvail = await this.redis.getAvailability(req.laneCode, req.zone);
    if (cachedAvail === "0") {
      throw new ConflictException({
        code: "INSUFFICIENT_CAPACITY",
        message: `Lane ${req.laneCode} (${req.zone}) is currently sold out`,
        requested: req.pallets,
        available: 0,
      });
    }

    return this.semaphore.withPermit(async () => {
      this.metrics.recordBookingTx();
      const client = await this.db.pool.connect();
      try {
        const outcome = await executeBookingTx(client, {
          partnerId: preflight.partnerId,
          partnerCode: preflight.partnerCode,
          laneId: preflight.laneId,
          laneCode: req.laneCode,
          idempotencyKey: req.idempotencyKey,
          requestHash,
          zone: req.zone,
          pallets: req.pallets,
          deliverBy: req.deliverBy,
          externalRef: req.externalRef,
          now,
        });

        switch (outcome.kind) {
          case "created":
            void this.redis.publishRealtimeEvent({
              type: "booking:created",
              payload: {
                shipmentCode: outcome.body.code,
                zone: outcome.body.zone,
                pallets: outcome.body.pallets,
              },
            });
            return { status: 201, replay: false, body: outcome.body };
          case "replay":
            return { status: outcome.status, replay: true, body: outcome.body };
          case "key_reused":
            throw new UnprocessableEntityException({
              code: "KEY_REUSED",
              message: "Idempotency-Key was already used with a different request payload",
            });
          case "duplicate_ref":
            throw new ConflictException({
              code: "DUPLICATE_EXTERNAL_REF",
              message: `Duplicate externalRef: ${outcome.externalRef}`,
            });
          case "idempotency_conflict":
            throw new ConflictException({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Could not claim idempotency key after concurrent conflict",
            });
          case "insufficient":
            if (outcome.soldOut) {
              await this.redis.setSoldOut(req.laneCode, req.zone, env.AVAIL_CACHE_TTL_SEC);
            }
            throw new ConflictException({
              code: "INSUFFICIENT_CAPACITY",
              message: `Requested ${outcome.requested} pallets, only ${outcome.available} available`,
              requested: outcome.requested,
              available: outcome.available,
            });
        }
      } finally {
        client.release();
      }
    });
  }
}
