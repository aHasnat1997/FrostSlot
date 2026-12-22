/**
 * Top navigation header matching the Stitch FrostSlot Cold Chain Console shell.
 * Includes logo, Console/Shipments/System nav pills, live system status badge,
 * Light/Dark pill switch, Reset demo button, and New booking primary button.
 */

import { Plus, Snowflake } from "lucide-react";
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
  const serverUnreachable = useConsoleStore((s) => s.serverUnreachable);
  const services = useConsoleStore((s) => s.services);
  const incidents = useConsoleStore((s) => s.incidents);
  const realtimeConnected = useConsoleStore((s) => s.realtimeConnected);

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
      <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 sm:px-6 sm:py-3">
        {/* Row 1 (mobile): Brand */}
        <div className="flex items-center gap-2 lg:order-1">
          <span className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary sm:h-8 sm:w-8">
            <Snowflake className="size-4 sm:size-5" aria-hidden="true" />
          </span>
          <span className="font-heading text-[18px] leading-[24px] font-semibold tracking-tight text-ink sm:text-[20px] sm:leading-[28px]">
            FrostSlot
          </span>
        </div>

        {/* Row 1 (mobile right) / End (desktop): Controls */}
        <div className="flex items-center gap-2 lg:order-3">
          <ModeToggle />
          <button
            type="button"
            onClick={openBookingDrawer}
            className="inline-flex items-center justify-center gap-1 rounded-sm bg-primary px-2.5 py-1.5 text-[12px] leading-[16px] font-semibold whitespace-nowrap text-primary-foreground transition-colors duration-150 ease-out hover:opacity-90 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:outline-none sm:gap-1.5 sm:px-4 sm:py-2"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>New booking</span>
          </button>
        </div>

        {/* Row 2 (mobile): Single compact nav + unified status pill */}
        <div className="flex w-full items-center justify-between gap-2 lg:order-2 lg:w-auto lg:flex-1 lg:justify-start lg:gap-4 lg:pl-4">
          <nav aria-label="Primary" className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {NAV_LINKS.map((link) => (
              <NavLink
                key={link.to}
                to={link.to}
                end={link.end}
                className={({ isActive }) =>
                  cn(
                    "rounded-sm px-2 py-1 text-[12px] leading-[16px] font-semibold whitespace-nowrap transition-colors duration-150 ease-out sm:px-3 sm:py-1.5",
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

          <div className="flex min-w-0 items-center gap-2">
            <span
              role="status"
              title={
                realtimeConnected
                  ? `${statusLabel} · Live (Socket.IO)`
                  : `${statusLabel} · Connecting`
              }
              className={cn(
                "inline-flex min-w-0 items-center gap-1.5 rounded-sm border bg-surface px-2 py-0.5 text-[11px] leading-[16px] font-semibold whitespace-nowrap sm:px-2.5 sm:text-[12px]",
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
              <span className="truncate">{statusLabel}</span>
            </span>

            <span
              data-testid="realtime-status"
              title="Socket.IO push connection (zero HTTP polling)"
              className={cn(
                "hidden items-center gap-1.5 rounded-sm border bg-surface px-2 py-0.5 text-[11px] leading-[16px] font-semibold whitespace-nowrap sm:inline-flex",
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
          </div>
        </div>
      </div>
    </header>
  );
}
