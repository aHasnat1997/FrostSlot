/**
 * Main FrostSlot Cold-Chain Operations Console page implementing the exact
 * 12-column Stitch Bento Grid layout (`max-w-[1440px]`):
 * - Row 1: 3 KPI tiles (8 cols) + Demo tools tile (4 cols)
 * - Row 2: Fleet 2×3 sub-grid (8 cols) + Incidents & Rescue Plans (4 cols, 2 rows)
 * - Row 3: Audit timeline table (8 cols)
 */

import { useEffect, useMemo } from "react";
import { RefreshCw, Snowflake, Thermometer } from "lucide-react";

import { AuditTrailPanel } from "@/components/console/AuditTrailPanel";
import { BookingDrawer } from "@/components/console/BookingDrawer";
import { DemoToolsBar } from "@/components/console/DemoToolsBar";
import { FlashSurgeResultCard } from "@/components/console/FlashSurgeResultCard";
import { FleetKpiRow } from "@/components/console/FleetKpiRow";
import { IncidentRescuePanel } from "@/components/console/IncidentRescuePanel";
import { PartialRescueConfirmDialog } from "@/components/console/PartialRescueConfirmDialog";
import { TruckCard } from "@/components/console/TruckCard";
import { StatusBanner } from "@/components/ui/status-banner";
import { computeFleetMetrics } from "@/lib/fleet-metrics";
import { useConsoleStore } from "@/stores/useConsoleStore";

/**
 * Renders the primary Operations Console page (`/`).
 */
export function ConsolePage() {
  const {
    startupTime,
    trucks,
    incidents,
    activeIncidentId,
    selectedPlanId,
    auditEvents,
    invariants,
    bookingDrawerOpen,
    bookingOutcome,
    demoError,
    resetNotice,
    decisionOutcome,
    partialConfirmOpen,
    serverUnreachable,
    lastDemoSummary,
    lastDemoStatus,
    flashSurgeResult,
    isLoading,
    dismissFlashSurgeResult,
    closeBookingDrawer,
    submitBooking,
    selectPlan,
    requestApprovePlan,
    confirmPartialApproval,
    cancelPartialApproval,
    overrideApprovedPlan,
    confirmPickup,
    replanIncident,
    triggerBreakTruck,
    runFlashSurge,
    runRetryStorm,
    triggerCompetingApproval,
    triggerNoCapacity,
    toggleServerUnreachable,
    resetDemo,
    refreshSnapshot,
    connectRealtime,
  } = useConsoleStore();

  useEffect(() => {
    if (import.meta.env.MODE === "test") return;
    void refreshSnapshot();
    connectRealtime();
  }, [refreshSnapshot, connectRealtime]);

  const referenceNow = useMemo(() => new Date(startupTime), [startupTime]);
  const metrics = useMemo(() => computeFleetMetrics(trucks), [trucks]);
  const openIncidentsCount = useMemo(
    () => incidents.filter((i) => i.status !== "COMPLETED").length,
    [incidents],
  );
  const activeIncident = useMemo(
    () => incidents.find((i) => i.id === activeIncidentId) ?? null,
    [incidents, activeIncidentId],
  );
  const selectedPlan = useMemo(
    () => activeIncident?.plans.find((p) => p.id === selectedPlanId) ?? null,
    [activeIncident, selectedPlanId],
  );

  return (
    <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-5 sm:px-6">
      {serverUnreachable ? (
        <div className="mb-4">
          <StatusBanner
            tone="destructive"
            title="Server Unreachable"
            message="Unable to reach FrostSlot API on port 5050. Displayed fleet capacity may be stale."
            testId="server-unreachable-banner"
            action={
              <button
                type="button"
                onClick={toggleServerUnreachable}
                className="inline-flex items-center gap-1 rounded-sm border border-line bg-surface px-2.5 py-1 text-[12px] font-semibold text-ink hover:bg-background"
              >
                <RefreshCw className="size-3" aria-hidden="true" />
                Reconnect
              </button>
            }
          />
        </div>
      ) : null}

      {demoError ? (
        <div className="mb-4">
          <StatusBanner
            tone="destructive"
            title={demoError.title}
            message={demoError.message}
            testId="demo-error-banner"
          />
        </div>
      ) : null}

      {resetNotice && !bookingOutcome && !bookingDrawerOpen ? (
        <div className="mb-4">
          <StatusBanner
            tone="info"
            title="Demo reset"
            message={resetNotice}
            testId="demo-reset-banner"
          />
        </div>
      ) : null}

      {flashSurgeResult && !bookingDrawerOpen ? (
        <FlashSurgeResultCard result={flashSurgeResult} onDismiss={dismissFlashSurgeResult} />
      ) : null}

      {bookingOutcome && !bookingDrawerOpen ? (
        <div className="mb-4">
          <StatusBanner
            tone={
              bookingOutcome.kind === "BOOKED"
                ? "success"
                : bookingOutcome.kind === "IDEMPOTENT_REPLAY"
                  ? "info"
                  : bookingOutcome.kind === "RATE_LIMITED"
                    ? "warning"
                    : "destructive"
            }
            title={
              bookingOutcome.title ??
              `${bookingOutcome.httpStatus} · ${bookingOutcome.kind.replaceAll("_", " ")}`
            }
            message={bookingOutcome.message}
            testId="console-booking-status"
          />
        </div>
      ) : null}

      <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-12">
        {/* Bento Tiles 1–3: Top KPI Group (8 cols) */}
        <FleetKpiRow
          metrics={metrics}
          invariants={invariants}
          now={referenceNow}
          isLoading={isLoading}
        />

        {/* Bento Tile 4: Demo Tools (4 cols) */}
        <DemoToolsBar
          onFlashSurge={runFlashSurge}
          onRetryStorm={runRetryStorm}
          onBreakTrk03Chilled={() => triggerBreakTruck("TRK-03", "CHILLED")}
          onBreakTrk04Frozen={() => triggerBreakTruck("TRK-04", "FROZEN")}
          onCompetingApproval={triggerCompetingApproval}
          onNoCapacity={triggerNoCapacity}
          onToggleServerUnreachable={toggleServerUnreachable}
          serverUnreachable={serverUnreachable}
          onReset={resetDemo}
          metrics={metrics}
          lastSummary={lastDemoSummary}
          lastDemoStatus={demoError ? "error" : lastDemoStatus}
          hasCompetingTarget={
            activeIncident?.status === "AWAITING_APPROVAL" && activeIncident.plans.length >= 2
          }
        />

        {/* Bento Tile 5: Fleet 2×3 Sub-Grid (8 cols) */}
        <section
          aria-labelledby="fleet-heading"
          className="order-4 flex flex-col gap-4 rounded-md border border-line bg-surface p-4 shadow-sm lg:order-none lg:col-span-8"
        >
          <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
            <div className="flex items-center gap-3">
              <h2
                id="fleet-heading"
                className="font-heading text-[20px] leading-[28px] font-semibold text-ink"
              >
                Fleet
              </h2>
              <span className="text-[13px] leading-[18px] text-muted-ink tabular-nums">
                {trucks.length} units · Departed trucks accept no bookings
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-chilled">
                <Thermometer className="size-3.5" aria-hidden="true" />
                <span>Chilled 2–8°C</span>
              </span>
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-frozen">
                <Snowflake className="size-3.5" aria-hidden="true" />
                <span>Frozen -20°C</span>
              </span>
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-muted-ink">
                <span className="inline-block h-3 w-3 rounded-sm bg-ink" aria-hidden="true" />
                <span>Reserved</span>
              </span>
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-muted-ink">
                <span
                  className="inline-block h-3 w-3 rounded-sm border border-line bg-surface"
                  aria-hidden="true"
                />
                <span>Free</span>
              </span>
            </div>
          </header>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {trucks.map((truck) => (
              <TruckCard key={truck.id} truck={truck} now={referenceNow} />
            ))}
          </div>
        </section>

        {/* Bento Tile 6: Incidents & Rescue Plans (4 cols, 2 rows) */}
        <IncidentRescuePanel
          incident={activeIncident}
          openCount={openIncidentsCount}
          selectedPlanId={selectedPlanId}
          decisionOutcome={decisionOutcome}
          now={referenceNow}
          onSelectPlan={selectPlan}
          onApprove={requestApprovePlan}
          onOverride={overrideApprovedPlan}
          onConfirmPickup={confirmPickup}
          onReplan={replanIncident}
        />

        {/* Bento Tile 7: Audit Timeline (8 cols) */}
        <AuditTrailPanel events={auditEvents} now={referenceNow} />
      </div>

      <BookingDrawer
        open={bookingDrawerOpen}
        trucks={trucks}
        outcome={bookingOutcome}
        referenceDate={referenceNow}
        onClose={closeBookingDrawer}
        onSubmitBooking={submitBooking}
      />

      <PartialRescueConfirmDialog
        open={partialConfirmOpen}
        plan={selectedPlan}
        onCancel={cancelPartialApproval}
        onConfirm={confirmPartialApproval}
      />
    </main>
  );
}
