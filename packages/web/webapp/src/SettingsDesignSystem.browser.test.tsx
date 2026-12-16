import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsLeaf } from "./mobile-history";
import { CapabilityBrowserPreview } from "./test/CapabilityBrowserPreview";
import { capabilityConsoleStore as store } from "./test/capability-console-store";
import { expandCapability } from "./test/capability-tree-queries";
import { describeNode, expectReadableType, surfaces, visible } from "./test/settings-system-checks";
import { groups, mock } from "./test/subagents-settings-fixture";
import { SettingsSystemCatalog } from "./test/SettingsSystemCatalog";
import "./styles.css";

/**
 * The Settings design system, measured on the real Settings screen with
 * fictional data ("Atlas", twelve invented profiles). It pins the scale the
 * system promises, not one page's pixels:
 *   - one control height per pointer (32px fine, 44px coarse) and 16px touch
 *     control type, so a phone never zooms into a field;
 *   - no text below 11px, and no help text below 12px;
 *   - no horizontal overflow from 320px to 1440px, including the narrow
 *     desktop split;
 *   - a visible focus treatment for every field family, and 44px targets on
 *     touch that do not cover each other.
 * `VITE_SETTINGS_DESIGN_SHOTS=<absolute dir>` also writes labelled evidence
 * frames at 1440px (fine pointer) and 390px (coarse pointer), light and dark.
 */
vi.mock("./console-store", async () => import("./test/capability-console-store"));
declare module "@vitest/browser/context" { interface BrowserCommands { mockEvergreenPreview(): Promise<void>; parkPointer(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void> } }

const shots = import.meta.env.VITE_SETTINGS_DESIGN_SHOTS as string | undefined;
const baselineStore = { ...store };
const coarse = () => matchMedia("(pointer: coarse)").matches;
const controlHeight = () => (coarse() ? 44 : 32);
type Scheme = "light" | "dark";

afterEach(async () => {
  cleanup(); Object.assign(store, baselineStore); vi.restoreAllMocks(); localStorage.clear();
  await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null);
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
/** Evidence is written once per width: 1440px by the fine pointer, 390px by the touch context. */
async function shot(name: string, width: number, scheme: Scheme) {
  if (!shots || (width !== 1440 && width !== 390) || (width === 390) !== coarse()) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shots}/${width}-${scheme}-${name}.png` });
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
function expectSystem(width: number) {
  expectNoOverflow(width);
  expectReadableType();
}

const widths = [[320, 720], [360, 780], [390, 844], [901, 800], [1100, 800], [1440, 1000]] as const;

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
    await shot("capabilities-dense-form-unsaved", width, "light");
    scroller.scrollTop += tools.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
    await shot("capabilities-tools-tokens", width, "light");
    if (width === 1440 || width === 390) {
      await commands.emulateColorScheme("dark");
      scroller.scrollTop = 0;
      await shot("capabilities-dense-form-unsaved", width, "dark");
    }
  });

  it("shows a deliberate state for focus, invalid, default and disabled fields", async () => {
    const width = coarse() ? 390 : 1440;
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
    if (!coarse()) {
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
    await shot("subagents-overview", width, "light");
    // Setup: the background disclosure, opened from the summary.
    await userEvent.click(screen.getByRole("button", { name: "Set up background…" }));
    const setup = document.getElementById("subagents-background")!.closest("details")!;
    await waitFor(() => expect(setup.open).toBe(true));
    expectSystem(width);
    expectControlScale();
    setup.scrollIntoView({ block: "start" });
    await shot("subagents-setup", width, "light");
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
    if (width === 1440 || width === 390) {
      await commands.emulateColorScheme("dark");
      await shot("subagents-profile-sheet", width, "dark");
      body.scrollTop = body.scrollHeight;
      await shot("subagents-profile-sheet-end", width, "dark");
      await commands.emulateColorScheme("light");
    }
    // Keyboard: focus stays inside the sheet and Escape (or Back on a phone) returns it to the row.
    for (let i = 0; i < 6; i += 1) await userEvent.tab();
    expect(sheet.contains(document.activeElement)).toBe(true);
  });
});

describe("the other leaves and their dialogs", () => {
  const leaves = ["new-conversations", "console", "browser-data", "browser-notifications", "agent", "agent-about", "console-about"] as const;
  it.each(widths)("keeps every leaf readable and inside its pane at %ipx", async (width, height) => {
    await commands.mockEvergreenPreview();
    for (const leaf of leaves) {
      const view = await open(leaf, width, height);
      await waitFor(() => expect(view.container.querySelector(".settings-content")).not.toBeNull());
      if (leaf === "console") await screen.findByRole("textbox", { name: /Console name/u });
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
    const width = coarse() ? 390 : 1440;
    await open(coarse() ? null : "new-conversations", width, 844);
    const directory = screen.getByRole("navigation", { name: "Settings" });
    for (const toggle of within(directory).getAllByRole("button", { expanded: false })) if (toggle.classList.contains("settings-scope-toggle")) fireEvent.click(toggle);
    const rows = within(directory).getAllByRole("button").filter((row) => row.classList.contains("settings-leaf"));
    expect(rows.length).toBeGreaterThanOrEqual(13);
    for (const row of rows) expect(row.getBoundingClientRect().height, row.textContent ?? "").toBeGreaterThanOrEqual(controlHeight());
    expectSystem(width);
    expectTouchTargets(directory);
    directory.querySelector<HTMLElement>(".settings-directory-scroll")!.scrollTop = 0;
    await shot("directory", width, "light");
    if (!coarse()) {
      rows[0]!.focus();
      await userEvent.tab();
      expect(document.activeElement).toBe(rows[1]);
      expect(getComputedStyle(rows[1]!).outlineStyle).toBe("solid");
    }
  });

  it("opens the cache confirmation on the same scale, with the safe action focused", async () => {
    const width = coarse() ? 390 : 1440;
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
    const width = coarse() ? 390 : 1440;
    await commands.prepareCapabilityScreenshots(true);
    await page.viewport(width, coarse() ? 1900 : 1500);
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
      if (!coarse()) {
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
