/**
 * Accessibility tests for SideDrawer and ModalDialog primitives (U3):
 * Escape-to-close, overlay backdrop click, Tab/Shift+Tab focus trap,
 * and focus restoration to the trigger element on close.
 */

import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ModalDialog } from "@/components/ui/modal-dialog";
import { SideDrawer } from "@/components/ui/side-drawer";

function DrawerHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open drawer
      </button>
      <SideDrawer open={open} title="New booking" onClose={() => setOpen(false)}>
        <input aria-label="First field" />
        <button type="button">Submit</button>
      </SideDrawer>
    </div>
  );
}

function ModalHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open modal
      </button>
      <ModalDialog
        open={open}
        title="Confirm action"
        onClose={() => setOpen(false)}
        footer={
          <>
            <button type="button" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button" onClick={() => setOpen(false)}>
              Confirm
            </button>
          </>
        }
      >
        <p>Body text</p>
      </ModalDialog>
    </div>
  );
}

describe("U3: SideDrawer and ModalDialog accessibility", () => {
  it("SideDrawer closes on Escape, backdrop click, traps Tab/Shift+Tab, and restores focus", async () => {
    const user = userEvent.setup();
    render(<DrawerHarness />);

    const trigger = screen.getByRole("button", { name: "Open drawer" });
    await user.click(trigger);

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    const closeBtn = screen.getByRole("button", { name: "Close drawer" });
    const firstField = screen.getByLabelText("First field");
    const submitBtn = screen.getByRole("button", { name: "Submit" });

    // Focus moved inside the drawer
    expect(closeBtn).toHaveFocus();

    // Tab cycles forward and wraps from last to first
    await user.tab();
    expect(firstField).toHaveFocus();
    await user.tab();
    expect(submitBtn).toHaveFocus();
    await user.tab();
    expect(closeBtn).toHaveFocus();

    // Shift+Tab wraps from first to last
    await user.tab({ shift: true });
    expect(submitBtn).toHaveFocus();

    // Clicking inside the dialog does NOT close it
    await user.click(firstField);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Escape closes and restores focus to trigger
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open and close via backdrop click -> focus restored
    await user.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByTestId("drawer-backdrop"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("ModalDialog closes on Escape, backdrop click, traps Tab/Shift+Tab, and restores focus", async () => {
    const user = userEvent.setup();
    render(<ModalHarness />);

    const trigger = screen.getByRole("button", { name: "Open modal" });
    await user.click(trigger);

    const closeBtn = screen.getByRole("button", { name: "Close dialog" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });

    expect(closeBtn).toHaveFocus();

    await user.tab();
    expect(cancelBtn).toHaveFocus();
    await user.tab();
    expect(confirmBtn).toHaveFocus();
    await user.tab();
    expect(closeBtn).toHaveFocus();

    await user.tab({ shift: true });
    expect(confirmBtn).toHaveFocus();

    // Inner body click does NOT close
    await user.click(screen.getByText("Body text"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Escape closes and restores focus
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    // Re-open and close via backdrop click
    await user.click(trigger);
    await user.click(screen.getByTestId("modal-backdrop"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
