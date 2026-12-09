import { within } from "@testing-library/react";
import { expect } from "vitest";

/** Measure the live controls and hit-test their expanded touch boxes, not the capture copies. */
export function expectFallbackActions(models: HTMLElement, coarse: boolean) {
  const scroller = models.closest<HTMLElement>(".settings-content")!;
  const scrollTop = scroller.scrollTop;
  const rows = within(models).getAllByRole("listitem").filter((row) => row.classList.contains("cap-route"));
  const stacked = models.querySelector<HTMLElement>(".cap-route-editor")!.clientWidth <= 440;
  expect(rows).toHaveLength(2);
  try {
    for (const row of rows) {
      // Move only the Settings scrollport; scrollIntoView can also scroll the
      // runner and clip the Settings header in later screenshots.
      const containerBox = scroller.getBoundingClientRect();
      const rowBox = row.getBoundingClientRect();
      scroller.scrollTop += rowBox.top + rowBox.height / 2 - (containerBox.top + containerBox.height / 2);
      const picker = within(row).getByRole("button", { name: /Fallback \d+ model/ });
      const attempts = within(row).getByRole("textbox", { name: /^Attempts for / });
      const controls = [within(row).getByRole("button", { name: / up$/ }), within(row).getByRole("button", { name: / down$/ }), within(row).getByRole("button", { name: /^Remove / })];
      const attemptBox = attempts.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      const bands = [];
      for (const button of controls) {
        expect(button).toBeVisible(); // End-of-chain arrows remain visible, even when disabled.
        if (!(button as HTMLButtonElement).disabled) expect(getComputedStyle(button).opacity).toBe("1");
        const box = button.getBoundingClientRect();
        expect(box.width).toBe(coarse ? 26 : 28);
        expect(box.width).toBe(box.height);
        expect(box.top + box.height / 2).toBeCloseTo(attemptBox.top + attemptBox.height / 2, 0);
        expect(box.left).toBeGreaterThan(attemptBox.right);
        expect(box.left).toBeGreaterThanOrEqual(Math.max(0, viewport.left));
        expect(box.right).toBeLessThanOrEqual(Math.min(innerWidth, viewport.right));
        expect(box.top).toBeGreaterThanOrEqual(Math.max(0, viewport.top));
        expect(box.bottom).toBeLessThanOrEqual(Math.min(innerHeight, viewport.bottom));
        const icon = button.querySelector("svg")!;
        expect(icon).toBeVisible();
        expect(icon.getBoundingClientRect().width).toBeGreaterThanOrEqual(14);
        expect(icon.getBoundingClientRect().height).toBeGreaterThanOrEqual(14);
        const ink = icon.querySelector("path")!.getBoundingClientRect();
        expect(ink.width).toBeGreaterThanOrEqual(6);
        expect(button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))).toBe(true);
        if (coarse) {
          const pseudo = getComputedStyle(button, "::after");
          expect(pseudo.width).toBe("44px");
          expect(pseudo.height).toBe("44px");
          // Chromium hit-tests the actual pseudo-element pixels back to their owning button.
          const x = box.x + box.width / 2, y = box.y + box.height / 2;
          for (const dx of [-21, 21]) for (const dy of [-21, 21]) {
            expect(button.contains(document.elementFromPoint(x + dx, y + dy))).toBe(true);
          }
          bands.push({ left: x - 22, right: x + 22 });
        }
      }
      if (coarse) {
        for (let i = 1; i < bands.length; i++) expect(bands[i - 1]!.right).toBeLessThanOrEqual(bands[i]!.left);
      }
      // The route row stacks on its own column width (container query), not the window's.
      if (stacked) {
        expect(attemptBox.left).toBeCloseTo(picker.getBoundingClientRect().left, 0);
        expect(attemptBox.top).toBeGreaterThan(picker.getBoundingClientRect().bottom);
      } else {
        expect(attemptBox.top).toBeCloseTo(picker.getBoundingClientRect().top, 0);
        expect(controls[0]!.getBoundingClientRect().left - attemptBox.right).toBeLessThan(80);
      }
    }
  } finally { scroller.scrollTop = scrollTop; }
}

/** Every fallback picker must still show its model name, not only its badge and chevron. */
export function expectFallbackNames(models: HTMLElement) {
  const pickers = within(models).getAllByRole("button", { name: /^Fallback \d+ model$/ });
  expect(pickers.length).toBeGreaterThan(0);
  return pickers.map((picker) => {
    const name = picker.querySelector<HTMLElement>(".model-selector__model-name")!;
    expect(name).toBeVisible();
    const { width } = name.getBoundingClientRect();
    expect(width, `${picker.textContent} name width`).toBeGreaterThan(0);
    // At least the first few characters, or the whole name when it is shorter.
    expect(name.clientWidth, `${picker.textContent} visible name`).toBeGreaterThanOrEqual(Math.min(name.scrollWidth, 48));
    expect(picker.getBoundingClientRect().right).toBeLessThanOrEqual(models.getBoundingClientRect().right + 0.5);
    return { text: name.textContent, width, full: name.scrollWidth };
  });
}
