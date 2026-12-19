import type { Queue } from "bullmq";
import type { Pool } from "pg";

interface OutboxRow {
  id: string;
  topic: string;
  payload: Record<string, unknown>;
}

export interface OutboxRelayOptions {
  pool: Pool;
  alertQueue: Queue;
  rescueQueue: Queue;
  clock: () => Date;
  backoffMs?: number;
}

/**
 * Publishes pending PostgreSQL `outbox` rows to BullMQ using `FOR UPDATE SKIP LOCKED`
 * and deterministic `jobId: outbox-${id}` (`DATABASE.md §6.2`, `FR-ALT-02`).
 * Rolls back cleanly if Redis/BullMQ is unavailable so no event is lost.
 */
export class OutboxRelay {
  private readonly pool: Pool;
  private readonly alertQueue: Queue;
  private readonly rescueQueue: Queue;
  private readonly clock: () => Date;
  private readonly backoffMs: number;

  constructor(options: OutboxRelayOptions) {
    this.pool = options.pool;
    this.alertQueue = options.alertQueue;
    this.rescueQueue = options.rescueQueue;
    this.clock = options.clock;
    this.backoffMs = options.backoffMs ?? 100;
  }

  async relayOnce(): Promise<number> {
    const client = await this.pool.connect();
    let inTx = false;
    try {
      await client.query("BEGIN");
      inTx = true;

      const res = await client.query<OutboxRow>(
        `SELECT id::text AS id, topic, payload
         FROM outbox
         WHERE published_at IS NULL
         ORDER BY id
         LIMIT 100
         FOR UPDATE SKIP LOCKED`,
      );

      if (res.rows.length === 0) {
        await client.query("COMMIT");
        inTx = false;
        return 0;
      }

      const now = this.clock();
      for (const row of res.rows) {
        const targetQueue =
          row.topic === "rescue-planning" ? this.rescueQueue : this.alertQueue;
        const jobName =
          row.topic === "rescue-planning" ? "plan-rescue" : "process-alert";

        await targetQueue.add(jobName, row.payload, {
          jobId: `outbox-${row.id}`,
          attempts: 3,
          backoff: { type: "exponential", delay: this.backoffMs },
        });

        await client.query(
          `UPDATE outbox SET published_at = $1 WHERE id = $2::bigint`,
          [now, row.id],
        );
      }

      await client.query("COMMIT");
      inTx = false;
      return res.rows.length;
    } catch (err) {
      if (inTx) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback cleanup failure.
        }
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
