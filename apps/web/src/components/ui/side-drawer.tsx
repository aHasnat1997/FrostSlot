/**
 * Accessible shadcn-style Side Drawer primitive for the New Booking workflow
 * on desktop (1440px) and tablet (768px) viewports.
 */

import { useRef, type ReactNode } from "react";

import { X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useDialogAccessibility } from "@/components/ui/use-dialog-accessibility";

export interface SideDrawerProps {
  /** Whether the drawer is visible. */
  open: boolean;
  /** Drawer heading text. */
  title: string;
  /** Optional subtitle explaining the drawer action. */
  description?: string;
  /** Callback fired when closing the drawer. */
  onClose: () => void;
  /** Scrollable drawer body content. */
  children: ReactNode;
}

/**
 * Renders a right-aligned slide-over panel with dimmed backdrop.
 *
 * @param props - Drawer visibility, heading, close handler, and children.
 */
export function SideDrawer({
  open,
  title,
  description,
  onClose,
  children,
}: SideDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogAccessibility(open, panelRef, onClose);

  if (!open) return null;

  return (
    <div
      data-testid="drawer-backdrop"
      className="fixed inset-0 z-40 flex justify-end bg-black/50 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="frostslot-drawer-title"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="flex h-full w-full max-w-lg flex-col border-l border-border bg-card text-card-foreground shadow-2xl outline-none"
      >
        <div className="flex items-start justify-between border-b border-border px-5 py-4">
          <div>
            <h2 id="frostslot-drawer-title" className="text-sm font-semibold">
              {title}
            </h2>
            {description ? (
              <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close drawer"
          >
            <X className="size-4" />
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  );
}
