/**
 * Reusable shadcn-style Progress bar for compartment pallet utilization.
 */

import { cn } from "@/lib/utils";

export interface ProgressProps {
  /** Current numeric value (e.g., reserved pallets). */
  value: number;
  /** Maximum numeric value (e.g., compartment capacity). */
  max: number;
  /** Visual tone reflecting compartment health or fullness. */
  tone?: "default" | "chilled" | "frozen" | "warning" | "destructive";
  /** Accessible label describing what the bar measures. */
  ariaLabel: string;
  /** Optional extra CSS classes. */
  className?: string;
}

const TONE_CLASSES: Record<NonNullable<ProgressProps["tone"]>, string> = {
  default: "bg-primary",
  chilled: "bg-sky-500",
  frozen: "bg-indigo-500",
  warning: "bg-amber-500",
  destructive: "bg-destructive",
};

/**
 * Renders an accessible horizontal progress bar clamped between 0% and 100%.
 *
 * @param props - Value, max, tone, and accessible label.
 */
export function Progress({
  value,
  max,
  tone = "default",
  ariaLabel,
  className,
}: ProgressProps) {
  const safeMax = Math.max(1, max);
  const percent = Math.min(100, Math.max(0, Math.round((value / safeMax) * 100)));

  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={max}
      className={cn("h-2 w-full overflow-hidden bg-muted", className)}
    >
      <div
        className={cn("h-full transition-all duration-300", TONE_CLASSES[tone])}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
