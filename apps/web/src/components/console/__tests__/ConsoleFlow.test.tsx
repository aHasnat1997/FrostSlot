/**
 * Component and interaction tests for the FrostSlot Main Console workflows:
 * KPI computation, Demo tools, full rescue approval, partial rescue confirmation,
 * booking rejection feedback, competing conflict, and NO_CAPACITY replanning.
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { ConsolePage } from "@/pages/ConsolePage";
import { useConsoleStore } from "@/stores/useConsoleStore";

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
});
