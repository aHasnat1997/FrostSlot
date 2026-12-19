/**
 * Reusable shadcn-style Badge primitive for zone, health, and lifecycle tags.
 */

import type * as React from "react";
import type { VariantProps } from "class-variance-authority";

import { cva } from "class-variance-authority";

import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-none border px-2 py-0.5 text-[11px] font-medium tracking-tight whitespace-nowrap transition-colors",
  {
    variants: {
      variant: {
        default: "border-transparent bg-primary text-primary-foreground",
        secondary: "border-transparent bg-secondary text-secondary-foreground",
        outline: "border-border text-foreground bg-transparent",
        destructive:
          "border-destructive/40 bg-destructive/15 text-destructive dark:bg-destructive/20",
        success:
          "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
        warning:
          "border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300",
        chilled:
          "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300",
        frozen:
          "border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof badgeVariants> {}

/**
 * Renders a compact status or metadata badge.
 *
 * @param props - Standard span props plus CVA `variant`.
 */
export function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export { badgeVariants };
