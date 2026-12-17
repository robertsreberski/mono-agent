import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WebConsoleTimeReport, WebConsoleTimeTracking } from "../../../../src/contracts";
import { api, parseConsoleTimeReport } from "../../api";
import { CONSOLE_TIME_DEVICE_STORAGE_KEY } from "../../console-time-device";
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
/** The fictional service's current state: reads and reports answer with it, as the real one does. */
let serverState: WebConsoleTimeTracking;
const serve = (next: WebConsoleTimeTracking) => { serverState = next; return next; };
const tracking = (state: WebConsoleTimeTracking["state"] = "on"): WebConsoleTimeTracking => state === "off"
  ? { state, retentionDays: 90, hasHistory: false, serverTime: now() }
  : { state, epoch: EPOCH, since: "2026-11-01T08:15:00.000Z", retentionDays: 90, hasHistory: true, serverTime: now() };
/**
 * One consistent synthetic model: every total, agent, project, day and
 * drill-down is summed from the same per-conversation daily seconds, so the
 * figures reconcile at every scope and range.
 */
const WEEK = [6, 9, 3, 10, 7, 2, 5] as const;
const AGENTS: Record<string, string> = { atlas: "Atlas", juniper: "Juniper" };
const PROJECTS: Record<string, string> = { "fictional-garden": "Garden plans", "fictional-travel": "Coast trip" };
const model = [
  { threadId: "fictional-seed-order", sourceId: "atlas", projectId: "fictional-garden", title: "Seed order for the allotment", archived: false, perDay: 2_400 },
  { threadId: "fictional-review", sourceId: "juniper", projectId: null, title: "Quarterly review draft", archived: false, perDay: 1_800 },
  { threadId: "fictional-trip", sourceId: "atlas", projectId: "fictional-travel", title: "Train times to the coast", archived: false, perDay: 1_200 },
  { threadId: "fictional-recipes", sourceId: "atlas", projectId: null, title: "Weeknight recipes with what is in season", archived: true, perDay: 600 },
  { threadId: "fictional-bike", sourceId: "juniper", projectId: null, title: "Bike service checklist", archived: false, perDay: 300 },
  ...Array.from({ length: 7 }, (_, index) => ({ threadId: `fictional-note-${String(index)}`, sourceId: "juniper", projectId: null,
    title: `Short note ${String(index + 1)}`, archived: false, perDay: 60 })),
] as const;
const OTHER_PER_DAY = 900;
/** The fictional service's devices; this browser is device 2. */
const DEVICES: { deviceId: number; name: string; share: number }[] = [];
const resetDevices = () => DEVICES.splice(0, DEVICES.length, { deviceId: 2, name: "Kitchen laptop", share: 0.7 }, { deviceId: 1, name: "Pocket phone", share: 0.4 });
const LIST_CAP = 5;
const daySeconds = (perDay: number, date: string) => Math.round(perDay * WEEK[Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000) % 7]! / 10 / 5) * 5;
function report(query: Record<string, string>): WebConsoleTimeReport {
  const days = Number(query.days);
  const end = Date.parse(`${query.date}T00:00:00Z`);
  const dates = Array.from({ length: days }, (_, index) => new Date(end - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10));
  const rows = model.filter(row => (!query.sourceId || row.sourceId === query.sourceId) && (!query.projectId || row.projectId === query.projectId)
    && (!query.threadId || row.threadId === query.threadId));
  const consoleScope = !(query.sourceId || query.projectId || query.threadId);
  const dayRows = dates.map(date => {
    const conversationSeconds = rows.reduce((sum, row) => sum + daySeconds(row.perDay, date), 0);
    const other = consoleScope ? daySeconds(OTHER_PER_DAY, date) : 0;
    return { date, start: `${date}T00:00:00.000Z`, end: `${date}T23:59:59.000Z`, seconds: conversationSeconds + other, conversationSeconds, ...(consoleScope ? { otherSeconds: other } : {}) };
  });
  const seconds = dayRows.reduce((sum, day) => sum + day.seconds, 0);
  const conversationSeconds = dayRows.reduce((sum, day) => sum + day.conversationSeconds, 0);
  const totalOf = (row: typeof model[number]) => dates.reduce((sum, date) => sum + daySeconds(row.perDay, date), 0);
  const conversations = rows.map(row => ({ threadId: row.threadId, sourceId: row.sourceId, projectId: row.projectId, title: row.title, archived: row.archived, seconds: totalOf(row) }))
    .sort((a, b) => b.seconds - a.seconds);
  const group = <K extends string>(key: (row: typeof model[number]) => K | null) => {
    const sums = new Map<K, { seconds: number; unassigned: number; sourceId: string }>();
    for (const row of rows) {
      const id = key(row);
      if (id === null) continue;
      const entry = sums.get(id) ?? { seconds: 0, unassigned: 0, sourceId: row.sourceId };
      entry.seconds += totalOf(row); if (row.projectId === null) entry.unassigned += totalOf(row);
      sums.set(id, entry);
    }
    return [...sums].sort((a, b) => b[1].seconds - a[1].seconds);
  };
  const thread = model.find(row => row.threadId === query.threadId);
  const scope: WebConsoleTimeReport["scope"] = query.sourceId ? { kind: "agent", sourceId: query.sourceId, label: AGENTS[query.sourceId]! }
    : query.projectId ? { kind: "project", projectId: query.projectId, sourceId: "atlas", name: PROJECTS[query.projectId]! }
    : thread ? { kind: "conversation", threadId: thread.threadId, sourceId: thread.sourceId, projectId: thread.projectId, title: thread.title, archived: thread.archived }
    : { kind: "console" };
  const listed = consoleScope ? conversations.slice(0, LIST_CAP) : conversations;
  const rest = consoleScope ? conversations.slice(LIST_CAP) : [];
  return {
    schema: "mono-agent.console-time.v1", computedAt: now(), timeZone: query.timeZone!, startDate: dates[0]!, endDate: query.date!,
    from: dayRows[0]!.start, to: dayRows.at(-1)!.end, estimate: { idleCapSeconds: 120, slotSeconds: 5, attention: "visible-focused-input" },
    tracking: serverState, retainedFrom: "2026-08-01T00:00:00.000Z", partialRange: false, scope,
    totals: { seconds, conversationSeconds, ...(consoleScope ? { otherSeconds: seconds - conversationSeconds } : {}) }, days: dayRows,
    agents: query.projectId || query.threadId ? [] : group(row => row.sourceId).map(([sourceId, entry]) => ({ sourceId, label: AGENTS[sourceId]!, seconds: entry.seconds, unassignedSeconds: entry.unassigned })),
    projects: query.projectId || query.threadId ? [] : group(row => row.projectId).map(([projectId, entry]) => ({ projectId, sourceId: entry.sourceId, name: PROJECTS[projectId]!, seconds: entry.seconds })),
    conversations: query.threadId ? [] : listed,
    // Two named browser profiles that overlap a little, as a laptop and a phone used together do.
    devices: consoleScope ? DEVICES.map(device => ({ deviceId: device.deviceId, name: device.name,
      seconds: dayRows.reduce((sum, day) => sum + Math.round(day.seconds * device.share / 5) * 5, 0) })).sort((a, b) => b.seconds - a.seconds) : [],
    unattributedDeviceSeconds: 0,
    omitted: { agents: { count: 0, seconds: 0 }, projects: { count: 0, seconds: 0 }, conversations: { count: rest.length, seconds: rest.reduce((sum, row) => sum + row.seconds, 0) },
      devices: { count: 0, seconds: 0 } },
  };
}

async function open(width: number, height: number, state: WebConsoleTimeTracking["state"] = "on") {
  await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, height);
  const reads = vi.spyOn(api, "consoleTimeReport").mockImplementation(async (query) => report(query as Record<string, string>));
  serve(tracking(state));
  vi.spyOn(api, "consoleTimeTracking").mockImplementation(async () => serverState);
  vi.spyOn(api, "consoleTimeDevice").mockImplementation(async (input) => {
    const device = DEVICES[0]!;
    if (input.name !== undefined) device.name = input.name;
    return { device: { deviceId: device.deviceId, name: device.name }, tracking: serverState };
  });
  return { reads, view: render(<CapabilityBrowserPreview width={width} synthetic initialLeaf="time-tracking" />) };
}
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
/** Wait until transitions finish and the Time tracking pane stops moving. */
async function settled() {
  let previous = "";
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined)));
    await nextFrame();
    const pane = document.querySelector(".time-tracking")?.getBoundingClientRect();
    const current = pane ? `${String(pane.left)}:${String(pane.width)}` : "";
    if (current !== "" && current === previous) return;
    previous = current;
  }
  throw new Error("The Time tracking screen did not settle.");
}
/** Every rendered part of the screen lies within the viewport horizontally. */
function expectWithinWidth(width: number) {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const outside = [...document.querySelectorAll<HTMLElement>(".time-tracking *")].filter(element => {
    if (element.closest("details:not([open])") && !element.matches("summary, summary *")) return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && (box.left < -0.5 || box.right > width + 0.5);
  }).map(element => `${element.className || element.tagName}: ${element.textContent?.slice(0, 30) ?? ""}`);
  expect(outside).toEqual([]);
}
/** Bar labels never overlap each other and stay inside the chart. */
function expectReadableChart() {
  const chart = document.querySelector(".time-report-bars")!.getBoundingClientRect();
  const labels = [...document.querySelectorAll<HTMLElement>(".time-report-bar-label")].map(label => label.getBoundingClientRect());
  expect(labels.length).toBeGreaterThan(0);
  for (const [index, label] of labels.entries()) {
    expect(label.left).toBeGreaterThanOrEqual(chart.left - 0.5);
    expect(label.right).toBeLessThanOrEqual(chart.right + 0.5);
    if (index > 0) expect(label.left).toBeGreaterThanOrEqual(labels[index - 1]!.right + 4);
  }
  const bars = [...document.querySelectorAll<HTMLElement>(".time-report-bar")].map(bar => bar.getBoundingClientRect().width);
  const gaps = document.querySelectorAll(".time-report-bar").length - 1;
  // Bars keep most of the width: at least three parts bar to one part gap.
  expect(gaps).toBeGreaterThanOrEqual(0);
  expect(bars.reduce((sum, value) => sum + value, 0)).toBeGreaterThanOrEqual(chart.width * 0.74);
  expect(Math.min(...bars)).toBeGreaterThanOrEqual(2);
}
async function frame(name: string, width: number, anchor?: HTMLElement) {
  await settled();
  expectWithinWidth(width);
  if (!shots) return;
  await commands.parkPointer();
  const content = document.querySelector<HTMLElement>(".settings-content")!;
  content.scrollTop = anchor === undefined ? 0 : anchor.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop - 16;
  await settled();
  await page.screenshot({ path: `${shots}/console-time-${width}-${name}.png` });
}

beforeEach(() => { resetConsoleTimeTracker(); resetDevices(); localStorage.removeItem(CONSOLE_TIME_DEVICE_STORAGE_KEY); });
afterEach(() => { cleanup(); Object.assign(store, baselineStore); vi.restoreAllMocks(); });

describe("console time tracking settings", () => {
  it.each([[1440, 1400], [390, 1900]] as const)("explains scope and stays opt-in at %spx", async (width, height) => {
    await open(width, height, "off");
    expect(await screen.findByRole("button", { name: "Turn on time tracking" })).toBeVisible();
    expect(screen.getByText(/Anyone who can open this console, on any device, can see this history/u)).toBeVisible();
    expect(screen.getByText(/cannot tell people apart/u)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Turn off and delete/u })).toBeNull();
    expect(api.consoleTimeReport).not.toHaveBeenCalled();
    expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toBeNull(); // no device key before opt-in
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    await frame("off-explained", width);
    const enable = vi.spyOn(api, "changeConsoleTimeTracking").mockImplementation(async () => serve(tracking("on")));
    fireEvent.click(screen.getByRole("button", { name: "Turn on time tracking" }));
    await waitFor(() => expect(enable).toHaveBeenCalledWith("enable", false));
    expect(await screen.findByRole("button", { name: "Pause" })).toBeVisible();
    expect(await screen.findByLabelText("Device name")).toHaveValue("Kitchen laptop");
    expect(localStorage.getItem(CONSOLE_TIME_DEVICE_STORAGE_KEY)).toMatch(/"key":"[0-9a-f]{32}"/u);
  });

  it.each([[1440, 1500], [390, 2000]] as const)("shows a populated report with ranges, drill-down and accessible values at %spx", async (width, height) => {
    const { reads } = await open(width, height);
    await screen.findByRole("heading", { name: "Estimated active time" });
    await waitFor(() => expect(reads).toHaveBeenCalledWith(expect.objectContaining({ days: "1", timeZone: zone }), expect.anything()));
    expect(screen.getByText(`Days in ${zone}`, { exact: false })).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    await waitFor(() => expect(document.querySelectorAll(".time-report-bar")).toHaveLength(7));
    expect(screen.getByText("Other console time")).toBeVisible();
    expect(screen.getByText(/^7 more not listed · \d+m$/u)).toBeVisible();
    // By device: both browser profiles, this one marked, with the overlap explained.
    const devices = within(screen.getByText("By device").parentElement!);
    expect(devices.getAllByRole("listitem").map(item => item.querySelector(".time-report-row-title")?.textContent)).toEqual(["Kitchen laptop", "Pocket phone"]);
    expect(devices.getByText("This browser")).toBeVisible();
    expect(devices.queryByRole("button")).toBeNull(); // no device filter
    expect(screen.getByText(/devices can add up to more than the total/u)).toBeVisible();
    expect(screen.getByLabelText("Device name")).toHaveValue("Kitchen laptop");
    for (const scroller of document.querySelectorAll<HTMLElement>(".settings-content")) expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth + 1);
    expectReadableChart();
    // The figures reconcile: agents and conversation lists add up to the conversation total.
    const last = reads.mock.results.at(-1)!.value as Promise<WebConsoleTimeReport>;
    const weekly = await last;
    expect(weekly.agents.reduce((sum, row) => sum + row.seconds, 0)).toBe(weekly.totals.conversationSeconds);
    expect(weekly.conversations.reduce((sum, row) => sum + row.seconds, 0) + weekly.omitted.conversations.seconds).toBe(weekly.totals.conversationSeconds);
    await frame("report-7-days", width);
    await frame("devices-7-days", width, screen.getByText("By device").parentElement!);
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
    // Separators trail their crumb inside its item; no item starts with one.
    for (const item of within(crumbs).getAllByRole("listitem").slice(0, -1)) expect(getComputedStyle(item, "::after").content).toBe('"›"');
    expect(getComputedStyle(within(crumbs).getAllByRole("listitem").at(-1)!, "::before").content).toBe("none");
    fireEvent.click(await screen.findByRole("button", { name: /Seed order for the allotment/u }));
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
    expect(await screen.findByText(/History is kept for 90 days|start date must be on or before/u)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Conversations" })).toBeNull(); // no figures for an invalid range
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "" } });
    expect(await screen.findByText("Choose a start and an end date.")).toBeVisible();
    expect(document.querySelector(".time-report-totals")).toBeNull();
  });

  it.each([30, 90] as const)("keeps a %s-day chart and its daily table readable and inside a 390px phone", async (days) => {
    const { reads } = await open(390, 1600);
    await screen.findByRole("heading", { name: "Estimated active time" });
    if (days === 30) fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    else {
      fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date());
      const from = new Date(Date.parse(`${today}T00:00:00Z`) - 89 * 86_400_000).toISOString().slice(0, 10);
      fireEvent.change(screen.getByLabelText("From"), { target: { value: from } });
    }
    await waitFor(() => expect(document.querySelectorAll(".time-report-bar")).toHaveLength(days));
    expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ days: String(days) }), expect.anything());
    await settled();
    expectWithinWidth(390);
    expectReadableChart();
    // The last day is always labelled.
    expect(document.querySelector(".time-report-bar:last-child .time-report-bar-label")).not.toBeNull();
    fireEvent.click(screen.getByText("Daily values"));
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(days + 1);
    await settled();
    expectWithinWidth(390);
    for (const cell of within(table).getAllByRole("cell").slice(0, 8)) expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth + 1);
  });

  it("never shows a previous range's figures while a new range fails, and offers Try again", async () => {
    const { reads } = await open(1440, 1400);
    await waitFor(() => expect(document.querySelector(".time-report-totals")).not.toBeNull());
    const todayTotal = document.querySelector(".time-report-totals dd")!.textContent;
    reads.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    expect(await screen.findByText(/The time report could not be loaded/u)).toBeVisible();
    expect(document.querySelector(".time-report-totals")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(document.querySelectorAll(".time-report-bar")).toHaveLength(30));
    expect(document.querySelector(".time-report-totals dd")!.textContent).not.toBe(todayTotal);
  });

  it("shows nothing stale when returning to an earlier range whose new request fails", async () => {
    const { reads } = await open(1440, 1400);
    await waitFor(() => expect(document.querySelector(".time-report-totals")).not.toBeNull()); // Today loaded
    reads.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    expect(await screen.findByText(/The time report could not be loaded/u)).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "Today" }));
    await waitFor(() => expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ days: "1" }), expect.anything()));
    expect(await screen.findByText(/The time report could not be loaded/u)).toBeVisible();
    expect(document.querySelector(".time-report-totals")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(document.querySelector(".time-report-totals")).not.toBeNull());
    expect(screen.queryByText(/The time report could not be loaded/u)).toBeNull();
  });

  it("drops a slow answer for an earlier range and refuses a malformed report", async () => {
    const { reads } = await open(1440, 1400);
    await waitFor(() => expect(document.querySelector(".time-report-totals")).not.toBeNull());
    let releaseSlow!: () => void;
    reads.mockImplementationOnce(async (query) => { await new Promise<void>(resolve => { releaseSlow = resolve; }); return report(query as Record<string, string>); });
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    await waitFor(() => expect(reads).toHaveBeenLastCalledWith(expect.objectContaining({ days: "7" }), expect.anything()));
    fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    await waitFor(() => expect(document.querySelectorAll(".time-report-bar")).toHaveLength(30));
    releaseSlow();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(document.querySelectorAll(".time-report-bar")).toHaveLength(30);
    // A report missing a rendered field is an error, not a crash.
    reads.mockImplementation(async (query) => parseConsoleTimeReport({ ...report(query as Record<string, string>),
      omitted: { projects: { count: 0, seconds: 0 }, conversations: { count: 0, seconds: 0 } } }));
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    expect(await screen.findByText(/The time report could not be loaded/u)).toBeVisible();
    expect(document.querySelector(".time-report-totals")).toBeNull();
  });

  it("re-reads the state and the report when another device cleared history", async () => {
    const { reads } = await open(1440, 1400, "paused");
    await waitFor(() => expect(document.querySelector(".time-report-totals")).not.toBeNull());
    const cleared: WebConsoleTimeTracking = { ...tracking("paused"), epoch: "4a1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", hasHistory: false };
    serve(cleared);
    reads.mockImplementation(async (query) => ({ ...report(query as Record<string, string>), tracking: cleared, totals: { seconds: 0, conversationSeconds: 0, otherSeconds: 0 },
      days: report(query as Record<string, string>).days.map(day => ({ ...day, seconds: 0, conversationSeconds: 0, otherSeconds: 0 })), agents: [], projects: [], conversations: [],
      devices: [], unattributedDeviceSeconds: 0,
      omitted: { agents: { count: 0, seconds: 0 }, projects: { count: 0, seconds: 0 }, conversations: { count: 0, seconds: 0 }, devices: { count: 0, seconds: 0 } } }));
    const reportsBefore = reads.mock.calls.length, statesBefore = vi.mocked(api.consoleTimeTracking).mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("No active time recorded for this range.")).toBeVisible();
    // The report named a new epoch: the state is read again and a report is fetched under it.
    await waitFor(() => expect(vi.mocked(api.consoleTimeTracking).mock.calls.length).toBeGreaterThan(statesBefore));
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(reportsBefore + 2));
    expect(screen.getByText("No active time recorded for this range.")).toBeVisible();
  });

  it("shows a failed first read with Retry instead of loading forever", async () => {
    await commands.prepareCapabilityScreenshots(true);
    await page.viewport(1440, 1400);
    const read = vi.spyOn(api, "consoleTimeTracking").mockRejectedValue(new Error("offline"));
    render(<CapabilityBrowserPreview width={1440} synthetic initialLeaf="time-tracking" />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByText(/Time tracking could not be loaded|Time tracking needs a connection/u)).toBeVisible();
    read.mockResolvedValue(tracking("off"));
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: "Turn on time tracking" })).toBeVisible();
  });

  it("keeps Pause and Resume non-destructive and confirms each deletion", async () => {
    await open(1440, 1400);
    const change = vi.spyOn(api, "changeConsoleTimeTracking").mockImplementationOnce(async () => serve(tracking("paused")));
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await waitFor(() => expect(change).toHaveBeenLastCalledWith("pause", false));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeVisible();
    expect(screen.getByText(/history stays readable/u)).toBeVisible();
    change.mockImplementationOnce(async () => serve({ ...tracking("paused"), hasHistory: false }));
    fireEvent.click(screen.getByRole("button", { name: "Delete history…" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete time history?" });
    expect(change).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete history" }));
    await waitFor(() => expect(change).toHaveBeenLastCalledWith("clear", true));
    change.mockImplementationOnce(async () => serve(tracking("off")));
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

describe("this browser as a named device", () => {
  it("renames this browser, relabels its earlier time in the report and refuses unusable names", async () => {
    const { reads } = await open(1440, 1400);
    const input = await screen.findByLabelText("Device name");
    await waitFor(() => expect(input).toHaveValue("Kitchen laptop"));
    await waitFor(() => expect(document.querySelector(".time-report-totals")).not.toBeNull());
    fireEvent.change(input, { target: { value: "x".repeat(41) } });
    expect(screen.getByText(/Use 1 to 40 characters/u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "Bell\u0007" } });
    expect(screen.getByRole("button", { name: "Rename" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "  Kitchen   tablet " } });
    const before = reads.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await waitFor(() => expect(api.consoleTimeDevice).toHaveBeenLastCalledWith(expect.objectContaining({ epoch: EPOCH, name: "Kitchen tablet" })));
    expect(await screen.findByText(/This browser is now “Kitchen tablet”, including its earlier time/u)).toBeVisible();
    expect(vi.mocked(api.consoleTimeDevice).mock.calls.at(-1)![0].device).toMatch(/^[0-9a-f]{32}$/u);
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    const devices = await waitFor(() => within(screen.getByText("By device").parentElement!));
    await waitFor(() => expect(devices.getByText("Kitchen tablet")).toBeVisible());
  });

  it("offers Retry after a failed lookup and forgets the draft and this-browser mark after a clear", async () => {
    await open(1440, 1400);
    vi.mocked(api.consoleTimeDevice).mockRejectedValueOnce(new TypeError("network"));
    resetConsoleTimeTracker();
    cleanup();
    render(<CapabilityBrowserPreview width={1440} synthetic initialLeaf="time-tracking" />);
    expect(await screen.findByText(/device name could not be loaded/u)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    const input = await screen.findByLabelText("Device name");
    await waitFor(() => expect(input).toHaveValue("Kitchen laptop"));
    fireEvent.change(input, { target: { value: "Half typed" } });
    await waitFor(() => expect(within(screen.getByText("By device").parentElement!).getByText("This browser")).toBeVisible());
    // Delete history: a new epoch; the new lookup is slow.
    let answer!: () => void;
    vi.mocked(api.consoleTimeDevice).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { answer = resolve; });
      return { device: { deviceId: 1, name: "Browser 1" }, tracking: serverState };
    });
    const cleared = { ...tracking("on"), epoch: "4a1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8", hasHistory: false };
    vi.spyOn(api, "changeConsoleTimeTracking").mockImplementation(async () => serve(cleared));
    fireEvent.click(screen.getByRole("button", { name: "Delete history…" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete history" }));
    expect(await screen.findByText("Preparing this browser’s device name…")).toBeVisible();
    expect(screen.queryByLabelText("Device name")).toBeNull();
    expect(screen.queryByText("This browser", { selector: ".settings-row-note" })).toBeNull();
    await waitFor(() => expect(typeof answer).toBe("function"));
    answer();
    await waitFor(() => expect(screen.getByLabelText("Device name")).toHaveValue("Browser 1")); // no leftover draft
  });

  it("wraps a long drill-down trail within a 390px phone without clipping or a leading separator", async () => {
    const { reads } = await open(390, 1600);
    const long = "A very long fictional conversation title about seed orders, garden beds and the spring planting schedule";
    reads.mockImplementation(async (query) => {
      const base = report(query as Record<string, string>);
      return query.threadId ? { ...base, scope: { ...(base.scope as Extract<typeof base.scope, { kind: "conversation" }>), title: long } }
        : { ...base, conversations: base.conversations.map((row, index) => index === 0 ? { ...row, title: long } : row) };
    });
    await screen.findByRole("heading", { name: "Estimated active time" });
    fireEvent.click(within((await screen.findByText("By agent")).parentElement!).getByRole("button", { name: /Atlas/u }));
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(long.slice(0, 20), "u") }));
    await screen.findByRole("button", { name: "Open conversation" });
    await settled();
    expectWithinWidth(390);
    const items = within(screen.getByRole("navigation", { name: "Time report scope" })).getAllByRole("listitem");
    const ol = items[0]!.parentElement!.getBoundingClientRect();
    const last = items.at(-1)!.getBoundingClientRect();
    // A two-line title can be exactly 30px tall with the Linux fallback font.
    // Check the text fragments themselves, not a platform-specific line height.
    const title = document.createRange();
    title.selectNodeContents(items.at(-1)!.querySelector('[aria-current="page"]')!);
    const lines = [...title.getClientRects()];
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.at(-1)!.top).toBeGreaterThan(lines[0]!.top);
    for (const line of lines) {
      expect(line.left).toBeGreaterThanOrEqual(last.left - 0.5);
      expect(line.right).toBeLessThanOrEqual(last.right + 0.5);
    }
    expect(last.left).toBeGreaterThanOrEqual(ol.left - 0.5);
    expect(last.right).toBeLessThanOrEqual(ol.right + 0.5);
    for (const item of items) expect(item.textContent?.startsWith("›")).toBe(false);
    await frame("long-trail", 390);
  });

  it("explains a browser that cannot keep a device key and still shows its time as unnamed browsers", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    const { reads } = await open(390, 1600);
    reads.mockImplementation(async (query) => ({ ...report(query as Record<string, string>), devices: [{ deviceId: 1, name: "Pocket phone", seconds: 600 }],
      unattributedDeviceSeconds: 1_800 }));
    expect(await screen.findByText(/can’t keep a device key/u)).toBeVisible();
    expect(screen.queryByLabelText("Device name")).toBeNull();
    const devices = within((await screen.findByText("By device")).parentElement!);
    expect(devices.getByText("Unnamed browsers")).toBeVisible();
    expect(devices.queryByText("This browser")).toBeNull();
    await settled();
    expectWithinWidth(390);
    expect(api.consoleTimeDevice).not.toHaveBeenCalled();
  });
});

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
