import { Injectable } from "@nestjs/common";

/**
 * Injectable clock service (`SEAM-01`) so domain & persistence layers never
 * depend on wall-clock `new Date()` during tests.
 */
@Injectable()
export class ClockService {
  private fixedTimeMs: number | null = null;

  /** Returns the current time (fixed/advanced if overridden in test mode, else system time). */
  now = (): Date => {
    return this.fixedTimeMs !== null ? new Date(this.fixedTimeMs) : new Date();
  };

  /** Pins the server clock to an exact timestamp (`SEAM-03`). */
  set(date: Date | string): void {
    this.fixedTimeMs = new Date(date).getTime();
  }

  /** Advances the server clock by `minutes` (pins from current time if unpinned). */
  advanceMinutes(minutes: number): void {
    const base = this.fixedTimeMs ?? Date.now();
    this.fixedTimeMs = base + minutes * 60_000;
  }

  /** Clears any test clock override back to system wall clock. */
  reset(): void {
    this.fixedTimeMs = null;
  }
}
