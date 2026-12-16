import { waitFor } from "@testing-library/react";
import { userEvent } from "@vitest/browser/context";
import { expect } from "vitest";

/**
 * Presses Tab inside a Base UI modal and waits for its focus trap to finish.
 *
 * Base UI wraps keyboard focus through a visually hidden guard on each side of
 * the popup. Tab first lands on the guard; the trap moves focus to the other
 * end of the popup on the next animation frame. A loaded CI runner can delay
 * that frame past the test's next keypress or assertion. A second Tab from the
 * guard leaves the document, and the trap then pulls focus back. Waiting for
 * the trap's own guard to hand focus on is therefore not a retry.
 *
 * Any other element outside the dialog is a real escape and fails at once,
 * before the next keypress could hide it.
 */
export async function tabInModal(dialog: Element, options?: { shift?: boolean }): Promise<void> {
  await userEvent.tab(options);
  const active = document.activeElement;
  if (dialog.contains(active)) return;
  const ownGuard = active instanceof HTMLElement && active.hasAttribute("data-base-ui-focus-guard")
    && (active.nextElementSibling === dialog || active.previousElementSibling === dialog);
  expect(ownGuard, `Tab moved focus outside the dialog to ${describe(active)}`).toBe(true);
  await waitFor(() => expect(document.activeElement, "the focus guard kept focus").not.toBe(active));
}

function describe(element: Element | null): string {
  if (!element) return "nothing";
  const name = element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 40) ?? "";
  return `<${element.tagName.toLowerCase()}>${name ? ` "${name}"` : ""}`;
}
