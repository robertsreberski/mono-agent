import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import indexHtml from "../index.html?raw";
import { RootErrorFallback } from "./components/RenderErrorBoundary";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ConsoleStoreProvider,
  SELECTED_AGENT_STORAGE_KEY,
  SELECTED_THREADS_STORAGE_KEY,
} from "./console-store";
import { createThreadPersistence } from "./thread-persistence";
import { WebRuntimeProvider } from "./runtime";
import { agent, bootstrap, thread } from "./test/fixtures";
import type { ThreadDetail, ThreadSummary, WebMessage } from "./types";
import "./styles.css";
import { forceStandaloneStyles } from "./test/standalone-styles";

let restoreStandaloneStyles: (() => void) | undefined;

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  api: {
    bootstrap: vi.fn(),
    activeThreads: vi.fn(),
    thread: vi.fn(),
    threads: vi.fn(),
    messages: vi.fn(),
    createThread: vi.fn(),
    patchThread: vi.fn(),
    deleteThread: vi.fn(),
    patchAgent: vi.fn(),
    latestAgentRestart: vi.fn(),
    requestAgentRestart: vi.fn(),
    restartFromProposal: vi.fn(),
    restartStatus: vi.fn(),
    setAgentRunDefaults: vi.fn(),
    clearAgentRunDefaults: vi.fn(),
    agentSkills: vi.fn(),
    agentModels: vi.fn(),
    startTurn: vi.fn(),
    cancelTurn: vi.fn(),
    cronOverview: vi.fn(),
    cronRuns: vi.fn(),
    cronRun: vi.fn(),
    toolCallPart: vi.fn(),
    message: vi.fn(),
    threadIfChanged: vi.fn(),
    liveInput: vi.fn(),
    threadJob: vi.fn(),
    searchThreads: vi.fn(),
    projects: vi.fn(),
    createProject: vi.fn(),
    patchProject: vi.fn(),
    deleteProject: vi.fn(),
    projectThreads: vi.fn(),
    hostUpdate: vi.fn(),
    checkHostUpdate: vi.fn(),
  },
}));

vi.mock("./notifications", () => ({ NotificationBell: () => null }));

import { api } from "./api";
import { App } from "./App";
import { resetHostUpdateState } from "./host-update";
import { availableNightly, view as hostUpdateView } from "./test/host-update-fixtures";

class SyntheticEventSource {
  static current: SyntheticEventSource | undefined;
  readonly url: string;
  readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    SyntheticEventSource.current = this;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void { this.readyState = 2; }
}

const agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })];
const alphaThread = thread("alpha-thread", "alpha", { title: "Alpha thread", messageCount: 1 });
const cronThread = thread("cron-thread", "alpha", {
  title: "Nightly report",
  trigger: { kind: "cron", jobId: "nightly", configured: true },
  updatedAt: "2026-09-07T08:00:00.000Z",
  canSend: false,
  canUpload: false,
});
const failedThread = thread("failed-thread", "alpha", {
  title: "Broken deploy",
  runState: { status: "failed" },
  updatedAt: "2026-09-07T07:00:00.000Z",
});

const detail = (summary: ThreadSummary, text: string): ThreadDetail => {
  const message: WebMessage = {
    id: `${summary.id}-message`,
    threadId: summary.id,
    role: "assistant",
    parts: [{ type: "text", text }],
    attachments: [],
    createdAt: "2026-09-08T08:00:00.000Z",
    updatedAt: "2026-09-08T08:00:00.000Z",
    status: "complete",
  };
  return { thread: summary, messages: [message] };
};

const persistence = createThreadPersistence();

/** `VITE_DASHBOARD_SEARCH_SHOTS=<absolute dir>` captures the final search-only layout. */
const shotDirectory = import.meta.env.VITE_DASHBOARD_SEARCH_SHOTS as string | undefined;
const capture = async (name: string): Promise<void> => {
  if (shotDirectory === undefined) return;
  await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

function mountDocument(): HTMLElement {
  const initialDocument = new DOMParser().parseFromString(indexHtml, "text/html");
  const sampler = initialDocument.querySelector(".status-bar-surface")!;
  const root = initialDocument.getElementById("root")!;
  document.body.append(sampler, root);
  return root;
}

const openConsole = () => render(
  <ConsoleStoreProvider>
    <WebRuntimeProvider>
      <App />
    </WebRuntimeProvider>
  </ConsoleStoreProvider>,
  { container: mountDocument() },
);

const settled = async () => {
  expect(await screen.findByText("Alpha transcript")).toBeVisible();
};

beforeEach(async () => {
  await persistence.clearAll();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
  localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alphaThread.id }));
  vi.stubGlobal("EventSource", SyntheticEventSource);
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
    agents,
    [alphaThread, cronThread, failedThread],
    alphaThread.id,
    { threadsSourceId: "alpha" },
  ));
  vi.mocked(api.thread).mockImplementation(async () => detail(alphaThread, "Alpha transcript"));
  vi.mocked(api.activeThreads).mockResolvedValue({
    threads: [], total: 0, truncated: false, runningCounts: {},
  });
  vi.mocked(api.latestAgentRestart).mockResolvedValue(null);
  vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
  vi.mocked(api.threads).mockResolvedValue({ threads: [] });
  vi.mocked(api.projects).mockResolvedValue([]);
  vi.mocked(api.projectThreads).mockResolvedValue({ threads: [] });
  vi.mocked(api.messages).mockResolvedValue({ messages: [] });
  vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
  vi.mocked(api.cronOverview).mockResolvedValue({ generatedAt: "2026-09-08T08:00:00.000Z", actionsEnabled: false, jobs: [] });
  // The header's update indicator is present: header geometry is asserted with it.
  resetHostUpdateState();
  vi.mocked(api.hostUpdate).mockResolvedValue(hostUpdateView(availableNightly));
});

afterEach(async () => {
  cleanup();
  SyntheticEventSource.current = undefined;
  document.documentElement.classList.remove("keyboard-viewport");
  document.documentElement.style.removeProperty("--app-viewport-height");
  document.documentElement.style.removeProperty("--app-viewport-top");
  document.querySelectorAll(".status-bar-surface, #root").forEach((element) => element.remove());
  document.documentElement.style.removeProperty("--status-bar-inset");
  restoreStandaloneStyles?.();
  restoreStandaloneStyles = undefined;
  await commands.emulateColorScheme(null);
  await persistence.clearAll();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("pending input in Running and Recent", () => {
  it.each([
    [1280, 800, "desktop", "light"], [1280, 800, "desktop", "dark"],
    [390, 844, "mobile", "light"], [390, 844, "mobile", "dark"],
  ] as const)("sets and clears the highlight at %ix%i (%s, %s)", async (width, height, size, scheme) => {
    await page.viewport(width, height);
    await commands.emulateColorScheme(scheme);
    const review = thread("trail-map", "alpha", { title: "Trail map rollout", runState: { status: "running", id: "map-run" },
      updatedAt: new Date(Date.now() - 3 * 60_000).toISOString() });
    const working = thread("plant-catalog", "alpha", { title: "Organize the plant catalog", runState: { status: "running", id: "catalog-run" },
      updatedAt: new Date(Date.now() - 2 * 60_000).toISOString() });
    const active = (map: ThreadSummary) => ({ threads: [working, map], total: 2, truncated: false, runningCounts: { alpha: 2 } });
    let current = review;
    const listed = () => [working, current, alphaThread];
    vi.mocked(api.bootstrap).mockImplementation(async () => ({
      ...bootstrap(agents, listed(), alphaThread.id, { threadsSourceId: "alpha" }),
      activeThreads: active(current),
    }));
    vi.mocked(api.threads).mockImplementation(async () => ({ threads: listed() }));
    vi.mocked(api.thread).mockImplementation(async (id) => detail(listed().find((row) => row.id === id) ?? alphaThread, "The garden notes are ready."));
    vi.mocked(api.activeThreads).mockImplementation(async () => active(current));
    openConsole();
    await screen.findByRole("button", { name: "Open Trail map rollout on Alpha" });
    const publish = (next: ThreadSummary) => {
      current = next;
      SyntheticEventSource.current!.onmessage!(new MessageEvent("threads.changed", { data: JSON.stringify({
        version: 1, type: "threads.changed", at: new Date().toISOString(), threadId: next.id, payload: { thread: next },
      }) }));
    };
    publish({ ...review, awaitingInput: true });
    const card = await screen.findByRole("button", { name: "Open Trail map rollout on Alpha, Input required" });
    const row = screen.getByRole("button", { name: "Open Trail map rollout, Input required" });
    expect(row.closest(".thread-item")).toHaveClass("is-awaiting-input");
    expect(card).toHaveClass("is-awaiting-input");
    expect(within(row).getByText("Input required")).toBeVisible();
    expect(within(card).getByText("Input required")).toBeVisible();
    const ordinary = screen.getByRole("button", { name: "Open Organize the plant catalog on Alpha" });
    expect(ordinary).toHaveTextContent("Working…");
    expect(card.getBoundingClientRect().top).toBeLessThan(ordinary.getBoundingClientRect().top);
    expect(screen.getByRole("heading", { name: "Running, 2" })).toBeVisible();
    const shots = import.meta.env.VITE_ASK_USER_LIST_SHOTS as string | undefined;
    if (shots && matchMedia("(pointer: fine)").matches) {
      await page.screenshot({ path: `${shots}/list-${size}-${scheme}-${width}x${height}.png` });
    }
    publish(review);
    expect(await screen.findByRole("button", { name: "Open Trail map rollout" })).toHaveTextContent("Working…");
    expect(await screen.findByRole("button", { name: "Open Trail map rollout on Alpha" })).toHaveTextContent("Working…");
  });
});

describe.each(["light", "dark"] as const)("open Settings header in %s mode", (scheme) => {
  it.each(["evergreen", "ocean", "plum", "terracotta"] as const)("stays distinct from New conversation in %s", async (theme) => {
    await page.viewport(1440, 900);
    await commands.emulateColorScheme(scheme);
    const data = bootstrap(agents, [alphaThread], alphaThread.id);
    vi.mocked(api.bootstrap).mockResolvedValue({ ...data, console: { ...data.console, theme } });
    openConsole();
    const settings = await screen.findByRole("button", { name: "Settings", expanded: false });
    const primary = screen.getByRole("button", { name: "New conversation" });
    await waitFor(() => expect(document.documentElement.dataset.consoleTheme).toBe(theme));
    const primaryFill = getComputedStyle(primary).backgroundColor;
    await userEvent.click(settings);
    expect(settings).toHaveAttribute("aria-expanded", "true");

    const expectOpenTreatment = () => {
      const style = getComputedStyle(settings);
      expect(style.backgroundColor).not.toBe(primaryFill);
      expect(style.borderTopStyle).toBe("solid");
      expect(style.borderTopWidth).toBe("1px");
      expect(style.borderTopColor).not.toBe("rgba(0, 0, 0, 0)");
      expect(style.borderTopColor).not.toBe(style.backgroundColor);
    };
    const locator = page.elementLocator(settings);
    if (matchMedia("(hover: hover)").matches) {
      expect(settings.matches(":hover")).toBe(true);
      expectOpenTreatment();
      await locator.unhover();
      expect(settings.matches(":hover")).toBe(false);
    }
    expectOpenTreatment();

    primary.focus();
    await userEvent.tab({ shift: true });
    expect(settings).toHaveFocus();
    expect(settings.matches(":focus-visible")).toBe(true);
    expect(getComputedStyle(settings).outlineStyle).toBe("solid");
    expect(getComputedStyle(settings).outlineWidth).toBe("2px");
    expectOpenTreatment();
  });
});

describe("the dashboard as the desktop column", () => {
  beforeEach(async () => { await page.viewport(1_280, 800); });

  it("is the first of two columns, at the width the shell reserves for it", async () => {
    openConsole();
    await settled();

    const shell = document.querySelector<HTMLElement>(".app-shell");
    expect(getComputedStyle(shell!).gridTemplateColumns).toBe("340px 940px");
    const panel = screen.getByRole("navigation", { name: "Dashboard" });
    expect(panel.getBoundingClientRect().width).toBe(340);
    expect(panel.getBoundingClientRect().left).toBe(0);
  });

  it("carries every navigation surface the console has, in one column", async () => {
    openConsole();
    await settled();
    const panel = screen.getByRole("navigation", { name: "Dashboard" });

    expect(within(panel).getByRole("button", { name: "Alpha, online" })).toBeVisible();
    expect(within(panel).getByPlaceholderText("Search conversations")).toBeVisible();
    expect(within(panel).getByRole("heading", { name: "Recent" })).toBeVisible();
    expect(within(panel).getByRole("button", { name: "Open Alpha thread" })).toBeVisible();
    expect(within(panel).getByRole("button", { name: /^Data /u })).toBeVisible();
    expect(within(panel).getByRole("button", { name: /Archived/u })).toBeVisible();
    // Nothing is modal here, and nothing is behind a scrim.
    expect(screen.queryByRole("dialog", { name: "Dashboard" })).toBeNull();
    expect(document.querySelector(".drawer-scrim")).toBeNull();
  });

  it("draws a row's kind, with trouble ahead of the trigger that produced it", async () => {
    openConsole();
    await settled();

    // A cron channel is an automation's history and is not a Recent row.
    expect(screen.queryByRole("button", { name: "Open Nightly report" })).toBeNull();
    const failed = screen.getByRole("button", { name: "Open Broken deploy" });
    expect(failed.querySelector(".thread-kind.is-alert")).not.toBeNull();
    expect(failed).toHaveTextContent("Failed");
  });

  it("marks the open conversation, which is in the column beside this one", async () => {
    openConsole();
    await settled();

    const active = document.querySelector(".thread-item.is-active");
    expect(active).not.toBeNull();
    expect(active).toContainElement(screen.getByRole("button", { name: "Open Alpha thread" }));
  });

  it("marks the open conversation among the search hits, as it does among the rows", async () => {
    vi.mocked(api.searchThreads).mockResolvedValue({
      hits: [{ thread: alphaThread, messageMatches: 0, titleMatch: true }],
      truncated: false,
    });
    openConsole();
    await settled();

    const panel = screen.getByRole("navigation", { name: "Dashboard" });
    expect(within(panel).getByRole("heading", { name: "Projects" })).toBeVisible();
    expect(within(panel).getByRole("heading", { name: "Recent" })).toBeVisible();

    await userEvent.fill(screen.getByPlaceholderText("Search conversations"), "alpha");

    const hit = await screen.findByRole("button", { name: "Open Alpha thread" });
    expect(hit).toHaveClass("thread-search-hit");
    expect(within(panel).getByRole("heading", { name: "Conversations" })).toBeVisible();
    expect(within(panel).queryByRole("heading", { name: "Projects" })).toBeNull();
    expect(within(panel).queryByRole("heading", { name: "Recent" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Chats" })).toBeNull();
    // The conversation is in the column beside this one, so the hit that opens
    // it is marked exactly as its ordinary row would be.
    await waitFor(() => expect(document.querySelector(".thread-search-hit.is-active")).toBe(hit));
    await capture("conversation-search-desktop");
  });

  it("puts the running cards and the conversation rows on one left edge", async () => {
    const runningThread = thread("alpha-running", "alpha", {
      title: "Rebuild the checkout",
      runState: { status: "running", id: "turn-a" },
    });
    vi.mocked(api.bootstrap).mockResolvedValue({
      ...bootstrap(
        agents,
        [alphaThread, runningThread, cronThread, failedThread],
        alphaThread.id,
        { threadsSourceId: "alpha" },
      ),
      activeThreads: { threads: [runningThread], total: 1, truncated: false, runningCounts: { alpha: 1 } },
    });
    openConsole();
    await settled();

    await waitFor(() => expect(document.querySelector(".running-card")).not.toBeNull());
    const card = document.querySelector<HTMLElement>(".running-card")!;
    expect(card).toHaveAttribute("aria-label", "Open Rebuild the checkout on Alpha");
    const row = screen.getByRole("button", { name: "Open Alpha thread" });
    const rowSurface = row.closest(".thread-item")!;
    expect(card.getBoundingClientRect().left).toBe(rowSurface.getBoundingClientRect().left);
    expect(card.querySelector(".running-card-title")!.getBoundingClientRect().left)
      .toBe(row.querySelector(".thread-title")!.getBoundingClientRect().left);
  });

  it("gives the list air under the search field and above the footer", async () => {
    openConsole();
    await settled();
    const panel = screen.getByRole("navigation", { name: "Dashboard" });

    // Neither edge cuts the list: a real gap below the fixed field, and a
    // scroll region that stops short of the bar rather than under it.
    const search = panel.querySelector(".dashboard-search")!;
    const scroll = panel.querySelector<HTMLElement>(".dashboard-scroll")!;
    const firstRow = screen.getByRole("button", { name: "Open Alpha thread" }).closest(".thread-item")!;
    expect(firstRow.getBoundingClientRect().top - search.getBoundingClientRect().bottom)
      .toBeGreaterThanOrEqual(12);
    expect(getComputedStyle(scroll).paddingBottom).toBe("28px");
    expect(getComputedStyle(search).marginBottom).toBe(matchMedia("(pointer: coarse)").matches ? "8px" : "12px");
  });

  it("lets the agent strip run to the screen edge while its first square keeps the gutter", async () => {
    openConsole();
    await settled();
    const panel = screen.getByRole("navigation", { name: "Dashboard" });

    const strip = panel.querySelector<HTMLElement>(".agent-strip")!;
    const scroller = panel.querySelector<HTMLElement>(".agent-strip-scroll")!;
    const first = within(panel).getByRole("button", { name: "Alpha, online" });
    expect(getComputedStyle(strip).paddingLeft).toBe("0px");
    expect(getComputedStyle(strip).paddingRight).toBe("0px");
    // The scroller reaches the panel's edges; the gutters live inside it, so
    // the first square still starts on the same line as the search field.
    expect(scroller.getBoundingClientRect().left).toBe(panel.getBoundingClientRect().left);
    expect(first.closest(".agent-chip")!.getBoundingClientRect().left)
      .toBe(panel.querySelector(".dashboard-search")!.getBoundingClientRect().left);
  });

  it("keeps the conversation reachable while the whole column scrolls", async () => {
    openConsole();
    await settled();
    const panel = screen.getByRole("navigation", { name: "Dashboard" });

    const footer = within(panel).getByRole("button", { name: /Archived/u });
    const bounds = footer.getBoundingClientRect();
    expect(bounds.bottom).toBeLessThanOrEqual(800);
    expect(bounds.height).toBeGreaterThan(0);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(1_280);
  });
});

describe("the dashboard as the mobile entrance screen", () => {
  beforeEach(async () => { await page.viewport(390, 844); });

  /** By class: while the conversation is showing, the panel is hidden and has no role to query. */
  const panel = (): HTMLElement => {
    const found = document.querySelector<HTMLElement>(".dashboard-panel");
    if (!found) throw new Error("Expected one dashboard panel");
    return found;
  };
  const chatRegion = (): HTMLElement => {
    const found = document.querySelector<HTMLElement>(".chat-region");
    if (!found) throw new Error("Expected one chat region");
    return found;
  };
  /** The transcript is on the pushed screen; it counts as settled once the store has it, visible or not. */
  const loaded = async () => {
    await waitFor(() => expect(screen.getByText("Alpha transcript", { ignore: false })).toBeInTheDocument());
  };
  /** Push the conversation and wait for the slide to finish, so a click cannot chase it. */
  const openConversation = async (): Promise<HTMLElement> => {
    await userEvent.click(within(panel()).getByRole("button", { name: "Open Alpha thread" }));
    const region = chatRegion();
    await waitFor(() => expect(region.getBoundingClientRect().left).toBe(0));
    await waitFor(() => expect(screen.getByText("Alpha transcript")).toBeVisible());
    return region;
  };

  it("lands on the Dashboard: a plain screen, with the conversation pushed away", async () => {
    openConsole();
    await loaded();

    // A screen, not a drawer: nothing modal, nothing to dismiss, no scrim.
    expect(screen.getByRole("navigation", { name: "Dashboard" })).toBe(panel());
    expect(panel()).not.toHaveAttribute("aria-modal");
    expect(panel()).not.toHaveAttribute("inert");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".drawer-scrim")).toBeNull();
    expect(panel().getBoundingClientRect().width).toBe(390);
    expect(panel().getBoundingClientRect().left).toBe(0);
    // The conversation is off the right edge and out of reach.
    expect(chatRegion()).toHaveAttribute("inert");
    expect(chatRegion()).toHaveAttribute("aria-hidden", "true");
    expect(chatRegion().getBoundingClientRect().left).toBeGreaterThanOrEqual(390);
    expect(screen.getByText("Alpha transcript")).not.toBeVisible();
  });

  it("pushes the conversation from a row and pops it from the header's back control", async () => {
    openConsole();
    await loaded();

    const region = await openConversation();
    expect(region).not.toHaveAttribute("inert");
    expect(panel()).toHaveAttribute("inert");
    expect(panel()).toHaveAttribute("aria-hidden", "true");
    // The way back sits at the left edge of the conversation header, before the title.
    const back = screen.getByRole("button", { name: "Back to dashboard" });
    const header = back.closest(".chat-header");
    expect(header).not.toBeNull();
    expect(back.getBoundingClientRect().left).toBeLessThan(header!.getBoundingClientRect().left + 24);
    expect(back.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);

    await userEvent.click(back);
    await waitFor(() => expect(chatRegion().getBoundingClientRect().left).toBeGreaterThanOrEqual(390));
    expect(panel()).not.toHaveAttribute("inert");
    expect(chatRegion()).toHaveAttribute("inert");
  });

  it("keeps Tab on the screen that is showing, and Escape pops the conversation", async () => {
    openConsole();
    await loaded();

    for (let step = 0; step < 12; step += 1) {
      await userEvent.keyboard("{Tab}");
      expect(chatRegion().contains(document.activeElement)).toBe(false);
    }

    await openConversation();
    for (let step = 0; step < 12; step += 1) {
      await userEvent.keyboard("{Tab}");
      expect(panel().contains(document.activeElement)).toBe(false);
    }

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(chatRegion()).toHaveAttribute("inert"));
    await waitFor(() => expect(panel().contains(document.activeElement)).toBe(true));
  });

  it("stays on the Dashboard for the archive shelf and the chips, and leaves for a conversation", async () => {
    openConsole();
    await loaded();

    await userEvent.click(within(panel()).getByRole("button", { name: /^Archived/u }));
    expect(chatRegion()).toHaveAttribute("inert");
    await userEvent.click(within(panel()).getByRole("button", { name: "Back to conversations" }));
    await userEvent.click(within(panel()).getByRole("button", { name: /^Automations/u }));
    await userEvent.click(within(panel()).getByRole("button", { name: "Chats" }));
    expect(chatRegion()).toHaveAttribute("inert");

    await openConversation();
    expect(chatRegion()).not.toHaveAttribute("inert");
  });

  it("marks no row while the list is the whole screen", async () => {
    openConsole();
    await loaded();

    // The store holds a selection throughout -- the chat screen behind needs
    // one -- and this screen deliberately does not draw it.
    expect(document.querySelector(".thread-item.is-active")).toBeNull();
    expect(document.querySelectorAll(".thread-item").length).toBeGreaterThan(0);

    await openConversation();
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    await waitFor(() => expect(chatRegion()).toHaveAttribute("inert"));
    expect(document.querySelector(".thread-item.is-active")).toBeNull();
  });

  it("marks no search hit either, while the list is the whole screen", async () => {
    vi.mocked(api.searchThreads).mockResolvedValue({
      hits: [{ thread: alphaThread, messageMatches: 0, titleMatch: true }],
      truncated: false,
    });
    openConsole();
    await loaded();

    await userEvent.fill(within(panel()).getByPlaceholderText("Search conversations"), "alpha");

    const hit = await screen.findByRole("button", { name: "Open Alpha thread" });
    expect(hit).toHaveClass("thread-search-hit");
    expect(within(panel()).getByRole("heading", { name: "Conversations" })).toBeVisible();
    expect(within(panel()).queryByRole("heading", { name: "Projects" })).toBeNull();
    expect(within(panel()).queryByRole("heading", { name: "Recent" })).toBeNull();
    expect(within(panel()).queryByRole("button", { name: "Chats" })).toBeNull();
    // Search is the other face of the same list: the store still holds this
    // conversation -- its transcript is loaded behind the screen -- and this
    // screen still declines to point at it.
    expect(document.querySelector(".thread-search-hit.is-active")).toBeNull();
    expect(screen.getByText("Alpha transcript")).toBeInTheDocument();
    await capture("conversation-search-mobile");
  });

  it("pushes the settings index over the Dashboard, and closing it stays here", async () => {
    openConsole();
    await loaded();

    await userEvent.click(within(panel()).getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(document.querySelector(".settings-screen[data-section='index']")).not.toBeNull());
    expect(chatRegion()).toHaveAttribute("inert");
    expect(panel()).toHaveAttribute("inert");

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.querySelector(".settings-screen")).toBeNull());
    expect(chatRegion()).toHaveAttribute("inert");
    expect(panel()).not.toHaveAttribute("inert");
  });

  it("never lets either screen push the page sideways", async () => {
    openConsole();
    await loaded();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390));
    await openConversation();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390));
  });
});

const statusBarShots = import.meta.env.VITE_STATUS_BAR_SHOTS as string | undefined;
const statusBarViewports = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

function expectStatusBarSurface(surface: Element, height = 47): void {
  const sampler = document.querySelector<HTMLElement>(".status-bar-surface")!;
  const color = getComputedStyle(surface).backgroundColor;
  expect(getComputedStyle(sampler).backgroundColor).toBe(color);
  expect(getComputedStyle(document.body).backgroundColor).toBe(color);
  expect(getComputedStyle(document.documentElement).backgroundColor).toBe(color);
  expect(sampler.getBoundingClientRect().top).toBe(0);
  expect(sampler.getBoundingClientRect().height).toBe(height);
  expect(sampler.getBoundingClientRect().width).toBe(window.innerWidth);
  expect(sampler.inert).toBe(true);
  const style = getComputedStyle(sampler);
  expect(style.position).toBe("fixed");
  expect(style.zIndex).toBe("50"); // Chat is 40; interactive overlays are 100+.
  expect(style.opacity).toBe("1");
  expect(style.backdropFilter).toBe("none");
  expect(style.pointerEvents).toBe("none");
  expect(document.elementFromPoint(window.innerWidth / 2, 4)).not.toBe(sampler);
  // Chromium excludes inert nodes from normal hit tests too; remove inert only
  // for this geometric probe and restore both interaction guards immediately.
  sampler.inert = false;
  sampler.style.pointerEvents = "auto";
  expect(document.elementFromPoint(window.innerWidth / 2, 4)).toBe(sampler);
  sampler.style.removeProperty("pointer-events");
  sampler.inert = true;
}

/**
 * The phone pushes the conversation in over a 220 ms `transform` transition
 * (`.chat-region`, in the max-width: 900px block). A rect read while that slide
 * is still landing carries its remainder, so every geometry check below waits
 * for the transform to reach its resting `none` first.
 */
const slideSettled = async (): Promise<void> => {
  const region = document.querySelector<HTMLElement>(".chat-region");
  if (region === null) return;
  await waitFor(() => expect(getComputedStyle(region).transform).toBe("none"));
};

/**
 * Stationary to the eye, not to the last binary fraction.
 *
 * What this guards is a header that travels with the transcript -- pixels of
 * movement, the kind a reader sees. CI's Linux renderer composites the same
 * settled layout a fraction of a pixel apart across a scroll (observed: x
 * 0.142 and 0.164 on the 390px viewport, width and height identical), which an
 * exact rect comparison reads as a regression. Half a pixel is well under
 * anything visible and still fails on real movement.
 */
const SUBPIXEL = 0.5;
const expectStationary = (rect: DOMRect, before: DOMRectReadOnly): void => {
  for (const side of ["x", "y", "top", "left", "right", "bottom", "width", "height"] as const) {
    expect(Math.abs(rect[side] - before[side])).toBeLessThan(SUBPIXEL);
  }
};

describe.each(statusBarViewports)("status-bar surface on $name", (viewport) => {
  it.each(["light", "dark"] as const)("tracks the %s Dashboard and conversation without changing layout", async (scheme) => {
    await page.viewport(viewport.width, viewport.height);
    document.documentElement.style.setProperty("--status-bar-inset", "47px");
    await commands.emulateColorScheme(scheme);
    const snapshot = bootstrap(agents, [alphaThread, cronThread, failedThread], alphaThread.id, { threadsSourceId: "alpha" });
    vi.mocked(api.bootstrap).mockResolvedValue({
      ...snapshot,
      console: { ...snapshot.console, theme: "terracotta" },
    });
    openConsole();
    expect(await screen.findByRole("button", { name: "Open Alpha thread" })).toBeVisible();
    const shell = document.querySelector<HTMLElement>(".app-shell")!;
    const dashboard = document.querySelector<HTMLElement>(".dashboard")!;
    const sampler = document.querySelector<HTMLElement>(".status-bar-surface")!;
    expectStatusBarSurface(shell);
    expectStatusBarSurface(dashboard);
    await waitFor(() => expect(dashboard.querySelector(".dashboard-header .host-update-indicator")).not.toBeNull());
    for (const control of dashboard.querySelectorAll<HTMLElement>(".dashboard-header button")) {
      expect(control.getBoundingClientRect().top).toBeGreaterThanOrEqual(sampler.getBoundingClientRect().bottom);
    }
    expect(shell.getBoundingClientRect().height).toBe(viewport.height);
    expect(shell.getBoundingClientRect().top).toBe(0);

    const geometry = () => [shell, dashboard, document.querySelector(".dashboard-header")!, document.querySelector(".chat-header")!]
      .map((element) => element.getBoundingClientRect().toJSON());
    const before = geometry();
    sampler.remove();
    expect(geometry()).toEqual(before);
    document.body.prepend(sampler);
    if (statusBarShots) await page.screenshot({ path: `${statusBarShots}/${viewport.name}-${scheme}-dashboard.png` });

    await userEvent.click(screen.getByRole("button", { name: "Open Alpha thread" }));
    await waitFor(() => expect(screen.getByText("Alpha transcript")).toBeVisible());
    const chat = document.querySelector<HTMLElement>(".chat-panel")!;
    const header = document.querySelector<HTMLElement>(".chat-header")!;
    await waitFor(() => expect(chat.getBoundingClientRect().left).toBe(viewport.name === "phone" ? 0 : 340));
    await slideSettled();
    expectStatusBarSurface(chat);
    for (const control of header.querySelectorAll<HTMLElement>("button")) {
      if (control.getClientRects().length > 0) {
        expect(control.getBoundingClientRect().top).toBeGreaterThanOrEqual(sampler.getBoundingClientRect().bottom);
      }
    }
    expect(header.getBoundingClientRect().top).toBe(0);
    expect(getComputedStyle(header).paddingTop).toBe("47px");
    for (let step = 0; step < 4; step += 1) {
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).not.toBe(sampler);
    }
    expect(window.scrollY).toBe(0);
    expect(shell.getBoundingClientRect().height).toBe(viewport.height);
    if (statusBarShots) await page.screenshot({ path: `${statusBarShots}/${viewport.name}-${scheme}-conversation.png` });
  });

  it("keeps the status surface and header stationary while the transcript scrolls", async () => {
    await page.viewport(viewport.width, viewport.height);
    document.documentElement.style.setProperty("--status-bar-inset", "47px");
    vi.mocked(api.thread).mockResolvedValue(detail(alphaThread,
      `Alpha transcript\n\n${Array.from({ length: 80 }, (_, index) => `Transcript paragraph ${index}.`).join("\n\n")}`,
    ));
    openConsole();
    await userEvent.click(await screen.findByRole("button", { name: "Open Alpha thread" }));
    expect(await screen.findByText("Transcript paragraph 79.")).toBeVisible();
    const scroll = document.querySelector<HTMLElement>(".thread-viewport")!;
    const header = document.querySelector<HTMLElement>(".chat-header")!;
    await waitFor(() => expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight));
    await slideSettled();
    const headerRect = header.getBoundingClientRect();
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event("scroll"));
    scroll.scrollTop = 100;
    scroll.dispatchEvent(new Event("scroll"));
    await waitFor(() => expect(scroll.scrollTop).toBe(100));
    expectStationary(header.getBoundingClientRect(), headerRect);
    expectStatusBarSurface(document.querySelector(".chat-panel")!);
    expect(window.scrollY).toBe(0);
  });

  it.each(["loading", "service-error", "render-error"] as const)("preserves the distinct %s screen surface", async (state) => {
    await page.viewport(viewport.width, viewport.height);
    document.documentElement.style.setProperty("--status-bar-inset", "47px");
    if (state === "render-error") {
      render(<RootErrorFallback />, { container: mountDocument() });
    } else {
      vi.mocked(api.bootstrap).mockImplementation(() => state === "loading"
        ? new Promise(() => undefined)
        : Promise.reject(new Error("Test service unavailable")));
      openConsole();
    }
    const surface = await waitFor(() => {
      const element = document.querySelector(".initial-state, .fatal-state");
      expect(element).not.toBeNull();
      if (state !== "loading") expect(element).toHaveClass("fatal-state");
      return element!;
    });
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      expectStatusBarSurface(surface);
    }
  });
});

/** Synthetic browser geometry, not evidence of iPadOS system chrome/keyboard. */
const tabletShots = import.meta.env.VITE_IPAD_MINI_SHOTS as string | undefined;
const tabletViewports = [
  { name: "mini-portrait", width: 744, height: 1133 },
  { name: "mini-landscape", width: 1133, height: 744 },
  { name: "windowed", width: 600, height: 900 },
] as const;
const touchPointer = matchMedia("(pointer: coarse)").matches;
const element = (selector: string): HTMLElement => document.querySelector<HTMLElement>(selector)!;
const expectInside = (child: HTMLElement, parent: HTMLElement): void => {
  const rect = child.getBoundingClientRect();
  const bounds = parent.getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
  expect(rect.right).toBeLessThanOrEqual(bounds.right + SUBPIXEL);
  expect(rect.top).toBeGreaterThanOrEqual(bounds.top);
  expect(rect.bottom).toBeLessThanOrEqual(bounds.bottom + SUBPIXEL);
};
const tabletShot = async (name: string): Promise<void> => {
  if (!tabletShots || !touchPointer) return;
  await page.elementLocator(element(".app-shell")).screenshot({
    path: `${tabletShots}/synthetic-chromium-touch-forced-standalone-${name}.png`,
  });
};

describe.each(tabletViewports)("tablet layout at $name", (viewport) => {
  it.each(["light", "dark"] as const)("keeps %s navigation and composer inside the window", async (scheme) => {
    await page.viewport(viewport.width, viewport.height);
    await commands.emulateColorScheme(scheme);
    document.documentElement.style.setProperty("--status-bar-inset", "0px");
    restoreStandaloneStyles = forceStandaloneStyles();
    vi.mocked(api.thread).mockResolvedValue(detail(alphaThread,
      "Alpha transcript\n\n## A reading corner\n\nMorgan is comparing two fictional room layouts. Keep the chair near the window, leave a clear path to the door, and put the lamp within reach.\n\n### Next steps\n\n- Measure the space beside the bookshelf.\n- Compare a compact chair with a small bench.\n- Choose a warm, adjustable reading light.\n\nA narrow side table can hold a book without blocking the walkway. Try the arrangement before buying new furniture.\n\n**Recommendation:** start with the chair and lamp, then add storage only if it is needed.",
    ));
    openConsole();
    const open = await screen.findByRole("button", { name: "Open Alpha thread" });
    expect(open).toBeVisible();
    const shell = element(".app-shell");
    expectStatusBarSurface(shell, 6);
    expect(getComputedStyle(element(".dashboard-header")).paddingTop).toBe(viewport.width > 900 ? "10px" : "7px");
    expect(shell.getBoundingClientRect().height).toBe(viewport.height);
    const sidebar = viewport.width > 900;
    if (sidebar) {
      await settled();
      await userEvent.clear(element(".composer-input"));
    }
    expect(element(".dashboard").getBoundingClientRect().width).toBe(sidebar ? 340 : viewport.width);
    for (const control of document.querySelectorAll<HTMLElement>(".dashboard-header-actions > button")) {
      expect(control.getBoundingClientRect().width).toBe(touchPointer ? 44 : 36);
      expect(control.getBoundingClientRect().top).toBeGreaterThanOrEqual(6);
      expectInside(control, element(".dashboard-header"));
    }
    const chip = element(".dashboard-chip");
    const chipRect = chip.getBoundingClientRect();
    expect(chipRect.height).toBe(26);
    if (touchPointer) {
      // The visible 26px pill stays compact; its invisible band takes taps across a 44px height.
      const x = chipRect.left + chipRect.width / 2;
      expect(chip.contains(document.elementFromPoint(x, chipRect.top - 9))).toBe(true);
      expect(chip.contains(document.elementFromPoint(x, chipRect.bottom + 8))).toBe(true);
      // The band ends before the first row, so it never steals that row's taps.
      expect(element(".thread-list").getBoundingClientRect().top).toBeGreaterThanOrEqual(chipRect.bottom + 9);
    }
    await tabletShot(`${viewport.name}-${scheme}-zero-inset-dashboard-navigation`);

    await userEvent.click(open);
    await settled();
    await slideSettled();
    await userEvent.clear(element(".composer-input"));
    expect(element(".chat-panel").getBoundingClientRect().left).toBe(sidebar ? 340 : 0);
    expect(element(".chat-panel").getBoundingClientRect().width).toBe(viewport.width - (sidebar ? 340 : 0));
    expectStatusBarSurface(element(".chat-panel"), 6);
    expect(getComputedStyle(element(".chat-header")).paddingTop).toBe(sidebar ? "10px" : "7px");
    for (const control of element(".chat-header").querySelectorAll<HTMLElement>("button")) {
      if (control.getClientRects().length) expect(control.getBoundingClientRect().top).toBeGreaterThanOrEqual(6);
    }
    expect(element(".composer-input")).toBeVisible();
    expect(getComputedStyle(element(".composer-input")).fontSize).toBe(touchPointer ? "16px" : "14px");
    expect(getComputedStyle(element(".composer-hint-keys")).display).toBe(touchPointer || !sidebar ? "none" : "inline");
    for (const selector of [".composer-root", ".composer-input", ".composer-send", ".composer-tool"]) {
      expectInside(element(selector), element(".chat-panel"));
    }
    expect(element(".composer-send").getBoundingClientRect().height).toBe(touchPointer ? 44 : 34);
    expect(element(".composer-tool").getBoundingClientRect().width).toBe(touchPointer ? 44 : 32);
    expect(getComputedStyle(element(".thread-footer")).paddingBottom).toBe(touchPointer ? "10px" : "18px");
    expect(document.documentElement.scrollWidth).toBe(viewport.width);
    expect(window.scrollY).toBe(0);
    await tabletShot(`${viewport.name}-${scheme}-zero-inset-conversation-composer`);
    // A real header tap still opens the menu; its portal stays above the edge.
    await userEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    const menu = await screen.findByRole("menu", { name: "Conversation actions" });
    expect(menu).toBeVisible();
    expect(Number(getComputedStyle(menu.parentElement!).zIndex)).toBeGreaterThan(50);
    await userEvent.keyboard("{Escape}");

    // Resizing an open conversation crosses the same navigation breakpoint as
    // rotation or Stage Manager, without losing the draft or opening an overlay.
    await userEvent.fill(element(".composer-input"), "A fictional draft for Morgan");
    await page.viewport(600, 600);
    await slideSettled();
    expect(element(".composer-input")).toHaveValue("A fictional draft for Morgan");
    expectInside(element(".composer-root"), element(".chat-panel"));
    expect(element(".chat-panel").getBoundingClientRect().left).toBe(0);
    expect(element(".thread-viewport").getBoundingClientRect().height).toBeGreaterThan(300);
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    await waitFor(() => expect(element(".chat-region")).not.toBeVisible());
    expect(screen.getByRole("button", { name: "Open Alpha thread" })).toBeVisible();
  });

  it.each(["loading", "service-error", "render-error"] as const)("keeps the standalone edge clear of %s content", async (state) => {
    await page.viewport(viewport.width, viewport.height);
    document.documentElement.style.setProperty("--status-bar-inset", "0px");
    restoreStandaloneStyles = forceStandaloneStyles();
    if (state === "render-error") {
      render(<RootErrorFallback />, { container: mountDocument() });
    } else {
      vi.mocked(api.bootstrap).mockImplementation(() => state === "loading"
        ? new Promise(() => undefined)
        : Promise.reject(new Error("Test service unavailable")));
      openConsole();
    }
    const surface = await waitFor(() => {
      const node = document.querySelector<HTMLElement>(".initial-state, .fatal-state");
      expect(node).not.toBeNull();
      if (state !== "loading") expect(node).toHaveClass("fatal-state");
      return node!;
    });
    for (const scheme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(scheme);
      expectStatusBarSurface(surface, 6);
      for (const content of Array.from(surface.children) as HTMLElement[]) {
        expect(content.getBoundingClientRect().top).toBeGreaterThanOrEqual(6);
      }
    }
  });

  it("retains a reported safe inset without adding clearance", async () => {
    await page.viewport(viewport.width, viewport.height);
    document.documentElement.style.setProperty("--status-bar-inset", "32px");
    restoreStandaloneStyles = forceStandaloneStyles();
    openConsole();
    const open = await screen.findByRole("button", { name: "Open Alpha thread" });
    expect(getComputedStyle(element(".dashboard-header")).paddingTop).toBe("32px");
    await userEvent.click(open);
    await settled();
    await slideSettled();
    expect(getComputedStyle(element(".chat-header")).paddingTop).toBe("32px");
    for (const control of element(".chat-header").querySelectorAll<HTMLElement>("button")) {
      if (control.getClientRects().length) expect(control.getBoundingClientRect().top).toBeGreaterThanOrEqual(32);
    }
    expectInside(element(".composer-root"), element(".chat-panel"));
  });
});


describe("narrow touch windows retain the phone layout", () => {
  it("fits the existing composer and navigation at 500 × 600", async () => {
    await page.viewport(500, 600);
    openConsole();
    await userEvent.click(await screen.findByRole("button", { name: "Open Alpha thread" }));
    await settled();
    await slideSettled();
    expect(element(".dashboard").getBoundingClientRect().width).toBe(500);
    expect(element(".chat-panel").getBoundingClientRect().left).toBe(0);
    expect(element(".composer-send").getBoundingClientRect().height).toBe(34);
    expect(element(".composer-tool").getBoundingClientRect().width).toBe(32);
    expect(getComputedStyle(element(".composer-input")).fontSize).toBe("16px");
    expectInside(element(".composer-root"), element(".chat-panel"));
    expect(document.documentElement.scrollWidth).toBe(500);
  });
});

const keyboardShots = import.meta.env.VITE_KEYBOARD_SHOTS as string | undefined;
const keyboardViewports = [
  { name: "tablet-portrait", width: 744, height: 1133, visualHeight: 786, top: 340 },
  { name: "phone-offset-pan", width: 390, height: 1133, visualHeight: 786, top: 340 },
  { name: "phone-portrait", width: 390, height: 844, visualHeight: 500, top: 0 },
] as const;
const simulateKeyboard = (height: number, top: number) => {
  document.documentElement.style.setProperty("--app-viewport-height", height + "px");
  document.documentElement.style.setProperty("--app-viewport-top", top + "px");
  document.documentElement.classList.add("keyboard-viewport");
};
const expectKeyboardBox = (node: HTMLElement, height: number, top: number) => {
  const box = node.getBoundingClientRect();
  expect(box.top).toBeCloseTo(top, 0);
  expect(box.height).toBeCloseTo(height, 0);
};

describe.each(keyboardViewports)("synthetic keyboard at $name", (viewport) => {
  it.each(["light", "dark"] as const)("fits the shell, mobile chat and composer in %s", async (scheme) => {
    await page.viewport(viewport.width, viewport.height);
    await commands.emulateColorScheme(scheme);
    openConsole();
    await userEvent.click(await screen.findByRole("button", { name: "Open Alpha thread" }));
    await settled();
    await slideSettled();
    await userEvent.fill(element(".composer-input"), "A fictional draft for Morgan");
    simulateKeyboard(viewport.visualHeight, viewport.top);
    await waitFor(() => {
      expectKeyboardBox(element(".app-shell"), viewport.visualHeight, viewport.top);
      expectKeyboardBox(element(".chat-region"), viewport.visualHeight, viewport.top);
      expectInside(element(".composer-root"), element(".app-shell"));
      expectInside(element(".composer-input"), element(".app-shell"));
      expect(element(".thread-footer").getBoundingClientRect().bottom)
        .toBeCloseTo(viewport.top + viewport.visualHeight, 0);
    });
    expect(getComputedStyle(element(".thread-root")).overflow).toBe("clip");
    expect(window.scrollY).toBe(0);
    if (keyboardShots && touchPointer && viewport.name !== "phone-offset-pan") {
      await page.screenshot({ path: keyboardShots + "/synthetic-chromium-touch-keyboard-" + viewport.name + "-" + scheme + ".png" });
    }
    document.documentElement.classList.remove("keyboard-viewport");
    document.documentElement.style.removeProperty("--app-viewport-height");
    document.documentElement.style.removeProperty("--app-viewport-top");
    await waitFor(() => expectKeyboardBox(element(".app-shell"), viewport.height, 0));
    expect(element(".composer-input")).toHaveValue("A fictional draft for Morgan");
  });

  it("pins the real settings screen to the same box", async () => {
    await page.viewport(viewport.width, viewport.height);
    openConsole();
    const settings = await screen.findByRole("button", { name: "Settings" });
    settings.click();
    await waitFor(() => expect(element(".settings-directory")).toBeVisible());
    await waitFor(() => expect(element(".settings-region").getBoundingClientRect().left).toBeCloseTo(0, 0));
    simulateKeyboard(viewport.visualHeight, viewport.top);
    await waitFor(() => expectKeyboardBox(element(".settings-region"), viewport.visualHeight, viewport.top));
  });
});

describe("synthetic keyboard input portals", () => {
  it.each([744, 390, 1133])("contains sheet, project context, dialog and wake inputs at %ipx", async (width) => {
    await page.viewport(width, 1133);
    simulateKeyboard(786, 340);
    // Use the production portal classes, independently of their open/close state.
    render(<>
      <div className="sheet-layer"><section className="sheet"><label className="sheet-field">Project context<textarea defaultValue="Fictional context" /></label></section></div>
      <div className="dialog-layer"><section className="cron-dialog"><header>Schedule</header><div className="cron-dialog-body"><input aria-label="Schedule name" /></div><footer>Actions</footer></section></div>
      <section className="wake-schedule-sheet sheet"><div className="wake-schedule-scroll"><input aria-label="Wake note" /></div></section>
    </>);
    expectKeyboardBox(element(".sheet-layer"), 786, 340);
    expectKeyboardBox(element(".dialog-layer"), 786, 340);
    for (const selector of [".sheet-layer .sheet", ".cron-dialog", ".wake-schedule-sheet"]) {
      const box = element(selector).getBoundingClientRect();
      expect(box.top).toBeGreaterThanOrEqual(340);
      expect(box.bottom).toBeLessThanOrEqual(1126);
      for (const input of element(selector).querySelectorAll<HTMLElement>("input, textarea")) {
        expectInside(input, element(selector));
      }
    }
  });
});
