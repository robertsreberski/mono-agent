import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WebConsoleTimeReport, WebConsoleTimeTracking } from "../../../../src/contracts";
import { api } from "../../api";
import { consoleTimeRecorderForTest, resetConsoleTimeTracker, useConsoleTimeRecorder } from "../../console-time-tracker";
import { CapabilityBrowserPreview } from "../../test/CapabilityBrowserPreview";
import { capabilityConsoleStore as store } from "../../test/capability-console-store";
import "../../styles.css";

/**
 * Settings → Console → Time tracking on the real Settings screen, with fictional
 * data only. `VITE_CONSOLE_TIME_SHOTS=<absolute dir>` writes populated report
 * frames at 1440px and 390px.
 */
vi.mock("../../console-store", async () => import("../../test/capability-console-store"));
declare module "@vitest/browser/context" { interface BrowserCommands { prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>; parkPointer(): Promise<void> } }

const shots = import.meta.env.VITE_CONSOLE_TIME_SHOTS as string | undefined;
const baselineStore = { ...store };
const EPOCH = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const now = () => new Date().toISOString();
const tracking = (state: WebConsoleTimeTracking["state"] = "on"): WebConsoleTimeTracking => state === "off"
  ? { state, retentionDays: 90, hasHistory: false, serverTime: now() }
  : { state, epoch: EPOCH, since: "2026-11-01T08:15:00.000Z", retentionDays: 90, hasHistory: true, serverTime: now() };
const conversations = [
  { threadId: "fictional-seed-order", sourceId: "atlas", projectId: "fictional-garden", title: "Seed order for Morgan’s allotment", archived: false, seconds: 7_380 },
  { threadId: "fictional-review", sourceId: "juniper", projectId: null, title: "Quarterly review draft", archived: false, seconds: 5_460 },
  { threadId: "fictional-trip", sourceId: "atlas", projectId: "fictional-travel", title: "Train times to the coast", archived: false, seconds: 3_120 },
  { threadId: "fictional-recipes", sourceId: "atlas", projectId: null, title: "Weeknight recipes with what is in season", archived: true, seconds: 1_740 },
  { threadId: "fictional-bike", sourceId: "juniper", projectId: null, title: "Bike service checklist", archived: false, seconds: 900 },
];
function report(query: Record<string, string>): WebConsoleTimeReport {
  const days = Number(query.days);
  const end = Date.parse(`${query.date}T00:00:00Z`);
  const factor = query.threadId ? 0.25 : query.projectId ? 0.4 : query.sourceId ? 0.6 : 1;
  const dayRows = Array.from({ length: days }, (_, index) => {
    const date = new Date(end - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10);
    const base = [5_400, 7_800, 3_000, 9_600, 6_300, 1_200, 4_500][index % 7]! * factor;
    const conversation = Math.round(base * 0.82 / 5) * 5, other = query.sourceId || query.projectId || query.threadId ? 0 : Math.round(base * 0.18 / 5) * 5;
    return { date, start: `${date}T00:00:00.000Z`, end: `${date}T23:59:59.000Z`, seconds: conversation + other, conversationSeconds: conversation, ...(other || !(query.sourceId || query.projectId || query.threadId) ? { otherSeconds: other } : {}) };
  });
  const seconds = dayRows.reduce((sum, day) => sum + day.seconds, 0);
  const conversationSeconds = dayRows.reduce((sum, day) => sum + day.conversationSeconds, 0);
  const consoleScope = !(query.sourceId || query.projectId || query.threadId);
  const scope: WebConsoleTimeReport["scope"] = query.sourceId ? { kind: "agent", sourceId: query.sourceId, label: query.sourceId === "atlas" ? "Atlas" : "Juniper" }
    : query.projectId ? { kind: "project", projectId: query.projectId, sourceId: "atlas", name: "Garden plans" }
    : query.threadId ? { kind: "conversation", threadId: query.threadId, sourceId: "atlas", projectId: "fictional-garden", title: "Seed order for Morgan’s allotment", archived: false }
    : { kind: "console" };
  const scale = (value: number) => Math.round((value * Math.min(days, 7) / 7) * (days > 7 ? days / 7 : 1) / 5) * 5;
  const rows = conversations.map(row => ({ ...row, seconds: scale(row.seconds) })).filter(row => !query.sourceId || row.sourceId === query.sourceId).filter(row => !query.projectId || row.projectId === query.projectId);
  return {
    schema: "mono-agent.console-time.v1", computedAt: now(), timeZone: query.timeZone!, startDate: dayRows[0]!.date, endDate: query.date!,
    from: dayRows[0]!.start, to: dayRows.at(-1)!.end, estimate: { idleCapSeconds: 120, slotSeconds: 5, attention: "visible-focused-input" },
    tracking: tracking(), retainedFrom: "2026-08-01T00:00:00.000Z", partialRange: false, scope,
    totals: { seconds, conversationSeconds, ...(consoleScope ? { otherSeconds: seconds - conversationSeconds } : {}) }, days: dayRows,
    agents: query.projectId || query.threadId ? [] : [{ sourceId: "atlas", label: "Atlas", seconds: Math.round(seconds * 0.6 / 5) * 5, unassignedSeconds: scale(1_740) },
      { sourceId: "juniper", label: "Juniper", seconds: Math.round(seconds * 0.25 / 5) * 5, unassignedSeconds: scale(6_360) }].filter(row => !query.sourceId || row.sourceId === query.sourceId),
    projects: query.projectId || query.threadId || query.sourceId === "juniper" ? [] : [{ projectId: "fictional-garden", sourceId: "atlas", name: "Garden plans", seconds: scale(7_380) }, { projectId: "fictional-travel", sourceId: "atlas", name: "Coast trip", seconds: scale(3_120) }],
    conversations: query.threadId ? [] : rows,
    omitted: { agents: { count: 0, seconds: 0 }, projects: { count: 0, seconds: 0 }, conversations: consoleScope ? { count: 7, seconds: scale(2_100) } : { count: 0, seconds: 0 } },
  };
}

async function open(width: number, height: number, state: WebConsoleTimeTracking["state"] = "on") {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, height);
  const reads = vi.spyOn(api, "consoleTimeReport").mockImplementation(async (query) => report(query as Record<string, string>));
  vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(tracking(state));
  return { reads, view: render(<CapabilityBrowserPreview width={width} synthetic initialLeaf="time-tracking" />) };
}
async function frame(name: string, width: number) {
  if (!shots) return;
  await commands.parkPointer();
  document.querySelector<HTMLElement>(".settings-content")!.scrollTop = 0;
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  await page.screenshot({ path: `${shots}/console-time-${width}-${name}.png` });
}

beforeEach(() => resetConsoleTimeTracker());
afterEach(() => { cleanup(); Object.assign(store, baselineStore); vi.restoreAllMocks(); });

describe("console time tracking settings", () => {
  it.each([[1440, 1400], [390, 1900]] as const)("explains scope and stays opt-in at %spx", async (width, height) => {
    await open(width, height, "off");
    expect(await screen.findByRole("button", { name: "Turn on time tracking" })).toBeVisible();
    expect(screen.getByText(/Anyone who can open this console, on any device, can see this history/u)).toBeVisible();
    expect(screen.getByText(/cannot tell people apart/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Turn off and delete/u })).toBeNull();
    expect(api.consoleTimeReport).not.toHaveBeenCalled();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await frame("off-explained", width);
    const enable = vi.spyOn(api, "changeConsoleTimeTracking").mockResolvedValue(tracking("on"));
    fireEvent.click(screen.getByRole("button", { name: "Turn on time tracking" }));
    await waitFor(() => expect(enable).toHaveBeenCalledWith("enable", false));
    expect(await screen.findByRole("button", { name: "Pause" })).toBeVisible();
  });

  it.each([[1440, 1500], [390, 2000]] as const)("shows a populated report with ranges, drill-down and accessible values at %spx", async (width, height) => {
    const { reads } = await open(width, height);
    await screen.findByRole("heading", { name: "Estimated active time" });
    await waitFor(() => expect(reads).toHaveBeenCalledWith(expect.objectContaining({ days: "1", timeZone: zone }), expect.anything()));
    expect(screen.getByText(`Days in ${zone}`, { exact: false })).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    await waitFor(() => expect(document.querySelectorAll(".time-report-bar")).toHaveLength(7));
    expect(screen.getByText("Other console time")).toBeVisible();
    expect(screen.getByText("7 more not listed · 35m")).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    for (const scroller of document.querySelectorAll<HTMLElement>(".settings-content")) expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth + 1);
    await frame("report-7-days", width);
    fireEvent.click(screen.getByText("Daily values"));
    expect(screen.getByRole("table")).toBeVisible();
    // Drill down: agent → project → conversation, and back through the breadcrumb.
    fireEvent.click(within(screen.getByText("By agent").parentElement!).getByRole("button", { name: /Atlas/u }));
    await screen.findByText("No project");
    expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "atlas", days: "7" }), expect.anything());
    fireEvent.click(within(screen.getByText("By project").parentElement!).getByRole("button", { name: /Garden plans/u }));
    await waitFor(() => expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "fictional-garden" }), expect.anything()));
    const crumbs = screen.getByRole("navigation", { name: "Time report scope" });
    expect(within(crumbs).getAllByRole("listitem").map(item => item.textContent)).toEqual(["All activity", "Atlas", "Garden plans"]);
    fireEvent.click(await screen.findByRole("button", { name: /Seed order for Morgan/u }));
    expect(await screen.findByRole("button", { name: "Open conversation" })).toBeVisible();
    expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "fictional-seed-order" }), expect.anything());
    await frame("conversation-drill-down", width);
    fireEvent.click(within(crumbs).getByRole("button", { name: "All activity" }));
    await waitFor(() => expect(reads).toHaveBeenLastCalledWith(expect.not.objectContaining({ threadId: expect.anything() }), expect.anything()));
    // A custom range is bounded by retention and never reaches the future.
    fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
    const to = screen.getByLabelText("To") as HTMLInputElement;
    expect(to.max).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date()));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-01" } });
    expect(await screen.findByText(/Choose at most 90 days|start date must be on or before/u)).toBeVisible();
  });

  it("keeps Pause and Resume non-destructive and confirms each deletion", async () => {
    await open(1440, 1400);
    const change = vi.spyOn(api, "changeConsoleTimeTracking").mockResolvedValueOnce(tracking("paused"));
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await waitFor(() => expect(change).toHaveBeenLastCalledWith("pause", false));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeVisible();
    expect(screen.getByText(/history stays readable/u)).toBeVisible();
    change.mockResolvedValueOnce({ ...tracking("paused"), hasHistory: false });
    fireEvent.click(screen.getByRole("button", { name: "Delete history…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete time history?" });
    expect(change).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete history" }));
    await waitFor(() => expect(change).toHaveBeenLastCalledWith("clear", true));
    change.mockResolvedValueOnce(tracking("off"));
    fireEvent.click(screen.getByRole("button", { name: "Turn off and delete history…" }));
    const off = await screen.findByRole("alertdialog", { name: "Turn off and delete history?" });
    fireEvent.click(within(off).getByRole("button", { name: "Cancel" }));
    expect(change).toHaveBeenCalledTimes(2);
  });
});

function Recorder({ threadId }: { readonly threadId: string | null }) {
  useConsoleTimeRecorder(threadId, true);
  return <button type="button">Somewhere in the console</button>;
}

describe("console time recorder in a real browser", () => {
  it("counts trusted clicks and keys but not dispatched or programmatic events", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(api, "consoleTimeTracking").mockResolvedValue(tracking("on"));
    render(<Recorder threadId="fictional-seed-order" />);
    await waitFor(() => expect(consoleTimeRecorderForTest().epoch).toBe(EPOCH));
    const target = screen.getByRole("button", { name: "Somewhere in the console" });
    target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    target.scrollIntoView();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(consoleTimeRecorderForTest().take()).toBeNull();
    await userEvent.click(target);
    await new Promise(resolve => setTimeout(resolve, 50));
    const batch = consoleTimeRecorderForTest().take();
    expect(batch?.segments).toEqual([expect.objectContaining({ threadId: "fictional-seed-order" })]);
  });
});
