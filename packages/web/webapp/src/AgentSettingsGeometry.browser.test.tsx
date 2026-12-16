import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { CapabilityBrowserPreview } from "./test/CapabilityBrowserPreview";
import { capabilityConsoleStore as store } from "./test/capability-console-store";
import { fixtureCatalog, fixtureSettings } from "./test/agent-settings-fixture";
import { capabilityActions, capabilitySnapshot } from "./test/capability-fixtures";
import { expectFallbackActions, expectFallbackNames } from "./test/agent-settings-geometry";
import { expandCapability } from "./test/capability-tree-queries";
import { applyMetricFallbackFonts, restoreConsoleFonts } from "./test/settings-system-checks";
import "./styles.css";

vi.mock("./console-store", async () => import("./test/capability-console-store"));
declare module "@vitest/browser/context" { interface BrowserCommands { mockEvergreenPreview(): Promise<void>; prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>; tapSettingsInputBand(): Promise<void> } }
const baseline = { ...store };
afterEach(async () => { restoreConsoleFonts(); Object.assign(store, baseline); vi.restoreAllMocks(); await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); });
const shots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS as string | undefined;
// A short but genuine catalog label keeps all four controls on one phone line
// without changing the model picker treatment to fit the measurement card.
const compactCatalog = {
  ...fixtureCatalog,
  morgan: { ...fixtureCatalog.morgan, models: fixtureCatalog.morgan.models.map((model) => model.id === "standard" ? { ...model, name: "Atlas" } : model) },
};
for (const width of [390, 1440]) it(`uses one control height per pointer, with the drawn box as the touch target, at ${width}px`, async () => {
  await commands.prepareCapabilityScreenshots();
  await commands.emulateColorScheme("light");
  await commands.emulateReducedMotion("reduce");
  await page.viewport(width, 900);
  vi.spyOn(api, "agentSettings").mockResolvedValue(fixtureSettings());
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  const view = render(<CapabilityBrowserPreview width={width} editable catalog={compactCatalog} />);
  await waitFor(() => expect(document.querySelector(".cap-editor")).not.toBeNull());
  await expandCapability("identity");
  const models = await expandCapability("model-routes");
  await expandCapability("sessions");
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  const select = screen.getByRole("combobox", { name: "Mode" });
  const trigger = screen.getByRole("button", { name: "Primary" });
  const button = screen.getByRole("button", { name: "Use default for Name" });
  const coarse = matchMedia("(pointer: coarse)").matches;
  // Settings design system: one drawn height per pointer. Stacked under its
  // caption, a field's "Use default" is a 28px text action.
  const expected = coarse ? 44 : 32;
  const stacked = document.querySelector(".settings-page")!.clientWidth <= 700;
  expect([input, select, trigger].map((element) => element.getBoundingClientRect().height)).toEqual([expected, expected, expected]);
  expect(button.getBoundingClientRect().height).toBe(stacked ? 28 : expected);
  expect(getComputedStyle(select).appearance).toBe("none");
  expect(select.parentElement?.querySelector(".cap-select-chevron")).toBeVisible();
  const addFallback = screen.getByRole("button", { name: "Add fallback" });
  expect(addFallback).toHaveClass("settings-button", "is-ghost");
  expect(addFallback.querySelectorAll("svg")).toHaveLength(1);
  expectFallbackActions(models, coarse);
  expect(screen.queryByRole("button", { name: "Use default for Fallbacks" })).not.toBeInTheDocument();
  if (width === 1440) {
    expect(trigger.getBoundingClientRect().width).toBe(300);
    expect(input.getBoundingClientRect().left).toBe(trigger.getBoundingClientRect().left);
    const fallback = screen.getByRole("button", { name: "Fallback 1 model" });
    if (!coarse) expect(fallback.getBoundingClientRect().width).toBe(280);
    expect(fallback.getBoundingClientRect().left).toBe(trigger.getBoundingClientRect().left);
  }
  const limits = document.querySelector<HTMLDetailsElement>("#capability-runtime-limits")!;
  if (!limits.open) await expandCapability("runtime-limits");
  expect(screen.getByRole("textbox", { name: "Longest wait" })).toHaveAttribute("placeholder", "15");
  expect(screen.getByRole("combobox", { name: "Longest wait unit" })).toHaveValue("seconds");
  expect(screen.queryByText(/Default: 15 seconds/)).not.toBeInTheDocument();
  if (coarse) {
    input.scrollIntoView({ block: "center" });
    // The drawn field is the whole 44px target: a tap just inside either edge reaches it.
    const testTarget = (element: HTMLElement, owner: HTMLElement, band = 0) => {
      element.scrollIntoView({ block: "center" });
      const { left, width, top, bottom } = element.getBoundingClientRect();
      expect(bottom - top + 2 * band).toBeGreaterThanOrEqual(44);
      for (const y of [top - band + 1, bottom + band - 1]) expect(owner.contains(document.elementFromPoint(left + width / 2, y))).toBe(true);
    };
    testTarget(input, input.closest("label")!);
    testTarget(select, select.closest("label")!);
    testTarget(trigger, trigger);
    // The caption action keeps a transparent band to 44px; the 8px row gap keeps it off the field below.
    testTarget(button, button, stacked ? 8 : 0);
    expect(input.getBoundingClientRect().top - button.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(stacked ? 8 : -Infinity);
    expect(getComputedStyle(input).fontSize).toBe("16px");
    await commands.tapSettingsInputBand();
    await waitFor(() => expect(input).toHaveFocus());
  }
  if (shots && coarse === (width === 390)) {
    // A standalone capture card uses copies only for composition. All live
    // measurements and hit tests above ran in the actual Settings scrollport.
    const rollover = screen.getByRole<HTMLSelectElement>("combobox", { name: "Daily rollover" });
    const undo = screen.getByRole("button", { name: "Undo…" });
    const samples = [["Name", input], ["Rollover", rollover.closest("label")!], ["Primary", trigger], ["Undo", undo]] as const;
    const stage = document.createElement("section");
    // `.settings-surface` carries the Settings scale outside the real screen.
    stage.className = "settings-surface settings-page";
    stage.dataset.leaf = "capabilities";
    Object.assign(stage.style, { minHeight: "100vh", display: "grid", placeItems: "center", padding: "8px", background: "var(--panel)", color: "var(--text)" });
    const card = document.createElement("div");
    card.className = "cap-editor";
    Object.assign(card.style, { width: "min(100%, 620px)", gap: "12px" });
    const heading = document.createElement("h2");
    heading.textContent = "Capabilities control heights";
    Object.assign(heading.style, { fontSize: "14px", margin: "0" });
    const subtitle = document.createElement("p");
    subtitle.textContent = `${expected}px drawn height · ${coarse ? "coarse pointer" : "fine pointer"}`;
    Object.assign(subtitle.style, { fontSize: "11px", color: "var(--text-soft)", margin: "-6px 0 0" });
    const strip = document.createElement("div");
    Object.assign(strip.style, { display: "grid", gridTemplateColumns: width === 390 ? "minmax(0,1fr) minmax(0,1fr)" : "160px 120px minmax(0,1fr) 96px", gap: "12px", alignItems: "end" });
    const copies = samples.map(([label, original]) => {
      const cell = document.createElement("div");
      const caption = document.createElement("div");
      caption.className = "cap-field-key";
      caption.textContent = label;
      const clone = original.cloneNode(true) as HTMLElement;
      clone.removeAttribute("id");
      if (label === "Rollover") {
        const selectCopy = clone.querySelector("select")!;
        selectCopy.value = rollover.value;
        selectCopy.style.width = "100%";
      }
      clone.style.width = "100%";
      if (label === "Undo") clone.style.paddingInline = "4px";
      Object.assign(cell.style, { minWidth: "0", display: "grid", gap: "6px" });
      cell.append(caption, clone);
      strip.append(cell);
      return clone;
    });
    card.append(heading, subtitle, strip);
    stage.append(card);
    view.unmount();
    await page.viewport(width, 300);
    document.body.append(stage);
    try {
      expect(copies.map((el) => el.getBoundingClientRect().height)).toEqual([expected, expected, expected, expected]);
      const modelName = copies[2]!.querySelector(".model-selector__model-name")!;
      expect(modelName.scrollWidth).toBeLessThanOrEqual(modelName.clientWidth);
      expect(document.documentElement.scrollWidth).toBe(width);
      await page.screenshot({ path: `${shots}/${width}-equal-control-heights.png` });
    } finally { stage.remove(); }
  }
});

// Between the phone layout and wide desktops the route column is narrow while
// the window is not; the row must stack before the picker loses its name.
for (const width of [901, 1100, 1240]) it(`keeps every fallback model name visible at ${width}px`, async () => {
  await commands.prepareCapabilityScreenshots();
  await commands.emulateColorScheme("light");
  await commands.emulateReducedMotion("reduce");
  await page.viewport(width, 900);
  vi.spyOn(api, "agentSettings").mockResolvedValue(fixtureSettings());
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  render(<CapabilityBrowserPreview width={width} editable />);
  await waitFor(() => expect(document.querySelector(".cap-editor")).not.toBeNull());
  const models = await expandCapability("model-routes");
  await waitFor(() => expect(within(models).getByRole("button", { name: "Fallback 1 model" })).toHaveTextContent("Atlas Fast"));
  const names = expectFallbackNames(models);
  expect(names.map(({ text }) => text)).toEqual(["Atlas Fast", "lab:legacy-large"]);
  const coarse = matchMedia("(pointer: coarse)").matches;
  expectFallbackActions(models, coarse);
  const content = models.closest<HTMLElement>(".settings-content")!;
  expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
  if (shots && !coarse && width === 1100) {
    const box = models.getBoundingClientRect(), port = content.getBoundingClientRect();
    content.scrollTop += box.top - port.top - 24;
    await page.screenshot({ path: `${shots}/1100-fallbacks.png` });
  }
});

for (const width of [1440, 390]) it(`paints the sticky draft card above its fade at ${width}px`, async () => {
  await commands.prepareCapabilityScreenshots(true);
  await commands.emulateReducedMotion("reduce");
  await page.viewport(width, 900);
  vi.spyOn(api, "agentSettings").mockResolvedValue(fixtureSettings());
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  render(<CapabilityBrowserPreview width={width} editable />);
  const identity = await expandCapability("identity");
  await expandCapability("model-routes");
  fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: "Atlas Research" } });
  const bar = await screen.findByRole("region", { name: "Unsaved changes" });
  const { top, right, bottom, left, width: barWidth, height: barHeight } = bar.getBoundingClientRect();
  const x = left + barWidth / 2, y = top + barHeight / 2;

  // Check shadow room within each real overflow clip, including the scrollport.
  for (let ancestor = bar.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    const bounds = ancestor.getBoundingClientRect();
    const x0 = bounds.left + ancestor.clientLeft, y0 = bounds.top + ancestor.clientTop;
    if (style.overflowX !== "visible") {
      expect(left - x0).toBeGreaterThanOrEqual(12);
      expect(x0 + ancestor.clientWidth - right).toBeGreaterThanOrEqual(12);
    }
    if (style.overflowY !== "visible") {
      expect(top - y0).toBeGreaterThanOrEqual(12);
      expect(y0 + ancestor.clientHeight - bottom).toBeGreaterThanOrEqual(15);
    }
  }
  if (matchMedia("(pointer: coarse)").matches) {
    for (const name of ["Discard", "Review changes"]) {
      const button = within(bar).getByRole("button", { name });
      const rect = button.getBoundingClientRect();
      // The bar's buttons are drawn at the full 44px target.
      expect(rect.height).toBeGreaterThanOrEqual(44);
      for (const hitY of [rect.top + 1, rect.bottom - 1]) {
        expect(button.contains(document.elementFromPoint(rect.x + rect.width / 2, hitY))).toBe(true);
      }
    }
  }

  // A pointer-transparent overlay can cover the border while passing hit tests.
  // Sample the painted pixels rather than only testing the card's computed CSS.
  for (const theme of ["light", "dark"] as const) {
    await commands.emulateColorScheme(theme);
    const image = new Image();
    image.src = `data:image/png;base64,${await page.screenshot({ save: false })}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const pixel = (px: number, py: number) => Array.from(ctx.getImageData(
      Math.floor(px * canvas.width / innerWidth), Math.floor(py * canvas.height / innerHeight), 1, 1,
    ).data);
    const color = (css: string) => {
      ctx.fillStyle = css;
      ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    };
    const border = color(getComputedStyle(bar).borderTopColor);
    for (const [px, py] of [[x, top + .5], [x, bottom - .5], [left + .5, y], [right - .5, y]] as const) {
      expect(pixel(px, py), `${theme} border at ${px}, ${py}`).toEqual(border);
    }
    const panel = color(getComputedStyle(bar).getPropertyValue("--panel").trim());
    for (const py of [top - 1.5, bottom + 2.5]) {
      expect(pixel(x, py)[0], `${theme} shadow at y=${py}`).toBeLessThan(panel[0]!);
    }
  }
});

// Each width runs twice: in the console's own fonts, and in Arial and Courier New, whose metrics are those of the
// Liberation fallbacks a hosted Linux browser uses. Alignment is a property of the layout, not of one font's widths.
for (const fallbackFonts of [false, true]) for (const width of [320, 440, 560, 901, 1440]) it(`aligns Settings fields with their page at ${width}px${fallbackFonts ? " in metric-compatible fallback fonts" : ""}`, async () => {
  if (fallbackFonts) applyMetricFallbackFonts();
  await commands.prepareCapabilityScreenshots(true);
  await commands.emulateColorScheme("dark");
  await commands.emulateReducedMotion("reduce");
  await page.viewport(width, 900);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  const coarse = matchMedia("(pointer: coarse)").matches;
  const phone = width <= 560;
  const identity = store.bootstrap.console;
  Object.assign(store, { bootstrap: { ...store.bootstrap, console: { ...identity, appearance: { name: identity.displayName, theme: identity.theme } } } });
  await commands.mockEvergreenPreview();
  for (const leaf of ["console", "new-conversations", "browser-data", "agent"] as const) {
    const view = render(<CapabilityBrowserPreview width={width} initialLeaf={leaf} />);
    const content = view.container.querySelector<HTMLElement>(".settings-content")!;
    const box = (selector: string) => content.querySelector(selector)!.getBoundingClientRect();
    const summary = box(".settings-section-summary");
    if (phone) {
      expect(summary.left).toBe(17);
      expect(summary.right).toBe(width - 17);
    }
    if (leaf === "console") {
      await screen.getByAltText<HTMLImageElement>("Home-screen icon preview").decode();
      const name = box("#console-name"), mark = box("#console-monogram"), preview = box(".appearance-preview img");
      expect(name.left).toBe(summary.left);
      expect(name.right).toBe(summary.right);
      expect(name.width).toBeLessThanOrEqual(528);
      expect(name.height).toBe(coarse ? 44 : 32);
      if (coarse) expect(getComputedStyle(content.querySelector("#console-name")!).fontSize).toBe("16px");
      const choices = [...content.querySelectorAll(".appearance-swatches label")];
      const rects = choices.map(label => label.getBoundingClientRect());
      expect(rects).toHaveLength(4);
      expect(rects[0].left).toBe(name.left);
      expect(rects[3].right).toBe(name.right);
      expect(new Set(rects.map(rect => rect.top)).size).toBe(width === 1440 || width === 560 ? 1 : 2);
      for (const label of choices) {
        const rect = label.getBoundingClientRect();
        expect(rect.height).toBe(name.height);
        for (const y of [rect.top + 2, rect.bottom - 2]) {
          expect(label.contains(document.elementFromPoint(rect.left + rect.width / 2, y))).toBe(true);
        }
        expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
      }
      if (width === 440) {
        const gap = rects[2].top - rects[0].bottom;
        expect(gap).toBeGreaterThanOrEqual(6);
        expect(gap).toBeLessThanOrEqual(12);
      }
      expect(box(".appearance-themes legend").left).toBe(name.left);
      expect(box('label[for="console-monogram"]').left).toBe(name.left);
      expect(mark.left).toBe(name.left);
      expect(preview.top).toBeCloseTo(mark.top, 0);
      expect(preview.height).toBe(mark.height);
      expect(box(".appearance-actions").top - box(".appearance-reinstall").bottom).toBeGreaterThanOrEqual(12);
    } else if (leaf === "agent") {
      const warning = await screen.findByText(/cannot restart from the console/);
      const actions = box(".settings-row-actions");
      const copy = warning.getBoundingClientRect();
      expect(copy.right <= actions.left || copy.bottom <= actions.top).toBe(true);
    } else {
      const field = box(leaf === "new-conversations" ? ".model-selector__trigger" : ".browser-data-modes");
      expect(field.left).toBe(summary.left);
      if (phone) expect(field.right).toBe(summary.right);
      if (width === 1440) expect(field.width).toBeLessThanOrEqual(360);
    }
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
    if (shots && coarse === phone) await page.screenshot({ path: `${shots}/${width}-${leaf}${fallbackFonts ? "-fallback-fonts" : ""}.png` });
    if (leaf === "console" && !coarse && width === 1440) {
      content.querySelector<HTMLInputElement>("#console-name")!.focus();
      await userEvent.tab();
      const checked = screen.getByRole("radio", { name: "Evergreen" });
      expect(checked).toHaveFocus();
      expect(getComputedStyle(checked.closest("label")!).outlineStyle).toBe("solid");
    }
    view.unmount();
  }
});
