import { createDbPool, type Pool } from "@FrostSlot/db";
import type { PlanAdvisor } from "@FrostSlot/domain";
import { Queue, Worker } from "bullmq";
import Redis from "ioredis";

import {
  type AsyncBookingJobPayload,
  processBookingJob,
} from "../bookings/booking-executor";
import { REALTIME_CHANNEL } from "../common/redis.service";
import { type AlertJobPayload, processAlertJob } from "./alert-processor.service";
import { OutboxRelay } from "./outbox-relay.service";
import {
  processRescuePlanningJob,
  type RescuePlanningJobPayload,
} from "../rescue/rescue-planner.service";

export interface WorkerRuntimeOptions {
  databaseUrl: string;
  redisUrl: string;
  clock?: () => Date;
  outboxPollMs?: number;
  backoffMs?: number;
  advisor?: PlanAdvisor;
  advisorTimeoutMs?: number;
}

/**
 * Reusable worker runtime hosting the transactional `OutboxRelay` poll loop,
 * BullMQ `alert-processing` worker, and `dead-letter` + `job_failure` handler.
 */
export class FrostSlotWorkerRuntime {
  private readonly pool: Pool;
  private readonly clock: () => Date;
  private readonly outboxPollMs: number;
  private readonly backoffMs: number;
  private readonly redisUrl: string;
  private readonly advisor?: PlanAdvisor;
  private readonly advisorTimeoutMs?: number;

  private redisQueueConn: Redis | null = null;
  private redisWorkerConn: Redis | null = null;
  private redisRescueWorkerConn: Redis | null = null;
  private redisBookingWorkerConn: Redis | null = null;
  private redisCacheConn: Redis | null = null;
  private alertQueue: Queue | null = null;
  private rescueQueue: Queue | null = null;
  private bookingQueue: Queue | null = null;
  private dlq: Queue | null = null;
  private alertWorker: Worker<AlertJobPayload> | null = null;
  private rescueWorker: Worker<RescuePlanningJobPayload> | null = null;
  private bookingWorker: Worker<AsyncBookingJobPayload> | null = null;
  private relay: OutboxRelay | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private activeRelay: Promise<number> | null = null;
  private stopped = true;
  private readonly heartbeatKey = "frostslot:worker:heartbeat";

  constructor(options: WorkerRuntimeOptions) {
    this.pool = createDbPool(options.databaseUrl, 5);
    this.redisUrl = options.redisUrl;
    this.clock = options.clock ?? (() => new Date());
    this.outboxPollMs = options.outboxPollMs ?? 100;
    this.backoffMs = options.backoffMs ?? 100;
    this.advisor = options.advisor;
    this.advisorTimeoutMs = options.advisorTimeoutMs;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;

    this.redisQueueConn = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      connectTimeout: 1_000,
    });
    this.redisQueueConn.on("error", () => {});

    this.redisWorkerConn = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      connectTimeout: 1_000,
    });
    this.redisWorkerConn.on("error", () => {});

    this.redisRescueWorkerConn = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      connectTimeout: 1_000,
    });
    this.redisRescueWorkerConn.on("error", () => {});

    this.redisBookingWorkerConn = new Redis(this.redisUrl, {
      maxRetriesPerRequest: null,
      connectTimeout: 1_000,
    });
    this.redisBookingWorkerConn.on("error", () => {});

    this.redisCacheConn = new Redis(this.redisUrl, {
      maxRetriesPerRequest: 0,
      connectTimeout: 500,
      commandTimeout: 300,
      enableOfflineQueue: false,
    });
    this.redisCacheConn.on("error", () => {});

    this.alertQueue = new Queue("alert-processing", {
      connection: this.redisQueueConn,
    });
    this.rescueQueue = new Queue("rescue-planning", {
      connection: this.redisQueueConn,
    });
    this.bookingQueue = new Queue("booking-processing", {
      connection: this.redisQueueConn,
    });
    this.dlq = new Queue("dead-letter", {
      connection: this.redisQueueConn,
    });

    const publishEvent = async (event: {
      type: string;
      clientId?: string;
      payload?: Record<string, unknown>;
    }) => {
      if (this.stopped || this.redisCacheConn?.status !== "ready") return;
      try {
        await this.redisCacheConn.publish(REALTIME_CHANNEL, JSON.stringify(event));
      } catch {
        // Fail-open realtime broadcast.
      }
    };

    this.relay = new OutboxRelay({
      pool: this.pool,
      alertQueue: this.alertQueue,
      rescueQueue: this.rescueQueue,
      clock: this.clock,
      backoffMs: this.backoffMs,
    });

    this.alertWorker = new Worker<AlertJobPayload>(
      "alert-processing",
      async (job) => {
        const res = await processAlertJob(job.data, {
          pool: this.pool,
          clock: this.clock,
          onCompartmentFailed: async (laneCode, zone) => {
            if (this.redisCacheConn?.status === "ready") {
              await this.redisCacheConn.del(`avail:${laneCode}:${zone}`);
            }
          },
        });
        await publishEvent({ type: "alert:processed", payload: { ...res } });
        return res;
      },
      {
        connection: this.redisWorkerConn,
        concurrency: 5,
      },
    );

    const recordDeadLetter = async (
      queueName: string,
      job: { id?: string; data: unknown; opts: { attempts?: number }; attemptsMade: number } | undefined,
      err: Error,
    ) => {
      if (!job || this.stopped) return;
      const maxAttempts = job.opts.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) return;

      const failedAt = this.clock();
      const jobId = String(job.id ?? "");
      try {
        await this.dlq?.add(
          "dead-letter",
          {
            queue: queueName,
            jobId,
            payload: job.data,
            error: err.message,
            attempts: job.attemptsMade,
            failedAt: failedAt.toISOString(),
          },
          { jobId: `dlq-${queueName}-${jobId}` },
        );
      } catch {
        // Best-effort Redis DLQ push; PostgreSQL job_failure remains durable record.
      }

      try {
        await this.pool.query(
          `INSERT INTO job_failure (queue, job_id, payload, error, attempts, failed_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
          [
            queueName,
            jobId,
            JSON.stringify(job.data),
            err.message,
            job.attemptsMade,
            failedAt,
          ],
        );
      } catch {
        // Avoid crashing worker listener on transient DB errors.
      }
    };

    this.alertWorker.on("error", () => {});
    this.alertWorker.on("failed", async (job, err) => {
      await recordDeadLetter("alert-processing", job, err);
    });

    this.rescueWorker = new Worker<RescuePlanningJobPayload>(
      "rescue-planning",
      async (job) => {
        const res = await processRescuePlanningJob(job.data, {
          pool: this.pool,
          clock: this.clock,
          advisor: this.advisor,
          advisorTimeoutMs: this.advisorTimeoutMs,
        });
        await publishEvent({
          type: "rescue:planned",
          payload: { incidentId: job.data.incidentId, ...res },
        });
        return res;
      },
      {
        connection: this.redisRescueWorkerConn,
        concurrency: 5,
      },
    );
    this.rescueWorker.on("error", () => {});
    this.rescueWorker.on("failed", async (job, err) => {
      await recordDeadLetter("rescue-planning", job, err);
    });

    this.bookingWorker = new Worker<AsyncBookingJobPayload>(
      "booking-processing",
      async (job) => {
        const res = await processBookingJob(job.data, {
          pool: this.pool,
          clock: this.clock,
          setSoldOut: async (laneCode, zone, ttlSec) => {
            if (this.redisQueueConn?.status === "ready") {
              await this.redisQueueConn.set(`avail:${laneCode}:${zone}`, "0", "EX", ttlSec).catch(() => {});
            }
          },
        });
        await publishEvent({
          type: "booking:async_result",
          clientId: res.clientId,
          payload: {
            jobId: job.id,
            status: res.status,
            replay: res.replay,
            body: res.body,
          },
        });
        return res;
      },
      {
        connection: this.redisBookingWorkerConn,
        concurrency: 20,
      },
    );
    this.bookingWorker.on("error", () => {});
    this.bookingWorker.on("failed", async (job, err) => {
      await recordDeadLetter("booking-processing", job, err);
    });

    const writeHeartbeat = async () => {
      if (this.stopped || this.redisCacheConn?.status !== "ready") return;
      try {
        await this.redisCacheConn.set(
          this.heartbeatKey,
          new Date().toISOString(),
          "EX",
          8,
        );
      } catch {
        // Best-effort heartbeat; Redis outage is surfaced separately as DEGRADED.
      }
    };
    await writeHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      void writeHeartbeat();
    }, 3_000);

    // Run one immediate relay tick, then poll on interval.
    await this.relayOnce().catch(() => {});
    this.pollTimer = setInterval(() => {
      if (this.stopped || this.activeRelay) return;
      this.activeRelay = this.relayOnce()
        .catch(() => 0)
        .finally(() => {
          this.activeRelay = null;
        });
    }, this.outboxPollMs);
  }

  async relayOnce(): Promise<number> {
    if (!this.relay || this.stopped) return 0;
    return this.relay.relayOnce();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.redisCacheConn?.status === "ready") {
      await this.redisCacheConn.del(this.heartbeatKey).catch(() => {});
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    if (this.activeRelay) {
      await this.activeRelay.catch(() => {});
      this.activeRelay = null;
    }

    await this.bookingWorker?.close().catch(() => {});
    await this.rescueWorker?.close().catch(() => {});
    await this.alertWorker?.close().catch(() => {});
    this.advisor?.dispose?.();
    await this.bookingQueue?.close().catch(() => {});
    await this.alertQueue?.close().catch(() => {});
    await this.rescueQueue?.close().catch(() => {});
    await this.dlq?.close().catch(() => {});

    this.redisBookingWorkerConn?.disconnect();
    this.redisRescueWorkerConn?.disconnect();
    this.redisWorkerConn?.disconnect();
    this.redisQueueConn?.disconnect();
    this.redisCacheConn?.disconnect();

    await this.pool.end().catch(() => {});
  }
}
