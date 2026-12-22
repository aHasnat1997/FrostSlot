/**
 * Stitch-exact truck card rendered inside the Fleet 2×3 Bento sub-grid.
 * Displays truck ID, departure badge/time, lane subtitle, compartment health
 * badge, and discrete PalletStrip rows for Chilled and Frozen compartments.
 */

import { AlertCircle, CheckCircle2, Snowflake, Thermometer } from "lucide-react";

import { PalletStrip } from "@/components/console/PalletStrip";
import { formatClockTime } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import type { Truck } from "@/types/cold-chain";

export interface TruckCardProps {
  /** Truck data including both Chilled and Frozen compartments. */
  truck: Truck;
  /** Reference clock used for departure formatting. */
  now: Date;
}

/**
 * Renders one refrigerated truck card with discrete pallet strips.
 *
 * @param props - Truck entity and reference clock.
 */
export function TruckCard({ truck }: TruckCardProps) {
  const failedComp = truck.compartments.find((c) => c.status === "FAILED");
  const depClock = formatClockTime(truck.departureAt);

  return (
    <article
      data-testid={`truck-card-${truck.id}`}
      className={cn(
        "flex flex-col gap-3 rounded-md border p-3.5",
        failedComp
          ? "border-danger/50 bg-danger/5"
          : "border-line bg-background/50",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-title text-[16px] leading-[22px] font-semibold text-ink tabular-nums">
              {truck.id}
            </span>
            {truck.departed ? (
              <span className="rounded-sm border border-line bg-surface px-1.5 py-0.5 text-[12px] leading-[16px] font-semibold whitespace-nowrap text-muted-ink">
                Departed (Rescue only)
              </span>
            ) : (
              <span className="text-[13px] leading-[18px] text-muted-ink tabular-nums">
                Departs {depClock}
              </span>
            )}
          </div>
          <span className="text-[13px] leading-[18px] text-muted-ink tabular-nums">
            {truck.originHub} to {truck.destinationHub}
            {truck.departed ? ` · ${depClock}` : ""}
          </span>
        </div>

        {failedComp ? (
          <span
            role="status"
            className="inline-flex items-center gap-1 rounded-sm border border-danger/40 bg-surface px-2 py-0.5 text-[12px] leading-[16px] font-semibold whitespace-nowrap text-danger"
          >
            <AlertCircle className="size-3.5" aria-hidden="true" />
            <span>{failedComp.zone} FAILED</span>
          </span>
        ) : (
          <span
            role="status"
            className="inline-flex items-center gap-1 rounded-sm border border-success/40 bg-surface px-2 py-0.5 text-[12px] leading-[16px] font-semibold whitespace-nowrap text-success"
          >
            <CheckCircle2 className="size-3.5" aria-hidden="true" />
            <span>HEALTHY</span>
          </span>
        )}
      </div>

      <div className="flex flex-col gap-2">
        {truck.compartments.map((comp) => {
          const isChilled = comp.zone === "CHILLED";
          const isFailed = comp.status === "FAILED";
          const ZoneIcon = isChilled ? Thermometer : Snowflake;

          return (
            <div
              key={comp.id}
              data-testid={`compartment-${comp.id}`}
              className="flex items-center justify-between gap-2"
            >
              <ZoneIcon
                className={cn(
                  "size-[15px] shrink-0",
                  isFailed ? "text-danger" : isChilled ? "text-chilled" : "text-frozen",
                )}
                aria-hidden="true"
              />
              <PalletStrip
                reserved={comp.reservedPallets}
                capacity={comp.capacityPallets}
                zone={comp.zone}
                status={comp.status}
              />
              {isFailed && comp.reservedPallets === 0 ? (
                <span className="min-w-10 text-right text-[12px] leading-[16px] font-semibold whitespace-nowrap text-muted-ink tabular-nums">
                  Evacuated · 0/{comp.capacityPallets}
                </span>
              ) : (
                <>
                  {isFailed ? (
                    <span className="text-[12px] leading-[16px] font-semibold text-danger">
                      {comp.status}
                    </span>
                  ) : null}
                  <span
                    className={cn(
                      "min-w-10 text-right text-[14px] leading-[20px] font-semibold tabular-nums",
                      isFailed ? "text-danger" : "text-ink",
                    )}
                  >
                    {comp.reservedPallets}/{comp.capacityPallets}
                  </span>
                </>
              )}
            </div>
          );
        })}
      </div>
    </article>
  );
}
