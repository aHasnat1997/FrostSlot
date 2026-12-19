/**
 * Stitch-exact New Booking slide-over drawer powered by React Hook Form + Zod.
 * Features two large Temperature Zone cards (Chilled 2–8°C / Frozen -20°C),
 * live "Where your pallets would go" split preview (FR-UI-03), and accessible
 * `role="status"` feedback banner for Booked, Rejected, Rate Limited,
 * Idempotent Replay, and Key Reused outcomes.
 */

import { useMemo } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Check, Snowflake, Thermometer } from "lucide-react";
import * as z from "zod";

import { SideDrawer } from "@/components/ui/side-drawer";
import { StatusBanner, type StatusBannerTone } from "@/components/ui/status-banner";
import { computeBookingPreview, formatClockTime } from "@/lib/fleet-metrics";
import { cn } from "@/lib/utils";
import {
  buildTodayClockIso,
  DEFAULT_DEMO_DEADLINE_TIME,
  DEMO_PARTNERS,
  REGIONAL_HUBS,
} from "@/mocks/seed-data";
import type { BookingOutcome, BookingRequest, Truck } from "@/types/cold-chain";

const bookingFormSchema = z.object({
  partnerId: z.string().min(1, "Partner ID is required"),
  idempotencyKey: z.string().min(1, "Idempotency key is required"),
  originHub: z.string().min(1),
  destinationHub: z.string().min(1),
  zone: z.enum(["CHILLED", "FROZEN"]),
  pallets: z.coerce
    .number()
    .int("Pallets must be a whole number")
    .min(1, "Must book at least 1 pallet"),
  deadlineTime: z.string().regex(/^\d{2}:\d{2}$/, "Use HH:MM format"),
});

type BookingFormValues = z.infer<typeof bookingFormSchema>;

export interface BookingDrawerProps {
  /** Whether the drawer is currently visible. */
  open: boolean;
  /** Current fleet snapshot for live Allocation Preview. */
  trucks: Truck[];
  /** Latest booking outcome banner, if any. */
  outcome: BookingOutcome | null;
  /** Reference startup timestamp for resolving clock deadlines. */
  referenceDate: Date;
  /** Closes the drawer. */
  onClose: () => void;
  /** Submits a validated booking request. */
  onSubmitBooking: (request: BookingRequest) => void;
}

function mapBookingTone(kind: BookingOutcome["kind"]): StatusBannerTone {
  if (kind === "BOOKED") return "success";
  if (kind === "IDEMPOTENT_REPLAY") return "info";
  if (kind === "RATE_LIMITED") return "warning";
  return "destructive";
}

/**
 * Renders the Stitch-exact New Booking Drawer.
 *
 * @param props - Drawer visibility, fleet data, outcome banner, and callbacks.
 */
export function BookingDrawer({
  open,
  trucks,
  outcome,
  referenceDate,
  onClose,
  onSubmitBooking,
}: BookingDrawerProps) {
  const {
    register,
    handleSubmit,
    watch,
    setValue,
    formState: { errors },
  } = useForm<BookingFormValues>({
    resolver: zodResolver(bookingFormSchema) as never,
    defaultValues: {
      partnerId: DEMO_PARTNERS[0],
      idempotencyKey: `bk-${Date.now()}`,
      originHub: "Dhaka",
      destinationHub: "Chattogram",
      zone: "CHILLED",
      pallets: 4,
      deadlineTime: DEFAULT_DEMO_DEADLINE_TIME,
    },
  });

  const watched = watch();
  const sameHub = watched.originHub === watched.destinationHub;

  const { preview, extendedDeadlineIso } = useMemo(() => {
    let spoilageDeadline = buildTodayClockIso(
      referenceDate,
      watched.deadlineTime || DEFAULT_DEMO_DEADLINE_TIME,
    );
    let extendedIso: string | null = null;
    if (
      watched.deadlineTime === DEFAULT_DEMO_DEADLINE_TIME &&
      new Date(spoilageDeadline).getTime() < referenceDate.getTime() + 11 * 3_600_000
    ) {
      spoilageDeadline = new Date(referenceDate.getTime() + 12 * 3_600_000).toISOString();
      extendedIso = spoilageDeadline;
    }
    return {
      preview: computeBookingPreview(trucks, {
        originHub: watched.originHub,
        destinationHub: watched.destinationHub,
        zone: watched.zone,
        pallets: Number(watched.pallets) || 0,
        spoilageDeadline,
      }),
      extendedDeadlineIso: extendedIso,
    };
  }, [trucks, watched, referenceDate]);

  const onValidSubmit = (values: BookingFormValues) => {
    let spoilageDeadline = buildTodayClockIso(referenceDate, values.deadlineTime);
    if (
      values.deadlineTime === DEFAULT_DEMO_DEADLINE_TIME &&
      new Date(spoilageDeadline).getTime() < referenceDate.getTime() + 11 * 3_600_000
    ) {
      spoilageDeadline = new Date(referenceDate.getTime() + 12 * 3_600_000).toISOString();
    }
    onSubmitBooking({
      partnerId: values.partnerId,
      idempotencyKey: values.idempotencyKey,
      originHub: values.originHub,
      destinationHub: values.destinationHub,
      zone: values.zone,
      pallets: values.pallets,
      spoilageDeadline,
    });
  };

  return (
    <SideDrawer
      open={open}
      title="New booking"
      description="Only trucks that have not departed are bookable."
      onClose={onClose}
    >
      <form onSubmit={handleSubmit(onValidSubmit)} className="flex flex-col gap-4">
        {/* Origin & Destination Hubs */}
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="booking-origin" className="text-[12px] font-semibold text-ink">
                Origin hub
              </label>
              <select
                id="booking-origin"
                {...register("originHub")}
                className="rounded-sm border border-line bg-surface px-3 py-2 text-[14px] text-ink focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
              >
                {REGIONAL_HUBS.map((hub) => (
                  <option key={hub} value={hub}>
                    {hub}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="booking-destination" className="text-[12px] font-semibold text-ink">
                Destination hub
              </label>
              <select
                id="booking-destination"
                {...register("destinationHub")}
                className="rounded-sm border border-line bg-surface px-3 py-2 text-[14px] text-ink focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
              >
                {REGIONAL_HUBS.map((hub) => (
                  <option key={hub} value={hub}>
                    {hub}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {sameHub ? (
            <p role="alert" className="text-[13px] text-danger">
              Origin and destination must differ.
            </p>
          ) : null}
        </div>

        {/* Temperature Zone: Two Large Stitch Choice Cards */}
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-[12px] font-semibold text-ink">Temperature zone</legend>
          <div className="grid grid-cols-2 gap-3">
            <label
              className={cn(
                "flex cursor-pointer flex-col gap-1.5 rounded-md p-3.5 transition-colors duration-150",
                watched.zone === "CHILLED"
                  ? "border-2 border-chilled bg-chilled/5"
                  : "border border-line bg-surface hover:bg-background",
              )}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-chilled">
                  <Thermometer className="size-5" aria-hidden="true" />
                  <span className="font-title text-[16px] font-semibold text-ink">Chilled</span>
                </span>
                <input
                  type="radio"
                  value="CHILLED"
                  {...register("zone")}
                  className="accent-chilled"
                />
              </div>
              <span className="text-[14px] font-semibold text-chilled tabular-nums">2–8°C</span>
              <span className="text-[13px] text-muted-ink">Dairy, produce, pharma</span>
            </label>

            <label
              className={cn(
                "flex cursor-pointer flex-col gap-1.5 rounded-md p-3.5 transition-colors duration-150",
                watched.zone === "FROZEN"
                  ? "border-2 border-frozen bg-frozen/5"
                  : "border border-line bg-surface hover:bg-background",
              )}
            >
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-frozen">
                  <Snowflake className="size-5" aria-hidden="true" />
                  <span className="font-title text-[16px] font-semibold text-ink">Frozen</span>
                </span>
                <input
                  type="radio"
                  value="FROZEN"
                  {...register("zone")}
                  className="accent-frozen"
                />
              </div>
              <span className="text-[14px] font-semibold text-frozen tabular-nums">-20°C</span>
              <span className="text-[13px] text-muted-ink">Meat, seafood, ice cream</span>
            </label>
          </div>
        </fieldset>

        {/* Pallets & Spoilage Deadline */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="booking-pallets" className="text-[12px] font-semibold text-ink">
              Number of pallets
            </label>
            <input
              id="booking-pallets"
              type="number"
              min={1}
              step={1}
              {...register("pallets", { valueAsNumber: true })}
              className="rounded-sm border border-line bg-surface px-3 py-2 text-[14px] font-semibold text-ink tabular-nums focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
            />
            {errors.pallets ? (
              <p className="text-[12px] text-danger">{errors.pallets.message}</p>
            ) : null}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="booking-deadline" className="text-[12px] font-semibold text-ink">
              Spoilage deadline
            </label>
            <input
              id="booking-deadline"
              type="time"
              {...register("deadlineTime")}
              className="rounded-sm border border-line bg-surface px-3 py-2 text-[14px] font-semibold text-ink tabular-nums focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
            />
            {extendedDeadlineIso ? (
              <p className="text-[11px] text-muted-ink">
                Auto-extended to next-day {formatClockTime(extendedDeadlineIso)} so evening demo
                trucks remain bookable.
              </p>
            ) : null}
          </div>
        </div>

        {/* Partner ID & Idempotency Key */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="booking-partner" className="text-[12px] font-semibold text-ink">
              Partner ID (X-Partner-Id)
            </label>
            <input
              id="booking-partner"
              type="text"
              list="partner-options"
              {...register("partnerId")}
              className="rounded-sm border border-line bg-surface px-3 py-2 text-[13px] font-semibold text-ink focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
            />
            <datalist id="partner-options">
              {DEMO_PARTNERS.map((partner) => (
                <option key={partner} value={partner} />
              ))}
            </datalist>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="booking-idempotency" className="text-[12px] font-semibold text-ink">
                Idempotency Key
              </label>
              <button
                type="button"
                onClick={() => setValue("idempotencyKey", `bk-${Date.now()}`)}
                className="text-[11px] font-semibold text-primary hover:underline"
              >
                New key
              </button>
            </div>
            <input
              id="booking-idempotency"
              type="text"
              {...register("idempotencyKey")}
              className="rounded-sm border border-line bg-surface px-3 py-2 text-[13px] font-semibold text-ink tabular-nums focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
            />
          </div>
        </div>

        {/* Where your pallets would go (FR-UI-03) */}
        <div
          data-testid="allocation-preview"
          className="flex flex-col gap-2 rounded-md border border-line bg-background/50 p-3.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-semibold text-ink">Where your pallets would go</span>
            <span
              className={cn(
                "inline-flex items-center rounded-sm border bg-surface px-2 py-0.5 text-[13px] font-semibold tabular-nums",
                preview.canFulfill
                  ? "border-success/40 text-success"
                  : "border-danger/40 text-danger",
              )}
            >
              {preview.availableBeforeDeadline} free
            </span>
          </div>

          {preview.plannedAllocations.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {preview.plannedAllocations.map((item) => (
                <div
                  key={item.compartmentId}
                  className="flex items-center justify-between rounded-sm border border-line bg-surface px-2.5 py-1.5 text-[13px] tabular-nums"
                >
                  <span className="font-semibold text-ink">
                    {item.truckId}: {item.allocatedPallets}
                  </span>
                  <span className="text-muted-ink">
                    {item.truckId} · arrives about {formatClockTime(item.estimatedArrivalAt)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {preview.warning ? (
            <p role="alert" className="text-[13px] text-danger">
              {preview.warning}
            </p>
          ) : null}

          <p className="text-[12px] text-muted-ink">Booking is all or nothing.</p>
        </div>

        <button
          type="submit"
          disabled={sameHub}
          className="inline-flex w-full items-center justify-center gap-2 rounded-sm bg-primary px-4 py-2.5 text-[12px] font-semibold text-primary-foreground transition-colors duration-150 ease-out hover:opacity-90 disabled:opacity-50"
        >
          <Check className="size-4" aria-hidden="true" />
          <span>Book pallets</span>
        </button>

        {outcome ? (
          <StatusBanner
            tone={mapBookingTone(outcome.kind)}
            title={`${outcome.httpStatus} · ${outcome.kind.replaceAll("_", " ")}`}
            message={outcome.message}
            testId="booking-result"
            action={
              outcome.kind === "BOOKED" ? (
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-sm border border-line bg-surface px-2.5 py-1 text-[12px] font-semibold text-ink hover:bg-background"
                >
                  Close
                </button>
              ) : undefined
            }
          />
        ) : null}
      </form>
    </SideDrawer>
  );
}
