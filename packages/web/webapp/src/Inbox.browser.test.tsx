import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { ConsoleStoreProvider, useConsoleStore, SELECTED_AGENT_STORAGE_KEY, SELECTED_THREADS_STORAGE_KEY } from "./console-store";
import { WebRuntimeProvider } from "./runtime";
import { agent, bootstrap, thread } from "./test/fixtures";
import { createThreadPersistence } from "./thread-persistence";
import { INBOX_READ_STORAGE_KEY, resetInboxReadCache } from "./inbox-read";
import { InboxProvider } from "./inbox";
import type { InboxItem, ThreadSummary } from "./types";
import "./styles.css";

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  api: {
    bootstrap: vi.fn(),
    activeThreads: vi.fn(),
    thread: vi.fn(),
    threadIfChanged: vi.fn(),
    threads: vi.fn(),
    messages: vi.fn(),
    agentSkills: vi.fn(),
    projects: vi.fn(),
    projectThreads: vi.fn(),
    listTags: vi.fn(),
    cronRuns: vi.fn(),
    searchThreads: vi.fn(),
    latestAgentRestart: vi.fn(),
    inbox: vi.fn(),
    inboxIndex: vi.fn(),
  },
}));

import { api } from "./api";
import { NOTIFICATIONS_STORAGE_KEY, NotificationsProvider } from "./notifications";
import { NotificationsContext, type NotificationsValue } from "./notifications-context";
import { InboxButton } from "./components/inbox/Inbox";
import { App } from "./App";

/** Opt-in evidence: VITE_INBOX_SHOTS=<absolute dir>. Ordinary runs assert the same DOM. */
const shotDirectory = import.meta.env.VITE_INBOX_SHOTS as string | undefined;
const capture = async (name: string): Promise<void> => {
  if (shotDirectory === undefined || shotDirectory.length === 0) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

/** Synthetic backend only: App, the console store, the Inbox and its device-local reads are real. */
class SyntheticEventSource extends EventTarget {
  static instances: SyntheticEventSource[] = [];
  readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    SyntheticEventSource.instances.push(this);
  }
  close(): void { this.readyState = 2; }
  static thread(summary: ThreadSummary): void {
    for (const source of this.instances.filter((candidate) => candidate.readyState === 1)) {
      source.dispatchEvent(new MessageEvent("thread.changed", { data: JSON.stringify({
        version: 1, type: "thread.changed", threadId: summary.id, at: new Date().toISOString(), payload: { thread: summary },
      }) }));
    }
  }
  static emit(type: string): void {
    for (const source of this.instances.filter((candidate) => candidate.readyState === 1)) {
      source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ version: 1, type, at: new Date().toISOString() }) }));
    }
  }
}

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

const current = thread("current-conversation", "alpha", { title: "Weekly planning", revision: 4 });
const ferry = thread("ferry-plan", "beta", { title: "Island ferry plan", revision: 6, runState: { status: "running" } });
const brief = thread("morning-brief", "alpha", { title: "Morning brief", revision: 3, trigger: { kind: "cron", jobId: "fictional-brief", configured: true } });
const garden = thread("garden-notes", "alpha", { title: "Garden watering schedule", revision: 9 });
const sweep = thread("photo-sweep", "beta", { title: "Photo library sweep", revision: 2 });
const threads: readonly ThreadSummary[] = [current, ferry, brief, garden, sweep];

const row = (id: string, summary: ThreadSummary, minutes: number, overrides: Partial<InboxItem>): InboxItem => ({
  id,
  kind: "reply",
  threadId: summary.id,
  sourceId: summary.sourceId,
  title: summary.title,
  preview: "A fictional preview.",
  createdAt: minutesAgo(minutes),
  revision: summary.revision,
  ...overrides,
});

const fixtureRows = (): InboxItem[] => [
  row("ask-ferry", ferry, 3, { kind: "question", preview: "Take the 07:40 ferry or wait for the 09:15?", awaitingAnswer: true }),
  row("garden-reply", garden, 26, { preview: "Asks: Should the back beds get a second watering on hot days?", invitesReply: true }),
  row("brief-cron", brief, 95, { preview: "Three fictional headlines and a dry forecast for Thursday.", automation: "cron" }),
  row("sweep-failed", sweep, 180, { kind: "failure", preview: "Run stopped with an error: The fictional photo index was locked." }),
  row("old-question", garden, 60 * 26, { kind: "question", preview: "Water the herbs before or after sunset?", revision: 5 }),
  row("planning-interrupted", current, 60 * 30, { kind: "interruption", preview: "Interrupted when the web service stopped. Open to continue.", revision: 2 }),
];

const persistence = createThreadPersistence();
let currentStore: ReturnType<typeof useConsoleStore> | null = null;
function StoreProbe() {
  const store = useConsoleStore();
  useEffect(() => { currentStore = store; }, [store]);
  return null;
}
const renderApp = () => render(
  <ConsoleStoreProvider>
    <NotificationsProvider>
      <InboxProvider>
        <WebRuntimeProvider><StoreProbe /><App /></WebRuntimeProvider>
      </InboxProvider>
    </NotificationsProvider>
  </ConsoleStoreProvider>,
);

/** A device that already used the Inbox before these rows arrived: they are new to it. */
const seedDevice = () => localStorage.setItem(INBOX_READ_STORAGE_KEY, JSON.stringify({
  version: 1, seeded: true, through: { at: minutesAgo(60 * 24 * 10), id: "before" }, read: [], viewed: [],
}));

let rows: InboxItem[] = [];

/** Positional keyset paging like the server's: rows strictly older than the cursor row. */
const cursorOf = (item: InboxItem): string => `${item.createdAt}|${item.id}`;
const olderThan = (cursor: string | undefined) => (item: InboxItem): boolean => {
  if (cursor === undefined) return true;
  const [at, id] = cursor.split("|") as [string, string];
  return item.createdAt < at || (item.createdAt === at && item.id < id);
};
const sorted = (): InboxItem[] => [...rows].sort((left, right) => left.createdAt === right.createdAt
  ? (left.id < right.id ? 1 : -1) : left.createdAt < right.createdAt ? 1 : -1);
const pageOf = <T,>(source: InboxItem[], limit: number, before: string | undefined, map: (item: InboxItem) => T) => {
  const older = source.filter(olderThan(before));
  const page = older.slice(0, limit);
  return { items: page.map(map), ...(older.length > limit ? { nextCursor: cursorOf(page.at(-1)!) } : {}) };
};
const serveRows = () => {
  vi.mocked(api.inbox).mockImplementation(async (options = {}) => {
    const { items, nextCursor } = pageOf(sorted(), options.limit ?? 30, options.before, (item) => item);
    return { items, ...(nextCursor === undefined ? {} : { nextCursor }) };
  });
  vi.mocked(api.inboxIndex).mockImplementation(async (options = {}) => {
    const { items, nextCursor } = pageOf(sorted(), options.limit ?? 300, options.before, (item) => ({
      id: item.id, threadId: item.threadId, createdAt: item.createdAt,
      ...(item.revision === undefined ? {} : { revision: item.revision }), ...(item.markedRead ? { markedRead: true as const } : {}),
    }));
    return { entries: items, ...(nextCursor === undefined ? {} : { nextCursor }) };
  });
};
const drawnIds = (): string[] => within(screen.getByRole("list", { name: /notifications/iu })).getAllByRole("button")
  .map((button) => button.getAttribute("aria-describedby")!.replace(/^inbox-preview-/u, ""));

beforeEach(async () => {
  await persistence.clearAll();
  vi.resetAllMocks();
  SyntheticEventSource.instances = [];
  currentStore = null;
  localStorage.clear();
  resetInboxReadCache();
  window.history.replaceState(null, "", "/");
  localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: current.id }));
  vi.stubGlobal("EventSource", SyntheticEventSource);
  await commands.emulateColorScheme("light");
  rows = fixtureRows();
  serveRows();
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
    [agent("alpha", { label: "Atlas" }), agent("beta", { label: "Juniper" })], [current, brief, garden], current.id,
  ));
  vi.mocked(api.thread).mockImplementation(async (id) => {
    const summary = threads.find((candidate) => candidate.id === id) ?? current;
    return { thread: summary, messages: [{
      id: `${summary.id}-message`, threadId: summary.id, role: "assistant", status: "complete",
      parts: [{ type: "text", text: `Synthetic transcript for ${summary.title}.` }],
      attachments: [], createdAt: summary.createdAt, updatedAt: summary.updatedAt,
    }] };
  });
  vi.mocked(api.threads).mockImplementation(async (sourceId) => ({ threads: threads.filter((candidate) => candidate.sourceId === sourceId) }));
  vi.mocked(api.activeThreads).mockResolvedValue({ threads: [ferry], total: 1, truncated: false, runningCounts: { alpha: 0, beta: 1 } });
  vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
  vi.mocked(api.messages).mockResolvedValue({ messages: [] });
  vi.mocked(api.projects).mockResolvedValue([]);
  vi.mocked(api.projectThreads).mockResolvedValue({ threads: [] });
  vi.mocked(api.listTags).mockResolvedValue([]);
  vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
  vi.mocked(api.searchThreads).mockResolvedValue({ hits: [], truncated: false });
  vi.mocked(api.latestAgentRestart).mockResolvedValue(null);
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await commands.emulateColorScheme(null);
  await persistence.clearAll();
  localStorage.clear();
  resetInboxReadCache();
  window.history.replaceState(null, "", "/");
});

const inboxRow = (name: RegExp) => within(screen.getByRole("list", { name: /notifications/i })).getByRole("button", { name });

describe("Inbox on a desktop", () => {
  it("opens from the bell without reading or prompting, and opens rows across agents", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    // Headless Chromium reports "denied"; a fresh profile is "default".
    vi.spyOn(Notification, "permission", "get").mockReturnValue("default");
    const permission = vi.spyOn(Notification, "requestPermission");
    renderApp();
    const bell = await screen.findByRole("button", { name: "Inbox, 5 unread" });
    expect(bell).toHaveTextContent("5");
    await capture("inbox-bell-desktop");
    await userEvent.click(bell);

    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
    // Opening is not reading, and it never asks for notification permission.
    expect(screen.getByRole("button", { name: "Unread 5" })).toBeVisible();
    expect(permission).not.toHaveBeenCalled();
    const list = screen.getByRole("list", { name: "Notifications" });
    const names = within(list).getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    expect(names[0]).toMatch(/^Unread, Needs your answer, Juniper: Island ferry plan/u);
    expect(names[1]).toMatch(/^Unread, Reply, Atlas: Garden watering schedule/u);
    expect(names[2]).toMatch(/^Unread, Scheduled result, Atlas: Morning brief/u);
    expect(names[3]).toMatch(/^Unread, Failed, Juniper: Photo library sweep/u);
    // A question that is no longer waiting never claims a pending action.
    expect(names[4]).toMatch(/^Unread, Question, Atlas: Garden watering schedule/u);
    // The open conversation was on screen at this row's revision: already seen.
    expect(names[5]).toMatch(/^Interrupted, Atlas: Weekly planning/u);
    expect(within(list).getAllByText("Needs your answer")).toHaveLength(1);
    // Push stays an explicit, discoverable control inside the Inbox.
    expect(screen.getByText("Push is off for this device")).toBeVisible();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeVisible();
    await capture("inbox-desktop");

    await userEvent.click(inboxRow(/Island ferry plan/u));
    await waitFor(() => expect(currentStore?.selectedAgent?.sourceId).toBe("beta"));
    await waitFor(() => expect(currentStore?.selectedThreadId).toBe(ferry.id));
    // Desktop keeps the Inbox beside the conversation it opened.
    expect(screen.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
    await waitFor(() => expect(inboxRow(/Island ferry plan/u).getAttribute("aria-label")).toMatch(/^Needs your answer/u));
    expect(inboxRow(/Island ferry plan/u)).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: "Unread 4" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Unread 4" }));
    expect(within(screen.getByRole("list", { name: "Unread notifications" })).getAllByRole("button")).toHaveLength(4);
    await userEvent.click(screen.getByRole("button", { name: "All" }));

    // Mark all read reads what was shown; an arrival during it stays unread.
    rows = [row("late-arrival", garden, 0, { preview: "The fictional seedlings are in." , revision: 10 }), ...rows];
    await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled();
    act(() => SyntheticEventSource.emit("inbox.changed"));
    await waitFor(() => expect(inboxRow(/^Unread, Reply, Atlas: Garden watering schedule/u)).toBeVisible());
    expect(screen.getByRole("button", { name: "Unread 1" })).toBeVisible();

    // Reads are device-local and survive a reload.
    cleanup();
    resetInboxReadCache();
    renderApp();
    expect(await screen.findByRole("button", { name: "Inbox, 1 unread" })).toBeVisible();
  });

  it("supports the keyboard, Escape and empty or failed loads", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    rows = [];
    vi.mocked(api.inbox).mockRejectedValueOnce(new Error("Synthetic outage"));
    renderApp();
    const bell = await screen.findByRole("button", { name: "Inbox" });
    await userEvent.click(bell);
    expect(await screen.findByText("The Inbox couldn’t load")).toBeVisible();
    expect(screen.getByText("Synthetic outage")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Nothing here yet")).toBeVisible();

    rows = fixtureRows();
    act(() => SyntheticEventSource.emit("inbox.changed"));
    await waitFor(() => expect(screen.getAllByRole("button", { name: /Island ferry plan/u })).toHaveLength(1));
    inboxRow(/Island ferry plan/u).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(inboxRow(/^Unread, Reply, Atlas: Garden/u));
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(inboxRow(/Weekly planning/u));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Inbox", level: 1 })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Inbox/u })));
  });
});

/** `count` rows, newest first, one minute apart, starting `offset` minutes ago. */
const history = (prefix: string, count: number, summary: ThreadSummary, offset = 1): InboxItem[] =>
  Array.from({ length: count }, (_, index) => row(`${prefix}-${String(index).padStart(3, "0")}`, summary, offset + index, {
    preview: `Fictional ${prefix} result ${index}.`,
  }));

describe("Inbox history beyond one page", () => {
  it("counts an unread row behind thirty read ones and reaches it by paging", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    // Thirty newer rows of the conversation on screen (seen in place), then one unread older row.
    rows = [...history("seen", 30, current), row("older-unread", sweep, 120, { kind: "failure", preview: "Run stopped with an error: fictional." })];
    renderApp();
    const bell = await screen.findByRole("button", { name: "Inbox, 1 unread" });
    await userEvent.click(bell);
    await waitFor(() => expect(drawnIds()).toHaveLength(30));
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Unread 1" }));
    expect(screen.queryByText("You’re all caught up")).toBeNull();
    expect(screen.getByText(/1 more unread notification outside this view/u)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Show older" }));
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Unread notifications" })).getAllByRole("button")).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled());
    expect(screen.getByText("You’re all caught up")).toBeVisible();
  });

  it("re-reads the drawn window on refresh: no hole after a burst, no deleted row, no stale older page", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    rows = history("first", 40, garden, 100);
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: /^Inbox/u }));
    await waitFor(() => expect(drawnIds()).toHaveLength(30));
    await userEvent.click(screen.getByRole("button", { name: "Show older" }));
    await waitFor(() => expect(drawnIds()).toEqual(sorted().map((item) => item.id)));

    // A burst of 35 rows lands and one drawn older row's conversation is deleted.
    rows = [...history("burst", 35, brief, 1), ...rows.filter((item) => item.id !== "first-035")];
    act(() => SyntheticEventSource.emit("inbox.changed"));
    await waitFor(() => expect(drawnIds()).toEqual(sorted().slice(0, 40).map((item) => item.id)));
    expect(drawnIds()).not.toContain("first-035");

    // An older page that answers after a refresh is dropped, not spliced in.
    let release: (() => void) | undefined;
    const served = vi.mocked(api.inbox).getMockImplementation()!;
    vi.mocked(api.inbox).mockImplementationOnce(async (options) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return served(options);
    });
    await userEvent.click(screen.getByRole("button", { name: "Show older" }));
    rows = [row("burst-new", brief, 0, { preview: "Newest fictional result." }), ...rows];
    act(() => SyntheticEventSource.emit("inbox.changed"));
    await waitFor(() => expect(drawnIds()[0]).toBe("burst-new"));
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The refresh keeps the drawn window's size: the newest forty, contiguous.
    expect(drawnIds()).toEqual(sorted().slice(0, 40).map((item) => item.id));
    await userEvent.click(screen.getByRole("button", { name: "Show older" }));
    await waitFor(() => expect(drawnIds()).toEqual(sorted().slice(0, 70).map((item) => item.id)));
  });

  it("keeps a bounded window while paging deep history and returns to the newest", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    rows = history("deep", 950, garden, 10);
    renderApp();
    // 950 unread rows: the bounded index saturates instead of claiming an exact total.
    await userEvent.click(await screen.findByRole("button", { name: "Inbox, 99+ unread" }));
    await waitFor(() => expect(drawnIds()).toHaveLength(30));
    for (let page = 0; page < 10; page += 1) {
      const before = drawnIds().at(-1);
      await userEvent.click(screen.getByRole("button", { name: "Show older" }));
      await waitFor(() => expect(drawnIds().at(-1)).not.toBe(before));
    }
    // The newest page was dropped to stay within the window; older history stays reachable.
    expect(drawnIds()).toHaveLength(300);
    expect(drawnIds()[0]).toBe("deep-030");
    expect(screen.getByText("Showing older notifications.")).toBeVisible();
    rows = [row("arrival", brief, 0, {}), ...rows];
    act(() => SyntheticEventSource.emit("inbox.changed"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(drawnIds()[0]).toBe("deep-030");
    await userEvent.click(screen.getByRole("button", { name: "Back to newest" }));
    await waitFor(() => expect(drawnIds()[0]).toBe("arrival"));
    expect(drawnIds()).toHaveLength(30);

    // Mark all read covers what the bounded index could not reach: the
    // "may be more" hint clears at once, without waiting for another event.
    await waitFor(() => expect(screen.getByRole("button", { name: "Unread 99+" })).toBeVisible());
    const reads = vi.mocked(api.inbox).mock.calls.length + vi.mocked(api.inboxIndex).mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Unread 99+" }));
    expect(screen.getByText(/more unread notifications outside this view/u)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    expect(screen.getByRole("button", { name: "Unread" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled();
    expect(screen.queryByText(/outside this view|may be unread/u)).toBeNull();
    expect(screen.getByText("You’re all caught up")).toBeVisible();
    expect(vi.mocked(api.inbox).mock.calls.length + vi.mocked(api.inboxIndex).mock.calls.length).toBe(reads);
  });

  it("follows archive, title and agent-read changes without re-reading for unrelated events", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Inbox, 5 unread" }));
    await waitFor(() => expect(drawnIds()).toHaveLength(6));
    const reads = () => vi.mocked(api.inbox).mock.calls.length;
    const before = reads();
    // An unrelated conversation moving costs nothing.
    act(() => SyntheticEventSource.thread(thread("unrelated", "alpha", { title: "Elsewhere", revision: 3 })));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(reads()).toBe(before);

    // Another tab archives the photo sweep conversation.
    rows = rows.map((item) => item.threadId === sweep.id ? { ...item, archived: true } : item);
    act(() => SyntheticEventSource.thread({ ...sweep, archivedAt: new Date().toISOString() }));
    await waitFor(() => expect(inboxRow(/Photo library sweep/u).getAttribute("aria-label")).toMatch(/archived/u));

    // The agent marks the garden conversation read.
    rows = rows.map((item) => item.threadId === garden.id ? { ...item, markedRead: true } : item);
    act(() => SyntheticEventSource.thread({ ...garden, readRevision: garden.revision }));
    await waitFor(() => expect(screen.queryAllByRole("button", { name: /^Unread, .*Garden watering schedule/u })).toHaveLength(0));

    // A drawn conversation streaming under the same title costs nothing either.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const settled = reads();
    for (let token = 0; token < 20; token += 1) act(() => SyntheticEventSource.thread({ ...current, revision: current.revision + token }));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(reads()).toBe(settled);

    // The first summary heard for a conversation can carry a rename: it re-reads,
    // and the row shows the server's title.
    rows = rows.map((item) => item.threadId === brief.id ? { ...item, title: "Evening brief" } : item);
    act(() => SyntheticEventSource.thread({ ...brief, title: "Evening brief" }));
    await waitFor(() => expect(inboxRow(/Evening brief/u)).toBeVisible());
  });

  it("follows an agent read of a conversation that is counted but not drawn", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    rows = [...history("seen", 30, current), row("older-unread", sweep, 120, { kind: "failure", preview: "Run stopped with an error: fictional." })];
    renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Inbox, 1 unread" }));
    await waitFor(() => expect(drawnIds()).toHaveLength(30));
    expect(drawnIds()).not.toContain("older-unread");
    rows = rows.map((item) => item.threadId === sweep.id ? { ...item, markedRead: true } : item);
    act(() => SyntheticEventSource.thread({ ...sweep, readRevision: sweep.revision }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Unread" })).toBeVisible());
    expect(screen.getByRole("button", { name: "Mark all read" })).toBeDisabled();
  });
});

describe("Inbox on a phone", () => {
  it("takes the entrance screen, pushes a conversation over it and pops back through history", async () => {
    await page.viewport(390, 844);
    seedDevice();
    renderApp();
    // Nothing is on screen behind the phone's Dashboard, so nothing was seen in place.
    await userEvent.click(await screen.findByRole("button", { name: "Inbox, 6 unread" }));
    expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
    expect(window.history.state?.monoAgentInbox).toBe(true);
    await waitFor(() => expect(screen.getAllByRole("button", { name: /Island ferry plan/u }).length).toBeGreaterThan(0));
    await capture("inbox-phone");

    await userEvent.click(inboxRow(/Morning brief/u));
    await waitFor(() => expect(window.history.state?.monoAgentMobileNavigation?.surface).toBe("conversation"));
    await waitFor(() => expect(currentStore?.selectedThreadId).toBe(brief.id));
    window.history.back();
    await waitFor(() => expect(window.history.state?.monoAgentInbox).toBe(true));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible());
    await waitFor(() => expect(inboxRow(/Morning brief/u).getAttribute("aria-label")).toMatch(/^Scheduled result/u));

    await userEvent.click(screen.getByRole("button", { name: "Close Inbox" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Inbox", level: 1 })).toBeNull());
    expect(window.history.state?.monoAgentInbox).not.toBe(true);
    expect(screen.getByRole("button", { name: "Inbox, 5 unread" })).toBeVisible();
  });
});

/**
 * Push on for this device, through the real notifications owner: a saved
 * opt-in with granted permission in a browser without background push, which
 * the owner keeps as on without a subscription round trip.
 */
const PUSH_ON_DESCRIPTION = "Push notifications are on for this device";
const withoutBackgroundPush = (): (() => void) => {
  const descriptor = Object.getOwnPropertyDescriptor(window, "PushManager");
  delete (window as { PushManager?: unknown }).PushManager;
  return () => { if (descriptor !== undefined) Object.defineProperty(window, "PushManager", descriptor); };
};
const pushOnDevice = (): void => {
  localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
  vi.spyOn(Notification, "permission", "get").mockReturnValue("granted");
};
const styleOf = (element: Element) => getComputedStyle(element);
const headerControl = (name: string | RegExp) => within(document.querySelector<HTMLElement>(".dashboard-header-actions")!)
  .getByRole("button", { name });
const expectLitBell = (bell: HTMLElement): void => {
  expect(bell).toHaveClass("is-push-on");
  expect(bell).toHaveAccessibleDescription(PUSH_ON_DESCRIPTION);
  expect(bell.title).toContain(PUSH_ON_DESCRIPTION);
  // A state of the device, not a toggle on the bell.
  expect(bell).not.toHaveAttribute("aria-pressed");
  const settings = headerControl("Settings");
  const create = headerControl("New conversation");
  // The familiar accent glyph on the soft accent surface...
  expect(styleOf(bell).color).toBe(styleOf(create).color);
  expect(styleOf(bell).backgroundColor).toBe(styleOf(create).backgroundColor);
  expect(styleOf(bell).backgroundColor).not.toBe(styleOf(settings).backgroundColor);
  // ...ringed, unlike New's flat action, and the same hit area as its neighbours.
  expect(styleOf(bell).boxShadow).toContain("inset");
  expect(styleOf(create).boxShadow).toBe("none");
  expect(bell.getBoundingClientRect().width).toBe(settings.getBoundingClientRect().width);
  expect(bell.getBoundingClientRect().height).toBe(settings.getBoundingClientRect().height);
  const badge = bell.querySelector(".inbox-badge");
  if (badge !== null) expect(styleOf(badge).backgroundColor).not.toBe(styleOf(bell).backgroundColor);
};
const expectPlainBell = (bell: HTMLElement): void => {
  expect(bell).not.toHaveClass("is-push-on");
  expect(bell).not.toHaveAttribute("aria-describedby");
  expect(bell.title).not.toContain(PUSH_ON_DESCRIPTION);
  expect(styleOf(bell).backgroundColor).toBe(styleOf(headerControl("Settings")).backgroundColor);
};

describe("Inbox bell while push is on for this device", () => {
  let restorePush: () => void = () => undefined;
  // Colour checks read the resting bell: no pointer left over from a previous click.
  beforeEach(async () => { await commands.parkPointer(); });
  afterEach(() => { restorePush(); restorePush = () => undefined; });

  // The phone's Dashboard has no conversation on screen behind it, so one more row is unread there.
  for (const [surface, width, height, unread] of [["desktop", 1440, 900, 5], ["phone", 390, 844, 6]] as const) {
    it(`wears the accent on the ${surface} with and without unread, and still only opens the Inbox`, async () => {
      await page.viewport(width, height);
      seedDevice();
      restorePush = withoutBackgroundPush();
      pushOnDevice();
      const permission = vi.spyOn(Notification, "requestPermission");
      renderApp();
      const bell = await screen.findByRole("button", { name: `Inbox, ${unread} unread` });
      expect(bell).toHaveAttribute("aria-expanded", "false");
      expectLitBell(bell);
      await capture(`inbox-bell-on-${surface}-unread`);

      // Hover still answers, in the accent's own darker step.
      const rest = { color: styleOf(bell).color, background: styleOf(bell).backgroundColor };
      await userEvent.hover(bell);
      await waitFor(() => expect(styleOf(bell).backgroundColor).not.toBe(rest.background));
      expect(styleOf(bell).color).not.toBe(rest.color);
      await userEvent.unhover(bell);

      await userEvent.click(bell);
      expect(await screen.findByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
      expect(permission).not.toHaveBeenCalled();
      expect(screen.getByText("Push is on for this device")).toBeVisible();
      expect(localStorage.getItem(NOTIFICATIONS_STORAGE_KEY)).toBe("1");
      await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
      await userEvent.click(screen.getByRole("button", { name: "Close Inbox" }));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Inbox", level: 1 })).toBeNull());

      // Caught up, the bell keeps the accent and drops only the count.
      const caughtUp = await screen.findByRole("button", { name: "Inbox" });
      expect(caughtUp.querySelector(".inbox-badge")).toBeNull();
      expectLitBell(caughtUp);
      await capture(`inbox-bell-on-${surface}-caught-up`);
    });
  }

  it("stays plain when a saved opt-in is blocked by the browser", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    localStorage.setItem(NOTIFICATIONS_STORAGE_KEY, "1");
    vi.spyOn(Notification, "permission", "get").mockReturnValue("denied");
    renderApp();
    const bell = await screen.findByRole("button", { name: "Inbox, 5 unread" });
    expectPlainBell(bell);
    await userEvent.click(bell);
    expect(await screen.findByText("Push is blocked for this site")).toBeVisible();
  });

  it("drops the accent once background push needs reconnecting", async () => {
    await page.viewport(1440, 900);
    seedDevice();
    pushOnDevice();
    renderApp();
    const bell = await screen.findByRole("button", { name: "Inbox, 5 unread" });
    // No service worker answers in this runner, so the owner reports degraded.
    await waitFor(() => expectPlainBell(bell), { timeout: 8_000 });
    await userEvent.click(bell);
    expect(await screen.findByText("Push needs reconnecting")).toBeVisible();
  }, 15_000);

  const value = (overrides: Partial<NotificationsValue>): NotificationsValue => ({
    preference: "disabled", permission: "default", optedIn: false, enabled: false, canTest: false,
    cleanupPending: false, busy: false,
    setEnabled: vi.fn(), reconnect: vi.fn(), retryCleanup: vi.fn(), test: vi.fn(),
    ...overrides,
  });
  const states: ReadonlyArray<readonly [string, NotificationsValue | null, boolean]> = [
    ["on", value({ preference: "enabled", permission: "granted", optedIn: true, enabled: true, canTest: true }), true],
    ["off, permission not asked", value({ preference: "prompt" }), false],
    ["off, permission granted", value({ permission: "granted" }), false],
    ["blocked with a saved opt-in", value({ preference: "denied", permission: "denied", optedIn: true, enabled: true }), false],
    ["needs reconnecting", value({ preference: "degraded", permission: "granted", optedIn: true, enabled: true }), false],
    ["unsupported", value({ preference: "unsupported", permission: "unsupported" }), false],
    ["without a notifications owner", null, false],
  ];
  for (const [state, notifications, lit] of states) {
    it(`is ${lit ? "lit" : "plain"} when push is ${state}`, async () => {
      await page.viewport(1440, 900);
      const onOpen = vi.fn();
      render(
        <NotificationsContext.Provider value={notifications}>
          <div className="dashboard-header-actions">
            <InboxButton open={false} onOpen={onOpen} />
            <button type="button" className="agent-settings-button" aria-label="Settings" />
            <button type="button" className="new-thread-button" aria-label="New conversation" />
          </div>
        </NotificationsContext.Provider>,
      );
      const bell = screen.getByRole("button", { name: "Inbox" });
      if (lit) expectLitBell(bell);
      else expectPlainBell(bell);
      await userEvent.click(bell);
      expect(onOpen).toHaveBeenCalledOnce();
      if (notifications !== null) {
        expect(notifications.setEnabled).not.toHaveBeenCalled();
        expect(notifications.reconnect).not.toHaveBeenCalled();
      }
    });
  }
});
