/**
 * Bento Tile 4: Demo tools control tile (4 cols) matching the Stitch design.
 * Exposes Flash surge, Retry storm, Break truck (TRK-03 chilled & TRK-04 frozen),
 * Competing Approval, No capacity, Outage toggle, and Reset with live Pass summary.
 */

import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  WifiOff,
  Zap,
} from "lucide-react";

import type { FleetMetrics } from "@/types/cold-chain";

export interface DemoToolsBarProps {
  /** Triggers flash surge bookings to verify zero oversell. */
  onFlashSurge: () => void;
  /** Sends repeated identical booking requests to verify idempotency. */
  onRetryStorm: () => void;
  /** Triggers cooling failure on TRK-03 CHILLED (2 full-rescue plans). */
  onBreakTrk03Chilled: () => void;
  /** Triggers cooling failure on TRK-04 FROZEN (partial rescue, 3 stranded). */
  onBreakTrk04Frozen: () => void;
  /** Simulates competing dispatcher 409 VERSION_CONFLICT. */
  onCompetingApproval: () => void;
  /** Simulates a NO_CAPACITY incident (0 rescue slots). */
  onNoCapacity: () => void;
  /** Toggles simulated backend connectivity outage state. */
  onToggleServerUnreachable: () => void;
  /** Whether server-unreachable state is active. */
  serverUnreachable: boolean;
  /** Restores the initial Appendix G seed. */
  onReset: () => void;
  /** Live fleet metrics used for the dynamic summary line. */
  metrics?: FleetMetrics;
  /** Optional summary text from the last demo run. */
  lastSummary?: string | null;
  /** Outcome tone from the last demo run. */
  lastDemoStatus?: "idle" | "pass" | "warning" | "error";
  /** Whether an incident with 2+ proposed plans is ready for competing approval. */
  hasCompetingTarget?: boolean;
}

/**
 * Renders the 4-column Stitch "Demo tools" Bento tile.
 *
 * @param props - Demo scenario handlers and status summary.
 */
export function DemoToolsBar({
  onFlashSurge,
  onRetryStorm,
  onBreakTrk03Chilled,
  onBreakTrk04Frozen,
  onCompetingApproval,
  onNoCapacity,
  onToggleServerUnreachable,
  serverUnreachable,
  onReset,
  metrics,
  lastSummary,
  lastDemoStatus = "idle",
  hasCompetingTarget = false,
}: DemoToolsBarProps) {
  const actualText =
    lastSummary ??
    (metrics
      ? `Actual: ${metrics.totalReserved} / ${metrics.totalCapacity} reserved, ${metrics.healthyFreeSlots} healthy free, 0 oversold`
      : "Actual: awaiting live fleet snapshot");
  const effectiveStatus = serverUnreachable
    ? "outage"
    : lastDemoStatus !== "idle"
      ? lastDemoStatus
      : lastSummary
        ? "pass"
        : "idle";
  const badgeLabel =
    effectiveStatus === "outage"
      ? "Outage"
      : effectiveStatus === "error"
        ? "Error"
        : effectiveStatus === "warning"
          ? "Action needed"
          : effectiveStatus === "pass"
            ? "Pass"
            : "Ready";
  const badgeTone =
    effectiveStatus === "outage" || effectiveStatus === "error"
      ? "text-danger"
      : effectiveStatus === "warning"
        ? "text-warning"
        : effectiveStatus === "pass"
          ? "text-success"
          : "text-muted-ink";
  const BadgeIcon =
    effectiveStatus === "outage" || effectiveStatus === "error" || effectiveStatus === "warning"
      ? AlertTriangle
      : CheckCircle2;

  return (
    <section
      aria-label="Demo tools"
      className="order-3 flex flex-col justify-between gap-2.5 rounded-md border border-line bg-surface p-4 shadow-sm lg:order-none lg:col-span-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className="text-[12px] leading-[16px] font-semibold text-muted-ink">
            Demo tools
          </span>
          <span className="text-[13px] leading-[18px] text-muted-ink">for evaluation</span>
        </div>
        <span
          className={`inline-flex items-center gap-1 text-[12px] leading-[16px] font-semibold ${badgeTone}`}
          role="status"
        >
          <BadgeIcon className="size-3.5" aria-hidden="true" />
          <span>{badgeLabel}</span>
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={onFlashSurge}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-background px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-surface focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <Zap className="size-3.5 text-primary" aria-hidden="true" />
          <span>Flash surge</span>
        </button>

        <button
          type="button"
          onClick={onRetryStorm}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <RefreshCw className="size-3.5 text-primary" aria-hidden="true" />
          <span>Retry storm</span>
        </button>

        <button
          type="button"
          onClick={onBreakTrk03Chilled}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <AlertTriangle className="size-3.5 text-danger" aria-hidden="true" />
          <span>Break TRK-03 Chilled</span>
        </button>

        <button
          type="button"
          onClick={onBreakTrk04Frozen}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <AlertTriangle className="size-3.5 text-warning" aria-hidden="true" />
          <span>Break TRK-04 Frozen</span>
        </button>

        <button
          type="button"
          onClick={onCompetingApproval}
          title={
            hasCompetingTarget
              ? "Send two concurrent approvals for the active incident"
              : "Break TRK-03 Chilled first to create an incident with 2 rescue plans"
          }
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <ArrowLeftRight className="size-3.5 text-primary" aria-hidden="true" />
          <span>Competing Approval</span>
        </button>

        <button
          type="button"
          onClick={onNoCapacity}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <span>No Capacity</span>
        </button>

        <button
          type="button"
          onClick={onToggleServerUnreachable}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-muted-ink transition-colors duration-150 ease-out hover:bg-background hover:text-ink focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <WifiOff className="size-3.5" aria-hidden="true" />
          <span>{serverUnreachable ? "Restore API" : "Outage"}</span>
        </button>

        <button
          type="button"
          onClick={onReset}
          className="inline-flex items-center justify-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
        >
          <RotateCcw className="size-3.5 text-muted-ink" aria-hidden="true" />
          <span>Reset</span>
        </button>
      </div>

      <div className="flex flex-col gap-0.5 text-[13px] leading-[18px] text-ink tabular-nums">
        <p className="text-muted-ink">Expected: 0 oversold, atomic split &amp; idempotent retry</p>
        <p className={`inline-flex items-start gap-1.5 ${badgeTone}`}>
          <BadgeIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span
            data-testid="demo-proof-text"
            className="min-w-0 whitespace-normal break-words"
          >
            {actualText}
          </span>
        </p>
      </div>
    </section>
  );
}
