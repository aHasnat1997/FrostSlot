import { createDbPool } from "@FrostSlot/db";
import { env } from "@FrostSlot/env/server";
import Redis from "ioredis";

/**
 * Worker entrypoint (`worker` service in Docker Compose).
 * Slice 1 establishes PostgreSQL + Redis connectivity and graceful shutdown;
 * outbox relay and BullMQ rescue-planning processors are wired in Slice 2/3.
 */
async function startWorker() {
  const pool = createDbPool(env.DATABASE_URL, 5);
  await pool.query("SELECT 1");

  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    connectTimeout: 2_000,
  });
  await redis.ping();

  console.log("FrostSlot worker connected to PostgreSQL and Redis.");

  const shutdown = async () => {
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

startWorker().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});
