/**
 * Structured result card rendered after executing the 200-request Flash Surge
 * demo (U8). Displays concurrency breakdown, 5xx errors, oversold count,
 * p95 latency, and final PostgreSQL reserved vs capacity totals.
 */

import { CheckCircle2, Zap } from "lucide-react";

import type { FlashSurgeResult } from "@/types/cold-chain";

export interface FlashSurgeResultCardProps {
  /** Computed flash surge telemetry and post-surge database totals. */
  result: FlashSurgeResult;
  /** Dismisses the result card. */
  onDismiss?: () => void;
}

/**
 * Renders the accessible Flash Surge metrics card.
 *
 * @param props - Flash surge metrics and optional dismiss handler.
 */
export function FlashSurgeResultCard({ result, onDismiss }: FlashSurgeResultCardProps) {
  const isClean = result.errors5xx === 0 && result.oversold === 0;

  return (
    <section
      role="status"
      aria-live="polite"
      aria-label="Flash surge results"
      data-testid="flash-surge-result"
      className="mb-4 rounded-md border border-line bg-surface p-4 shadow-sm"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
        <div className="flex items-center gap-2">
          <Zap className="size-4 text-primary" aria-hidden="true" />
          <h3 className="font-title text-[15px] font-semibold text-ink">
            Flash surge result ({result.requests} concurrent requests)
          </h3>
          <span
            className={
              isClean
                ? "inline-flex items-center gap-1 rounded-sm border border-success/40 bg-surface px-2 py-0.5 text-[11px] font-semibold text-success"
                : "inline-flex items-center gap-1 rounded-sm border border-danger/40 bg-surface px-2 py-0.5 text-[11px] font-semibold text-danger"
            }
          >
            <CheckCircle2 className="size-3" aria-hidden="true" />
            <span>{isClean ? "Zero oversold" : "Check errors"}</span>
          </span>
        </div>
        <div className="flex items-center gap-3 text-[12px] text-muted-ink tabular-nums">
          <span>
            TRK-06 chilled:{" "}
            <strong className="text-ink">
              {result.laneReserved} / {result.laneCapacity}
            </strong>
          </span>
          <span>
            Fleet:{" "}
            <strong className="text-ink">
              {result.fleetReserved} / {result.fleetCapacity}
            </strong>
          </span>
          {onDismiss ? (
            <button
              type="button"
              onClick={onDismiss}
              className="rounded-sm border border-line bg-surface px-2 py-0.5 text-[11px] font-semibold text-muted-ink hover:bg-background hover:text-ink"
            >
              Dismiss
            </button>
          ) : null}
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <div className="rounded-sm border border-line bg-background/50 px-3 py-2">
          <dt className="text-[11px] font-semibold text-muted-ink">Requests</dt>
          <dd className="text-[16px] font-semibold text-ink tabular-nums">{result.requests}</dd>
        </div>
        <div className="rounded-sm border border-line bg-background/50 px-3 py-2">
          <dt className="text-[11px] font-semibold text-muted-ink">201 Booked</dt>
          <dd className="text-[16px] font-semibold text-success tabular-nums">
            {result.succeeded201}
          </dd>
        </div>
        <div className="rounded-sm border border-line bg-background/50 px-3 py-2">
          <dt className="text-[11px] font-semibold text-muted-ink">409 Rejected</dt>
          <dd className="text-[16px] font-semibold text-ink tabular-nums">{result.rejected409}</dd>
        </div>
        <div className="rounded-sm border border-line bg-background/50 px-3 py-2">
          <dt className="text-[11px] font-semibold text-muted-ink">5xx Errors</dt>
          <dd
            className={
              result.errors5xx === 0
                ? "text-[16px] font-semibold text-success tabular-nums"
                : "text-[16px] font-semibold text-danger tabular-nums"
            }
          >
            {result.errors5xx}
          </dd>
        </div>
        <div className="rounded-sm border border-line bg-background/50 px-3 py-2">
          <dt className="text-[11px] font-semibold text-muted-ink">Oversold</dt>
          <dd
            className={
              result.oversold === 0
                ? "text-[16px] font-semibold text-success tabular-nums"
                : "text-[16px] font-semibold text-danger tabular-nums"
            }
          >
            {result.oversold}
          </dd>
        </div>
        <div className="rounded-sm border border-line bg-background/50 px-3 py-2">
          <dt className="text-[11px] font-semibold text-muted-ink">p95 latency</dt>
          <dd className="text-[16px] font-semibold text-ink tabular-nums">{result.p95Ms} ms</dd>
        </div>
      </dl>

      {result.rateLimited429 > 0 ? (
        <p className="mt-2 text-[12px] text-warning tabular-nums">
          {result.rateLimited429} request(s) returned 429 RATE_LIMITED.
        </p>
      ) : null}
    </section>
  );
}
