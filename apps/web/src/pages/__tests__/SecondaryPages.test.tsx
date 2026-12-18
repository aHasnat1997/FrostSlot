/**
 * Component tests for ShipmentsPage and SystemHealthPage.
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { ShipmentsPage } from "@/pages/ShipmentsPage";
import { SystemHealthPage } from "@/pages/SystemHealthPage";
import { useConsoleStore } from "@/stores/useConsoleStore";

describe("Secondary pages (Shipments & System Health)", () => {
  beforeEach(() => {
    useConsoleStore.getState().resetDemo();
  });

  it("renders persisted shipments and filters by lifecycle status", async () => {
    const user = userEvent.setup();
    render(<ShipmentsPage />);

    expect(screen.getByTestId("shipment-row-SHP-1001")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^STRANDED$/i }));
    expect(screen.getByText(/No shipments match/i)).toBeInTheDocument();
  });

  it("renders all 4 BullMQ queues and retries failed DLQ jobs", async () => {
    const user = userEvent.setup();
    render(<SystemHealthPage />);

    expect(screen.getByTestId("queue-row-alert-processing")).toBeInTheDocument();
    expect(screen.getByTestId("queue-row-rescue-planning")).toBeInTheDocument();
    expect(screen.getByTestId("queue-row-outbox-relay")).toBeInTheDocument();
    expect(screen.getByTestId("queue-row-dead-letter")).toBeInTheDocument();

    expect(screen.getByTestId("failed-job-JOB-DLQ-401")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Retry$/i }));
    expect(screen.queryByTestId("failed-job-JOB-DLQ-401")).not.toBeInTheDocument();
  });
});
