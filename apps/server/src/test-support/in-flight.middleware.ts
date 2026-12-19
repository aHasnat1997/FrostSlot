import type { NextFunction, Request, Response } from "express";

import { Inject, Injectable, type NestMiddleware } from "@nestjs/common";

/**
 * Tracks concurrent in-flight HTTP requests on `/api/bookings` and `/api/test/slow-probe`
 * so QA concurrency tests can prove real server-side overlap (`observedMaxInFlight >= 90% of N`).
 */
@Injectable()
export class InFlightTracker {
  private current = 0;
  private maxObserved = 0;
  private totalTracked = 0;
  private bookingTxCount = 0;

  enter(): void {
    this.current += 1;
    this.totalTracked += 1;
    if (this.current > this.maxObserved) {
      this.maxObserved = this.current;
    }
  }

  exit(): void {
    this.current = Math.max(0, this.current - 1);
  }

  /** Records a booking transaction opened against PostgreSQL (used by `TC-TRF-02`). */
  recordBookingTx(): void {
    this.bookingTxCount += 1;
  }

  snapshot(): {
    currentInFlight: number;
    maxObservedInFlight: number;
    totalRequests: number;
    bookingTxCount: number;
  } {
    return {
      currentInFlight: this.current,
      maxObservedInFlight: this.maxObserved,
      totalRequests: this.totalTracked,
      bookingTxCount: this.bookingTxCount,
    };
  }

  reset(): void {
    this.current = 0;
    this.maxObserved = 0;
    this.totalTracked = 0;
    this.bookingTxCount = 0;
  }
}

@Injectable()
export class InFlightMiddleware implements NestMiddleware {
  constructor(@Inject(InFlightTracker) private readonly tracker: InFlightTracker) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const url = req.originalUrl || req.url;
    const shouldTrack =
      url.startsWith("/api/bookings") || url.startsWith("/api/test/slow-probe");

    if (!shouldTrack) {
      next();
      return;
    }

    this.tracker.enter();
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        this.tracker.exit();
      }
    };

    res.on("finish", release);
    res.on("close", release);
    next();
  }
}
