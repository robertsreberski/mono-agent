import { render, screen, waitFor } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { AgentSettingsScreen } from "./components/agent-settings/AgentSettingsScreen";
import { capabilityConsoleStore as store } from "./test/capability-console-store";
import { fixtureCatalog, fixtureProviders, fixtureSettings } from "./test/agent-settings-fixture";
import { capabilitySnapshot } from "./test/capability-fixtures";
import { expandCapability } from "./test/capability-tree-queries";
import { agent } from "./test/fixtures";
import "./styles.css";

vi.mock("./console-store", async () => import("./test/capability-console-store"));
declare module "@vitest/browser/context" { interface BrowserCommands { prepareCapabilityScreenshots(): Promise<void>; tapSettingsInputBand(): Promise<void> } }
const baseline = { ...store };
afterEach(() => { Object.assign(store, baseline); vi.restoreAllMocks(); });
const shots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS as string | undefined;
for (const width of [390, 1440]) it(`uses equal compact control boxes with nonoverlapping touch bands at ${width}px`, async () => {
  await commands.prepareCapabilityScreenshots();
  await commands.emulateColorScheme("light");
  await page.viewport(width, 900);
  vi.spyOn(api, "agentSettings").mockResolvedValue(fixtureSettings());
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  const atlas = agent("atlas", { label: "Atlas", agentSettingsVersion: 1, supportsCapabilitySetup: true, providers: fixtureProviders });
  Object.assign(store, { selectedAgent: atlas, agents: [atlas], catalogBySource: { atlas: fixtureCatalog } });
  render(<div className="app-shell is-settings-open"><div className="settings-region"><AgentSettingsScreen section="capabilities" layout={width <= 900 ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} /></div></div>);
  await waitFor(() => expect(document.querySelector(".cap-editor")).not.toBeNull());
  await expandCapability("identity"); await expandCapability("model-routes"); await expandCapability("sessions");
  const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  const select = screen.getByRole("combobox", { name: "Mode" });
  const trigger = screen.getByRole("button", { name: "Primary" });
  const button = screen.getByRole("button", { name: "Use default for Name" });
  const coarse = matchMedia("(pointer: coarse)").matches;
  const expected = coarse ? 26 : 28;
  expect([input, select, trigger, button].map((element) => element.getBoundingClientRect().height)).toEqual([expected, expected, expected, expected]);
  expect(getComputedStyle(select).appearance).toBe("none");
  expect(select.parentElement?.querySelector(".cap-select-chevron")).toBeVisible();
  const addFallback = screen.getByRole("button", { name: "Add fallback" });
  expect(addFallback).toHaveClass("settings-button", "is-ghost");
  expect(addFallback.querySelectorAll("svg")).toHaveLength(1);
  const move = screen.getByRole("button", { name: "Move Atlas Fast down" });
  expect(move.getBoundingClientRect().width).toBe(expected);
  expect(move.querySelector("svg")?.getBoundingClientRect().width).toBe(14);
  expect(screen.queryByRole("button", { name: "Use default for Fallbacks" })).not.toBeInTheDocument();
  if (width === 1440) {
    expect(trigger.getBoundingClientRect().width).toBe(300);
    expect(input.getBoundingClientRect().left).toBe(trigger.getBoundingClientRect().left);
    const fallback = screen.getByRole("button", { name: "Fallback 1 model" });
    expect(fallback.getBoundingClientRect().width).toBe(280);
    expect(fallback.getBoundingClientRect().left).toBe(trigger.getBoundingClientRect().left);
  }
  const limits = document.querySelector<HTMLDetailsElement>("#capability-runtime-limits")!;
  if (!limits.open) await expandCapability("runtime-limits");
  expect(screen.getByRole("textbox", { name: "Longest wait" })).toHaveAttribute("placeholder", "15");
  expect(screen.getByRole("combobox", { name: "Longest wait unit" })).toHaveValue("seconds");
  expect(screen.queryByText(/Default: 15 seconds/)).not.toBeInTheDocument();
  if (coarse) {
    input.scrollIntoView({ block: "center" });
    const testBand = (element: HTMLElement, owner: HTMLElement) => {
      element.scrollIntoView({ block: "center" });
      const { left, width, top, bottom } = element.getBoundingClientRect();
      for (const y of [top - 8, bottom + 7]) expect(owner.contains(document.elementFromPoint(left + width / 2, y))).toBe(true);
    };
    testBand(input, input.closest("label")!);
    testBand(select, select.closest("label")!);
    testBand(trigger, trigger);
    testBand(button, button);
    await commands.tapSettingsInputBand();
    await waitFor(() => expect(input).toHaveFocus());
  }
  if (shots && coarse === (width === 390)) {
    // Put the four real rendered controls side by side for the measurement
    // frame, without changing their class, box metric or pointer context.
    const proof = document.createElement("div");
    proof.className = "cap-editor";
    Object.assign(proof.style, { position: "fixed", zIndex: "120", inset: "28% 12px auto", height: "100px", padding: "18px 10px", background: "var(--panel)", display: "grid", gridTemplateColumns: "repeat(4,minmax(0,1fr))", alignItems: "center" });
    for (const control of [input, select, trigger, button]) { const clone = control.cloneNode(true) as HTMLElement; clone.removeAttribute("id"); clone.style.width = "100%"; clone.style.overflow = "hidden"; proof.append(clone); }
    document.querySelector(".settings-page")!.append(proof);
    await page.screenshot({ path: `${shots}/${width}-equal-control-heights.png` });
    proof.remove();
  }
});
