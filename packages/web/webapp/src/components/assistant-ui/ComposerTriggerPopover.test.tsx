import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { newConversation } from "../../composer-commands";
import { ComposerTriggerPopover } from "./ComposerTriggerPopover";

it("exposes list selection, count and a disabled reason without allowing pointer execution", () => {
  const confirm = vi.fn();
  const row = { id: "new", command: newConversation, label: "New conversation", detail: "Start a clean thread" };
  const props = { id: "actions", query: { start: 0, end: 1, trigger: "/" as const, query: "" }, confirm };
  const view = render(<ComposerTriggerPopover {...props} active={-1} rows={[{ ...row, disabled: "Wait for idle" }]} />);
  const item = screen.getByRole("option");
  expect(item).toHaveAttribute("aria-disabled", "true");
  expect(item).toHaveTextContent("Wait for idle");
  fireEvent.click(item);
  expect(confirm).not.toHaveBeenCalled();
  view.rerender(<ComposerTriggerPopover {...props} active={0} rows={[row]} />);
  expect(item).toHaveAttribute("aria-selected", "true");
  expect(item.querySelector('[data-command-icon="new"]')).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("1 suggestion available");
  fireEvent.click(item);
  expect(confirm).toHaveBeenCalledWith("new");
});
