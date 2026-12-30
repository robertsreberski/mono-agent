import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { api } from "./api";
import type { SettingsLeaf } from "./mobile-history";
import { CapabilityBrowserPreview } from "./test/CapabilityBrowserPreview";
import { capabilityConsoleStore as store } from "./test/capability-console-store";
import { expandCapability } from "./test/capability-tree-queries";
import { contrast, describeNode, expectReadableType, surfaces, TOUCH_QUERY, touchDensity, visible } from "./test/settings-system-checks";
import { groups, mock } from "./test/subagents-settings-fixture";
import { SettingsSystemCatalog } from "./test/SettingsSystemCatalog";
import "./styles.css";

/**
 * The Settings design system, measured on the real Settings screen with
 * fictional data ("Atlas", twelve invented profiles). It pins the scale the
 * system promises, not one page's pixels:
 *   - one control height per pointer (32px fine, 44px touch) and 16px touch
 *     control type, so a phone never zooms into a field. Touch is any device
 *     that can be touched: the `chromium-hybrid` project runs this file as a
 *     touchscreen laptop (mouse primary, coarse pointer present);
 *   - no text below 11px, and no help text below 12px;
 *   - no horizontal overflow from 320px to 1440px, including the narrow
 *     desktop split;
 *   - a visible focus treatment for every field family, and 44px targets on
 *     touch that do not cover each other.
 *   - every state still drawn in forced colours, and a sticky bar or footer
 *     whose words and actions fit at 320px.
 * `VITE_SETTINGS_DESIGN_SHOTS=<absolute dir>` also writes labelled evidence
 * frames at 1440px (fine pointer) and 390px (coarse pointer), light and dark,
 * plus the narrow unsaved states at 320px.
 */
vi.mock("./console-store", async () => import("./test/capability-console-store"));
declare module "vitest" { export interface ProvidedContext { settingsHybridPointer?: boolean } }
declare module "@vitest/browser/context" { interface BrowserCommands { emulateForcedColors(value: "active" | "none" | null): Promise<void>; mockEvergreenPreview(): Promise<void>; parkPointer(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void> } }

const shots = import.meta.env.VITE_SETTINGS_DESIGN_SHOTS as string | undefined;
const baselineStore = { ...store };
/** Touch density: a phone, a tablet, or a laptop with a touchscreen. */
const coarse = touchDensity;
/** A phone context: the primary pointer is a finger, and the viewport is narrow. */
const phone = () => matchMedia("(pointer: coarse)").matches;
/** A touchscreen laptop: mouse and hover first, with a finger available. */
const hybrid = () => coarse() && !phone();
const controlHeight = () => (coarse() ? 44 : 32);
type Scheme = "light" | "dark";

afterEach(async () => {
  cleanup(); Object.assign(store, baselineStore); vi.restoreAllMocks(); localStorage.clear();
  await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); await commands.emulateForcedColors(null);
});

async function open(leaf: SettingsLeaf | null, width: number, height: number, scheme: Scheme = "light") {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, height);
  await commands.emulateColorScheme(scheme);
  await commands.emulateReducedMotion("reduce");
  mock();
  const identity = store.bootstrap.console;
  Object.assign(store, { bootstrap: { ...store.bootstrap, console: { ...identity, appearance: { name: identity.displayName, theme: identity.theme } } } });
  return render(<CapabilityBrowserPreview width={width} editable synthetic initialLeaf={leaf as SettingsLeaf} settingsGroups={groups} />);
}
/** Evidence is written once per width: 1440px by the fine pointer, 390px (and the named 320px states) by the phone context. */
const captures = (width: number, narrow = false) => Boolean(shots) && !hybrid() && (width === 1440 || width === 390 || (narrow && width === 320)) && (width <= 390) === phone();
async function shot(name: string, width: number, scheme: Scheme, narrow = false) {
  if (!captures(width, narrow)) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shots}/${width}-${scheme}-${name}.png` });
}
/**
 * Dark then light evidence of the current state, ending in the light palette.
 * Without a capture it does nothing: a palette swap restyles and repaints the
 * whole page, and these swaps assert nothing.
 */
async function shotBothSchemes(name: string, width: number, narrow = false) {
  if (!captures(width, narrow)) return;
  await commands.emulateColorScheme("dark");
  await shot(name, width, "dark", narrow);
  await commands.emulateColorScheme("light");
  await shot(name, width, "light", narrow);
}
/** Nothing reaches past its scrollport or the window. */
function expectNoOverflow(width: number) {
  expect(document.documentElement.scrollWidth, "document").toBeLessThanOrEqual(width);
  for (const scroller of document.querySelectorAll<HTMLElement>(".settings-content, .settings-directory-scroll, .sa-sheet-body, .cap-review-body")) {
    if (!visible(scroller)) continue;
    const port = scroller.getBoundingClientRect();
    const wide = Array.from(scroller.querySelectorAll<HTMLElement>("*")).filter((element) => {
      if (!visible(element) || getComputedStyle(element).position === "absolute") return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && (rect.right > port.right + 1 || rect.left < port.left - 1);
    });
    // Name the outermost offenders, not every descendant they drag along.
    expect(wide.filter((element) => !wide.includes(element.parentElement!)).map(describeNode), "elements outside their scrollport").toEqual([]);
    expect(scroller.scrollWidth, describeNode(scroller)).toBeLessThanOrEqual(scroller.clientWidth + 1);
  }
}
/** Every field family shares the pointer's control height; touch fields are 16px. */
function expectControlScale() {
  const fields = surfaces().flatMap((surface) => Array.from(surface.querySelectorAll<HTMLElement>(":is(.cap-input, .cap-select, .settings-input, .settings-select, .model-selector__trigger)"))).filter(visible);
  expect(fields.length).toBeGreaterThan(0);
  for (const field of fields) {
    expect(field.getBoundingClientRect().height, describeNode(field)).toBe(controlHeight());
    if (coarse() && field.matches("input, select")) expect(parseFloat(getComputedStyle(field).fontSize), describeNode(field)).toBeGreaterThanOrEqual(16);
  }
  for (const area of surfaces().flatMap((surface) => Array.from(surface.querySelectorAll<HTMLElement>("textarea"))).filter(visible)) {
    expect(area.getBoundingClientRect().height, describeNode(area)).toBeGreaterThanOrEqual(controlHeight());
    if (coarse()) expect(parseFloat(getComputedStyle(area).fontSize)).toBeGreaterThanOrEqual(16);
  }
}
/**
 * On touch, every enabled control is a 44px target: its drawn box, or its box
 * plus the transparent band it declares. A tap just inside either end of that
 * target must reach the control, so no neighbour covers it.
 */
function expectTouchTargets(root: ParentNode = document) {
  if (!coarse()) return;
  const chrome = ".cap-savebar-dock, .sa-sheet-foot, .cap-review-actions, .settings-header, .sa-sheet-head";
  const scroller = (element: Element) => element.closest<HTMLElement>(".settings-content, .settings-directory-scroll, .sa-sheet-body, .cap-review-body");
  const targets = Array.from(root.querySelectorAll<HTMLElement>(":is(.settings-workspace, .settings-screen, .settings-surface) :is(button, a[href], summary, select, input:not([type=radio]):not(.sr-only), textarea, label.cap-checkbox, .sa-segmented > label, .wake-segment)"))
    .filter((element) => visible(element) && !element.matches(":disabled, [aria-disabled=true]") && !element.closest("[inert], [aria-hidden=true]"));
  expect(targets.length).toBeGreaterThan(0);
  const missed: string[] = [];
  for (const target of targets) {
    // A checkbox or a field answers through its label.
    const owner = target.closest("label") ?? target;
    const port = scroller(target);
    if (port) { const box = owner.getBoundingClientRect(), frame = port.getBoundingClientRect(); port.scrollTop += box.top + box.height / 2 - (frame.top + frame.height / 2); }
    // A segment's radio covers the full track height; the label is only its drawn face.
    const rect = (target.matches(".sa-segmented > label, .wake-segment") ? target.querySelector("input")! : owner).getBoundingClientRect();
    const band = getComputedStyle(target, "::after");
    const banded = band.content !== "none" && band.content !== "normal" && band.display !== "none" && band.position === "absolute";
    const border = parseFloat(getComputedStyle(target).borderTopWidth) || 0;
    const reach = (side: "top" | "bottom") => (banded && owner === target ? Math.max(0, -(parseFloat(band.getPropertyValue(side)) || 0) - border) : 0);
    const top = rect.top - reach("top"), bottom = rect.bottom + reach("bottom");
    if (bottom - top < 43.5) { missed.push(`${describeNode(target)} is ${(bottom - top).toFixed(1)}px tall`); continue; }
    const x = Math.min(innerWidth - 2, Math.max(2, rect.left + rect.width / 2));
    for (const y of [top + 1.5, bottom - 1.5]) {
      const hit = document.elementFromPoint(x, y);
      // A sticky bar may legitimately cover a row that is scrolled behind it.
      if (!hit || (hit.closest(chrome) && !owner.closest(chrome))) continue;
      if (!(owner.contains(hit) || (hit.contains(owner) && hit.matches("label, summary, button")))) missed.push(`${describeNode(target)} at y=${(y - rect.top).toFixed(1)} → ${describeNode(hit)}`);
    }
  }
  expect(missed, "touch targets shorter than 44px or covered by a neighbour").toEqual([]);
}
/**
 * The sticky unsaved bar. Its status sentence is whole and on one line, its
 * actions are inside it and beside nothing they could cover, and the dock
 * under it owns the page down to the edge, so no row shows through.
 */
function expectSaveBar(bar: HTMLElement, sentence: RegExp) {
  const frame = bar.getBoundingClientRect();
  const text = bar.querySelector<HTMLElement>(".settings-savebar-text")!;
  const box = text.getBoundingClientRect();
  expect(text.textContent).toMatch(sentence);
  expect(text.scrollWidth, "status is not cut").toBeLessThanOrEqual(text.clientWidth + 1);
  const lines = new Set<number>();
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // The list of changed sections is supporting detail and may shorten; the count may not.
    if (!node.textContent?.trim() || node.parentElement!.closest(".cap-save-branches")) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    for (const rect of range.getClientRects()) {
      expect(rect.left, node.textContent).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(rect.right, node.textContent).toBeLessThanOrEqual(Math.min(box.right, frame.right) + 0.5);
      lines.add(Math.round(rect.top + rect.height / 2));
    }
  }
  expect(lines.size, "the status sentence stays on one line").toBe(1);
  const actions = Array.from(bar.querySelectorAll<HTMLElement>("button"));
  expect(actions.map((action) => action.textContent)).toEqual(["Discard", "Review changes"]);
  for (const action of actions) {
    const rect = action.getBoundingClientRect();
    expect(rect.height, action.textContent ?? "").toBe(controlHeight());
    expect(rect.left, action.textContent ?? "").toBeGreaterThanOrEqual(frame.left);
    expect(rect.right, action.textContent ?? "").toBeLessThanOrEqual(frame.right + 0.5);
    expect(action.scrollWidth, `${action.textContent} label`).toBeLessThanOrEqual(action.clientWidth + 1);
    expect(rect.left >= box.right - 0.5 || rect.top >= box.bottom - 0.5, `${action.textContent} beside or under the status`).toBe(true);
  }
  expect(actions[1]!.getBoundingClientRect().left).toBeGreaterThanOrEqual(actions[0]!.getBoundingClientRect().right);
  const dock = bar.closest<HTMLElement>(".cap-savebar-dock")!;
  const port = dock.closest<HTMLElement>(".settings-content")!.getBoundingClientRect();
  expect(dock.getBoundingClientRect().bottom, "the dock reaches the edge of the page").toBeGreaterThanOrEqual(port.bottom - 0.5);
  expect(frame.bottom, "the bar is in view").toBeLessThanOrEqual(port.bottom + 0.5);
  const leaks: string[] = [];
  for (const x of [frame.left + 6, frame.left + frame.width / 2, frame.right - 6]) for (let y = frame.top + 2; y < port.bottom - 1; y += 5) {
    const hit = document.elementFromPoint(x, y);
    if (hit && !dock.contains(hit)) leaks.push(`${describeNode(hit)} at ${Math.round(x)},${Math.round(y - frame.top)}`);
  }
  expect(leaks, "rows showing through or under the bar").toEqual([]);
}
function expectSystem(width: number) {
  expectNoOverflow(width);
  expectReadableType();
}

const allWidths = [[320, 720], [360, 780], [390, 844], [901, 800], [1100, 800], [1440, 1000]] as const;
// A touchscreen laptop is a desktop: it runs the desktop widths at touch density.
const widths = allWidths.filter(([width]) => !hybrid() || width > 900);

describe("touch density", () => {
  it("is decided by one query in every Settings stylesheet", () => {
    // A rule that sizes for touch must apply to a touchscreen laptop too. `(hover: none)` alone is allowed: it only clears stuck hover styles.
    const settingsRule = /\.(settings-|cap-|sa-|browser-data|appearance-|usage-|capability-|connect-chrome|host-update-(?!indicator))/u;
    const found: string[] = [], wrong: string[] = [];
    const walk = (rules: CSSRuleList, media: string[]) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) walk(rule.cssRules, [...media, rule.conditionText]);
        else if (rule instanceof CSSStyleRule) {
          const touch = media.filter((condition) => /pointer:\s*coarse/u.test(condition));
          if (!touch.length || !settingsRule.test(rule.selectorText)) continue;
          found.push(rule.selectorText);
          if (!touch.every((condition) => condition.replace(/\s+/gu, " ") === TOUCH_QUERY)) wrong.push(`${touch.join(" / ")} { ${rule.selectorText} }`);
        } else if ("cssRules" in rule) walk((rule as CSSGroupingRule).cssRules, media);
      }
    };
    for (const sheet of document.styleSheets) walk(sheet.cssRules, []);
    expect(found.length).toBeGreaterThan(20);
    expect(wrong, "Settings touch rules that would skip a touchscreen laptop").toEqual([]);
  });

  // Runs wherever the project says it is a touchscreen laptop, so a browser that ignores the emulation fails here.
  it.runIf(inject("settingsHybridPointer") === true || hybrid())("treats a touchscreen laptop as touch: mouse first, 44px controls", async () => {
    expect(["(pointer: fine)", "(hover: hover)", "(any-pointer: coarse)"].filter((query) => !matchMedia(query).matches), "pointer emulation the browser did not apply").toEqual([]);
    expect(hybrid()).toBe(true);
    await open("capabilities", 1440, 1000);
    const identity = await expandCapability("identity");
    const name = within(identity).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    expect(name.getBoundingClientRect().height).toBe(44);
    expect(getComputedStyle(name).fontSize).toBe("16px");
    // Hover still works: this device has a mouse.
    const resting = getComputedStyle(name).borderTopColor;
    await userEvent.hover(name);
    await waitFor(() => expect(getComputedStyle(name).borderTopColor).not.toBe(resting));
  });
});

describe("capabilities: a densely populated form", () => {
  it.each(widths)("keeps one control scale, readable type and no overflow at %ipx", async (width, height) => {
    await open("capabilities", width, height);
    await waitFor(() => expect(document.querySelector(".cap-editor")).not.toBeNull());
    const identity = await expandCapability("identity");
    await expandCapability("model-routes");
    await expandCapability("sessions");
    await expandCapability("runtime-limits");
    const tools = await expandCapability("built-in-tools");
    await within(tools).findByRole("combobox", { name: "Allowed tools" });
    fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: "Atlas Research" } });
    await screen.findByRole("region", { name: "Unsaved changes" });
    expectSystem(width);
    expectControlScale();
    // Label, control and note share one left edge per column; the aside sits on the label's line.
    const field = within(identity).getByRole("textbox", { name: "Name" }).closest<HTMLElement>(".cap-editor-field")!;
    const key = field.querySelector(".cap-field-key")!.getBoundingClientRect();
    const control = within(field).getByRole("textbox", { name: "Name" }).getBoundingClientRect();
    const note = field.querySelector(".cap-editor-note")!.getBoundingClientRect();
    expect(note.left).toBeCloseTo(control.left, 0);
    const aside = field.querySelector(".cap-field-aside")!.getBoundingClientRect();
    expect(aside.top + aside.height / 2).toBeCloseTo(key.top + key.height / 2, 0);
    // The field grid follows the page's own width: side by side above 700px, stacked at or below it.
    const sideBySide = document.querySelector(".settings-page")!.clientWidth > 700;
    expect(sideBySide).toBe(width >= 1440);
    if (sideBySide) expect(key.top + key.height / 2).toBeCloseTo(control.top + control.height / 2, 0);
    else expect(control.top).toBeGreaterThanOrEqual(key.bottom);
    // Dirty is a state of the row, not a different row.
    expect(field).toHaveClass("is-dirty");
    expect(getComputedStyle(field, "::before").backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
    expectTouchTargets(document.querySelector(".settings-page")!);
    const scroller = document.querySelector<HTMLElement>(".settings-content")!;
    scroller.scrollTop = 0;
    const bar = screen.getByRole("region", { name: "Unsaved changes" });
    expectSaveBar(bar, /^1 unsaved change/u);
    await shot("capabilities-dense-form-unsaved", width, "light", true);
    scroller.scrollTop += tools.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
    expectSaveBar(bar, /^1 unsaved change/u);
    await shot("capabilities-tools-tokens", width, "light");
    // The dark palette is evidence only: nothing below reads a colour, and the
    // dark tokens change no geometry. Without a capture the page stays light,
    // since a swap restyles every element of this dense form (under reduced
    // motion each one starts a transition) and slows each later layout read.
    const dark = captures(width, true);
    if (dark) await commands.emulateColorScheme("dark");
    await shot("capabilities-tools-tokens", width, "dark");
    scroller.scrollTop = 0;
    await shot("capabilities-dense-form-unsaved", width, "dark", true);
    // The longest status: a count and what must be fixed before Review.
    fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: " " } });
    await userEvent.click(within(bar).getByRole("button", { name: "Review changes" }));
    await userEvent.click(await screen.findByRole("button", { name: "Back to edits" }));
    const blocked = await screen.findByRole("region", { name: "Unsaved changes" });
    await waitFor(() => expect(blocked).toHaveTextContent("1 unsaved change · 1 to fix"));
    scroller.scrollTop = 0;
    expectSaveBar(blocked, /^1 unsaved change · 1 to fix/u);
    expectNoOverflow(width);
    expectTouchTargets(blocked);
    await shot("capabilities-unsaved-with-issue", width, "dark", true);
    if (dark) await commands.emulateColorScheme("light");
    await shot("capabilities-unsaved-with-issue", width, "light", true);
  });

  it("shows a deliberate state for focus, invalid, default and disabled fields", async () => {
    const width = phone() ? 390 : 1440;
    await open("capabilities", width, 1000);
    const identity = await expandCapability("identity");
    const sessions = await expandCapability("sessions");
    const name = within(identity).getByRole<HTMLInputElement>("textbox", { name: "Name" });
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    const resting = getComputedStyle(name);
    const restingBorder = resting.borderTopColor, restingFill = resting.backgroundColor;
    // Focus: the composer's treatment. Raised fill, accent hairline, soft ring; never the default outline.
    name.focus();
    const focused = getComputedStyle(name);
    expect(focused.outlineStyle).toBe("none");
    expect(focused.boxShadow).not.toBe("none");
    expect(focused.borderTopColor).not.toBe(restingBorder);
    expect(focused.backgroundColor).not.toBe(restingFill);
    expect(accent).not.toBe("");
    // Invalid: an empty required name turns the hairline to the danger tone and says why.
    fireEvent.change(name, { target: { value: " " } });
    await waitFor(() => expect(name).toHaveAttribute("aria-invalid", "true"));
    name.blur();
    const danger = getComputedStyle(name).borderTopColor;
    expect(danger).not.toBe(restingBorder);
    // The danger hairline stays while the pointer is over the field on the way to fixing it.
    if (!phone()) {
      await userEvent.hover(name);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(name.matches(":hover")).toBe(true);
      expect(getComputedStyle(name).borderTopColor).toBe(danger);
      await commands.parkPointer();
    }
    // Default / inherited: an unset checkbox is the neutral dash, not an accent tick.
    const mixed = Array.from(sessions.querySelectorAll<HTMLInputElement>("input[type=checkbox]")).find((box) => box.indeterminate);
    if (mixed) {
      expect(mixed).toHaveAttribute("aria-checked", "mixed");
      const box = getComputedStyle(mixed);
      expect(box.appearance).toBe("none");
      expect(parseFloat(box.width)).toBeGreaterThanOrEqual(18);
      expect(getComputedStyle(mixed, "::before").width).not.toBe("auto");
    }
    // Keyboard: Tab walks the form in order and each stop is a drawn control.
    if (!phone()) {
      name.focus();
      const stops: Element[] = [];
      for (let i = 0; i < 8; i += 1) {
        await userEvent.tab();
        const stop = document.activeElement!;
        stops.push(stop);
        expect(stop.closest(".settings-page"), describeNode(stop)).not.toBeNull();
        const style = getComputedStyle(stop);
        expect(style.outlineStyle !== "none" || style.boxShadow !== "none", describeNode(stop)).toBe(true);
      }
      expect(new Set(stops).size).toBe(stops.length);
    }
    await shot("capabilities-field-states-synthetic-invalid", width, "light");
  });
});

describe("subagents: overview, setup, profile sheet and review", () => {
  it.each(widths)("keeps the page and its sheet on the system at %ipx", async (width, height) => {
    await open("subagents", width, Math.max(height, 1100));
    await screen.findByRole("heading", { name: "Profiles" });
    expectSystem(width);
    expectControlScale();
    expectTouchTargets(document.querySelector(".settings-page")!);
    document.querySelector<HTMLElement>(".settings-content")!.scrollTop = 0;
    // A tile's action is said on one line at every width, at the control height.
    const shortcut = screen.getByRole("button", { name: "Set up background…" });
    expect(shortcut.getBoundingClientRect().height).toBe(controlHeight());
    expect(shortcut.scrollWidth).toBeLessThanOrEqual(shortcut.clientWidth + 1);
    // In a pane as narrow as a phone the summary is four short rows, so the profiles start within the first screen.
    const summary = document.querySelector<HTMLElement>(".sa-summary")!;
    const tiles = Array.from(summary.querySelectorAll<HTMLElement>(":scope > .sa-tile"));
    const turnOff = screen.getByRole("button", { name: "Turn off" });
    if (document.querySelector(".settings-screen")!.clientWidth <= 440) {
      expect(new Set(tiles.map((tile) => Math.round(tile.getBoundingClientRect().left))).size).toBe(1);
      // Turn off sits at the trailing edge of the Delegation row, beside its text and inside the row: no band of its own.
      const row = tiles[0]!.getBoundingClientRect(), action = turnOff.getBoundingClientRect(), value = tiles[0]!.querySelector(".sa-tile-value")!.getBoundingClientRect();
      expect(action.right).toBeGreaterThan(row.right - 20);
      expect(action.top).toBeGreaterThanOrEqual(row.top);
      expect(action.bottom).toBeLessThanOrEqual(row.bottom);
      expect(action.top).toBeLessThan(value.bottom);
      for (const text of tiles[0]!.querySelectorAll(".sa-tile-label, .sa-tile-value, .sa-tile-note")) expect(text.getBoundingClientRect().right, text.textContent ?? "").toBeLessThanOrEqual(action.left);
      expect(row.height).toBeLessThanOrEqual(coarse() ? 96 : 80);
      // A facts list: every label starts the row and every value starts in the same column, on the label's line.
      const labels = tiles.map((tile) => tile.querySelector(".sa-tile-label")!.getBoundingClientRect()), values = tiles.map((tile) => tile.querySelector(".sa-tile-value")!.getBoundingClientRect());
      expect(new Set(values.map((value) => Math.round(value.left))).size).toBe(1);
      labels.forEach((label, index) => { expect(label.right).toBeLessThanOrEqual(values[index]!.left); expect(label.top).toBeLessThan(values[index]!.bottom); expect(label.bottom).toBeGreaterThan(values[index]!.top); });
      // On a 390 × 844 phone the heading and the first profile are in view without scrolling.
      if (width === 390) {
        const port = document.querySelector(".settings-content")!.getBoundingClientRect();
        expect(screen.getByRole("heading", { name: "Profiles" }).getBoundingClientRect().top - port.top, "Profiles heading below the top of the page").toBeLessThanOrEqual(coarse() ? 460 : 420);
        expect(document.querySelector(".sa-profile")!.getBoundingClientRect().bottom).toBeLessThanOrEqual(844);
      }
    } else expect(turnOff.getBoundingClientRect().top).toBeGreaterThanOrEqual(tiles[0]!.querySelector(".sa-tile-note")!.getBoundingClientRect().bottom);
    await shotBothSchemes("subagents-overview", width, true);
    // Setup: the background disclosure, opened from the summary.
    await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
    const setup = document.getElementById("subagents-background")!.closest("details")!;
    await waitFor(() => expect(setup.open).toBe(true));
    expectSystem(width);
    expectControlScale();
    setup.scrollIntoView({ block: "start" });
    await shotBothSchemes("subagents-setup", width);
    // Profile sheet: portalled outside the page, on the same scale.
    await userEvent.click(screen.getByRole("button", { name: /^researcher/u }));
    const sheet = await screen.findByRole("dialog", { name: "researcher" });
    expect(sheet).toHaveClass("settings-surface");
    await waitFor(() => expect(within(sheet).getByRole("heading", { name: "researcher" })).toHaveFocus());
    expectSystem(width);
    expectControlScale();
    const body = sheet.querySelector<HTMLElement>(".sa-sheet-body")!;
    // Labels share a column and every field starts on the same edge.
    const lefts = new Set(Array.from(sheet.querySelectorAll<HTMLElement>(".sa-sheet-field > label:not(.sr-only)")).map((label) => Math.round(label.getBoundingClientRect().left)));
    expect(lefts.size).toBe(1);
    const controls = new Set(Array.from(sheet.querySelectorAll<HTMLElement>(".sa-sheet-field:not(.is-wide) > div")).map((cell) => Math.round(cell.getBoundingClientRect().left)));
    expect(controls.size).toBe(1);
    // The footer stays in view and never covers the last field.
    const foot = sheet.querySelector(".sa-sheet-foot")!.getBoundingClientRect();
    expect(foot.bottom).toBeLessThanOrEqual(innerHeight + 0.5);
    body.scrollTop = body.scrollHeight;
    expect(body.lastElementChild!.getBoundingClientRect().bottom).toBeLessThanOrEqual(foot.top + 0.5);
    body.scrollTop = 0;
    expectTouchTargets(sheet);
    body.scrollTop = 0;
    await shot("subagents-profile-sheet", width, "light");
    // A selected segment is unmistakable in both palettes: a lighter key with an edge, on a darker track.
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      const track = sheet.querySelector<HTMLElement>(".sa-segmented")!;
      const selected = track.querySelector<HTMLElement>("label.is-selected")!, resting = track.querySelector<HTMLElement>("label:not(.is-selected)")!;
      // The palette swap lands a frame after the emulation call returns.
      await waitFor(() => expect(contrast(getComputedStyle(resting).color, getComputedStyle(track).backgroundColor)).toBeGreaterThanOrEqual(4.5));
      const key = getComputedStyle(selected), well = getComputedStyle(track).backgroundColor;
      expect(getComputedStyle(resting).backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(contrast(key.backgroundColor, well), `${scheme} key ${key.backgroundColor} on track ${well}`).toBeGreaterThanOrEqual(scheme === "dark" ? 1.5 : 1.1);
      expect(key.boxShadow, scheme).not.toBe("none");
      expect(Number(key.fontWeight)).toBeGreaterThan(Number(getComputedStyle(resting).fontWeight));
      expect(contrast(key.color, key.backgroundColor)).toBeGreaterThanOrEqual(7);
      expect(contrast(getComputedStyle(resting).color, well)).toBeGreaterThanOrEqual(4.5);
    }
    if (captures(width)) {
      await commands.emulateColorScheme("dark");
      await shot("subagents-profile-sheet", width, "dark");
      body.scrollTop = body.scrollHeight;
      await shot("subagents-profile-sheet-end", width, "dark");
      body.scrollTop = 0;
    }
    await commands.emulateColorScheme("light");
    // Keyboard: focus stays inside the sheet and Escape (or Back on a phone) returns it to the row.
    for (let i = 0; i < 6; i += 1) await userEvent.tab();
    expect(sheet.contains(document.activeElement)).toBe(true);
  });

  it.each(widths.filter(([width]) => width <= 390 || width === 901))("fits Remove, Revert and Done in the sheet after an edit at %ipx", async (width, height) => {
    await open("subagents", width, height);
    await userEvent.click(await screen.findByRole("button", { name: /^researcher/u }));
    const sheet = await screen.findByRole("dialog", { name: "researcher" });
    fireEvent.change(within(sheet).getByRole("textbox", { name: "When to use" }), { target: { value: "Finds sources and cites each one." } });
    await within(sheet).findByRole("button", { name: "Revert" });
    const foot = sheet.querySelector<HTMLElement>(".sa-sheet-foot")!;
    const frame = foot.getBoundingClientRect(), pad = parseFloat(getComputedStyle(foot).paddingLeft);
    const actions = within(foot).getAllByRole("button");
    expect(actions.map((action) => action.textContent)).toEqual(["Remove profile", "Revert", "Done"]);
    const rects = actions.map((action) => action.getBoundingClientRect());
    rects.forEach((rect, index) => {
      const label = actions[index]!.textContent ?? "";
      expect(rect.left, label).toBeGreaterThanOrEqual(frame.left + pad - 0.5);
      expect(rect.right, label).toBeLessThanOrEqual(Math.min(frame.right - pad, innerWidth) + 0.5);
      expect(rect.height, label).toBe(controlHeight());
      expect(actions[index]!.scrollWidth, `${label} label`).toBeLessThanOrEqual(actions[index]!.clientWidth + 1);
      for (const other of rects.slice(index + 1)) expect(rect.right <= other.left + 0.5 || rect.bottom <= other.top + 0.5, `${label} clear of the next action`).toBe(true);
    });
    // The footer is whole and in view, and the last field still scrolls clear of it.
    expect(frame.bottom).toBeLessThanOrEqual(innerHeight + 0.5);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const body = sheet.querySelector<HTMLElement>(".sa-sheet-body")!;
    body.scrollTop = body.scrollHeight;
    expect(body.lastElementChild!.getBoundingClientRect().bottom).toBeLessThanOrEqual(foot.getBoundingClientRect().top + 0.5);
    body.scrollTop = 0;
    expectTouchTargets(foot);
    await commands.emulateColorScheme("dark");
    await shot("subagents-profile-sheet-edited", width, "dark", true);
    await commands.emulateColorScheme("light");
    await shot("subagents-profile-sheet-edited", width, "light", true);
    // Back on the page, the edit's unsaved bar ends the page: it docks to the edge as it does in Capabilities.
    await userEvent.click(within(foot).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "researcher" })).not.toBeInTheDocument());
    const bar = await screen.findByRole("region", { name: "Unsaved changes" });
    document.querySelector<HTMLElement>(".settings-content")!.scrollTop = 0;
    expectSaveBar(bar, /^1 unsaved change/u);
  });
});

describe("the other leaves and their dialogs", () => {
  const leaves = ["new-conversations", "console", "time-tracking", "browser-data", "browser-notifications", "agent", "agent-about", "console-about"] as const;
  it.each(widths)("keeps every leaf readable and inside its pane at %ipx", async (width, height) => {
    await commands.mockEvergreenPreview();
    for (const leaf of leaves) {
      if (leaf === "time-tracking") vi.spyOn(api, "consoleTimeTracking").mockResolvedValue({ state: "off", retentionDays: 90, hasHistory: false, serverTime: new Date().toISOString() });
      const view = await open(leaf, width, height);
      await waitFor(() => expect(view.container.querySelector(".settings-content")).not.toBeNull());
      if (leaf === "console") await screen.findByRole("textbox", { name: /Console name/u });
      if (leaf === "time-tracking") await screen.findByRole("button", { name: "Turn on time tracking" });
      if (leaf === "new-conversations") await waitFor(() => expect(view.container.querySelector(".model-selector__trigger")).not.toBeNull());
      expectSystem(width);
      if (leaf === "console" || leaf === "new-conversations") expectControlScale();
      expectTouchTargets(view.container.querySelector(".settings-page")!);
      view.container.querySelector<HTMLElement>(".settings-content")!.scrollTop = 0;
      await shot(leaf, width, "light");
      if (leaf === "console" || leaf === "new-conversations") { await commands.emulateColorScheme("dark"); await shot(leaf, width, "dark"); }
      view.unmount(); cleanup();
    }
  });

  it("draws the phone directory and the desktop directory from the same rows", async () => {
    const width = phone() ? 390 : 1440;
    await open(phone() ? null : "new-conversations", width, 844);
    const directory = screen.getByRole("navigation", { name: "Settings" });
    for (const toggle of within(directory).getAllByRole("button", { expanded: false })) if (toggle.classList.contains("settings-scope-toggle")) fireEvent.click(toggle);
    const rows = within(directory).getAllByRole("button").filter((row) => row.classList.contains("settings-leaf"));
    expect(rows.length).toBeGreaterThanOrEqual(13);
    for (const row of rows) expect(row.getBoundingClientRect().height, row.textContent ?? "").toBeGreaterThanOrEqual(controlHeight());
    expectSystem(width);
    expectTouchTargets(directory);
    directory.querySelector<HTMLElement>(".settings-directory-scroll")!.scrollTop = 0;
    await shot("directory", width, "light");
    if (!phone()) {
      rows[0]!.focus();
      await userEvent.tab();
      expect(document.activeElement).toBe(rows[1]);
      expect(getComputedStyle(rows[1]!).outlineStyle).toBe("solid");
    }
  });

  it("opens the cache confirmation on the same scale, with the safe action focused", async () => {
    const width = phone() ? 390 : 1440;
    await open("browser-data", width, 844);
    await userEvent.click(await screen.findByRole("button", { name: "Clear cache…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveClass("settings-surface");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    const box = dialog.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(16);
    expect(box.right).toBeLessThanOrEqual(width - 16);
    for (const button of within(dialog).getAllByRole("button")) expect(button.getBoundingClientRect().height).toBe(controlHeight());
    expectReadableType();
    await shot("dialog-clear-cache", width, "light");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });
});

describe("the visual reference", () => {
  // The Storybook page (Foundations → Settings system) is held to the same scale it documents.
  it.each(["controls", "rows", "surfaces", "tokens"] as const)("draws the %s specimens on the system", async (part) => {
    const width = phone() ? 390 : 1440;
    await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, phone() ? 1900 : 1500);
    await commands.emulateColorScheme("light");
    await commands.emulateReducedMotion("reduce");
    render(<SettingsSystemCatalog part={part} />);
    await screen.findByRole("heading", { name: "Settings system" });
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expectReadableType();
    if (part === "controls") {
      expectControlScale();
      const mixed = screen.getByRole<HTMLInputElement>("checkbox", { name: /Not set/u });
      expect(mixed.indeterminate).toBe(true);
      expect(screen.getByRole("textbox", { name: "Invalid" })).toHaveAttribute("aria-invalid", "true");
      for (const name of ["Review changes", "Refresh", "Discard", "Remove profile"]) expect(screen.getByRole("button", { name }).getBoundingClientRect().height).toBe(controlHeight());
      // Tokens are chips beside each other on a wide page, and a list of full-width 44px rows on a phone.
      const tokens = document.querySelector<HTMLElement>(".cap-tokens")!;
      const chips = Array.from(tokens.querySelectorAll<HTMLElement>(".cap-token"));
      expect(chips).toHaveLength(3);
      if (width <= 560) for (const chip of chips) {
        expect(chip.getBoundingClientRect().width).toBeCloseTo(tokens.getBoundingClientRect().width, 0);
        expect(chip.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(getComputedStyle(chip).borderTopWidth).toBe("0px");
      } else {
        expect(new Set(chips.map((chip) => Math.round(chip.getBoundingClientRect().top))).size).toBe(1);
        expect(chips[0]!.getBoundingClientRect().height).toBeLessThanOrEqual(controlHeight());
      }
      // A segmented choice moves with the arrow keys, like any radio group.
      // The unsaved dot hangs in the field gutter, inside the page: never cut by its edge.
      const changed = document.querySelector<HTMLElement>(".cap-v2-cell[data-dirty] > label")!;
      const dot = getComputedStyle(changed, "::before");
      const dotLeft = changed.closest(".cap-v2-cell")!.getBoundingClientRect().left + parseFloat(dot.left);
      expect(dot.content).not.toBe("none");
      expect(dotLeft).toBeGreaterThanOrEqual(document.querySelector(".settings-content")!.getBoundingClientRect().left + 4);
      if (!phone()) {
        screen.getByRole("radio", { name: "Shared (6)" }).focus();
        await userEvent.keyboard("{ArrowRight}");
        expect(screen.getByRole("radio", { name: "Own list" })).toBeChecked();
      }
    }
    if (part !== "tokens") expectTouchTargets();
    await shot(`reference-${part}`, width, "light");
    if (part === "controls") { await commands.emulateColorScheme("dark"); await shot(`reference-${part}`, width, "dark"); }
  });
});

describe("forced colours", () => {
  // Windows High Contrast replaces fills and drops shadows. Every state that was a fill or a ring is redrawn in system colours.
  const fill = (element: Element, pseudo?: string) => getComputedStyle(element, pseudo).backgroundColor;
  /** Unfilled: transparent, whatever colour the system reports under the zero alpha. */
  const clear = (value: string) => /^rgba\(.*, 0\)$/u.test(value);
  const canvas = () => { const probe = document.createElement("i"); probe.style.cssText = "forced-color-adjust:none;background:Canvas"; document.body.append(probe); const value = fill(probe); probe.remove(); return value; };
  async function force(scheme: Scheme) {
    await commands.emulateColorScheme(scheme);
    await commands.emulateForcedColors("active");
    await commands.emulateReducedMotion("reduce");
    expect(matchMedia("(forced-colors: active)").matches).toBe(true);
  }

  it.each(["dark", "light"] as const)("draws on, off, mixed, selected and focus marks on the reference (%s)", async (scheme) => {
    const width = phone() ? 390 : 1440;
    await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, phone() ? 1900 : 1500);
    await force(scheme);
    render(<SettingsSystemCatalog part="controls" />);
    const page_ = canvas();
    // Checkbox: a tick on a filled box, an empty outlined box, and a dash.
    const on = screen.getByRole<HTMLInputElement>("checkbox", { name: "On" }), off = screen.getByRole<HTMLInputElement>("checkbox", { name: "Off" }), mixed = screen.getByRole<HTMLInputElement>("checkbox", { name: /Not set/u });
    for (const box of [on, off, mixed]) expect(getComputedStyle(box).getPropertyValue("forced-color-adjust")).toBe("none");
    expect(getComputedStyle(on, "::before").transform).toBe("matrix(1, 0, 0, 1, 0, 0)");
    expect(contrast(fill(on, "::before"), fill(on)), "tick on its box").toBeGreaterThanOrEqual(4.5);
    expect(contrast(fill(on), page_), "checked box on the page").toBeGreaterThanOrEqual(3);
    expect(getComputedStyle(off, "::before").transform).toBe("matrix(0, 0, 0, 0, 0, 0)");
    expect(fill(off)).toBe(page_);
    expect(contrast(getComputedStyle(off).borderTopColor, page_), "empty box edge").toBeGreaterThanOrEqual(4.5);
    expect(mixed.indeterminate).toBe(true);
    expect(getComputedStyle(mixed, "::before").transform).toBe("none");
    expect(getComputedStyle(mixed, "::before").height).toBe("2px");
    expect(contrast(fill(mixed, "::before"), fill(mixed)), "dash on its box").toBeGreaterThanOrEqual(4.5);
    expect(fill(mixed)).not.toBe(fill(on));
    // Keyboard focus: an outline, because the ring was a shadow.
    const text = screen.getByRole("textbox", { name: "Text" });
    const expectOutline = (stop: Element) => {
      const style = getComputedStyle(stop);
      expect(style.outlineStyle, describeNode(stop)).toBe("solid");
      expect(parseFloat(style.outlineWidth)).toBeGreaterThanOrEqual(2);
      expect(contrast(style.outlineColor, page_), describeNode(stop)).toBeGreaterThanOrEqual(3);
    };
    text.focus();
    expectOutline(text);
    await userEvent.tab();
    expect(document.activeElement).not.toBe(text);
    expectOutline(document.activeElement!);
    off.focus(); await userEvent.keyboard(" ");
    expect(off).toBeChecked();
    expect(off.matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(off).outlineStyle).toBe("solid");
    expect(contrast(getComputedStyle(off).outlineColor, page_)).toBeGreaterThanOrEqual(3);
    expect(fill(off)).toBe(fill(on));
    // Segmented: the selected segment is a system highlight, and focus is an outline around it.
    const shared = screen.getByRole("radio", { name: "Shared (6)" }), own = screen.getByRole("radio", { name: "Own list" });
    const key = shared.closest("label")!, rest = own.closest("label")!;
    expect(contrast(fill(key), page_), "selected segment").toBeGreaterThanOrEqual(3);
    expect(contrast(getComputedStyle(key).color, fill(key)), "selected label").toBeGreaterThanOrEqual(4.5);
    expect(clear(fill(rest))).toBe(true);
    shared.focus(); await userEvent.keyboard("{ArrowRight}");
    expect(own).toBeChecked();
    expect(contrast(fill(rest), page_), "selection follows the arrow key").toBeGreaterThanOrEqual(3);
    expect(getComputedStyle(rest).outlineStyle).toBe("solid");
    expect(contrast(getComputedStyle(rest).outlineColor, page_)).toBeGreaterThanOrEqual(3);
    // Switch: on is a highlighted track; off is an outlined track with a visible thumb.
    const toggle = screen.getByRole("switch"), track = toggle.querySelector<HTMLElement>(".settings-switch")!, thumb = track.querySelector<HTMLElement>(".settings-switch-thumb")!;
    expect(toggle).toHaveAttribute("aria-checked", "true");
    const onTrack = fill(track);
    expect(contrast(onTrack, page_)).toBeGreaterThanOrEqual(3);
    expect(contrast(fill(thumb), onTrack)).toBeGreaterThanOrEqual(4.5);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(fill(track)).toBe(page_);
    expect(getComputedStyle(track).boxShadow).not.toBe("none");
    expect(contrast(fill(thumb), page_)).toBeGreaterThanOrEqual(4.5);
    // The unsaved dot keeps a colour.
    expect(contrast(fill(document.querySelector(".cap-v2-cell[data-dirty] > label")!, "::before"), page_)).toBeGreaterThanOrEqual(3);
    (document.activeElement as HTMLElement | null)?.blur();
    await shot(`forced-colors-reference-controls`, width, scheme);
  });

  it("marks the chosen theme, the chosen mode and the current page in the product", async () => {
    const width = phone() ? 390 : 1440;
    await force("dark");
    // Appearance: custom radios drawn as swatch buttons.
    let view = await open("console", width, 900, "dark");
    await commands.emulateForcedColors("active");
    await screen.findByRole("textbox", { name: /Console name/u });
    const page_ = canvas();
    const themes = Array.from(view.container.querySelectorAll<HTMLElement>(".appearance-swatches label"));
    expect(themes.length).toBeGreaterThanOrEqual(2);
    const chosen = themes.filter((label) => label.querySelector<HTMLInputElement>("input")!.checked);
    expect(chosen).toHaveLength(1);
    expect(contrast(fill(chosen[0]!), page_), "chosen theme").toBeGreaterThanOrEqual(3);
    expect(contrast(getComputedStyle(chosen[0]!).color, fill(chosen[0]!))).toBeGreaterThanOrEqual(4.5);
    for (const label of themes.filter((label) => !chosen.includes(label))) expect(clear(fill(label)) || fill(label) === page_, "other themes are unfilled").toBe(true);
    // A colour sample keeps its colour: it is content.
    expect(new Set(themes.map((label) => fill(label.querySelector(".appearance-swatch")!))).size).toBeGreaterThan(1);
    if (!phone()) {
      const current = screen.getByRole("navigation", { name: "Settings" }).querySelector<HTMLElement>('.settings-leaf[aria-current="page"]')!;
      expect(contrast(fill(current), page_), "current page row").toBeGreaterThanOrEqual(3);
      expect(contrast(getComputedStyle(current).color, fill(current))).toBeGreaterThanOrEqual(4.5);
    }
    await shot("forced-colors-console", width, "dark");
    view.unmount(); cleanup();
    // Data & cache: a product segmented control.
    view = await open("browser-data", width, 900, "dark");
    await commands.emulateForcedColors("active");
    const mode = await waitFor(() => { const selected = view.container.querySelector<HTMLElement>(".browser-data-modes .wake-segment.is-selected"); expect(selected).not.toBeNull(); return selected!; });
    expect(contrast(fill(mode), page_), "chosen mode").toBeGreaterThanOrEqual(3);
    expect(contrast(getComputedStyle(mode).color, fill(mode))).toBeGreaterThanOrEqual(4.5);
    for (const other of view.container.querySelectorAll<HTMLElement>(".browser-data-modes .wake-segment:not(.is-selected)")) expect(clear(fill(other)) || fill(other) === page_).toBe(true);
  });
});
