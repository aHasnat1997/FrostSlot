/**
 * Accessible live-region status banner for booking outcomes, rescue decisions,
 * and connectivity warnings. Always renders `role="status"` and `aria-live="polite"`.
 */

import type * as React from "react";

import { AlertCircle, AlertTriangle, CheckCircle2, Info } from "lucide-react";

import { cn } from "@/lib/utils";

export type StatusBannerTone = "info" | "success" | "warning" | "destructive";

export interface StatusBannerProps {
  /** Semantic color and icon tone. */
  tone: StatusBannerTone;
  /** Optional short heading or badge text. */
  title?: string;
  /** Main message content. */
  message: string;
  /** Optional `data-testid` for E2E and unit assertions. */
  testId?: string;
  /** Optional trailing action element (e.g., Replan or Retry button). */
  action?: React.ReactNode;
  /** Optional extra CSS classes. */
  className?: string;
}

const TONE_STYLES: Record<StatusBannerTone, string> = {
  info: "border-sky-500/40 bg-sky-500/10 text-sky-900 dark:text-sky-200",
  success: "border-emerald-500/40 bg-emerald-500/10 text-emerald-900 dark:text-emerald-200",
  warning: "border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200",
  destructive: "border-destructive/40 bg-destructive/10 text-destructive",
};

const TONE_ICONS: Record<StatusBannerTone, React.ComponentType<{ className?: string }>> = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  destructive: AlertCircle,
};

/**
 * Renders an accessible status banner with `role="status"` and `aria-live="polite"`.
 *
 * @param props - Banner tone, message, optional title, testId, and trailing action.
 */
export function StatusBanner({
  tone,
  title,
  message,
  testId,
  action,
  className,
}: StatusBannerProps) {
  const Icon = TONE_ICONS[tone];

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId}
      className={cn(
        "flex items-start justify-between gap-3 border px-3 py-2.5 text-xs",
        TONE_STYLES[tone],
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="space-y-0.5">
          {title ? <p className="font-semibold">{title}</p> : null}
          <p>{message}</p>
        </div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}
