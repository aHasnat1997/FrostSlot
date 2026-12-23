/**
 * Component and interaction tests for the FrostSlot Main Console workflows:
 * KPI computation, Demo tools, full rescue approval, partial rescue confirmation,
 * booking rejection feedback, competing conflict, and NO_CAPACITY replanning.
 */

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { ConsolePage } from "@/pages/ConsolePage";
import { IncidentRescuePanel } from "@/components/console/IncidentRescuePanel";
import { useConsoleStore } from "@/stores/useConsoleStore";
import type { Incident } from "@/types/cold-chain";

describe("ConsolePage operational workflows", () => {
  beforeEach(() => {
    useConsoleStore.getState().resetDemo();
  });

  it("renders computed KPI totals (48 / 86 and 38) and Demo tools bar", () => {
    render(<ConsolePage />);

    expect(screen.getByTestId("kpi-reserved")).toHaveTextContent("48 / 86");
    expect(screen.getByTestId("kpi-reserved")).toHaveTextContent("Chilled 26 / 52");
    expect(screen.getByTestId("kpi-reserved")).toHaveTextContent("Frozen 22 / 34");
    expect(screen.getByTestId("kpi-free")).toHaveTextContent("38 slots");
    expect(screen.getAllByTestId("pallet-strip")).toHaveLength(12);
    expect(screen.getByRole("region", { name: "Demo tools" })).toBeInTheDocument();
    expect(screen.queryByText(/Test lab/i)).not.toBeInTheDocument();
  });

  it("handles TRK-03 chilled failure with 2 full plans and preserves total reserved on approval", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Break TRK-03 Chilled/i }));

    const plans = screen.getAllByTestId("rescue-plan");
    expect(plans).toHaveLength(2);
    expect(plans[0]).toHaveTextContent("Fastest");
    expect(plans[1]).toHaveTextContent("Balanced");

    await user.click(screen.getByRole("button", { name: /^Approve$/i }));

    expect(screen.getByTestId("decision-result")).toHaveTextContent("Approved");
    expect(screen.getByTestId("kpi-reserved")).toHaveTextContent("48 / 86");
    expect(screen.getAllByTestId("audit-approval")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Override Plan/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Confirm Pickup/i })).toBeInTheDocument();
  });

  it("requires explicit confirmation dialog before approving TRK-04 frozen partial rescue", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Break TRK-04 Frozen/i }));

    const plans = screen.getAllByTestId("rescue-plan");
    expect(plans).toHaveLength(1);
    expect(plans[0]).toHaveTextContent("3 pallets stranded");

    await user.click(screen.getByRole("button", { name: /^Approve$/i }));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Confirm Partial Rescue — 3 pallets stranded");

    await user.click(screen.getByRole("button", { name: /Confirm Partial Rescue/i }));
    expect(screen.getByTestId("decision-result")).toHaveTextContent("Approved");
  });

  it("shows exact rejected booking message in role=status without changing capacity", async () => {
    const user = userEvent.setup();
    useConsoleStore.getState().openBookingDrawer();
    render(<ConsolePage />);

    const palletsInput = screen.getByLabelText(/Number of pallets/i);
    await user.clear(palletsInput);
    await user.type(palletsInput, "50");
    await user.click(screen.getByRole("button", { name: /Book pallets/i }));

    const resultBanner = screen.getByTestId("booking-result");
    expect(resultBanner).toHaveAttribute("role", "status");
    expect(resultBanner).toHaveTextContent("409 INSUFFICIENT_CAPACITY");
    expect(screen.getByTestId("kpi-reserved")).toHaveTextContent("48 / 86");
  });

  it("renders Conflict and NO_CAPACITY operational states cleanly", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Competing Approval/i }));
    expect(screen.getByTestId("decision-result")).toHaveTextContent("409 VERSION_CONFLICT");

    await user.click(screen.getByRole("button", { name: /No Capacity/i }));
    expect(screen.getByTestId("incident-panel")).toHaveTextContent("NO_CAPACITY");
    expect(screen.getByRole("button", { name: /Replan/i })).toBeInTheDocument();
  });

  it("renders AI advisor chip, one-line plan explanation, and human-approval notice", () => {
    const baseIncident: Incident = {
      id: "1",
      truckId: "TRK-03",
      zone: "CHILLED",
      compartmentId: "TRK-03-CHILLED",
      palletsAtRisk: 8,
      spoilageDeadline: "2026-12-21T12:38:00.000Z",
      status: "AWAITING_APPROVAL",
      version: 1,
      approvedPlanId: null,
      createdAt: "2026-12-21T12:00:00.000Z",
      plans: [
        {
          id: "1",
          incidentId: "1",
          rank: 1,
          strategyLabel: "Fastest",
          status: "PROPOSED",
          moves: [{ toTruckId: "TRK-01", toCompartmentId: "TRK-01-CHILLED", pallets: 8 }],
          transferDoneBy: "2026-12-21T12:18:00.000Z",
          spareSlotsLeft: 2,
          isFullRescue: true,
          strandedPallets: 0,
          explanation: "Moves all cargo fastest to protect spoilage window.",
          advisor: "LLM",
          advisorModel: "gemini/gemini-3.8-flash",
        },
      ],
    };

    const noop = () => {};
    const { rerender } = render(
      <IncidentRescuePanel
        incident={baseIncident}
        openCount={1}
        selectedPlanId="1"
        decisionOutcome={null}
        now={new Date("2026-12-21T12:00:00.000Z")}
        onSelectPlan={noop}
        onApprove={noop}
        onOverride={noop}
        onConfirmPickup={noop}
        onReplan={noop}
      />,
    );

    expect(screen.getByTestId("advisor-chip")).toHaveTextContent(
      "Ranked by: Gemini (gemini-3.8-flash)",
    );
    expect(screen.getByTestId("rescue-plan")).toHaveTextContent(
      "Moves all cargo fastest to protect spoilage window.",
    );
    expect(screen.getByText(/only ranks and explains/i)).toBeInTheDocument();

    rerender(
      <IncidentRescuePanel
        incident={{
          ...baseIncident,
          plans: [{ ...baseIncident.plans[0]!, advisor: "LLM", advisorModel: "ollama/qwen2.5:1.5b" }],
        }}
        openCount={1}
        selectedPlanId="1"
        decisionOutcome={null}
        now={new Date("2026-12-21T12:00:00.000Z")}
        onSelectPlan={noop}
        onApprove={noop}
        onOverride={noop}
        onConfirmPickup={noop}
        onReplan={noop}
      />,
    );
    expect(screen.getByTestId("advisor-chip")).toHaveTextContent(
      "Ranked by: Local LLM (qwen2.5:1.5b)",
    );

    rerender(
      <IncidentRescuePanel
        incident={{
          ...baseIncident,
          plans: [{ ...baseIncident.plans[0]!, advisor: "RULES", advisorModel: null }],
        }}
        openCount={1}
        selectedPlanId="1"
        decisionOutcome={null}
        now={new Date("2026-12-21T12:00:00.000Z")}
        onSelectPlan={noop}
        onApprove={noop}
        onOverride={noop}
        onConfirmPickup={noop}
        onReplan={noop}
      />,
    );
    expect(screen.getByTestId("advisor-chip")).toHaveTextContent(
      "Ranked by: Rules (AI unavailable)",
    );
  });

  it("U1: auto-selects newest open incident after Break TRK-03 -> Competing Approval -> Confirm Pickup -> Break TRK-04", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    // Interactive mock sequence
    await user.click(screen.getByRole("button", { name: /Break TRK-03 Chilled/i }));
    expect(screen.getByTestId("incident-panel")).toHaveTextContent("TRK-03 · CHILLED");

    await user.click(screen.getByRole("button", { name: /Competing Approval/i }));
    expect(screen.getByTestId("decision-result")).toHaveTextContent("409 VERSION_CONFLICT");

    await user.click(screen.getByRole("button", { name: /^Approve$/i }));
    await user.click(screen.getByRole("button", { name: /Confirm Pickup/i }));
    expect(screen.getByTestId("decision-result")).toHaveTextContent("Completed");

    await user.click(screen.getByRole("button", { name: /Break TRK-04 Frozen/i }));
    expect(screen.getByTestId("incident-panel")).toHaveTextContent("TRK-04 · FROZEN");

    // Snapshot-based sequence: active incident #1 is COMPLETED and brand-new incident #2 arrives
    const state = useConsoleStore.getState();
    const inc1: Incident = {
      id: "1",
      truckId: "TRK-03",
      zone: "CHILLED",
      compartmentId: "TRK-03-CHILLED",
      palletsAtRisk: 8,
      spoilageDeadline: "2026-12-21T12:38:00.000Z",
      status: "COMPLETED",
      version: 3,
      approvedPlanId: "101",
      createdAt: "2026-12-21T12:00:00.000Z",
      plans: [],
    };
    const inc2: Incident = {
      id: "2",
      truckId: "TRK-04",
      zone: "FROZEN",
      compartmentId: "TRK-04-FROZEN",
      palletsAtRisk: 5,
      spoilageDeadline: "2026-12-21T12:21:00.000Z",
      status: "AWAITING_APPROVAL",
      version: 1,
      approvedPlanId: null,
      createdAt: "2026-12-21T12:05:00.000Z",
      plans: [
        {
          id: "201",
          incidentId: "2",
          rank: 1,
          strategyLabel: "Partial Rescue",
          status: "PROPOSED",
          moves: [{ toTruckId: "TRK-01", toCompartmentId: "TRK-01-FROZEN", pallets: 2 }],
          transferDoneBy: "2026-12-21T12:18:00.000Z",
          spareSlotsLeft: 0,
          isFullRescue: false,
          strandedPallets: 3,
          explanation: "Moves 2 of 5 pallets.",
        },
      ],
    };

    act(() => {
      useConsoleStore.setState({
        incidents: [inc1],
        activeIncidentId: "1",
        selectedPlanId: null,
        decisionOutcome: { kind: "PICKED_UP", label: "Completed", message: "Old pickup notice" },
      });

      useConsoleStore.getState().applySnapshot({
        serverTime: state.startupTime,
        trucks: state.trucks,
        shipments: state.shipments,
        incidents: [inc2, inc1],
        auditEvents: state.auditEvents,
        services: state.services,
        queues: state.queues,
        failedJobs: state.failedJobs,
      });
    });

    const after = useConsoleStore.getState();
    expect(after.activeIncidentId).toBe("2");
    expect(after.selectedPlanId).toBe("201");
    expect(after.decisionOutcome).toBeNull();

    // Background rival incident opening while reviewing an AWAITING_APPROVAL incident must not steal focus (E2E-09)
    const inc3: Incident = { ...inc2, id: "3", truckId: "TRK-RIVAL", zone: "CHILLED" };
    act(() => {
      useConsoleStore.getState().applySnapshot({
        serverTime: state.startupTime,
        trucks: state.trucks,
        shipments: state.shipments,
        incidents: [inc3, inc2, inc1],
        auditEvents: state.auditEvents,
        services: state.services,
        queues: state.queues,
        failedJobs: state.failedJobs,
      });
    });
    expect(useConsoleStore.getState().activeIncidentId).toBe("2");
  });

  it("U2: renders an explicit destructive banner when a demo action fails", () => {
    render(<ConsolePage />);

    act(() => {
      useConsoleStore.setState({
        demoError: {
          title: "Rescue planning timed out",
          message:
            "Alert was stored in PostgreSQL, but the Planner Worker did not produce rescue plans within 8s. Check System Health.",
        },
      });
    });

    const banner = screen.getByTestId("demo-error-banner");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveTextContent("Rescue planning timed out");
    expect(banner).toHaveTextContent("Planner Worker");
  });

  it("U4: uses 'Flash surge complete' banner title and non-Pass badge for warning preconditions", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Flash surge/i }));
    const surgeBanner = screen.getByTestId("console-booking-status");
    expect(surgeBanner).toHaveTextContent("Flash surge complete");
    expect(surgeBanner).not.toHaveTextContent("201 · BOOKED");

    act(() => {
      useConsoleStore.setState({
        lastDemoStatus: "warning",
        lastDemoSummary: "Break TRK-03 Chilled first to create an incident with 2 rescue plans.",
      });
    });

    const demoRegion = screen.getByRole("region", { name: "Demo tools" });
    expect(demoRegion).toHaveTextContent("Action needed");
    expect(demoRegion).not.toHaveTextContent(/\bPass\b/);
  });

  it("U6: wraps Demo tools proof text instead of truncating with ellipsis", () => {
    render(<ConsolePage />);

    const longSummary =
      "Flash Surge: 200 requests processed, 5 bookings succeeded (201), 195 rejected (409 INSUFFICIENT_CAPACITY), 0 errors (5xx), 0 oversold.";
    act(() => {
      useConsoleStore.setState({ lastDemoSummary: longSummary, lastDemoStatus: "pass" });
    });

    const proof = screen.getByTestId("demo-proof-text");
    expect(proof).toHaveTextContent(longSummary);
    expect(proof).not.toHaveClass("truncate");
  });

  it("U7: retry storm shows N-request proof summary and writes one aggregated replay audit row", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Retry storm/i }));

    const banner = screen.getByTestId("console-booking-status");
    expect(banner).toHaveTextContent("IDEMPOTENT REPLAY");
    expect(banner).toHaveTextContent(/10 identical requests → 1 shipment \(SHP-\d+\), 9 replays, 0 double-booked/);

    const proof = screen.getByTestId("demo-proof-text");
    expect(proof).toHaveTextContent(/10 identical requests → 1 shipment \(SHP-\d+\), 9 replays, 0 double-booked/);

    const replayRows = useConsoleStore
      .getState()
      .auditEvents.filter((e) => e.action === "IDEMPOTENT_REPLAY_BATCH");
    expect(replayRows).toHaveLength(1);
    expect(replayRows[0]!.summary).toMatch(/^Idempotent replays ×9 for key bk-retry-\d+\.$/);
  });

  it("U8: runs 200-request flash surge and renders structured result card", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Flash surge/i }));

    const card = screen.getByTestId("flash-surge-result");
    expect(card).toHaveAttribute("role", "status");
    expect(card).toHaveTextContent("200");
    expect(card).toHaveTextContent("5");
    expect(card).toHaveTextContent("195");
    expect(card).toHaveTextContent(/5xx/i);
    expect(card).toHaveTextContent(/Oversold/i);
    expect(card).toHaveTextContent(/p95/i);
    expect(card).toHaveTextContent("8 / 8");
    expect(card).toHaveTextContent("53 / 86");
  });

  it("U10: renders HEALTHY badge once per truck card instead of repeating on healthy compartments", () => {
    render(<ConsolePage />);

    // 6 healthy trucks -> exactly 6 card-level HEALTHY badges (not 18).
    expect(screen.getAllByText(/^HEALTHY$/)).toHaveLength(6);
  });

  it("U11: displays Evacuated · 0/8 and empty hatched slots after failed compartment is rescued", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Break TRK-03 Chilled/i }));
    await user.click(screen.getByRole("button", { name: /^Approve$/i }));

    const compRow = screen.getByTestId("compartment-TRK-03-CHILLED");
    expect(compRow).toHaveTextContent("Evacuated · 0/8");
    expect(compRow).not.toHaveTextContent("FAILED");

    const evacuatedSlots = compRow.querySelectorAll('[data-slot-state="failed-evacuated"]');
    expect(evacuatedSlots).toHaveLength(8);
  });

  it("U12: uses unified 'Spoils at HH:MM · N min left' countdown format", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Break TRK-03 Chilled/i }));
    const pattern = /^Spoils at \d{2}:\d{2} · \d+ min left$/;
    expect(screen.getByTestId("spoilage-countdown").textContent).toMatch(pattern);
  });

  it("U13: replaces Active incident KPI tile with compact Integrity tile", () => {
    render(<ConsolePage />);

    const integrityTile = screen.getByTestId("kpi-integrity");
    expect(integrityTile).toHaveTextContent("Integrity");
    expect(integrityTile).toHaveTextContent(
      "Oversold 0 · Duplicate bookings 0 · Audit gaps 0",
    );
    expect(integrityTile).not.toHaveClass("justify-between");
  });

  it("U15: labels booking drawer deadline as 'Deliver by' with datetime-local input", () => {
    useConsoleStore.getState().openBookingDrawer();
    render(<ConsolePage />);

    const input = screen.getByLabelText("Deliver by");
    expect(input).toHaveAttribute("type", "datetime-local");
    expect(screen.queryByLabelText(/Spoilage deadline/i)).not.toBeInTheDocument();
  });

  it("U16: places rescue action bar directly beneath plans with sticky footer", async () => {
    const user = userEvent.setup();
    render(<ConsolePage />);

    await user.click(screen.getByRole("button", { name: /Break TRK-03 Chilled/i }));
    const panel = screen.getByTestId("incident-panel");
    expect(panel).not.toHaveClass("justify-between");
    const actions = screen.getByTestId("incident-actions");
    expect(actions).toHaveClass("sticky");
    expect(actions).toHaveClass("bottom-0");
  });
});
