import { Dialog } from "@base-ui/react/dialog";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { tabInModal } from "./modal-focus";

// Listeners and timers a case arms are disarmed here, whether or not it passed.
const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.restoreAllMocks();
});

/** A starved compositor: no animation frame runs until the case releases it. */
function holdFrames() {
  const held = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { next += 1; held.set(next, callback); return next; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { held.delete(id); });
  return () => { const due = [...held.values()]; held.clear(); for (const callback of due) callback(performance.now()); };
}

/** Runs `action` 150 ms after the next element takes focus: the trap's guard, in these cases. */
function afterNextFocus(action: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => { timer = setTimeout(action, 150); };
  document.addEventListener("focusin", arm, { once: true });
  disposals.push(() => { document.removeEventListener("focusin", arm); clearTimeout(timer); });
}

async function openSheet() {
  render(<Sheet />);
  const dialog = await screen.findByRole("dialog", { name: "Sample sheet" });
  // Opening focus is itself a frame late; let it land before choosing the start.
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  return dialog;
}

function Sheet() {
  return <>
    <button type="button">Background</button>
    <Dialog.Root open>
      <Dialog.Portal>
        <Dialog.Popup>
          <Dialog.Title>Sample sheet</Dialog.Title>
          <button type="button">First</button>
          <button type="button">Last</button>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}

it("waits for a late focus-trap frame instead of reading the guard as an escape", async () => {
  const dialog = await openSheet();
  const release = holdFrames();
  const last = screen.getByRole("button", { name: "Last" });
  last.focus();
  await userEvent.tab();
  // The state CI saw: focus sits on the trap's guard, outside the popup.
  expect(document.activeElement).toHaveAttribute("data-base-ui-focus-guard");
  expect(dialog.contains(document.activeElement)).toBe(false);
  release();
  expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
  // The same frame, late again: the helper waits for the guard to hand focus on.
  last.focus();
  afterNextFocus(release);
  await tabInModal(dialog);
  expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
});

it("fails when the guard hands focus to the background, even if it would come back", async () => {
  const dialog = await openSheet();
  const release = holdFrames();
  const background = screen.getByRole("button", { name: "Background", hidden: true });
  screen.getByRole("button", { name: "Last" }).focus();
  // A broken trap: the guard gives focus to the page behind the dialog, and
  // the held frame would only then bring it back inside.
  afterNextFocus(() => { background.focus(); release(); });
  await expect(tabInModal(dialog)).rejects.toThrow(/handed focus outside the dialog to <button> "Background"/u);
});

it("fails at once when Tab reaches a control outside the dialog", async () => {
  render(<><div role="dialog" aria-label="Untrapped"><button type="button">Inside</button></div><button type="button">Outside</button></>);
  screen.getByRole("button", { name: "Inside" }).focus();
  await expect(tabInModal(screen.getByRole("dialog", { name: "Untrapped" }))).rejects.toThrow(/outside the dialog to <button> "Outside"/u);
});
