import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@FrostSlot/db";
import type { Queue } from "bullmq";

export interface OutboxRelayOptions {
  prisma: PrismaClient;
  alertQueue: Queue;
  rescueQueue: Queue;
  clock: () => Date;
  backoffMs?: number;
  workerId?: string;
}

const STUCK_CLAIM_MS = 30_000;

/**
 * Publishes pending PostgreSQL `outbox` rows to BullMQ using lock-free
 * compare-and-swap (`PENDING -> PUBLISHING -> PUBLISHED`) with deterministic
 * `jobId: outbox-${id}` and automatic reclaim of claims stuck > 30 s (`C7`).
 */
export class OutboxRelay {
  private readonly prisma: PrismaClient;
  private readonly alertQueue: Queue;
  private readonly rescueQueue: Queue;
  private readonly clock: () => Date;
  private readonly backoffMs: number;
  private readonly workerId: string;

  constructor(options: OutboxRelayOptions) {
    this.prisma = options.prisma;
    this.alertQueue = options.alertQueue;
    this.rescueQueue = options.rescueQueue;
    this.clock = options.clock;
    this.backoffMs = options.backoffMs ?? 100;
    this.workerId = options.workerId ?? `relay-${randomUUID().slice(0, 8)}`;
  }

  async relayOnce(): Promise<number> {
    const now = this.clock();
    const staleBefore = new Date(now.getTime() - STUCK_CLAIM_MS);

    // 1. Reclaim any rows stuck in PUBLISHING for > 30 s.
    await this.prisma.outbox.updateMany({
      where: {
        status: "PUBLISHING",
        claimed_at: { lt: staleBefore },
      },
      data: { status: "PENDING", claimed_by: null, claimed_at: null },
    });

    // 2. Find up to 100 pending IDs and CAS-claim them for this worker.
    const candidates = await this.prisma.outbox.findMany({
      where: { status: "PENDING", published_at: null },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 100,
    });
    if (candidates.length === 0) return 0;

    const ids = candidates.map((c) => c.id);
    const claimedRes = await this.prisma.outbox.updateMany({
      where: { id: { in: ids }, status: "PENDING", published_at: null },
      data: { status: "PUBLISHING", claimed_by: this.workerId, claimed_at: now },
    });
    if (claimedRes.count === 0) return 0;

    const claimedRows = await this.prisma.outbox.findMany({
      where: { id: { in: ids }, status: "PUBLISHING", claimed_by: this.workerId },
      orderBy: { id: "asc" },
    });

    let publishedCount = 0;
    for (const row of claimedRows) {
      const targetQueue = row.topic === "rescue-planning" ? this.rescueQueue : this.alertQueue;
      const jobName = row.topic === "rescue-planning" ? "plan-rescue" : "process-alert";

      try {
        await targetQueue.add(jobName, row.payload as Record<string, unknown>, {
          jobId: `outbox-${row.id.toString()}`,
          attempts: 3,
          backoff: { type: "exponential", delay: this.backoffMs },
        });

        await this.prisma.outbox.update({
          where: { id: row.id },
          data: {
            status: "PUBLISHED",
            published_at: this.clock(),
            claimed_by: null,
            claimed_at: null,
          },
        });
        publishedCount += 1;
      } catch (err) {
        // Release claim back to PENDING so Redis outages never drop events.
        await this.prisma.outbox
          .updateMany({
            where: { id: row.id, status: "PUBLISHING", claimed_by: this.workerId },
            data: { status: "PENDING", claimed_by: null, claimed_at: null },
          })
          .catch(() => {});
        throw err;
      }
    }

    return publishedCount;
  }
}
