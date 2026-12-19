/**
 * Bounded FIFO semaphore to prevent PostgreSQL pool exhaustion under high
 * concurrency bursts (`BOOKING_CONCURRENCY_LIMIT = 20` paired with `PG_POOL_MAX = 25`).
 */
export class BoundedSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error("BoundedSemaphore maxConcurrent must be >= 1");
    }
  }

  /** Runs `fn` once a permit is available and releases the permit in `finally`. */
  async withPermit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }

    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) {
        next();
      }
    }
  }
}
