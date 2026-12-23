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
  computeBookingRequestHash,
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
  allocations: Array<{ compartmentId: string; truckCode: string; pallets: number }>;
}

export interface CreateBookingResult {
  status: number;
  replay: boolean;
  body: BookingResponse;
}

/**
 * Core booking service implementing Appendix B flow order with pure Prisma:
 * 1. Validate request headers & body (`400`).
 * 2. Check Redis rate limit per partner (`429`, fail-open).
 * 3. Check stored idempotency result (`201` replay / `422 KEY_REUSED`) BEFORE sold-out cache.
 * 4. Check Redis sold-out cache (`avail:{lane}:{zone} === "0"` -> `409`, never grants capacity).
 * 5. Execute shared optimistic-locking Prisma transaction via `executeBookingTx`.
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
      this.bookingQueueConn = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 800 });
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

  private async resolvePartnerAndLane(
    req: { partnerHeader: string; originHub: string; destinationHub: string },
    idemCheck?: { key: string; now: Date },
  ) {
    const isNumeric = /^\d+$/.test(req.partnerHeader);
    const numericId = isNumeric ? Number(req.partnerHeader) : null;
    const validNumericId =
      numericId !== null && Number.isSafeInteger(numericId) && numericId <= 2_147_483_647
        ? numericId
        : null;

    const idempotencySelect = idemCheck
      ? {
          idempotency_keys: {
            where: { key: idemCheck.key, expires_at: { gt: idemCheck.now } },
            select: { request_hash: true, response_status: true, response_body: true, lease_expires_at: true },
            take: 1,
          },
        }
      : {};

    const [partner, lane] = await Promise.all([
      validNumericId !== null
        ? this.db.prisma.partner.findFirst({
            where: { OR: [{ code: req.partnerHeader }, { id: validNumericId }] },
            select: { id: true, code: true, rate_limit_per_sec: true, ...idempotencySelect },
          })
        : this.db.prisma.partner.findUnique({
            where: { code: req.partnerHeader },
            select: { id: true, code: true, rate_limit_per_sec: true, ...idempotencySelect },
          }),
      this.db.prisma.lane.findFirst({
        where: {
          origin_hub: { code: req.originHub },
          destination_hub: { code: req.destinationHub },
        },
        select: { id: true },
      }),
    ]);

    if (!partner) {
      throw new BadRequestException({ code: "UNKNOWN_PARTNER", message: `Unknown partner: ${req.partnerHeader}` });
    }
    if (!lane) {
      throw new BadRequestException({
        code: "UNKNOWN_LANE",
        message: `Unknown lane: ${req.originHub} -> ${req.destinationHub}`,
      });
    }
    return { partner, laneId: lane.id };
  }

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

    const now = this.clock.now();
    const lookup = await this.semaphore.withPermit(() => this.resolvePartnerAndLane(req));
    const requestHash = computeBookingRequestHash({
      partnerId: lookup.partner.id,
      originHub: req.originHub,
      destinationHub: req.destinationHub,
      zone: req.zone,
      pallets: req.pallets,
      deliverBy: req.deliverBy,
      externalRef: req.externalRef,
    });

    const rateLimit = await this.redis.checkRateLimit(
      lookup.partner.code,
      lookup.partner.rate_limit_per_sec,
      Math.floor(now.getTime() / 1_000),
    );
    if (!rateLimit.allowed) {
      throw new HttpException(
        { code: "RATE_LIMITED", message: `Rate limit exceeded for partner ${lookup.partner.code}`, retryAfter: rateLimit.retryAfterSec },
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
      { jobId, attempts: 3, backoff: { type: "exponential", delay: env.WORKER_BACKOFF_MS }, removeOnComplete: 1_000, removeOnFail: 500 },
    );

    return { accepted: true, status: "QUEUED", queue: "booking-processing", jobId };
  }

  async invalidateAvailability(laneCode: string, zone: string): Promise<void> {
    await this.redis.invalidateAvailability(laneCode, zone);
  }

  private async lookupStoredIdempotencyOnSoldOut(
    req: ReturnType<typeof parseBookingRequest>,
    now: Date,
  ): Promise<CreateBookingResult | null> {
    const isNumeric = /^\d+$/.test(req.partnerHeader);
    const numericId = isNumeric ? Number(req.partnerHeader) : null;
    const validNumericId =
      numericId !== null && Number.isSafeInteger(numericId) && numericId <= 2_147_483_647
        ? numericId
        : null;

    const partner =
      validNumericId !== null
        ? await this.db.prisma.partner.findFirst({
            where: { OR: [{ code: req.partnerHeader }, { id: validNumericId }] },
            select: { id: true },
          })
        : await this.db.prisma.partner.findUnique({
            where: { code: req.partnerHeader },
            select: { id: true },
          });
    if (!partner) return null;

    const stored = await this.db.prisma.idempotency_key.findUnique({
      where: {
        partner_id_key: { partner_id: partner.id, key: req.idempotencyKey },
      },
      select: { request_hash: true, response_status: true, response_body: true, expires_at: true },
    });
    if (!stored || stored.expires_at.getTime() <= now.getTime()) return null;

    const requestHash = computeBookingRequestHash({
      partnerId: partner.id,
      originHub: req.originHub,
      destinationHub: req.destinationHub,
      zone: req.zone,
      pallets: req.pallets,
      deliverBy: req.deliverBy,
      externalRef: req.externalRef,
    });
    if (stored.request_hash !== requestHash) {
      throw new UnprocessableEntityException({
        code: "KEY_REUSED",
        message: "Idempotency-Key was already used with a different request payload",
      });
    }
    if (stored.response_status !== null && stored.response_body !== null) {
      return {
        status: stored.response_status,
        replay: true,
        body: stored.response_body as unknown as BookingResponse,
      };
    }
    return null;
  }

  async createBooking(input: CreateBookingInput): Promise<CreateBookingResult> {
    const req = parseBookingRequest(input);
    const now = this.clock.now();

    // Single semaphore permit spans the fast sold-out check and steps 2–5 so the
    // first 20 requests fill the compartment and populate Redis sold-out cache
    // while keeping PG pool lookups bounded under 500-way bursts.
    return this.semaphore.withPermit(async () => {
      if (await this.redis.checkFastSoldOut(req.laneCode, req.zone, req.idempotencyKey)) {
        const replayed = await this.lookupStoredIdempotencyOnSoldOut(req, now);
        if (replayed) return replayed;
        throw new ConflictException({
          code: "INSUFFICIENT_CAPACITY",
          message: `Lane ${req.laneCode} (${req.zone}) is currently sold out`,
          requested: req.pallets,
          available: 0,
        });
      }

      const { partner, laneId } = await this.resolvePartnerAndLane(req, {
        key: req.idempotencyKey,
        now,
      });
      const requestHash = computeBookingRequestHash({
        partnerId: partner.id,
        originHub: req.originHub,
        destinationHub: req.destinationHub,
        zone: req.zone,
        pallets: req.pallets,
        deliverBy: req.deliverBy,
        externalRef: req.externalRef,
      });

      const rateLimit = await this.redis.checkRateLimit(
        partner.code,
        partner.rate_limit_per_sec,
        Math.floor(now.getTime() / 1_000),
      );
      if (!rateLimit.allowed) {
        throw new HttpException(
          { code: "RATE_LIMITED", message: `Rate limit exceeded for partner ${partner.code}`, retryAfter: rateLimit.retryAfterSec },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      const stored = (
        partner as {
          idempotency_keys?: Array<{
            request_hash: string;
            response_status: number | null;
            response_body: unknown;
            lease_expires_at: Date | null;
          }>;
        }
      ).idempotency_keys?.[0];

      if (stored) {
        if (stored.request_hash !== requestHash) {
          throw new UnprocessableEntityException({
            code: "KEY_REUSED",
            message: "Idempotency-Key was already used with a different request payload",
          });
        }
        if (stored.response_status !== null && stored.response_body !== null) {
          return {
            status: stored.response_status,
            replay: true,
            body: stored.response_body as unknown as BookingResponse,
          };
        }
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

      this.metrics.recordBookingTx();
      const outcome = await executeBookingTx(this.db.prisma, {
        partnerId: partner.id,
        partnerCode: partner.code,
        laneId,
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
          await this.redis.recordBookingCreated(
            req.idempotencyKey,
            outcome.soldOut
              ? { laneCode: req.laneCode, zone: req.zone, ttlSec: env.AVAIL_CACHE_TTL_SEC }
              : undefined,
          );
          void this.redis.publishRealtimeEvent({
            type: "booking:created",
            payload: { shipmentCode: outcome.body.code, zone: outcome.body.zone, pallets: outcome.body.pallets },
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
          throw new ConflictException({ code: "DUPLICATE_EXTERNAL_REF", message: `Duplicate externalRef: ${outcome.externalRef}` });
        case "in_progress":
          throw new ConflictException({
            code: "IN_PROGRESS",
            message: "Booking with this Idempotency-Key is currently in progress",
            retryAfter: 1,
          });
        case "contention":
          throw new HttpException(
            {
              code: "CONTENTION_RETRY",
              message: "High contention on compartment capacity; please retry",
              retryAfter: 1,
            },
            HttpStatus.SERVICE_UNAVAILABLE,
          );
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
    });
  }
}
