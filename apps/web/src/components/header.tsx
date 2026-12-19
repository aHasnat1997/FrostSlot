/**
 * Top navigation header matching the Stitch FrostSlot Cold Chain Console shell.
 * Includes logo, Console/Shipments/System nav pills, live system status badge,
 * Light/Dark pill switch, Reset demo button, and New booking primary button.
 */

import { Plus, RotateCcw, Snowflake } from "lucide-react";
import { NavLink } from "react-router";

import { ModeToggle } from "@/components/mode-toggle";
import { cn } from "@/lib/utils";
import { useConsoleStore } from "@/stores/useConsoleStore";

const NAV_LINKS = [
  { to: "/", label: "Console", end: true },
  { to: "/shipments", label: "Shipments", end: false },
  { to: "/system", label: "System", end: false },
] as const;

/**
 * Renders the sticky Stitch-aligned top navigation bar.
 */
export default function Header() {
  const openBookingDrawer = useConsoleStore((s) => s.openBookingDrawer);
  const resetDemo = useConsoleStore((s) => s.resetDemo);
  const serverUnreachable = useConsoleStore((s) => s.serverUnreachable);
  const services = useConsoleStore((s) => s.services);
  const incidents = useConsoleStore((s) => s.incidents);
  const realtimeConnected = useConsoleStore((s) => s.realtimeConnected);
  const rateLimitTokens = useConsoleStore((s) => s.rateLimitTokens);
  const rateLimitMax = useConsoleStore((s) => s.rateLimitMax);

  const openIncidents = incidents.filter((i) => i.status !== "COMPLETED");
  const hasNoCapacity = openIncidents.some((i) => i.status === "NO_CAPACITY");
  const offlineService = services.find((svc) => svc.status === "DOWN");
  const degradedService = services.find((svc) => svc.status === "DEGRADED");

  let statusLabel = "All systems operational";
  let statusTone: "success" | "warning" | "danger" = "success";
  if (serverUnreachable) {
    statusLabel = "Server unreachable";
    statusTone = "danger";
  } else if (offlineService) {
    statusLabel = `Degraded — ${offlineService.name} offline`;
    statusTone = "warning";
  } else if (degradedService) {
    statusLabel = `Degraded — ${degradedService.name}`;
    statusTone = "warning";
  } else if (hasNoCapacity) {
    statusLabel = "Critical — No rescue capacity";
    statusTone = "danger";
  } else if (openIncidents.length > 0) {
    statusLabel = `Incident active (${openIncidents.length} open)`;
    statusTone = "warning";
  }

  return (
    <header className="sticky top-0 z-20 border-b border-line bg-surface">
      <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-3 sm:gap-6">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 text-primary">
              <Snowflake className="size-5" aria-hidden="true" />
            </span>
            <span className="font-heading text-[20px] leading-[28px] font-semibold tracking-tight text-ink">
              FrostSlot
            </span>
          </div>

          <nav aria-label="Primary" className="flex flex-wrap items-center gap-1.5">
            {NAV_LINKS.map((link) => (
              <NavLink
                key={link.to}
                to={link.to}
                end={link.end}
                className={({ isActive }) =>
                  cn(
                    "rounded-sm px-3 py-1.5 text-[12px] leading-[16px] font-semibold transition-colors duration-150 ease-out",
                    isActive
                      ? "border border-primary/30 bg-primary/10 text-primary"
                      : "text-muted-ink hover:bg-background hover:text-ink",
                  )
                }
              >
                {link.label}
              </NavLink>
            ))}
          </nav>

          <span
            role="status"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-sm border bg-surface px-2.5 py-0.5 text-[12px] leading-[16px] font-semibold whitespace-nowrap",
              statusTone === "danger"
                ? "border-danger/40 text-danger"
                : statusTone === "warning"
                  ? "border-warning/40 text-warning"
                  : "border-success/40 text-success",
            )}
          >
            <span
              className={cn(
                "inline-block h-2 w-2 shrink-0 rounded-full",
                statusTone === "danger"
                  ? "bg-danger"
                  : statusTone === "warning"
                    ? "bg-warning"
                    : "bg-success",
              )}
              aria-hidden="true"
            />
            <span>{statusLabel}</span>
          </span>

          <span
            data-testid="realtime-status"
            title="Socket.IO push connection (zero HTTP polling)"
            className={cn(
              "inline-flex items-center gap-1.5 rounded-sm border bg-surface px-2 py-0.5 text-[11px] leading-[16px] font-semibold whitespace-nowrap",
              realtimeConnected
                ? "border-primary/40 text-primary"
                : "border-line text-muted-ink",
            )}
          >
            <span
              className={cn(
                "inline-block h-1.5 w-1.5 shrink-0 rounded-full",
                realtimeConnected ? "bg-primary" : "bg-muted-ink",
              )}
              aria-hidden="true"
            />
            <span>{realtimeConnected ? "Live (Socket.IO)" : "Connecting"}</span>
          </span>

          {rateLimitTokens !== null ? (
            <span
              data-testid="rate-limit-pill"
              title="Per-browser Token Bucket (max 10, +1 token every 10s)"
              className={cn(
                "inline-flex items-center rounded-sm border bg-surface px-2 py-0.5 text-[11px] leading-[16px] font-semibold whitespace-nowrap tabular-nums",
                rateLimitTokens === 0
                  ? "border-danger/40 text-danger"
                  : rateLimitTokens <= 3
                    ? "border-warning/40 text-warning"
                    : "border-line text-muted-ink",
              )}
            >
              Tokens {rateLimitTokens}/{rateLimitMax}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <ModeToggle />
          <button
            type="button"
            onClick={resetDemo}
            className="inline-flex items-center justify-center gap-1.5 rounded-sm border border-line bg-surface px-3 py-2 text-[12px] leading-[16px] font-semibold text-ink transition-colors duration-150 ease-out hover:bg-background focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:outline-none"
          >
            <RotateCcw className="size-3.5 text-muted-ink" aria-hidden="true" />
            <span>Reset demo</span>
          </button>
          <button
            type="button"
            onClick={openBookingDrawer}
            className="inline-flex items-center justify-center gap-1.5 rounded-sm bg-primary px-4 py-2 text-[12px] leading-[16px] font-semibold text-primary-foreground transition-colors duration-150 ease-out hover:opacity-90 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:outline-none"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>New booking</span>
          </button>
        </div>
      </div>
    </header>
  );
}
