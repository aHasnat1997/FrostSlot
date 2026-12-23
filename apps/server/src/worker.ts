import { env } from "@FrostSlot/env/server";

import { FrostSlotWorkerRuntime } from "./alerts/worker-runtime";
import { createPlanAdvisor } from "./rescue/ai/advisor-factory";

/**
 * Worker entrypoint (`worker` service in Docker Compose).
 * Hosts the transactional outbox relay and BullMQ alert, rescue-planning,
 * and async booking workers.
 */
async function startWorker() {
  const advisor = await createPlanAdvisor(env);
  const runtime = new FrostSlotWorkerRuntime({
    databaseUrl: env.DATABASE_URL,
    redisUrl: env.REDIS_URL,
    outboxPollMs: env.OUTBOX_POLL_MS,
    backoffMs: env.WORKER_BACKOFF_MS,
    advisor,
    advisorTimeoutMs: env.AI_TIMEOUT_MS,
    advisorBackgroundTimeoutMs: env.AI_BACKGROUND_TIMEOUT_MS,
  });

  await runtime.start();
  console.log("FrostSlot worker connected to PostgreSQL and Redis.");
  void advisor.warmup?.();

  const shutdown = async () => {
    await runtime.stop();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

startWorker().catch((err) => {
  console.error("Worker startup failed:", err);
  process.exit(1);
});
