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

/** Touch density: any device that can be touched, whatever its primary pointer. The one query every Settings touch rule uses. */
export const TOUCH_QUERY = "(any-pointer: coarse), (hover: none)";
export const touchDensity = () => matchMedia(TOUCH_QUERY).matches;

/** A computed colour as 0–1 sRGB channels; `color-mix()` results serialise as `color(srgb r g b)`. */
function channels(value: string) {
  const numbers = (value.match(/-?[\d.]+(?:e-?\d+)?/gu) ?? []).map(Number);
  return value.startsWith("color(") ? numbers.slice(0, 3) : numbers.slice(0, 3).map((channel) => channel / 255);
}
const luminance = (value: string) => {
  const [r, g, b] = channels(value).map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
/** WCAG contrast ratio of two opaque computed colours. */
export function contrast(first: string, second: string) {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

/**
 * A bare Settings select draws its own chevron as a background image in its
 * trailing padding. A state or a nested surface may change the fill colour,
 * never the image or the room it is drawn in.
 */
export function expectSelectChevron(select: HTMLElement) {
  expect(select.matches("select.settings-select:not(.cap-select)"), describeNode(select)).toBe(true);
  const drawn = () => {
    const style = getComputedStyle(select);
    expect(style.appearance, describeNode(select)).toBe("none");
    expect(style.backgroundImage, describeNode(select)).toContain("svg");
    expect(style.backgroundRepeat).toBe("no-repeat");
    expect(parseFloat(style.backgroundSize)).toBeGreaterThanOrEqual(14);
    // 14px glyph + 8px inset, clear of the value.
    expect(parseFloat(style.paddingRight), describeNode(select)).toBeGreaterThanOrEqual(24);
    // Not hair-thin, and in a tone that reads on the field: at least 3:1 against its fill.
    const stroke = decodeURIComponent(style.backgroundImage).match(/stroke='(#[0-9a-f]{6})'/u)?.[1];
    expect(Number(decodeURIComponent(style.backgroundImage).match(/stroke-width='([\d.]+)'/u)?.[1])).toBeGreaterThanOrEqual(2);
    expect(stroke).toBeDefined();
    const probe = document.createElement("i"); probe.style.color = stroke!; select.parentElement!.append(probe);
    const tone = getComputedStyle(probe).color; probe.remove();
    expect(contrast(tone, style.backgroundColor), `${stroke} on ${style.backgroundColor}`).toBeGreaterThanOrEqual(3);
  };
  drawn();
  const before = document.activeElement;
  select.focus();
  expect(select).toHaveFocus();
  drawn();
  if (before instanceof HTMLElement) before.focus(); else select.blur();
}

/**
 * Hosted Linux has neither Inter nor a system UI face: text falls back to
 * Liberation Sans and Liberation Mono, which are narrower and sit differently
 * on the line than the fonts on a developer machine. Arial and Courier New
 * have the same metrics as those two and exist on macOS and Windows (on Linux
 * fontconfig maps them to the Liberation faces), so a geometry check can run
 * under the fallback metrics anywhere. Returns the function that restores the
 * console's own fonts.
 */
export function applyMetricFallbackFonts() {
  const root = document.documentElement;
  root.style.setProperty("font-family", "Arial, sans-serif");
  root.style.setProperty("--font-mono", '"Courier New", monospace');
  return restoreConsoleFonts;
}
export function restoreConsoleFonts() {
  document.documentElement.style.removeProperty("font-family");
  document.documentElement.style.removeProperty("--font-mono");
}
