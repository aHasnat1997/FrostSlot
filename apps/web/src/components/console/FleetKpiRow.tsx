/**
 * Top KPI Group (Bento Tiles 1–3, 8 cols, 3 equal-width tiles) matching
 * the Stitch FrostSlot Main Console (tightened layout + U13 Integrity tile):
 * 1. Utilization (`48 / 86 reserved, 56%`, Chilled & Frozen split)
 * 2. Free capacity (`38 slots`, chilled/frozen breakdown, excluded failed compartments)
 * 3. Integrity (`Oversold 0 · Duplicate bookings 0 · Audit gaps 0`)
 */

import { AlertTriangle, Boxes, ShieldCheck, Snowflake, Thermometer, Truck as TruckIcon } from "lucide-react";

import { Skeleton } from "@/components/ui/skeleton";
import { formatClockTime } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import type { ConsoleInvariants, FleetMetrics } from "@/types/cold-chain";

export interface FleetKpiRowProps {
  /** Computed fleet capacity and per-zone totals. */
  metrics: FleetMetrics;
  /** Live database integrity check counts from `/api/console/invariants`. */
  invariants: ConsoleInvariants;
  /** Reference clock for "Now HH:MM" display. */
  now: Date;
  /** Whether to render loading skeletons. */
  isLoading?: boolean;
}

/**
 * Renders the 3-tile KPI Bento row (8 columns on desktop).
 *
 * @param props - Fleet metrics, live invariants, reference clock, and loading flag.
 */
export function FleetKpiRow({
  metrics,
  invariants,
  now,
  isLoading = false,
}: FleetKpiRowProps) {
  return (
    <div className="order-1 grid grid-cols-1 items-stretch gap-4 sm:grid-cols-3 lg:order-none lg:col-span-8">
      {/* Bento Tile 1: Utilization */}
      <section
        aria-label="Fleet utilization"
        data-testid="kpi-reserved"
        className="flex h-full flex-col justify-start gap-2 rounded-md border border-line bg-surface p-4 shadow-sm"
      >
        <div className="flex items-center justify-between">
          <span className="text-[12px] leading-[16px] font-semibold text-muted-ink">
            Utilization
          </span>
          <TruckIcon className="size-[18px] text-primary" aria-hidden="true" />
        </div>
        {isLoading ? (
          <Skeleton className="h-6 w-32" />
        ) : (
          <div className="flex items-baseline gap-2">
            <span className="text-[18px] leading-[24px] font-semibold text-ink tabular-nums">
              {metrics.totalReserved} / {metrics.totalCapacity}
            </span>
            <span className="text-[13px] leading-[18px] text-muted-ink tabular-nums">
              reserved, {metrics.utilizationPercent}%
            </span>
          </div>
        )}
        <div className="mt-auto flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
          <span className="inline-flex items-center gap-1 text-[13px] font-semibold text-chilled tabular-nums">
            <Thermometer className="size-3.5" aria-hidden="true" />
            <span>
              Chilled {metrics.chilledReserved} / {metrics.chilledCapacity}
            </span>
          </span>
          <span className="inline-flex items-center gap-1 text-[13px] font-semibold text-frozen tabular-nums">
            <Snowflake className="size-3.5" aria-hidden="true" />
            <span>
              Frozen {metrics.frozenReserved} / {metrics.frozenCapacity}
            </span>
          </span>
        </div>
      </section>

      {/* Bento Tile 2: Free capacity */}
      <section
        aria-label="Free capacity"
        data-testid="kpi-free"
        className="flex h-full flex-col justify-start gap-2 rounded-md border border-line bg-surface p-4 shadow-sm"
      >
        <div className="flex items-center justify-between">
          <span className="text-[12px] leading-[16px] font-semibold text-muted-ink">
            Free capacity
          </span>
          <Boxes className="size-[18px] text-chilled" aria-hidden="true" />
        </div>
        {isLoading ? (
          <Skeleton className="h-6 w-28" />
        ) : (
          <div className="flex items-baseline gap-2">
            <span className="text-[18px] leading-[24px] font-semibold text-ink tabular-nums">
              {metrics.healthyFreeSlots} slots
            </span>
            <span className="text-[13px] leading-[18px] text-muted-ink tabular-nums">
              {metrics.chilledFreeHealthy} chilled · {metrics.frozenFreeHealthy} frozen
            </span>
          </div>
        )}
        <div className="mt-auto flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
          <span>
            {metrics.failedCompartmentLabels.length > 0
              ? `${metrics.failedCompartmentLabels.join(", ")} excluded`
              : "All compartments healthy"}
          </span>
        </div>
      </section>

      {/* Bento Tile 3: Integrity (backed by GET /api/console/invariants) */}
      <section
        aria-label="Database integrity invariants"
        data-testid="kpi-integrity"
        className="flex h-full flex-col justify-start gap-2 rounded-md border border-line bg-surface p-4 shadow-sm"
      >
        <div className="flex items-center justify-between">
          <span className="text-[12px] leading-[16px] font-semibold text-muted-ink">
            Integrity
          </span>
          {invariants.ok ? (
            <ShieldCheck className="size-[18px] text-success" aria-hidden="true" />
          ) : (
            <AlertTriangle className="size-[18px] text-danger" aria-hidden="true" />
          )}
        </div>
        {isLoading ? (
          <Skeleton className="h-6 w-44" />
        ) : (
          <p
            className={cn(
              "text-[14px] leading-[20px] font-semibold tabular-nums",
              invariants.ok ? "text-success" : "text-danger",
            )}
          >
            Oversold {invariants.oversold} · Duplicate bookings {invariants.duplicateBookings} · Audit gaps {invariants.auditGaps}
          </p>
        )}
        <div className="mt-auto flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
          <span>{invariants.ok ? "PostgreSQL verified" : "Invariant violation"}</span>
          <span className="text-[12px] font-semibold text-muted-ink tabular-nums">
            Now {formatClockTime(now.toISOString())}
          </span>
        </div>
      </section>
    </div>
  );
}
