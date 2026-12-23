/**
 * Discrete square pallet strip matching the Stitch Fleet card visualization.
 * Renders filled squares for reserved slots, outlined squares for free slots,
 * and diagonally hatched red squares for failed compartments.
 */

import type { CompartmentStatus, Zone } from "@/types/cold-chain";

export interface PalletStripProps {
  /** Number of reserved pallets in this compartment. */
  reserved: number;
  /** Maximum pallet capacity of this compartment. */
  capacity: number;
  /** Temperature zone determining teal (`chilled`) vs indigo (`frozen`) fill. */
  zone: Zone;
  /** Compartment cooling health status (`HEALTHY` or `FAILED`). */
  status: CompartmentStatus;
}

/**
 * Renders one horizontal row of discrete pallet slot squares.
 *
 * @param props - Reserved count, capacity, zone, and compartment health status.
 */
export function PalletStrip({ reserved, capacity, zone, status }: PalletStripProps) {
  const slots = Array.from({ length: capacity }, (_, index) => index);
  const isChilled = zone === "CHILLED";
  const isFailed = status === "FAILED";

  return (
    <div
      className="flex flex-1 flex-wrap items-center gap-1"
      data-testid="pallet-strip"
      data-reserved={reserved}
      data-capacity={capacity}
    >
      {slots.map((slotIndex) => {
        if (isFailed) {
          const isOccupied = slotIndex < reserved;
          return (
            <span
              key={slotIndex}
              data-slot-state={isOccupied ? "failed-occupied" : "failed-evacuated"}
              className={
                isOccupied
                  ? "inline-flex h-3.5 w-3.5 items-center justify-center overflow-hidden rounded-sm border border-danger bg-danger/15"
                  : "inline-flex h-3.5 w-3.5 items-center justify-center overflow-hidden rounded-sm border border-dashed border-danger/50 bg-surface"
              }
            >
              <svg
                className={isOccupied ? "h-3.5 w-3.5 text-danger" : "h-3.5 w-3.5 text-danger/35"}
                viewBox="0 0 16 16"
                aria-hidden="true"
              >
                <line x1="0" y1="16" x2="16" y2="0" stroke="currentColor" strokeWidth="1.5" />
                <line x1="-4" y1="8" x2="8" y2="-4" stroke="currentColor" strokeWidth="1.5" />
                <line x1="8" y1="20" x2="20" y2="8" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </span>
          );
        }

        const isReserved = slotIndex < reserved;
        if (isChilled) {
          return (
            <span
              key={slotIndex}
              className={
                isReserved
                  ? "h-3.5 w-3.5 rounded-sm border border-chilled bg-chilled"
                  : "h-3.5 w-3.5 rounded-sm border border-chilled bg-surface"
              }
            />
          );
        }

        return (
          <span
            key={slotIndex}
            className={
              isReserved
                ? "h-3.5 w-3.5 rounded-sm border border-frozen bg-frozen"
                : "h-3.5 w-3.5 rounded-sm border border-frozen bg-surface"
            }
          />
        );
      })}
    </div>
  );
}
