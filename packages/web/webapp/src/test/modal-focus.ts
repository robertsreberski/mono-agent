import { getConfig } from "@testing-library/react";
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
 * before the next keypress could hide it. So does the guard handing focus to
 * anything outside the dialog. Guard handoffs are recorded from before the
 * keypress, so a handoff and return that both happen before the browser
 * reports the keypress done are still seen.
 */
export async function tabInModal(dialog: Element, options?: { shift?: boolean }): Promise<void> {
  const isOwnGuard = (element: EventTarget | null): element is HTMLElement => element instanceof HTMLElement
    && element.hasAttribute("data-base-ui-focus-guard")
    && (element.nextElementSibling === dialog || element.previousElementSibling === dialog);
  // The first place one of this dialog's guards hands focus to; null if focus left the document.
  let handoff: { destination: Element | null } | undefined;
  let handedOff: (() => void) | undefined;
  const record = (event: FocusEvent) => {
    if (handoff !== undefined || !isOwnGuard(event.target)) return;
    handoff = { destination: event.relatedTarget instanceof Element ? event.relatedTarget : null };
    handedOff?.();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener("focusout", record, true);
  try {
    await userEvent.tab(options);
    if (handoff === undefined) {
      const active = document.activeElement;
      if (dialog.contains(active)) return;
      expect(isOwnGuard(active), `Tab moved focus outside the dialog to ${describe(active)}`).toBe(true);
      await new Promise<void>((resolve, reject) => {
        handedOff = resolve;
        timer = setTimeout(() => reject(new Error("The focus guard kept focus")), getConfig().asyncUtilTimeout);
      });
    }
    const destination = handoff!.destination;
    expect(dialog.contains(destination), `The focus guard handed focus outside the dialog to ${describe(destination)}`).toBe(true);
  } finally {
    document.removeEventListener("focusout", record, true);
    clearTimeout(timer);
  }
}

function describe(element: Element | null): string {
  if (!element) return "nothing";
  const name = element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 40) ?? "";
  return `<${element.tagName.toLowerCase()}>${name ? ` "${name}"` : ""}`;
}
