import { expect } from "vitest";

/**
 * Checks shared by the Settings suites. They measure what the Settings design
 * system (components/settings/settings-system.css) promises on any page that
 * adopts it, without knowing that page's markup.
 */
export const visible = (element: Element) => {
  if (!element.getClientRects().length) return false;
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.matches("details:not([open])") && !ancestor.querySelector(":scope > summary")?.contains(element)) return false;
    if (ancestor.matches(".sr-only")) return false;
  }
  const style = getComputedStyle(element);
  return style.visibility !== "hidden" && !element.matches(".sr-only");
};
export const surfaces = () => Array.from(document.querySelectorAll<HTMLElement>(".settings-workspace, .settings-screen, .settings-surface")).filter((surface, _, all) => !all.some((other) => other !== surface && other.contains(surface)));
export const describeNode = (element: Element) => `${element.tagName.toLowerCase()}.${typeof element.className === "string" ? element.className.split(" ").join(".") : ""} “${element.textContent?.trim().slice(0, 40)}”`;


/** The type floor: 11px for labels and chips, 12px for anything read as a sentence. */
export function expectReadableType() {
  const small: string[] = [];
  for (const surface of surfaces()) {
    const walker = document.createTreeWalker(surface, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const owner = node.parentElement;
      if (!owner || !node.textContent?.trim() || !visible(owner)) continue;
      // A two-letter monogram is a mark inside a 22px tile, not text to read.
      if (owner.closest(".settings-agent-switch-tile, .settings-logo-tile, option")) continue;
      const size = parseFloat(getComputedStyle(owner).fontSize);
      const sentence = owner.closest(".settings-row-note, .settings-field-note, .settings-section-summary, .settings-notice, p");
      if (size < (sentence ? 12 : 11)) small.push(`${size}px ${describeNode(owner)}`);
    }
  }
  expect(small, "text below the Settings type floor").toEqual([]);
}
