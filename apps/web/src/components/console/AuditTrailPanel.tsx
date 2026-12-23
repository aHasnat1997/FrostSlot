/**
 * Bento Tile 7: Audit timeline (8 cols) matching the Stitch 4-column table
 * (`Time | Actor | Action | Outcome`) and live status footer bar.
 */

import { formatClockTime } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import type { AuditEvent } from "@/types/cold-chain";

export interface AuditTrailPanelProps {
  /** Chronological audit events (newest first). */
  events: AuditEvent[];
  /** Reference clock displayed in the "Demo clock HH:MM" footer. */
  now: Date;
}

function getOutcomeStyle(action: string): { label: string; className: string } {
  if (action === "RESCUE_APPROVED") return { label: "Approved", className: "text-success" };
  if (action === "BOOKING_CREATED") return { label: "Booked", className: "text-success" };
  if (action === "COOLING_FAILURE" || action === "INCIDENT_OPENED") {
    return { label: "Incident opened", className: "text-danger" };
  }
  if (action === "PLANS_GENERATED") return { label: "Plans ready", className: "text-primary" };
  if (action === "NO_CAPACITY") return { label: "No capacity", className: "text-danger" };
  if (action === "DECISION_CONFLICT" || action === "RESCUE_CONFLICT") {
    return { label: "Conflict (409)", className: "text-danger" };
  }
  if (action === "RESCUE_STALE") return { label: "Stale (409)", className: "text-warning" };
  if (action === "OVERRIDE_BLOCKED") return { label: "Blocked (409)", className: "text-danger" };
  if (action === "RESCUE_OVERRIDDEN") return { label: "Overridden", className: "text-primary" };
  if (action === "CARGO_PICKED_UP" || action === "PICKUP_COMPLETED") {
    return { label: "Completed", className: "text-success" };
  }
  if (action === "IDEMPOTENT_REPLAY_BATCH") {
    return { label: "Replayed", className: "text-primary" };
  }
  return { label: "Recorded", className: "text-primary" };
}

/**
 * Renders the 8-column Stitch "Audit timeline" Bento tile.
 *
 * @param props - Audit events and reference clock.
 */
export function AuditTrailPanel({ events, now }: AuditTrailPanelProps) {
  return (
    <section
      aria-labelledby="audit-heading"
      className="order-5 flex flex-col justify-between overflow-hidden rounded-md border border-line bg-surface shadow-sm lg:order-none lg:col-span-8"
    >
      <div>
        <header className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2
            id="audit-heading"
            className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
          >
            Audit timeline
          </h2>
          <span className="text-[13px] leading-[18px] text-muted-ink tabular-nums">
            {events.length} recent events
          </span>
        </header>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-line bg-background">
                <th scope="col" className="w-24 px-4 py-2 text-[12px] font-semibold text-muted-ink">
                  Time
                </th>
                <th scope="col" className="w-36 px-4 py-2 text-[12px] font-semibold text-muted-ink">
                  Actor
                </th>
                <th scope="col" className="px-4 py-2 text-[12px] font-semibold text-muted-ink">
                  Action
                </th>
                <th scope="col" className="w-36 px-4 py-2 text-[12px] font-semibold text-muted-ink">
                  Outcome
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line bg-surface">
              {events.map((event) => {
                const outcome = getOutcomeStyle(event.action);
                const isApproval = event.action === "RESCUE_APPROVED";
                const isConflict =
                  event.action === "RESCUE_CONFLICT" ||
                  event.action === "RESCUE_STALE" ||
                  event.action === "OVERRIDE_BLOCKED" ||
                  event.action === "DECISION_CONFLICT";
                return (
                  <tr
                    key={event.id}
                    data-testid={
                      isApproval
                        ? "audit-approval"
                        : isConflict
                          ? "audit-conflict"
                          : "audit-event"
                    }
                  >
                    <td className="px-4 py-2 text-[13px] font-semibold text-ink tabular-nums">
                      {formatClockTime(event.createdAt)}
                    </td>
                    <td className="px-4 py-2 text-[13px] text-ink">{event.actor}</td>
                    <td className="px-4 py-2 text-[13px] text-ink">{event.summary}</td>
                    <td className={cn("px-4 py-2 text-[12px] font-semibold", outcome.className)}>
                      {outcome.label}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <footer className="flex items-center justify-between gap-4 border-t border-line bg-background/50 px-4 py-2.5 text-[13px] text-muted-ink">
        <span className="inline-flex items-center gap-2">
          <span className="inline-block h-2 w-2 rounded-full bg-success" aria-hidden="true" />
          <span className="tabular-nums">Updated 2 s ago</span>
        </span>
        <span className="text-[13px] font-semibold text-muted-ink tabular-nums">
          Demo clock {formatClockTime(now.toISOString())}
        </span>
      </footer>
    </section>
  );
}
