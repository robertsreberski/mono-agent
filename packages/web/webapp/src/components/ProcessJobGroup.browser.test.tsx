import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { collectProcessJobParentCalls, type ProcessJobParentCall } from "../process-job-presentation";
import { agentTurn, launchCall, manageCall, parentMessage, peerCall, peerStarted } from "../test/agent-group-fixtures";
import { processJob } from "../test/fixtures";
import type { ProcessJobProjection } from "../types";
import "../styles.css";

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  api: { threadJob: vi.fn() },
}));

import { api } from "../api";
import { ProcessJobPresentationProvider } from "../process-job-presentation";
import { ProcessJobStack } from "./ProcessJobStack";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
  }
}

/**
 * Real-Chromium evidence for agent groups: a group's identity and disclosure
 * through its newest turn settling, an open timeline inside the shelf's height
 * cap at desktop and phone widths, and a closed bar with no visible title.
 * Synthetic fixtures only; `VITE_JOB_GROUP_SHOTS=<absolute dir>` writes shots.
 */
const shotDirectory = import.meta.env.VITE_JOB_GROUP_SHOTS as string | undefined;
const capture = async (name: string, element: Element): Promise<void> => {
  if (shotDirectory === undefined || shotDirectory.length === 0) return;
  await page.elementLocator(element).screenshot({ path: `${shotDirectory}/${name}.png` });
};

const minutesAgo = (value: number) => (Date.now() - Date.parse("2026-07-17T09:00:00.000Z")) / 60_000 - value;
const brief = agentTurn("t1", "researcher-1", minutesAgo(40), { durationMinutes: 6, summary: "Research frost dates for the allotment" });
const compare = agentTurn("t2", "researcher-1", minutesAgo(25), { tool: "AgentManage", durationMinutes: 4, summary: "Compare frost dates with five years of weather" });
const windows = agentTurn("t3", "researcher-1", minutesAgo(2), { tool: "AgentManage", summary: "Summarise the safest sowing windows" });
const settled = (job: ProcessJobProjection): ProcessJobProjection => ({ ...job, state: "succeeded", exitCode: 0, durationMs: 120_000,
  timestamps: { ...job.timestamps, completedAt: new Date().toISOString() } });
const calls: readonly ProcessJobParentCall[] = collectProcessJobParentCalls([
  parentMessage("m1", minutesAgo(40), [launchCall(brief, { prompt: "Find the average last-frost and first-frost dates for a zone 7b allotment near the river, cite each source and answer with a short table.", persist: true, background: true })]),
  parentMessage("m2", minutesAgo(30), [{ type: "subagent", toolCallId: "fg", name: "researcher", status: "complete", calls: [],
    args: { id: "researcher-1", message: "Which of the two sources do you trust more for the April dates, and why?" } }]),
  parentMessage("m3", minutesAgo(25), [launchCall(compare, { id: "researcher-1", message: "Also compare those dates with the last five years of local weather records and flag any late year.", background: true })]),
  parentMessage("m4", minutesAgo(2), [launchCall(windows, { id: "researcher-1", message: "Summarise the three safest sowing windows for peas, broad beans and squash as a one-page table.", background: true })]),
  parentMessage("m5", minutesAgo(1), [manageCall("steer", { id: "researcher-1", steer: "Keep it to one printed page with large type." }, { jobId: "t3", status: "applied" })]),
], "thread");
const command = processJob({
  jobId: "cmd", state: "running", summary: "Purpose: Run the planting-calendar test suite",
  timestamps: { ...processJob().timestamps, completedAt: null }, exitCode: null, durationMs: null,
  wake: { ...processJob().wake, state: "pending", attempts: 0, lastAttemptAt: null },
});

const shelf = (jobs: readonly ProcessJobProjection[], parentCalls = calls) => (
  <main style={{ width: "100%", maxWidth: 880, margin: "0 auto", padding: "0 8px", boxSizing: "border-box" }}>
    <ProcessJobPresentationProvider threadId="thread" messages={[]} historyIsBounded={false} parentCalls={parentCalls}
      jobs={jobs.map((job) => ({ messageId: `message-${job.jobId}`, part: { type: "process-job" as const, job } }))}>
      <ProcessJobStack />
    </ProcessJobPresentationProvider>
  </main>
);
const frames = async (count = 2) => {
  for (let index = 0; index < count; index += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
};
const noOverflow = (element: Element) => expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
const shelfToggle = () => screen.getByRole("button", { name: /^Background jobs/u });
const group = (id: string) => screen.getByRole("group", { name: new RegExp(`^${id} agent,`, "u"), hidden: true });

beforeEach(async () => {
  vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));
  await page.viewport(1280, 850);
});

afterEach(async () => {
  cleanup();
  await commands.emulateColorScheme(null);
  vi.restoreAllMocks();
});

describe("agent groups in Chromium", () => {
  it("keeps a group, its disclosure and its turn rows mounted while its newest turn settles into History", async () => {
    const view = render(shelf([brief, compare, command, windows]));
    fireEvent.click(shelfToggle());
    const researcher = group("researcher-1");
    fireEvent.click(researcher.querySelector(":scope > summary")!);
    await frames();
    expect(researcher).toHaveAttribute("open");
    const turn = within(researcher).getByRole("group", { name: "AgentManage background job running" });
    fireEvent.click(turn.querySelector("summary")!);
    expect(turn).toHaveAttribute("open");
    const item = researcher.closest(".process-job-stack-item")!;

    view.rerender(shelf([brief, compare, command, settled(windows)]));
    await frames();

    expect(item).toHaveAttribute("hidden");
    expect(group("researcher-1")).toBe(researcher);
    fireEvent.click(screen.getByRole("button", { name: "Background job history" }));
    await frames();
    expect(item).not.toHaveAttribute("hidden");
    expect(researcher).toHaveAttribute("open");
    // The same turn row, now settled, still open inside the same group.
    expect(researcher).toContainElement(turn);
    expect(turn).toHaveAccessibleName("AgentManage background job succeeded");
    expect(turn).toHaveAttribute("open");
  });

  it.each([
    { width: 1280, height: 850, label: "applied" },
    { width: 390, height: 844, label: "applied" },
    { width: 390, height: 844, label: "delivery uncertain" },
  ] as const)("updates the same pending steer row to $label at width $width", async ({ width, height, label }) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme("light");
    const offerId = "11111111-1111-4111-8111-111111111111";
    const steering = collectProcessJobParentCalls([parentMessage("m-steer", minutesAgo(1), [
      manageCall("steer", { id: "researcher-1", steer: "Keep it to one printed page with large type." },
        { instanceId: "researcher-1", jobId: windows.jobId, offerId, status: "pending", delivery: "offered", reason: "not_settled", applied: false }),
    ])], "thread");
    const launch = calls.find(({ launchedJobId }) => launchedJobId === windows.jobId)!;
    const parentCalls = [launch, ...steering];
    const view = render(shelf([windows], parentCalls));
    fireEvent.click(shelfToggle());
    const researcher = group("researcher-1");
    fireEvent.click(researcher.querySelector(":scope > summary")!);
    const row = within(researcher).getByRole("button", { name: /AgentManage steer/u });
    const shots = import.meta.env.VITE_JOB_STEER_SHOTS as string | undefined;
    expect(within(row).getByText("pending", { exact: true })).toBeVisible();
    await frames(3);
    if (shots && label === "applied") await page.screenshot({ path: `${shots}/steer-pending-${width}.png` });
    const evidence = { offerId, settledAt: new Date().toISOString() };
    const settlement = label === "applied" ? { ...evidence, status: "applied" as const }
      : { ...evidence, status: "not_applied" as const, reason: "delivery_uncertain" as const };
    view.rerender(shelf([{ ...windows, steerSettlements: [settlement] }], parentCalls));
    await expect.poll(() => within(row).queryByText(label, { exact: true })).not.toBeNull();
    expect(within(row).getByText(label, { exact: true })).toBeVisible();
    await frames(3);
    if (shots && label === "applied") await page.screenshot({ path: `${shots}/steer-applied-${width}.png` });
    view.rerender(shelf([windows], parentCalls));
    await frames();
    expect(within(row).getByText(label, { exact: true })).toBeVisible();
  });

  it.each([
    { name: "desktop", width: 1280, height: 850 },
    { name: "phone", width: 390, height: 844 },
    { name: "narrow", width: 320, height: 720 },
  ])("keeps an open timeline inside the shelf's cap, revealed and without sideways overflow, at $name", async ({ name, width, height }) => {
    for (const scheme of ["light", "dark"] as const) {
      await page.viewport(width, height);
      await commands.emulateColorScheme(scheme);
      const view = render(shelf([brief, compare, command, windows]));
      const stack = view.container.querySelector<HTMLElement>(".process-job-stack")!;
      fireEvent.click(shelfToggle());
      const researcher = group("researcher-1");
      fireEvent.click(researcher.querySelector(":scope > summary")!);
      await frames(3);

      const cap = Math.min(height * 0.4, width <= 560 ? 300 : 360);
      expect(stack.getBoundingClientRect().height).toBeLessThanOrEqual(cap + 1);
      const body = view.container.querySelector<HTMLElement>(".process-job-stack-body")!;
      // The timeline scrolls inside the shelf body, never the page.
      expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
      expect(researcher.getBoundingClientRect().top).toBeGreaterThanOrEqual(body.getBoundingClientRect().top - 1);
      noOverflow(stack);
      noOverflow(body);
      const timeline = within(researcher).getByRole("list", { name: "researcher-1 timeline" });
      noOverflow(timeline);
      for (const row of timeline.querySelectorAll<HTMLElement>(".process-job-call-head, .process-job-card > summary, .process-job-ask")) {
        noOverflow(row);
        expect(row.getBoundingClientRect().right).toBeLessThanOrEqual(stack.getBoundingClientRect().right + 1);
      }
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
      // Every parent call is readable: the message on its row, the whole of it behind the row.
      const rows = within(timeline).getAllByRole("button", { name: /^From the parent agent:/u });
      // The brief, a foreground message, two messages and a steer.
      expect(rows).toHaveLength(5);
      fireEvent.click(rows[0]!);
      const full = document.getElementById(rows[0]!.getAttribute("aria-controls")!)!.querySelector<HTMLElement>(".process-job-call-full")!;
      expect(full).toBeVisible();
      expect(full.getBoundingClientRect().height).toBeLessThanOrEqual(222);
      noOverflow(timeline);
      await capture(`job-group-open-${name}-${scheme}`, stack);
      cleanup();
    }
  });

  it("keeps the parent's calls on the shelf at rest and tints one only while highlighted or open", async () => {
    const transparent = "rgba(0, 0, 0, 0)";
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      const view = render(<>
        <div data-testid="pointer-rest" style={{ position: "fixed", left: 0, bottom: 0, width: 16, height: 16 }} />
        {shelf([brief, compare, command, windows])}
      </>);
      // The real pointer carries over between files in the same browser page.
      // Park outside the shelf, not at the body's potentially overlapping centre.
      const parkPointer = async () => {
        await userEvent.hover(view.getByTestId("pointer-rest"));
        await frames();
      };
      fireEvent.click(shelfToggle());
      const researcher = group("researcher-1");
      const summary = researcher.querySelector<HTMLElement>(":scope > summary")!;
      fireEvent.click(summary);
      await parkPointer();
      const heads = [...researcher.querySelectorAll<HTMLElement>(".process-job-call-head")];
      // The brief, a foreground message, two messages and a steer: no block behind any of them.
      expect(heads).toHaveLength(5);
      for (const head of heads) expect(getComputedStyle(head).backgroundColor).toBe(transparent);
      await capture(`job-group-calls-rest-${scheme}`, researcher);

      const head = heads[0]!;
      const rest = head.getBoundingClientRect().toJSON() as DOMRect;
      const icon = head.querySelector(".process-job-call-icon")!.getBoundingClientRect().toJSON() as DOMRect;
      await userEvent.hover(head);
      const highlight = getComputedStyle(head).backgroundColor;
      expect(highlight).not.toBe(transparent);
      // Only the background changes: no size, position or icon shift.
      expect(head.getBoundingClientRect().toJSON()).toEqual(rest);
      expect(head.querySelector(".process-job-call-icon")!.getBoundingClientRect().toJSON()).toEqual(icon);
      for (const other of heads.slice(1)) expect(getComputedStyle(other).backgroundColor).toBe(transparent);
      await capture(`job-group-calls-hover-${scheme}`, researcher);
      await parkPointer();
      expect(getComputedStyle(head).backgroundColor).toBe(transparent);

      // Keyboard focus highlights the same way.
      summary.focus();
      await userEvent.tab();
      expect(document.activeElement).toBe(head);
      expect(head.matches(":focus-visible")).toBe(true);
      expect(getComputedStyle(head).backgroundColor).toBe(highlight);

      // Open, the call keeps a softer tint so it reads with its full text below.
      fireEvent.click(head);
      head.blur();
      await parkPointer();
      expect(head).toHaveAttribute("aria-expanded", "true");
      const open = getComputedStyle(head).backgroundColor;
      expect(open).not.toBe(transparent);
      expect(open).not.toBe(highlight);
      expect(head.getBoundingClientRect().height).toBe(rest.height);
      cleanup();
    }
  });

  it("keeps a pending peer question visible outside the fold and hands focus on when the fold opens", async () => {
    await page.viewport(390, 844);
    const expiresAt = new Date(Date.now() + 20 * 60_000).toISOString();
    const threads = ["spring-orders", "autumn-bulbs", "autumn-bulbs", "winter-garlic"];
    const jobs = threads.map((thread, index) => agentTurn(`5c4b3a29-1807-4f6e-9d5c-4b3a2918070${String(index)}`, "seed-bank", minutesAgo(40 - index * 10), {
      tool: "PeerAgent", durationMinutes: 2, summary: ["Ask about the heirlooms", "Ask about the bulbs", "Confirm the bulb order", "Check the garlic stock"][index],
      ...(index === 0 ? { extra: { peerQuestion: { state: "awaiting_answer", questionId: "q-oldest", peer: "seed-bank", thread,
        message: "Reserve the heirloom tomato seeds now?", requestedSchema: {}, expiresAt } } } : {}),
    }));
    const peerCalls = collectProcessJobParentCalls(jobs.map((job, index) => parentMessage(`p${String(index)}`, minutesAgo(40 - index * 10) - 0.1, [
      peerCall(`send-${String(index)}`, { action: "send", peer: "seed-bank", thread: threads[index], message: `Message ${String(index + 1)}`, background: true },
        peerStarted("seed-bank", threads[index]!, job.jobId)),
    ])), "thread");
    const view = render(
      <ProcessJobPresentationProvider threadId="thread" messages={[]} historyIsBounded={false} parentCalls={peerCalls}
        jobs={jobs.map((job) => ({ messageId: `message-${job.jobId}`, part: { type: "process-job" as const, job } }))}>
        <ProcessJobStack />
      </ProcessJobPresentationProvider>,
    );
    // The ? chip counts the question even though the lone row already says it.
    expect(shelfToggle().querySelector(".process-job-chip.is-question")).not.toBeNull();
    fireEvent.click(shelfToggle());
    const bank = screen.getByRole("group", { name: /^seed-bank peer agent, 4 turns: Check the garlic stock$/u });
    fireEvent.click(bank.querySelector(":scope > summary")!);
    await frames();
    const ask = within(bank).getByRole("note", { name: "seed-bank asks the agent" });
    expect(ask).toBeVisible();
    expect(ask.getBoundingClientRect().height).toBeGreaterThan(0);
    const oldest = within(bank).getByTitle("Ask about the heirlooms");
    expect(oldest).toBeVisible();
    const fold = within(bank).getByRole("button", { name: /^Show 1 earlier turn/u });
    expect(fold).toBeVisible();
    fold.focus();
    fireEvent.click(fold);
    await frames();
    expect(document.activeElement).not.toBe(document.body);
    expect(bank).toContainElement(document.activeElement as HTMLElement);
    expect(within(bank).getByTitle("Ask about the heirlooms")).toBe(oldest);
    noOverflow(view.container.querySelector(".process-job-stack-body")!);
  });

  it("keeps a call-only fold reachable when two pinned questions surround it", async () => {
    await page.viewport(1280, 850);
    const expiresAt = new Date(Date.now() + 20 * 60_000).toISOString();
    const threads = ["spring", "summer", "winter", "winter"];
    const jobs = threads.map((thread, index) => agentTurn(`6d5c4b3a-2918-4f07-8e6d-5c4b3a29180${String(index)}`, "seed-bank", minutesAgo(40 - index * 10), {
      tool: "PeerAgent", durationMinutes: 2, summary: `Peer task ${String(index + 1)}`,
      ...(index < 2 ? { extra: { peerQuestion: { state: "awaiting_answer", questionId: `q-${String(index)}`, peer: "seed-bank", thread,
        message: `Question ${String(index + 1)}?`, requestedSchema: {}, expiresAt } } } : {}),
    }));
    const send = (index: number) => parentMessage(`s${String(index)}`, minutesAgo(40 - index * 10) - 0.1, [
      peerCall(`send-${String(index)}`, { action: "send", peer: "seed-bank", thread: threads[index], message: `Send ${String(index + 1)}`, background: true },
        peerStarted("seed-bank", threads[index]!, jobs[index]!.jobId)),
    ]);
    const peerCalls = collectProcessJobParentCalls([
      send(0),
      parentMessage("between", minutesAgo(35), [peerCall("between", { action: "send", peer: "seed-bank", thread: "autumn", message: "Any bulbs left?" }, "Plenty.")]),
      send(1), send(2), send(3),
    ], "thread");
    render(
      <ProcessJobPresentationProvider threadId="thread" messages={[]} historyIsBounded={false} parentCalls={peerCalls}
        jobs={jobs.map((job) => ({ messageId: `message-${job.jobId}`, part: { type: "process-job" as const, job } }))}>
        <ProcessJobStack />
      </ProcessJobPresentationProvider>,
    );
    fireEvent.click(shelfToggle());
    const bank = screen.getByRole("group", { name: /^seed-bank peer agent, 4 turns:/u });
    fireEvent.click(bank.querySelector(":scope > summary")!);
    await frames();
    const fold = within(bank).getByRole("button", { name: "Show 1 earlier message from the parent" });
    expect(fold).toBeVisible();
    const between = within(bank).getByRole("button", { name: /^From the parent agent: PeerAgent message thread autumn Any bulbs left\?/u, hidden: true });
    expect(between).not.toBeVisible();
    await capture("job-group-fold-messages-only", bank);
    fireEvent.click(fold);
    await frames();
    expect(between).toBeVisible();
    await capture("job-group-fold-messages-only-open", bank);
    expect(document.activeElement).not.toBe(document.body);
    expect(bank).toContainElement(document.activeElement as HTMLElement);
  });

  it.each([
    { name: "running", jobs: [brief, compare, command, windows] },
    { name: "single agent", jobs: [brief, compare, windows] },
    { name: "idle", jobs: [brief, settled(compare)] },
    { name: "idle with an issue", jobs: [brief, { ...compare, state: "failed" as const, exitCode: 1, durationMs: 60_000 }] },
  ])("shows a closed $name bar without a visible title, one line at 320 px, named Background jobs", async ({ name, jobs }) => {
    await page.viewport(320, 720);
    const view = render(shelf(jobs));
    const stack = view.container.querySelector<HTMLElement>(".process-job-stack")!;
    const toggle = shelfToggle();
    const title = within(toggle).getByText("Background jobs");
    expect(title.getBoundingClientRect().width).toBeLessThanOrEqual(1);
    expect(screen.getByRole("region", { name: "Background jobs" })).toBe(stack);
    expect(stack.getBoundingClientRect().height).toBeLessThanOrEqual(48);
    noOverflow(toggle);
    noOverflow(stack);
    // Something besides the chevron always says what the bar holds.
    const visible = [...toggle.querySelectorAll<HTMLElement>(".process-job-stack-single, .process-job-stack-current, .process-job-chip")];
    expect(visible.length).toBeGreaterThan(0);
    for (const element of visible) expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(toggle.getBoundingClientRect().right + 1);
    await capture(`job-group-closed-${name.replaceAll(" ", "-")}`, stack);
  });
});

it.each([[390, 844], [1440, 1000]])("shows a synthetic unknown detached group at %i x %i", async (width, height) => {
  await page.viewport(width, height);
  const unpriced = settled(agentTurn("unknown-a", "synthetic-helper", minutesAgo(4), { summary: "Synthetic unpriced work" }));
  const priced = settled(agentTurn("unknown-b", "synthetic-helper", minutesAgo(2), { summary: "Synthetic priced sibling" }));
  if (unpriced.kind !== "internal" || priced.kind !== "internal") throw new Error("Expected synthetic internal jobs");
  const first: ProcessJobProjection = { ...unpriced,
    subagentProgress: { revision: 1, profile: "Synthetic helper", toolCalls: 0, failedCalls: 0, recent: [], costUsd: null, knownCostUsd: 2 } };
  const second: ProcessJobProjection = { ...priced,
    subagentProgress: { revision: 1, profile: "Synthetic helper", toolCalls: 0, failedCalls: 0, recent: [], costUsd: 3 } };
  render(<><h1>Synthetic unknown detached cost</h1>{shelf([first, second])}</>);
  const toggle = screen.getByRole("button", { name: /^Background jobs/u });
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  const history = screen.queryByRole("button", { name: "Background job history" });
  if (history !== null && history.getAttribute("aria-pressed") !== "true") fireEvent.click(history);
  const row = group("synthetic-helper");
  const summary = row.querySelector(":scope > summary");
  if (summary === null) throw new Error("Missing synthetic group summary");
  fireEvent.click(summary);
  await frames();
  expect(row).toBeVisible();
  // The group's unknown total reads as its priced floor, one figure spoken "at least".
  const meta = summary.querySelector<HTMLElement>(".process-job-meta")!;
  expect(within(meta).getByText("$5.00+ total")).toHaveAttribute("aria-hidden", "true");
  expect(within(meta).getByText("at least $5.00 total, some cost unknown")).toHaveClass("sr-only");
  expect(summary).toHaveAccessibleDescription(/at least \$5\.00 total, some cost unknown/u);
  expect(row).not.toHaveTextContent(/Known cost|≥/u);
  expect(row).toHaveTextContent("$3.00");
  noOverflow(row);
  const shots = import.meta.env.VITE_UNKNOWN_COST_SHOTS;
  if (typeof shots === "string") await page.screenshot({ path: `${shots}/synthetic-unknown-detached-job-${width}x${height}.png` });
});

it("keeps a running job group numeric when a pending or zero child omits price", async () => {
  const waiting = agentTurn("pending-cost", "synthetic-helper", minutesAgo(1), { summary: "Synthetic pending work" });
  if (waiting.kind !== "internal") throw new Error("Expected synthetic internal job");
  const pending: ProcessJobProjection = { ...waiting, subagentProgress: { revision: 1, profile: "helper", toolCalls: 0, failedCalls: 0, recent: [] } };
  const complete = settled(agentTurn("priced-cost", "synthetic-helper", minutesAgo(2), { summary: "Synthetic priced work" }));
  if (complete.kind !== "internal") throw new Error("Expected synthetic internal job");
  const priced: ProcessJobProjection = { ...complete, subagentProgress: { revision: 1, profile: "helper", toolCalls: 0, failedCalls: 0, recent: [], costUsd: 3 } };
  render(shelf([pending, priced]));
  const toggle = shelfToggle();
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
  const row = group("synthetic-helper");
  const summary = row.querySelector(":scope > summary");
  if (summary === null) throw new Error("Missing synthetic group summary");
  fireEvent.click(summary);
  expect(row).toHaveTextContent("$3.00 so far");
  expect(row).not.toHaveTextContent("cost unknown");
});
