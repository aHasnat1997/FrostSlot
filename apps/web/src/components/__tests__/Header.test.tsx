/**
 * Tests for the FrostSlot top navigation Header (U14, U17).
 */

import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import Header from "@/components/header";
import { useConsoleStore } from "@/stores/useConsoleStore";

describe("Header", () => {
  beforeEach(() => {
    useConsoleStore.getState().resetDemo();
  });

  it("U14: keeps New booking and removes duplicate Reset demo button from top bar", () => {
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );

    expect(screen.getByRole("button", { name: /New booking/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reset demo/i })).not.toBeInTheDocument();
  });

  it("U17: hides duplicate secondary Socket.IO pill on narrow mobile viewports", () => {
    render(
      <MemoryRouter>
        <Header />
      </MemoryRouter>,
    );

    const realtimePill = screen.getByTestId("realtime-status");
    expect(realtimePill).toHaveClass("hidden");
    expect(realtimePill).toHaveClass("sm:inline-flex");
  });
});
