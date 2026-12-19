/**
 * Explicit confirmation dialog required before approving a partial rescue plan
 * that leaves cargo stranded (FR-DSP-05, E2E-08).
 */

import { AlertTriangle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import type { RescuePlan } from "@/types/cold-chain";

export interface PartialRescueConfirmDialogProps {
  /** Whether the confirmation modal is open. */
  open: boolean;
  /** The partial rescue plan awaiting explicit human confirmation. */
  plan: RescuePlan | null;
  /** Cancels approval and closes the dialog. */
  onCancel: () => void;
  /** Confirms and executes the partial rescue approval. */
  onConfirm: () => void;
}

/**
 * Renders the high-visibility confirmation modal for partial rescues.
 *
 * @param props - Open flag, selected partial plan, and confirm/cancel callbacks.
 */
export function PartialRescueConfirmDialog({
  open,
  plan,
  onCancel,
  onConfirm,
}: PartialRescueConfirmDialogProps) {
  if (!plan) return null;

  return (
    <ModalDialog
      open={open}
      title={`Confirm Partial Rescue — ${plan.strandedPallets} pallets stranded`}
      description="Full rescue capacity is unavailable before the spoilage deadline."
      onClose={onCancel}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" onClick={onConfirm}>
            Confirm Partial Rescue
          </Button>
        </>
      }
    >
      <div className="space-y-2.5">
        <div className="flex items-start gap-2 border border-destructive/40 bg-destructive/10 p-2.5 text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>
            Approving this plan will move{" "}
            <strong>{plan.moves.reduce((s, m) => s + m.pallets, 0)} pallets</strong> to{" "}
            <strong>{plan.moves.map((m) => m.toTruckId).join(", ")}</strong> and mark{" "}
            <strong>{plan.strandedPallets} pallets stranded</strong>.
          </p>
        </div>
        <p className="text-muted-foreground">
          This decision is atomic and will be recorded in the audit log immediately.
        </p>
      </div>
    </ModalDialog>
  );
}
