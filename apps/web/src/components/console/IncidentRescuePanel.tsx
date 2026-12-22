/**
 * Bento Tile 6: Incidents & Rescue Plans (4 cols, 2 rows) matching the Stitch
 * FrostSlot Main Console design. Supports No Incidents, AWAITING_APPROVAL
 * (Fastest before Balanced, or Partial Rescue), NO_CAPACITY, APPROVED
 * (with Override Plan & Confirm Pickup), and COMPLETED states.
 */

import {
  AlertCircle,
  Check,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  Shuffle,
} from "lucide-react";

import { StatusBanner, type StatusBannerTone } from "@/components/ui/status-banner";
import { formatClockTime, formatSpoilageCountdown } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import type { DecisionOutcome, Incident } from "@/types/cold-chain";

export interface IncidentRescuePanelProps {
  /** Currently focused incident, or `null` when no incident is open. */
  incident: Incident | null;
  /** Number of open (non-completed) incidents. */
  openCount: number;
  /** Currently selected rescue plan ID. */
  selectedPlanId: string | null;
  /** Latest dispatcher decision banner. */
  decisionOutcome: DecisionOutcome | null;
  /** Reference clock for countdown display. */
  now: Date;
  /** Selects a rescue plan radio option. */
  onSelectPlan: (planId: string) => void;
  /** Approves the selected plan (or opens confirmation modal if partial). */
  onApprove: () => void;
  /** Overrides an approved plan before pickup. */
  onOverride: () => void;
  /** Confirms cargo pickup (`COMPLETED`). */
  onConfirmPickup: () => void;
  /** Re-runs rescue planning for `NO_CAPACITY`. */
  onReplan: () => void;
}

function mapDecisionTone(kind: DecisionOutcome["kind"]): StatusBannerTone {
  if (kind === "APPROVED" || kind === "PICKED_UP" || kind === "OVERRIDDEN") return "success";
  if (kind === "REPLANNED") return "info";
  if (kind === "STALE_PLAN" || kind === "PRECONDITION") return "warning";
  return "destructive";
}

/** Formats the advisor attribution chip for a rescue plan list. */
export function formatAdvisorChip(advisor?: string, advisorModel?: string | null): string {
  if (advisor === "LLM" && advisorModel?.startsWith("gemini/")) {
    return `Ranked by: Gemini (${advisorModel.slice("gemini/".length)})`;
  }
  if (advisor === "LLM" && advisorModel?.startsWith("ollama/")) {
    return `Ranked by: Local LLM (${advisorModel.slice("ollama/".length)})`;
  }
  if (advisor === "LLM" && advisorModel) {
    return `Ranked by: LLM (${advisorModel})`;
  }
  return "Ranked by: Rules (AI unavailable)";
}

/**
 * Renders the 4-column, 2-row Stitch "Incidents" Bento tile.
 *
 * @param props - Active incident, plan selection, outcome banner, and callbacks.
 */
export function IncidentRescuePanel({
  incident,
  openCount,
  selectedPlanId,
  decisionOutcome,
  now,
  onSelectPlan,
  onApprove,
  onOverride,
  onConfirmPickup,
  onReplan,
}: IncidentRescuePanelProps) {
  if (!incident) {
    return (
      <section
        aria-labelledby="incidents-heading"
        className="order-2 flex flex-col justify-between gap-4 rounded-md border border-line bg-surface p-4 shadow-sm lg:order-none lg:col-span-4 lg:row-span-2"
      >
        <div className="flex flex-col gap-3">
          <header className="flex items-center justify-between border-b border-line pb-3">
            <h2
              id="incidents-heading"
              className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
            >
              Incidents
            </h2>
            <span
              role="status"
              className="inline-flex items-center gap-1 rounded-sm border border-success/40 bg-surface px-2 py-0.5 text-[12px] font-semibold text-success"
            >
              <ShieldCheck className="size-3.5" aria-hidden="true" />
              <span>0 open</span>
            </span>
          </header>
          <div className="rounded-md border border-dashed border-line bg-background/50 p-6 text-center text-[13px] text-muted-ink">
            All refrigerated compartments are healthy. Trigger{" "}
            <strong className="text-ink">Break TRK-03 Chilled</strong> (full rescue) or{" "}
            <strong className="text-ink">Break TRK-04 Frozen</strong> (partial rescue) from{" "}
            <strong className="text-ink">Demo tools</strong> to evaluate triage.
          </div>
        </div>
      </section>
    );
  }

  const countdown = formatSpoilageCountdown(incident.spoilageDeadline, now);
  const canApprove = incident.status === "AWAITING_APPROVAL" && Boolean(selectedPlanId);

  return (
    <section
      aria-labelledby="incidents-heading"
      data-testid="incident-panel"
      className="order-2 flex flex-col justify-start gap-4 rounded-md border border-line bg-surface p-4 shadow-sm lg:order-none lg:col-span-4 lg:row-span-2"
    >
      <div className="flex flex-col gap-3">
        <header className="flex items-center justify-between border-b border-line pb-3">
          <h2
            id="incidents-heading"
            className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
          >
            Incidents
          </h2>
          <div className="flex items-center gap-2">
            {incident.status === "COMPLETED" ? (
              <span
                role="status"
                className="inline-flex items-center gap-1 rounded-sm border border-success/40 bg-surface px-2 py-0.5 text-[12px] font-semibold text-success"
              >
                <CheckCircle2 className="size-3.5" aria-hidden="true" />
                <span>Rescued</span>
              </span>
            ) : (
              <span
                aria-live="polite"
                data-testid="spoilage-countdown"
                className={cn(
                  "text-[12px] font-semibold tabular-nums",
                  countdown.isUrgent ? "text-danger" : "text-warning",
                )}
              >
                {countdown.label}
              </span>
            )}
            <span
              role="status"
              className={cn(
                "inline-flex items-center gap-1 rounded-sm border bg-surface px-2 py-0.5 text-[12px] font-semibold",
                openCount > 0
                  ? "border-danger/40 text-danger"
                  : "border-success/40 text-success",
              )}
            >
              <AlertCircle className="size-3.5" aria-hidden="true" />
              <span>{openCount} open</span>
            </span>
          </div>
        </header>

        {incident.status === "NO_CAPACITY" ? (
          <div className="space-y-3 rounded-md border border-danger/40 bg-danger/5 p-4 text-[13px]">
            <p className="font-semibold text-danger">
              NO_CAPACITY — {incident.palletsAtRisk} pallets stranded
            </p>
            <p className="text-muted-ink">
              No healthy compatible compartment can meet the spoilage deadline for{" "}
              {incident.truckId} · {incident.zone}.
            </p>
            <p className="text-[12px] text-muted-ink">
              Next step: free compatible slots on this lane or wait for an incoming healthy truck,
              then click <strong className="text-ink">Replan</strong>.
            </p>
            <button
              type="button"
              onClick={onReplan}
              className="inline-flex items-center gap-1.5 rounded-sm border border-line bg-surface px-3 py-1.5 text-[12px] font-semibold text-ink hover:bg-background"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              <span>Replan</span>
            </button>
          </div>
        ) : (
          <fieldset className="flex flex-col gap-2.5">
            <legend className="mb-1 text-[12px] leading-[16px] font-semibold text-muted-ink">
              {incident.truckId} · {incident.zone} rescue plans ({incident.palletsAtRisk}{" "}
              {incident.palletsAtRisk === 1 ? "pallet" : "pallets"})
            </legend>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                data-testid="advisor-chip"
                className="inline-flex items-center rounded-sm border border-line bg-background px-2 py-0.5 text-[11px] font-semibold text-ink"
              >
                {formatAdvisorChip(incident.plans[0]?.advisor, incident.plans[0]?.advisorModel)}
              </span>
              <span className="text-[11px] text-muted-ink">
                AI only ranks and explains validated plans — human approval required.
              </span>
            </div>

            {incident.plans.map((plan) => {
              const isSelected = selectedPlanId === plan.id;
              const isApproved = plan.status === "APPROVED";

              return (
                <label
                  key={plan.id}
                  data-testid="rescue-plan"
                  className={cn(
                    "block cursor-pointer rounded-md p-3 transition-colors duration-150 ease-out",
                    isSelected
                      ? "border-2 border-primary bg-primary/5"
                      : "border border-line bg-surface hover:bg-background",
                    isApproved && "border-2 border-success bg-success/5",
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="rescue-plan"
                        value={plan.id}
                        checked={isSelected}
                        disabled={incident.status !== "AWAITING_APPROVAL"}
                        onChange={() => onSelectPlan(plan.id)}
                        className="accent-primary"
                      />
                      <span className="font-title text-[16px] leading-[22px] font-semibold text-ink">
                        {plan.strategyLabel}
                      </span>
                    </div>
                    {plan.rank === 1 && plan.isFullRescue ? (
                      <span className="rounded-sm border border-primary/40 bg-surface px-2 py-0.5 text-[12px] font-semibold text-primary">
                        Recommended
                      </span>
                    ) : (
                      <span
                        className={cn(
                          "text-[12px] font-semibold tabular-nums",
                          plan.isFullRescue ? "text-success" : "text-danger",
                        )}
                      >
                        {plan.isFullRescue
                          ? "Full rescue · 0 stranded"
                          : `${plan.strandedPallets} pallets stranded`}
                      </span>
                    )}
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[13px] text-ink">
                    {plan.moves.map((move) => (
                      <span
                        key={move.toCompartmentId}
                        className="rounded-sm border border-line bg-surface px-2 py-0.5 text-[13px] font-semibold tabular-nums"
                      >
                        {move.pallets} → {move.toTruckId}
                      </span>
                    ))}
                    <span className="text-[13px] text-muted-ink tabular-nums">
                      {plan.spareSlotsLeft} spare slots left
                    </span>
                  </div>

                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-primary tabular-nums">
                      Transfer done by{" "}
                      {plan.transferDoneBy.includes("T")
                        ? formatClockTime(plan.transferDoneBy)
                        : plan.transferDoneBy}
                    </span>
                    {plan.rank === 1 && plan.isFullRescue ? (
                      <span className="text-[12px] font-semibold text-success tabular-nums">
                        Full rescue · 0 stranded
                      </span>
                    ) : null}
                  </div>

                  {plan.explanation ? (
                    <p className="mt-1.5 text-[12px] leading-[17px] text-muted-ink">
                      {plan.explanation}
                    </p>
                  ) : null}
                </label>
              );
            })}

            <p className="text-[13px] leading-[18px] text-muted-ink">
              Spare slots left: free compatible slots remaining on the receiving trucks after the
              move. Countdown turns red under 10m.
            </p>
          </fieldset>
        )}
      </div>

      <div
        data-testid="incident-actions"
        className="sticky bottom-0 z-10 flex flex-col gap-2 border-t border-line bg-surface/95 pt-3 backdrop-blur-xs"
      >
        {incident.status === "AWAITING_APPROVAL" ? (
          <button
            type="button"
            disabled={!canApprove}
            onClick={onApprove}
            className="inline-flex w-full items-center justify-center gap-2 rounded-sm bg-primary px-4 py-2.5 text-[12px] font-semibold text-primary-foreground transition-colors duration-150 ease-out hover:opacity-90 disabled:opacity-50"
          >
            <Check className="size-4" aria-hidden="true" />
            <span>Approve</span>
          </button>
        ) : null}

        {incident.status === "APPROVED" ? (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={incident.plans.length < 2}
              onClick={onOverride}
              className="inline-flex items-center justify-center gap-1.5 rounded-sm border border-line bg-surface px-3 py-2 text-[12px] font-semibold text-ink hover:bg-background disabled:opacity-50"
            >
              <Shuffle className="size-3.5" aria-hidden="true" />
              <span>Override Plan</span>
            </button>
            <button
              type="button"
              onClick={onConfirmPickup}
              className="inline-flex items-center justify-center gap-1.5 rounded-sm bg-primary px-3 py-2 text-[12px] font-semibold text-primary-foreground hover:opacity-90"
            >
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
              <span>Confirm Pickup</span>
            </button>
          </div>
        ) : null}

        {incident.status === "COMPLETED" ? (
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              onClick={onOverride}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-sm border border-line bg-surface px-3 py-2 text-[12px] font-semibold text-ink hover:bg-background"
            >
              <Shuffle className="size-3.5" aria-hidden="true" />
              <span>Test Override After Pickup (409)</span>
            </button>
            <p className="text-[12px] text-muted-ink">
              Cargo has been handed off; clicking above verifies late overrides are safely blocked.
            </p>
          </div>
        ) : null}

        {decisionOutcome ? (
          <StatusBanner
            tone={mapDecisionTone(decisionOutcome.kind)}
            title={decisionOutcome.label}
            message={decisionOutcome.message}
            testId="decision-result"
          />
        ) : null}
      </div>
    </section>
  );
}
