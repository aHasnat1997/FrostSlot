/**
 * Accessible shadcn-style Modal Dialog primitive for high-stakes confirmations
 * such as Partial Rescue approval (FR-DSP-05).
 */

import type * as React from "react";

import { X } from "lucide-react";

import { Button } from "@/components/ui/button";

export interface ModalDialogProps {
  /** Whether the modal is currently open. */
  open: boolean;
  /** Dialog title shown in the header and referenced by `aria-labelledby`. */
  title: string;
  /** Optional subtitle/description. */
  description?: string;
  /** Callback fired when the user dismisses the dialog. */
  onClose: () => void;
  /** Main modal body. */
  children: React.ReactNode;
  /** Footer action buttons. */
  footer?: React.ReactNode;
}

/**
 * Renders a centered modal dialog with backdrop and keyboard/ARIA semantics.
 *
 * @param props - Modal open state, title, body, and footer actions.
 */
export function ModalDialog({
  open,
  title,
  description,
  onClose,
  children,
  footer,
}: ModalDialogProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="frostslot-modal-title"
    >
      <div className="w-full max-w-md border border-border bg-card text-card-foreground shadow-xl">
        <div className="flex items-start justify-between border-b border-border px-4 py-3">
          <div>
            <h2 id="frostslot-modal-title" className="text-sm font-semibold">
              {title}
            </h2>
            {description ? (
              <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={onClose}
            aria-label="Close dialog"
          >
            <X className="size-3.5" />
          </Button>
        </div>
        <div className="px-4 py-3 text-xs">{children}</div>
        {footer ? (
          <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
            {footer}
          </div>
        ) : null}
      </div>
    </div>
  );
}
