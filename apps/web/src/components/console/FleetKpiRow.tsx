/**
 * Top KPI Group (Bento Tiles 1–3, 8 cols, 3 equal-width tiles) matching
 * the Stitch FrostSlot Main Console:
 * 1. Utilization (`48 / 86 reserved, 56%`, Chilled & Frozen split)
 * 2. Free capacity (`38 slots`, chilled/frozen breakdown, excluded failed compartments)
 * 3. Active incident (`38 min to spoilage`, deadline clock, truck/pallets footer)
 */

import { Boxes, CheckCircle2, Snowflake, Thermometer, Timer, Truck as TruckIcon } from "lucide-react";

import { Skeleton } from "@/components/ui/skeleton";
import { formatClockTime, formatSpoilageCountdown } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import type { FleetMetrics, Incident } from "@/types/cold-chain";

export interface FleetKpiRowProps {
  /** Computed fleet capacity and per-zone totals. */
  metrics: FleetMetrics;
  /** Currently focused active incident, or `null` when all compartments are healthy. */
  activeIncident: Incident | null;
  /** Reference clock for countdown and "Now HH:MM" display. */
  now: Date;
  /** Whether to render loading skeletons. */
  isLoading?: boolean;
}

/**
 * Renders the 3-tile KPI Bento row (8 columns on desktop).
 *
 * @param props - Fleet metrics, active incident, reference clock, and loading flag.
 */
export function FleetKpiRow({
  metrics,
  activeIncident,
  now,
  isLoading = false,
}: FleetKpiRowProps) {
  const countdown = activeIncident
    ? formatSpoilageCountdown(activeIncident.spoilageDeadline, now)
    : null;

  return (
    <div className="order-1 grid grid-cols-1 items-stretch gap-4 sm:grid-cols-3 lg:order-none lg:col-span-8">
      {/* Bento Tile 1: Utilization */}
      <section
        aria-label="Fleet utilization"
        data-testid="kpi-reserved"
        className="flex h-full flex-col justify-between gap-3 rounded-md border border-line bg-surface p-4 shadow-sm"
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
        <div className="flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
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
        className="flex h-full flex-col justify-between gap-3 rounded-md border border-line bg-surface p-4 shadow-sm"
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
        <div className="flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
          <span>
            {metrics.failedCompartmentLabels.length > 0
              ? `${metrics.failedCompartmentLabels.join(", ")} excluded`
              : "All compartments healthy"}
          </span>
        </div>
      </section>

      {/* Bento Tile 3: Active incident */}
      <section
        aria-label="Active incident summary"
        data-testid="kpi-incidents"
        className="flex h-full flex-col justify-between gap-3 rounded-md border border-line bg-surface p-4 shadow-sm"
      >
        <div className="flex items-center justify-between">
          <span className="text-[12px] leading-[16px] font-semibold text-muted-ink">
            Active incident
          </span>
          {activeIncident && activeIncident.status !== "COMPLETED" ? (
            <span className="inline-flex items-center gap-1 text-[14px] font-semibold text-danger tabular-nums">
              <Timer className="size-4" aria-hidden="true" />
              <span>{formatClockTime(activeIncident.spoilageDeadline)}</span>
            </span>
          ) : (
            <CheckCircle2 className="size-[18px] text-success" aria-hidden="true" />
          )}
        </div>
        {activeIncident?.status === "COMPLETED" ? (
          <>
            <div className="flex items-baseline gap-2">
              <span className="text-[18px] leading-[24px] font-semibold text-success">
                Cargo rescued
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
              <span className="tabular-nums">
                {activeIncident.truckId} · {activeIncident.zone.toLowerCase()} completed
              </span>
              <span className="text-[12px] font-semibold text-muted-ink tabular-nums">
                Now {formatClockTime(now.toISOString())}
              </span>
            </div>
          </>
        ) : activeIncident && countdown ? (
          <>
            <div className="flex items-baseline gap-2">
              <span
                aria-live="polite"
                className={cn(
                  "text-[18px] leading-[24px] font-semibold tabular-nums",
                  countdown.isUrgent ? "text-danger" : "text-danger",
                )}
              >
                {countdown.minutesRemaining} min to spoilage
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
              <span className="tabular-nums">
                {activeIncident.truckId} · {activeIncident.palletsAtRisk}{" "}
                {activeIncident.zone.toLowerCase()} pallets
              </span>
              <span className="text-[12px] font-semibold text-danger tabular-nums">
                Now {formatClockTime(now.toISOString())}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className="flex items-baseline gap-2">
              <span className="text-[18px] leading-[24px] font-semibold text-success">
                No active incidents
              </span>
            </div>
            <div className="flex items-center justify-between border-t border-line pt-2 text-[13px] text-muted-ink">
              <span>All 12 compartments healthy</span>
              <span className="text-[12px] font-semibold text-muted-ink tabular-nums">
                Now {formatClockTime(now.toISOString())}
              </span>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
