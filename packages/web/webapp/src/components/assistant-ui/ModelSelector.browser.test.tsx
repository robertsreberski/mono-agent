import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import "../../styles.css";
import { lateFrames } from "../../test/late-frames";
import { sameRunPreset } from "../run-presets";
import { ModelSelector, type ModelSelectorPresets } from "./ModelSelector";
import { fewSelectorPresetRows, selectorModels, selectorPresetRows, selectorPresetState, selectorPresets, smallSelectorModels, unstarredPresetRows } from "./ModelSelector.fixtures";

function Example({ settings = false, middle = false, small = false, presets, editor = false }: {
  settings?: boolean; middle?: boolean; small?: boolean; presets?: ModelSelectorPresets; editor?: boolean;
}) {
  // With stars, the selector shows the settings the "current" star names.
  const [value, setValue] = useState(small ? "atlas:standard" : presets ? selectorPresetState.value : "");
  const [effort, setEffort] = useState(small ? "low" : presets ? selectorPresetState.effort : "medium");
  const [context, setContext] = useState(true);
  return <div className={settings ? "settings-screen" : "composer-actions"}
    style={{ position: "fixed", left: 16, right: 16, ...(middle ? { top: "50%" } : settings ? { top: 100 } : { bottom: 20 }) }}>
    <ModelSelector models={small ? smallSelectorModels : selectorModels} value={value} effort={effort} context1M={context}
      onValueChange={setValue} onEffortChange={setEffort} onContext1MChange={setContext}
      onReset={() => { setValue(""); setEffort(""); }} agentDefaultId="atlas:standard"
      showModelChangeHint side={settings ? "bottom" : "top"}
      {...(presets ? { presets } : {})}
      {...(editor ? { editor: { label: "Fallback model", catalog: "current" as const } } : {})} />
  </div>;
}
const shots = import.meta.env.VITE_MODEL_SELECTOR_SHOTS as string | undefined;
const capture = async (name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };

/** Visibility includes clipping ancestors, not just the element's viewport rect. */
function insideVisibleBox(element: Element, popup: Element) {
  const rect = element.getBoundingClientRect();
  expect(rect.width).toBeGreaterThan(0);
  expect(rect.height).toBeGreaterThan(0);
  expect(rect.left).toBeGreaterThanOrEqual(-1);
  expect(rect.top).toBeGreaterThanOrEqual(-1);
  expect(rect.right).toBeLessThanOrEqual(window.innerWidth + 1);
  expect(rect.bottom).toBeLessThanOrEqual(window.innerHeight + 1);
  let ancestor = element.parentElement;
  while (ancestor) {
    const bounds = ancestor.getBoundingClientRect();
    const style = getComputedStyle(ancestor);
    if (ancestor === popup || /(auto|scroll|hidden|clip)/u.test(style.overflowX)) {
      expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1);
      expect(rect.right).toBeLessThanOrEqual(bounds.right + 1);
    }
    if (ancestor === popup || /(auto|scroll|hidden|clip)/u.test(style.overflowY)) {
      expect(rect.top).toBeGreaterThanOrEqual(bounds.top - 1);
      expect(rect.bottom).toBeLessThanOrEqual(bounds.bottom + 1);
    }
    if (ancestor === popup) break;
    ancestor = ancestor.parentElement;
  }
}
afterEach(async () => { cleanup(); await commands.emulateColorScheme(null); await page.viewport(1440, 1000); });

const sizes = [[320, 568], [375, 667], [390, 844], [430, 932], [844, 390], [1280, 720], [1280, 800], [1440, 900]] as const;
it.each(sizes.flatMap(([width, height]) => [false, true].map((settings) => ({ width, height, settings }))))(
  "keeps the worst-case selector reachable at $width×$height (settings=$settings)", async ({ width, height, settings }) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("dark");
    render(<Example settings={settings} />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    fireEvent.click(trigger);
    const popup = await screen.findByRole("dialog");
    const search = within(popup).getByRole("combobox", { name: "Search models" });
    const close = within(popup).getByRole("button", { name: "Close" });
    const reset = within(popup).getByRole("button", { name: "Reset to agent default" });
    const context = within(popup).getByRole("radio", { name: "1M" });
    const fixed = [search, context, close, reset];
    const selectedEffort = within(popup).getByRole("radio", { name: "Medium" });
    await waitFor(() => [...fixed, selectedEffort].forEach((control) => insideVisibleBox(control, popup)));
    expect(popup.scrollHeight).toBeLessThanOrEqual(popup.clientHeight);
    expect(popup.scrollWidth).toBeLessThanOrEqual(popup.clientWidth);
    const name = `${settings ? "settings" : "composer"}-dark-${width}x${height}`;
    await capture(name);
    // Every provider/effort is reachable by horizontal scrolling; vertical size
    // stays constant and the footer never leaves the visible box.
    for (const groupName of ["Filter by provider", "Reasoning effort"]) {
      const group = within(popup).getByRole("radiogroup", { name: groupName });
      for (const radio of within(group).getAllByRole("radio")) {
        radio.scrollIntoView({ block: "nearest", inline: "nearest" });
        await waitFor(() => insideVisibleBox(radio, popup));
        fixed.forEach((control) => insideVisibleBox(control, popup));
        if (width <= 560 || height === 390) expect(radio.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      }
      group.scrollLeft = 0;
    }
    const list = popup.querySelector<HTMLElement>('[data-slot="model-selector-scroll"]')!;
    for (const model of within(popup).getAllByRole("option")) {
      model.scrollIntoView({ block: "nearest" });
      await waitFor(() => insideVisibleBox(model, popup));
      fixed.forEach((control) => insideVisibleBox(control, popup));
    }
    const hint = within(popup).getByText(/Changing the model rebuilds context/u);
    hint.scrollIntoView({ block: "nearest" });
    await waitFor(() => insideVisibleBox(hint, popup));
    fixed.forEach((control) => insideVisibleBox(control, popup));
    expect(list.scrollTop).toBeGreaterThan(0);
    if (!settings && width === 390) await capture("composer-dark-390x844-scrolled-list");
    fireEvent.change(search, { target: { value: "no-such-model" } });
    await waitFor(() => insideVisibleBox(within(popup).getByText("No models match."), popup));
    fixed.forEach((control) => insideVisibleBox(control, popup));
    if (!settings && width === 390) await capture("composer-dark-390x844-empty-search");
    fireEvent.click(close);
    await waitFor(() => expect(trigger).toHaveFocus());
  },
);
it.each([[390, 844], [1280, 800]])("captures light theme %ix%i", async (width, height) => {
  await page.viewport(width, height);
  await commands.emulateColorScheme("light");
  render(<Example />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  await waitFor(() => insideVisibleBox(within(popup).getByRole("button", { name: "Close" }), popup));
  await capture(`composer-light-${width}x${height}`);
});
it("preserves keyboard navigation and restores focus on Escape", async () => {
  await page.viewport(375, 667);
  render(<Example />);
  const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
  trigger.focus();
  await userEvent.keyboard("{ArrowDown}");
  const popup = await screen.findByRole("dialog");
  const search = within(popup).getByRole("combobox", { name: "Search models" });
  await waitFor(() => expect(search).toHaveFocus());
  await userEvent.keyboard("{End}{Enter}");
  expect(trigger).toHaveTextContent("Summit Compact");
  await userEvent.keyboard("{Home}{Enter}");
  expect(trigger).toHaveTextContent("Default · Atlas Standard");
  const efforts = within(popup).getByRole("radiogroup", { name: "Reasoning effort" });
  const medium = within(efforts).getByRole("radio", { name: "Medium" });
  medium.focus();
  await userEvent.keyboard("{ArrowRight}");
  const high = within(efforts).getByRole("radio", { name: "High" });
  expect(high).toBeChecked();
  expect(high).toHaveFocus();
  insideVisibleBox(high, popup);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("finishes closing the phone sheet under reduced motion when its colors change as it closes, and gives focus back", async () => {
  await page.viewport(390, 844);
  await commands.emulateReducedMotion("reduce");
  const restore = lateFrames(16);
  try {
    render(<Example />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    for (let round = 0; round < 3; round += 1) {
      await userEvent.click(trigger);
      const popup = await screen.findByRole("dialog");
      // The picker declares no motion, so reduced motion's 1 ms transitions give Base UI nothing to wait for on close.
      for (const part of [popup, document.querySelector(".model-selector__backdrop")!]) expect(getComputedStyle(part).transitionProperty).toBe("none");
      // It closes, and the theme changes while it is still closing.
      await userEvent.keyboard("{Escape}");
      await commands.emulateColorScheme("dark");
      await commands.emulateColorScheme("light");
      await waitFor(() => expect(document.querySelector("[data-slot='model-selector-content'], .model-selector__backdrop")).toBeNull());
      expect(trigger).toHaveFocus();
    }
  } finally {
    restore();
    await commands.emulateReducedMotion(null);
  }
});

it("uses collision space for a settings trigger in the middle of a short desktop", async () => {
  await page.viewport(1280, 720);
  render(<Example settings middle />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const close = within(popup).getByRole("button", { name: "Close" });
  await waitFor(() => insideVisibleBox(close, popup));
  expect(popup.getBoundingClientRect().height).toBeLessThan(360);
  for (const model of within(popup).getAllByRole("option")) {
    model.scrollIntoView({ block: "nearest" });
    await waitFor(() => insideVisibleBox(model, popup));
    insideVisibleBox(close, popup);
  }
});

it.each([[390, 844], [1280, 800]])("sizes a small catalog to content at %ix%i", async (width, height) => {
  await page.viewport(width, height);
  await commands.emulateColorScheme("dark");
  render(<Example small />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const close = within(popup).getByRole("button", { name: "Close" });
  await waitFor(() => insideVisibleBox(close, popup));
  const list = popup.querySelector<HTMLElement>('[data-slot="model-selector-list"]')!;
  const sizer = list.querySelector<HTMLElement>("[cmdk-list-sizer]")!;
  const style = getComputedStyle(list);
  const naturalHeight = sizer.getBoundingClientRect().height + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  // The hint's collapsing paragraph margins may straddle the sizer box.
  expect(Math.abs(list.getBoundingClientRect().height - naturalHeight)).toBeLessThan(16);
  expect(popup.getBoundingClientRect().height).toBeLessThan(500);
  const effort = within(popup).getByRole("radiogroup", { name: "Reasoning effort" });
  expect(effort).toHaveAttribute("data-overflow-start", "false");
  expect(effort).toHaveAttribute("data-overflow-end", "false");
  expect(getComputedStyle(effort).getPropertyValue("--fade-start").trim()).toBe("#000");
  expect(getComputedStyle(effort).getPropertyValue("--fade-end").trim()).toBe("#000");
  expect(getComputedStyle(effort).maskImage).toBe("none");
  await capture(`composer-dark-${width}x${height}-small-catalog`);
});
it("wraps all seven desktop efforts without horizontal scrolling", async () => {
  await page.viewport(1280, 800);
  render(<Example />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const group = within(popup).getByRole("radiogroup", { name: "Reasoning effort" });
  await waitFor(() => expect(group).toHaveAttribute("data-overflow-end", "false"));
  expect(group.scrollWidth).toBe(group.clientWidth);
  expect(getComputedStyle(group).flexWrap).toBe("wrap");
  expect(getComputedStyle(group).maskImage).toBe("none");
  const radios = within(group).getAllByRole("radio");
  expect(new Set(radios.map((radio) => radio.getBoundingClientRect().top)).size).toBe(2);
  for (const radio of radios) insideVisibleBox(radio, popup);
});
it("updates edge fades on scroll/resize and translates wheel only while it can scroll", async () => {
  await page.viewport(390, 844);
  render(<Example />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const providers = within(popup).getByRole("radiogroup", { name: "Filter by provider" });
  const effort = within(popup).getByRole("radiogroup", { name: "Reasoning effort" });
  for (const group of [providers, effort]) {
    group.scrollLeft = 0;
    await waitFor(() => expect(group).toHaveAttribute("data-overflow-start", "false"));
    expect(group).toHaveAttribute("data-overflow-end", "true");
    expect(getComputedStyle(group).getPropertyValue("--fade-start").trim()).toBe("#000");
    expect(getComputedStyle(group).getPropertyValue("--fade-end").trim()).toBe("transparent");
    expect(getComputedStyle(group).maskImage).toContain("linear-gradient");
    const wheelBack = new WheelEvent("wheel", { deltaY: -60, bubbles: true, cancelable: true });
    group.dispatchEvent(wheelBack);
    expect(wheelBack.defaultPrevented).toBe(false);
    const wheelForward = new WheelEvent("wheel", { deltaY: 60, bubbles: true, cancelable: true });
    group.dispatchEvent(wheelForward);
    expect(wheelForward.defaultPrevented).toBe(true);
    expect(group.scrollLeft).toBeGreaterThan(0);
    expect(group).toHaveAttribute("data-overflow-start", "true");
    expect(group).toHaveAttribute("data-overflow-end", "true");
    expect(getComputedStyle(group).getPropertyValue("--fade-start").trim()).toBe("transparent");
    group.scrollLeft = group.scrollWidth;
    await waitFor(() => expect(group).toHaveAttribute("data-overflow-end", "false"));
    expect(group).toHaveAttribute("data-overflow-start", "true");
    expect(getComputedStyle(group).getPropertyValue("--fade-end").trim()).toBe("#000");
    const wheelAtEnd = new WheelEvent("wheel", { deltaY: 60, bubbles: true, cancelable: true });
    group.dispatchEvent(wheelAtEnd);
    expect(wheelAtEnd.defaultPrevented).toBe(false);
  }
  await page.viewport(844, 390);
  await waitFor(() => expect(providers).toHaveAttribute("data-overflow-start", "false"));
  await waitFor(() => expect(providers).toHaveAttribute("data-overflow-end", "false"));
  expect(getComputedStyle(providers).maskImage).toBe("none");
  expect(getComputedStyle(providers).overscrollBehaviorY).toBe("auto");
  const fittingWheel = new WheelEvent("wheel", { deltaY: 60, bubbles: true, cancelable: true });
  providers.dispatchEvent(fittingWheel);
  expect(fittingWheel.defaultPrevented).toBe(false);
});
it("keeps search height stable until cleared and suppresses only the popup focus ring", async () => {
  await page.viewport(390, 844);
  render(<Example />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const search = within(popup).getByRole("combobox", { name: "Search models" });
  const initialHeight = popup.getBoundingClientRect().height;
  popup.focus();
  expect(getComputedStyle(popup).outlineStyle).toBe("none");
  const close = within(popup).getByRole("button", { name: "Close" });
  close.focus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}{Tab}");
  expect(getComputedStyle(close).outlineStyle).not.toBe("none");
  fireEvent.change(search, { target: { value: "no-such-model" } });
  await waitFor(() => expect(within(popup).getByText("No models match.")).toBeVisible());
  expect(Math.abs(popup.getBoundingClientRect().height - initialHeight)).toBeLessThan(1);
  insideVisibleBox(close, popup);
  fireEvent.change(search, { target: { value: "" } });
  const provider = within(popup).getByRole("radio", { name: "Atlas" });
  fireEvent.click(provider);
  await waitFor(() => expect(popup.getBoundingClientRect().height).toBeLessThan(initialHeight - 20));
});

it("keeps used routes visible but skips them during keyboard selection", async () => {
  await page.viewport(1440, 900);
  const choose = vi.fn();
  render(<ModelSelector models={[
    { id: "morgan:standard", name: "Atlas Standard", provider: "morgan", unavailableReason: "Already Primary", efforts: [] },
    { id: "morgan:mini", name: "Atlas Mini", provider: "morgan", efforts: [] },
  ]} value="" effort="" onValueChange={choose} onEffortChange={() => {}} editor={{ label: "Add fallback", catalog: "current", add: true }} />);
  const trigger = screen.getByRole("button", { name: "Add fallback" });
  trigger.focus();
  await userEvent.keyboard("{ArrowDown}");
  const popup = await screen.findByRole("dialog");
  const used = within(popup).getByRole("option", { name: /Already Primary/ });
  expect(used).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(used);
  expect(choose).not.toHaveBeenCalled();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(choose).toHaveBeenCalledExactlyOnceWith("morgan:mini");
});

// Eight starred presets (the cap) above the dense catalog, at the smallest
// phone, a landscape phone and desktop: every Apply and Remove is reachable
// inside the one scroller while search, window, reset and close stay put.
it.each([[320, 568], [390, 844], [844, 390], [1280, 800]] as const)(
  "keeps eight starred presets and their Remove buttons reachable at %i×%i", async (width, height) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("dark");
    render(<Example presets={selectorPresets()} />);
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const popup = await screen.findByRole("dialog");
    const fixed = [
      within(popup).getByRole("combobox", { name: "Search models" }),
      within(popup).getByRole("radio", { name: "1M" }),
      within(popup).getByRole("button", { name: "Close" }),
      within(popup).getByRole("button", { name: "Reset to agent default" }),
    ];
    await waitFor(() => fixed.forEach((control) => insideVisibleBox(control, popup)));
    expect(popup.scrollHeight).toBeLessThanOrEqual(popup.clientHeight);
    expect(popup.scrollWidth).toBeLessThanOrEqual(popup.clientWidth);
    const section = within(popup).getByRole("region", { name: "Starred" });
    const scroller = popup.querySelector<HTMLElement>('[data-slot="model-selector-scroll"]')!;
    // Stars are in the same scroller, above the model rows, never inside the listbox.
    expect(scroller.contains(section)).toBe(true);
    expect(section.closest('[role="listbox"]')).toBeNull();
    expect(section.compareDocumentPosition(within(popup).getByRole("listbox")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The current settings are starred: no header action. That star's own
    // row (marked current) carries the only way to unstar it.
    expect(within(section).queryByRole("button", { name: /Star current|Unstar/u })).toBeNull();
    const controls = [...selectorPresetRows.flatMap((row) => [
      within(section).getByRole("button", { name: new RegExp(`^Apply ${row.label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u") }),
      within(section).getByRole("button", { name: `Remove star: ${row.label}` }),
    ])];
    expect(controls).toHaveLength(16);
    for (const control of controls) {
      control.scrollIntoView({ block: "nearest", inline: "nearest" });
      await waitFor(() => insideVisibleBox(control, popup));
      fixed.forEach((item) => insideVisibleBox(item, popup));
      if (width <= 560 || height === 390) expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
    // The model rows below remain reachable in the same scroller.
    const last = within(popup).getAllByRole("option").at(-1)!;
    last.scrollIntoView({ block: "nearest" });
    await waitFor(() => insideVisibleBox(last, popup));
    fixed.forEach((item) => insideVisibleBox(item, popup));
    scroller.scrollTop = 0;
    await capture(`starred-8-presets-synthetic-1-degraded-dark-${width}x${height}`);
  },
);

it.each([[390, 844], [1280, 800]] as const)("captures starred presets with one degraded at %i×%i", async (width, height) => {
  await page.viewport(width, height);
  await commands.emulateColorScheme("light");
  render(<Example presets={selectorPresets({ rows: fewSelectorPresetRows })} />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  await waitFor(() => insideVisibleBox(within(popup).getByRole("button", { name: "Close" }), popup));
  expect(within(popup).getByText("Model no longer available")).toBeVisible();
  await commands.parkPointer();
  await capture(`starred-presets-synthetic-1-degraded-light-${width}x${height}`);
});

it("applies a valid star, keeps an unavailable one inert with its reason, and removes either", async () => {
  await page.viewport(390, 844);
  const onApply = vi.fn().mockReturnValue(true);
  const onRemove = vi.fn().mockResolvedValue(undefined);
  render(<Example presets={selectorPresets({ onApply, onRemove })} />);
  const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
  // The selector state matches the star marked current (fixture consistency).
  expect(trigger).toHaveTextContent("Atlas Standard");
  expect(trigger).toHaveTextContent("Medium");
  fireEvent.click(trigger);
  const popup = await screen.findByRole("dialog");
  const degraded = selectorPresetRows[4]!;
  const inert = within(popup).getByRole("button", { name: `Apply ${degraded.label}` });
  expect(inert).toHaveAttribute("aria-disabled", "true");
  expect(inert).toHaveAccessibleDescription("Model no longer available");
  fireEvent.click(inert);
  expect(onApply).not.toHaveBeenCalled();
  await userEvent.click(within(popup).getByRole("button", { name: `Remove star: ${degraded.label}` }));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(degraded.preset);
  expect(within(popup).getByRole("button", { name: `Apply ${selectorPresetRows[0]!.label}, current` })).toBeInTheDocument();
  const valid = selectorPresetRows[1]!;
  await userEvent.click(within(popup).getByRole("button", { name: `Apply ${valid.label}` }));
  expect(onApply).toHaveBeenCalledExactlyOnceWith(valid);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
});

it("activates star buttons by keyboard without ever selecting cmdk's highlighted model", async () => {
  await page.viewport(1280, 800);
  const onApply = vi.fn().mockReturnValue(true);
  const onRemove = vi.fn().mockResolvedValue(undefined);
  render(<Example presets={selectorPresets({ onApply, onRemove })} />);
  const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
  const before = trigger.textContent;
  const open = async () => {
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}");
    const popup = await screen.findByRole("dialog");
    const search = within(popup).getByRole("combobox", { name: "Search models" });
    await waitFor(() => expect(search).toHaveFocus());
    // Move cmdk's highlight AWAY from the selected model, so an Enter that
    // leaked to cmdk would visibly change the selection.
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    const highlighted = popup.querySelector('[cmdk-item][data-selected="true"]');
    expect(highlighted).not.toBeNull();
    expect(highlighted).not.toHaveAttribute("data-model-selected");
    return popup;
  };
  const tabTo = async (name: string) => {
    for (let step = 0; step < 40; step += 1) {
      await userEvent.tab();
      if (document.activeElement?.getAttribute("aria-label") === name) return document.activeElement as HTMLElement;
    }
    throw new Error(`Tab never reached ${name}`);
  };

  // Enter and Space on the disabled star: nothing applies, the picker stays.
  let popup = await open();
  const degraded = selectorPresetRows[4]!;
  await tabTo(`Apply ${degraded.label}`);
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard(" ");
  expect(onApply).toHaveBeenCalledTimes(0);
  expect(screen.getByRole("dialog")).toBe(popup);
  expect(trigger.textContent).toBe(before);

  // Tab order reaches the current star's Apply, then its Remove (there is no
  // header action while the current settings are starred); Enter on Remove.
  const current = selectorPresetRows[0]!;
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  popup = await open();
  const order: string[] = [];
  for (let step = 0; step < 40 && order.length < 2; step += 1) {
    await userEvent.tab();
    const name = document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "";
    expect(name).not.toMatch(/Star current|Unstar/u);
    if (name === `Apply ${current.label}, current` || name === `Remove star: ${current.label}`) order.push(name);
  }
  expect(order).toEqual([`Apply ${current.label}, current`, `Remove star: ${current.label}`]);
  await userEvent.keyboard("{Enter}");
  expect(onRemove).toHaveBeenCalledExactlyOnceWith(current.preset);
  expect(trigger.textContent).toBe(before);

  // Enter on a valid Apply: exactly one more apply, and cmdk did not act.
  const valid = selectorPresetRows[1]!;
  await tabTo(`Apply ${valid.label}`);
  await userEvent.keyboard("{Enter}");
  expect(onApply).toHaveBeenCalledExactlyOnceWith(valid);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(trigger.textContent).toBe(before);
});

it("keeps the picker open with no Apply while a star is refused or blocked", async () => {
  await page.viewport(390, 844);
  const onApply = vi.fn().mockReturnValue(false);
  const { rerender } = render(<Example presets={selectorPresets({ onApply })} />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const valid = selectorPresetRows[1]!;
  // Refused at activation (for example expired catalog evidence): stays open.
  await userEvent.click(within(popup).getByRole("button", { name: `Apply ${valid.label}` }));
  expect(onApply).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).toBe(popup);
  // Blocked by compaction: every Apply is disabled and explains why.
  rerender(<Example presets={selectorPresets({ onApply, applyBlocked: "Available after compaction" })} />);
  const blocked = within(popup).getByRole("button", { name: `Apply ${valid.label}` });
  expect(blocked).toHaveAttribute("aria-disabled", "true");
  expect(blocked).toHaveAccessibleDescription("Available after compaction");
  fireEvent.click(blocked);
  expect(onApply).toHaveBeenCalledTimes(1);
  // Remove stays available.
  expect(within(popup).getByRole("button", { name: `Remove star: ${valid.label}` })).toBeEnabled();
});

it("searches stars by model, effort and window, and leaves provider chips to the model list", async () => {
  await page.viewport(1280, 800);
  render(<Example presets={selectorPresets()} />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  const presetNames = () => within(popup).queryAllByRole("button", { name: /^Apply / }).map((button) => button.getAttribute("aria-label"));
  fireEvent.click(within(popup).getByRole("radio", { name: "Grove" }));
  expect(presetNames()).toHaveLength(8);
  fireEvent.click(within(popup).getByRole("radio", { name: "All" }));
  const search = within(popup).getByRole("combobox", { name: "Search models" });
  fireEvent.change(search, { target: { value: "extra high" } });
  await waitFor(() => expect(presetNames()).toEqual(["Apply Harbor Pro · Extra high · 1M"]));
  fireEvent.change(search, { target: { value: "default effort" } });
  await waitFor(() => expect(presetNames()).toEqual(["Apply Juniper Compact · Default effort · Standard"]));
  fireEvent.change(search, { target: { value: "1m" } });
  await waitFor(() => expect(presetNames()).toHaveLength(3));
  // Nothing matching hides the section rather than showing an empty one.
  fireEvent.change(search, { target: { value: "no-such-model" } });
  await waitFor(() => expect(within(popup).queryByRole("region", { name: "Starred" })).toBeNull());
});

it("shows star pending, failure and the cap in place", async () => {
  await page.viewport(390, 844);
  // The fixtures agree with the selector state they render with: exactly the
  // starred list's current row names it, and no "unstarred" row does.
  const effective = { model: selectorPresetState.value, effort: selectorPresetState.effort, context1M: selectorPresetState.context1M };
  expect(selectorPresetRows.filter((row) => row.current).map((row) => row.preset)).toEqual([effective]);
  expect(selectorPresetRows.filter((row) => sameRunPreset(row.preset, effective)).map((row) => row.current)).toEqual([true]);
  expect(unstarredPresetRows.filter((row) => row.current || sameRunPreset(row.preset, effective))).toEqual([]);
  let reject!: (error: Error) => void;
  const onStarCurrent = vi.fn(() => new Promise<void>((_resolve, rejectWith) => { reject = rejectWith; }));
  const { rerender } = render(<Example presets={selectorPresets({ rows: unstarredPresetRows.slice(0, 3), starred: false, onStarCurrent })} />);
  fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
  const popup = await screen.findByRole("dialog");
  await userEvent.click(within(popup).getByRole("button", { name: "Star current" }));
  expect(onStarCurrent).toHaveBeenCalledTimes(1);
  const saving = within(popup).getByRole("button", { name: "Saving…" });
  expect(saving).toBeDisabled();
  reject(new Error("This agent is offline. Reconnect it before starring a preset."));
  expect(await within(popup).findByRole("alert")).toHaveTextContent("This agent is offline");
  expect(within(popup).getByRole("button", { name: "Star current" })).toBeEnabled();
  rerender(<Example presets={selectorPresets({ rows: unstarredPresetRows, starred: false, starBlocked: "8 of 8 starred · remove one first" })} />);
  expect(within(popup).getByRole("button", { name: "Star current" })).toBeDisabled();
  // An unresolved window keeps Star current disabled with its reason.
  rerender(<Example presets={selectorPresets({ rows: unstarredPresetRows, starred: false, starBlocked: "Checking this model's details…" })} />);
  expect(within(popup).getByRole("button", { name: "Star current" })).toBeDisabled();
  expect(within(popup).getByText("Checking this model's details…")).toBeVisible();
  // Once the current settings are starred, the header has no action at all.
  rerender(<Example presets={selectorPresets()} />);
  expect(within(popup).queryByRole("button", { name: /Star current|Unstar/u })).toBeNull();
  expect(within(popup).queryByText("Checking this model's details…")).toBeNull();
  expect(within(popup).getByRole("button", { name: `Remove star: ${selectorPresetRows[0]!.label}` })).toBeEnabled();
  rerender(<Example presets={selectorPresets({ rows: unstarredPresetRows, starred: false, starBlocked: "8 of 8 starred · remove one first" })} />);
  expect(within(popup).getByRole("button", { name: "Star current" })).toBeDisabled();
  expect(within(popup).getByText("8 of 8 starred · remove one first")).toBeVisible();
});

it("never offers stars in the authored editor mode", async () => {
  await page.viewport(1280, 800);
  render(<Example settings editor presets={selectorPresets()} />);
  fireEvent.click(screen.getByRole("button", { name: "Fallback model" }));
  const popup = await screen.findByRole("dialog");
  expect(within(popup).queryByRole("region", { name: "Starred" })).toBeNull();
  expect(within(popup).queryByRole("button", { name: /Star current|Unstar current/u })).toBeNull();
});
