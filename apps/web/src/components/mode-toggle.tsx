/**
 * Stitch-exact Light / Dark pill theme toggle switch with sliding knob.
 */

import { MoonStar, Sun } from "lucide-react";

import { useTheme } from "@/components/theme-provider";

/**
 * Renders the accessible Light Mode / Dark Mode pill switch from the Stitch header.
 */
export function ModeToggle() {
  const { theme, setTheme } = useTheme();
  const isDark = theme === "dark";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={isDark}
      aria-label={isDark ? "Switch to light theme" : "Switch to dark theme"}
      onClick={() => setTheme(isDark ? "light" : "dark")}
      className={
        isDark
          ? "group relative inline-flex h-8 shrink-0 items-center rounded-full border border-line bg-background pr-10 pl-3.5 whitespace-nowrap shadow-[inset_0_2px_5px_rgba(0,0,0,0.55)] transition-colors duration-150 ease-out hover:border-muted-ink/60 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:outline-none"
          : "group relative inline-flex h-8 shrink-0 items-center rounded-full border border-line bg-background pr-3.5 pl-10 whitespace-nowrap shadow-[inset_0_2px_4px_rgba(18,38,58,0.14)] transition-colors duration-150 ease-out hover:border-muted-ink/60 focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:outline-none"
      }
    >
      {isDark ? (
        <>
          <span className="flex flex-col items-start text-[10px] leading-[11px] font-semibold tracking-wider text-muted-ink uppercase">
            <span>Dark</span>
            <span>Mode</span>
          </span>
          <span
            aria-hidden="true"
            className="absolute top-1/2 -right-0.5 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface text-muted-ink shadow-[0_2px_6px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.08)] transition-colors duration-150 group-hover:text-ink"
          >
            <MoonStar className="size-4" />
          </span>
        </>
      ) : (
        <>
          <span
            aria-hidden="true"
            className="absolute top-1/2 -left-0.5 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-line/80 bg-surface text-muted-ink shadow-[0_2px_6px_rgba(18,38,58,0.18),inset_0_1px_0_rgba(255,255,255,0.9)] transition-colors duration-150 group-hover:text-ink"
          >
            <Sun className="size-4" />
          </span>
          <span className="flex flex-col items-start text-[10px] leading-[11px] font-semibold tracking-wider text-muted-ink uppercase">
            <span>Light</span>
            <span>Mode</span>
          </span>
        </>
      )}
    </button>
  );
}
