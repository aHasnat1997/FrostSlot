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
              serverUnreachable
                ? "border-danger/40 text-danger"
                : "border-success/40 text-success",
            )}
          >
            <span
              className={cn(
                "inline-block h-2 w-2 shrink-0 rounded-full",
                serverUnreachable ? "bg-danger" : "bg-success",
              )}
              aria-hidden="true"
            />
            <span>
              {serverUnreachable ? "Server unreachable" : "All systems operational"}
            </span>
          </span>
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
