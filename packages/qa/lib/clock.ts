/**
 * Deterministic injectable clock helper so tests never depend on wall-clock time.
 */

const DEFAULT_START_ISO = "2026-12-18T12:00:00.000Z";

/** Controllable test clock returning frozen or stepped `Date` instances. */
export class TestClock {
  private currentMs: number;
  private readonly initialMs: number;

  /**
   * Creates a deterministic clock initialized to `initial` (defaults to `2026-12-18T12:00:00.000Z`).
   *
   * @param initial - Optional starting Date or ISO timestamp.
   */
  constructor(initial: Date | string = DEFAULT_START_ISO) {
    this.initialMs = new Date(initial).getTime();
    this.currentMs = this.initialMs;
  }

  /** Returns a fresh `Date` at the current clock position. */
  now = (): Date => new Date(this.currentMs);

  /** Returns the current clock position as an ISO 8601 string. */
  iso = (): string => new Date(this.currentMs).toISOString();

  /** Returns a new `Date` offset by `minutes` from the current clock position. */
  plusMinutes(minutes: number): Date {
    return new Date(this.currentMs + minutes * 60_000);
  }

  /** Sets the clock to an exact date or ISO timestamp. */
  set(date: Date | string): void {
    this.currentMs = new Date(date).getTime();
  }

  /** Advances the clock forward (or backward if negative) by `minutes`. */
  advanceMinutes(minutes: number): void {
    this.currentMs += minutes * 60_000;
  }

  /** Advances the clock forward (or backward if negative) by `seconds`. */
  advanceSeconds(seconds: number): void {
    this.currentMs += seconds * 1_000;
  }

  /** Resets the clock back to `initial` or its original constructor timestamp. */
  reset(initial?: Date | string): void {
    this.currentMs = initial ? new Date(initial).getTime() : this.initialMs;
  }
}
