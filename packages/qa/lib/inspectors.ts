/**
 * Real Redis (`ioredis`) and BullMQ (`bullmq`) inspectors for QA harness tests.
 * Uses isolated connections and never mocks Redis or BullMQ.
 */

import { Queue, type Job } from "bullmq";
import Redis from "ioredis";

import { TEST_REDIS_URL } from "./env";

/** Wrapper around a real `ioredis` client for cache inspection and poisoning tests. */
export interface RedisInspector {
  client: Redis;
  ping(): Promise<string>;
  flushAll(): Promise<void>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  del(key: string): Promise<number>;
  keys(pattern: string): Promise<string[]>;
  /**
   * Poisons `avail:{lane}:{zone}` cache key with an inflated slot count (`TC-TRF-05`)
   * to verify PostgreSQL rejects oversells regardless of stale/corrupt Redis state.
   */
  poisonAvailability(lane: string, zone: string, freeSlots: number, ttlSeconds?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * Connects a fail-fast `ioredis` inspector client to `redisUrl`.
 *
 * @param redisUrl - Redis URL (defaults to `TEST_REDIS_URL`).
 */
export function createRedisInspector(redisUrl = TEST_REDIS_URL): RedisInspector {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    lazyConnect: false,
  });

  return {
    client,
    async ping() {
      return client.ping();
    },
    async flushAll() {
      await client.flushall();
    },
    async get(key) {
      return client.get(key);
    },
    async set(key, value, ttlSeconds) {
      if (ttlSeconds !== undefined) {
        await client.set(key, value, "EX", ttlSeconds);
      } else {
        await client.set(key, value);
      }
    },
    async del(key) {
      return client.del(key);
    },
    async keys(pattern) {
      return client.keys(pattern);
    },
    async poisonAvailability(lane, zone, freeSlots, ttlSeconds = 30) {
      await client.set(`avail:${lane}:${zone}`, String(freeSlots), "EX", ttlSeconds);
    },
    async close() {
      await client.quit();
    },
  };
}

/** Wrapper around a real BullMQ `Queue` for inspecting and draining jobs. */
export interface QueueInspector {
  queue: Queue;
  getCounts(): Promise<{
    waiting: number;
    active: number;
    completed: number;
    failed: number;
    delayed: number;
  }>;
  addJob(name: string, data: Record<string, unknown>, jobId?: string): Promise<Job>;
  getFailedJobs(): Promise<Job[]>;
  drain(): Promise<void>;
  obliterate(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Creates a BullMQ `Queue` inspector backed by a dedicated `ioredis` connection
 * (`maxRetriesPerRequest: null` as required by BullMQ).
 *
 * @param queueName - BullMQ queue name (e.g., `alert-processing`, `rescue-planning`, `dead-letter`).
 * @param redisUrl - Redis URL (defaults to `TEST_REDIS_URL`).
 */
export function createQueueInspector(
  queueName: string,
  redisUrl = TEST_REDIS_URL,
): QueueInspector {
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    connectTimeout: 2_000,
  });

  const queue = new Queue(queueName, { connection });

  return {
    queue,
    async getCounts() {
      const counts = await queue.getJobCounts(
        "waiting",
        "active",
        "completed",
        "failed",
        "delayed",
      );
      return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        completed: counts.completed ?? 0,
        failed: counts.failed ?? 0,
        delayed: counts.delayed ?? 0,
      };
    },
    async addJob(name, data, jobId) {
      return queue.add(name, data, jobId ? { jobId } : undefined);
    },
    async getFailedJobs() {
      return queue.getFailed();
    },
    async drain() {
      await queue.drain(true);
    },
    async obliterate() {
      await queue.obliterate({ force: true });
    },
    async close() {
      await queue.close();
      await connection.quit();
    },
  };
}
