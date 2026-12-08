import { useAuiState } from "@assistant-ui/react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { page, userEvent } from "@vitest/browser/context";
import { StrictMode, useLayoutEffect, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cronChannelPath,
  SELECTED_AGENT_STORAGE_KEY,
  SELECTED_THREADS_STORAGE_KEY,
  ConsoleStoreProvider,
  useConsoleStore,
  threadBucketKey,
} from "./console-store";
import { createThreadPersistence } from "./thread-persistence";
import { WebRuntimeProvider } from "./runtime";
import { agentTurn, launchCall, parentMessage } from "./test/agent-group-fixtures";
import { agent, bootstrap, processJob, thread, uploadLimits } from "./test/fixtures";
import type { CronOverview, RestartOperation, RestartProposalPart, ThreadDetail, ThreadSummary, WebMessage } from "./types";
import "./styles.css";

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
    restartFromProposal: vi.fn(),
    restartStatus: vi.fn(),
    threadIfChanged: vi.fn(),
    liveInput: vi.fn(),
    threadJob: vi.fn(),
    projects: vi.fn(),
    createProject: vi.fn(),
    patchProject: vi.fn(),
    deleteProject: vi.fn(),
    projectThreads: vi.fn(),
  },
}));

const renderReports = vi.hoisted(() => vi.fn());
vi.mock("./components/RenderErrorBoundary", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./components/RenderErrorBoundary")>();
  return {
    ...actual,
    RenderErrorBoundary: (props: ComponentProps<typeof actual.RenderErrorBoundary>) => (
      <actual.RenderErrorBoundary {...props} reporter={renderReports} />
    ),
  };
});

vi.mock("./notifications", () => ({ NotificationBell: () => null }));

import { api } from "./api";
import { App } from "./App";

class SyntheticEventSource {
  readonly url: string;
  readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void { this.readyState = 2; }
}

const alphaThread = thread("alpha-thread", "alpha", {
  title: "Alpha thread",
  messageCount: 1,
});
const betaThread = thread("beta-thread", "beta", {
  title: "Beta thread",
  messageCount: 1,
});
const olderAlphaThread = thread("older-alpha-thread", "alpha", {
  title: "Older Alpha thread",
  messageCount: 1,
  updatedAt: "2026-09-07T08:00:00.000Z",
});
const cronThread = thread("cron-thread", "alpha", {
  title: "Cron daily report",
  trigger: { kind: "cron", jobId: "daily:report", configured: true },
  canSend: false,
  canUpload: false,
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

const saveHydratedShell = async (
  listing: readonly ThreadSummary[],
  agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
) => {
  await persistence.save({
    entries: [],
    snapshot: {
      agents,
      console: { hostName: "test-host", displayName: "test-host", theme: "evergreen" },
      limits: uploadLimits,
      push: {
        applicationServerKey: "B".repeat(87),
        keyFingerprint: "test-fingerprint",
        serviceWorkerVersion: 2,
      },
    },
    bucket: {
      key: threadBucketKey("alpha", false),
      threads: listing,
      nextCursor: null,
    },
  });
};

/**
 * On a phone the console lands on the Dashboard, and the conversation is a
 * screen pushed over it. Until a row is tapped the transcript is on the
 * hidden screen: in the document, out of reach, and not visible.
 */
const chatRegion = (): HTMLElement => {
  const found = document.querySelector<HTMLElement>(".chat-region");
  if (!found) throw new Error("Expected one chat region");
  return found;
};
const conversationShowing = (): boolean =>
  document.querySelector(".chat-region")?.classList.contains("is-open") === true;

const expectEntrance = async (mobile: boolean) => {
  if (!mobile) return;
  await waitFor(() => expect(chatRegion()).toHaveAttribute("inert"));
};

/**
 * The conversation as the test can observe it. On a phone that is the screen
 * beneath unless a row has been tapped, so the assertion is presence there
 * and visibility on desktop -- what the store did is the same either way.
 */
const expectTranscript = async (text: string, mobile: boolean) => {
  const node = await screen.findByText(text);
  if (mobile && !conversationShowing()) expect(node).toBeInTheDocument();
  else expect(node).toBeVisible();
};

/** The composer's pending control, on whichever screen the conversation is. */
const loadingControl = () => screen.findByText("Loading conversation…", { selector: "button" });

/** The one navigation surface; on a phone, pop the conversation to reach it. */
const dashboard = async (mobile: boolean): Promise<HTMLElement> => {
  if (mobile && conversationShowing()) {
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    await waitFor(() => expect(chatRegion()).toHaveAttribute("inert"));
  }
  return screen.findByRole("navigation", { name: "Dashboard" });
};

/** Push the conversation by tapping its row, the way a phone gets there. */
const enterConversation = async (title: string, mobile: boolean) => {
  if (!mobile || conversationShowing()) return;
  const surface = await dashboard(mobile);
  await userEvent.click(await within(surface).findByRole("button", { name: `Open ${title}` }));
  await waitFor(() => expect(chatRegion()).not.toHaveAttribute("inert"));
};

/**
 * The conversation surface's own failure, not the shell's toast: the real App
 * reports a mutation error in a toast that is also `role="alert"`.
 */
const conversationFailure = async (): Promise<HTMLElement> => {
  // By text: on a phone this may be on the hidden screen, and no accessible
  // name is computed for a hidden element.
  const heading = await screen.findByText("Conversation could not be loaded", { selector: "h2" });
  const alert = heading.closest<HTMLElement>('[role="alert"]');
  if (!alert) throw new Error("Expected the conversation failure to be an alert");
  return alert;
};

const waitForLiveConsole = async () => {
  expect(await screen.findByLabelText("Console connection: live")).toBeInTheDocument();
};

/**
 * Choosing an agent deliberately stays on the Dashboard -- the operator has
 * said where to look, not what to look at -- so the conversation that follows
 * is observed on the screen beneath until a row is tapped.
 */
const chooseAgent = async (label: string, mobile: boolean) => {
  const surface = await dashboard(mobile);
  await userEvent.click(within(surface).getByRole("button", { name: `${label}, online` }));
};

/** Checked wherever the Dashboard is: showing, or the screen beneath a pushed conversation. */
const expectNewConversationDisabled = async (mobile: boolean) => {
  if (mobile && conversationShowing()) {
    expect(document.querySelector(".new-thread-button")).toBeDisabled();
    return;
  }
  const surface = await dashboard(mobile);
  expect(within(surface).getByRole("button", { name: "New conversation" })).toBeDisabled();
};

beforeEach(async () => {
  await persistence.clearAll();
  vi.clearAllMocks();
  vi.mocked(api.bootstrap).mockReset();
  vi.mocked(api.thread).mockReset();
  vi.mocked(api.threads).mockReset();
  vi.mocked(api.createThread).mockReset();
  vi.mocked(api.cronOverview).mockReset();
  window.history.replaceState(null, "", "/");
  localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alphaThread.id }));
  vi.stubGlobal("EventSource", SyntheticEventSource);
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
    [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
    [alphaThread],
    alphaThread.id,
    { threadsSourceId: "alpha" },
  ));
  vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === betaThread.id
    ? detail(betaThread, "Beta transcript")
    : detail(alphaThread, "Alpha transcript"));
  vi.mocked(api.activeThreads).mockResolvedValue({
    threads: [], total: 0, truncated: false, runningCounts: {},
  });
  vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
  vi.mocked(api.messages).mockResolvedValue({ messages: [] });
  vi.mocked(api.projects).mockResolvedValue([]);
  vi.mocked(api.projectThreads).mockResolvedValue({ threads: [] });
  vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
});

afterEach(async () => {
  cleanup();
  expect(renderReports).not.toHaveBeenCalled();
  await persistence.clearAll();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("background jobs in the real chat layout", () => {
  it.each([
    { width: 1280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
    { width: 390, height: 844, label: "mobile-keyboard", visualHeight: 390 },
  ])("keeps row disclosures inside the background jobs shelf at $label size", async ({ width, height, label, visualHeight }) => {
    await page.viewport(width, height);
    const baseJob = processJob();
    const command = processJob({
      jobId: "garden-index", summary: "Index seed varieties", state: "running",
      origin: { ...baseJob.origin, conversationId: `web:${alphaThread.id}`, historyBoundary: `web:${alphaThread.id}` },
      timestamps: { ...baseJob.timestamps, completedAt: null },
      output: { ...baseJob.output, preview: "" },
    });
    const turn = agentTurn("garden-plan", "garden-helper", 1, { threadId: alphaThread.id, summary: "Draft a planting calendar" });
    const prompt = "Compare the spring sowing dates for peas, radishes and lettuce. List early and late options for each crop, and explain how to adjust the dates if the weather stays cool. Include one row per crop and finish with a list of the garden supplies needed.";
    vi.mocked(api.thread).mockResolvedValue({
      thread: alphaThread,
      messages: [
        parentMessage("garden-launch", 0, [
          { type: "text", text: "Synthetic garden fixture: The planting guide is in progress." },
          launchCall(turn, { prompt, persist: true, background: true }),
        ], alphaThread.id),
        parentMessage("garden-jobs", 1, [
          { type: "process-job", job: turn },
          { type: "process-job", job: command },
        ], alphaThread.id),
      ],
    });
    vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));

    const root = document.createElement("div");
    root.id = "root";
    document.body.append(root);
    try {
      render(
        <ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>,
        { container: root },
      );
      await enterConversation(alphaThread.title, width < 900);
      await waitForLiveConsole();
      expect(await screen.findByText(/Synthetic garden fixture/u)).toBeVisible();
      const get = <T extends HTMLElement = HTMLElement>(selector: string) => {
        const node = root.querySelector<T>(selector);
        if (!node) throw new Error(`Missing ${selector}`);
        return node;
      };
      const shelf = get(".process-job-stack");
      const shelfBody = get(".process-job-stack-body");
      const footer = get(".thread-footer");
      const measure = () => ({
        composerBottom: get(".composer-root").getBoundingClientRect().bottom,
        footerBottom: footer.getBoundingClientRect().bottom,
        transcriptHeight: get(".message-column").getBoundingClientRect().height,
        exposedTranscript: footer.getBoundingClientRect().top - get(".thread-viewport").getBoundingClientRect().top,
        shelfHeight: shelf.getBoundingClientRect().height,
        shelfBodyScroll: [shelfBody.scrollTop, shelfBody.clientHeight, shelfBody.scrollHeight],
        ancestors: (() => {
          const scrolls = [];
          for (let node: HTMLElement | null = shelf; node; node = node.parentElement) {
            scrolls.push({ name: node.className || node.id || node.tagName, overflow: getComputedStyle(node).overflowY, top: node.scrollTop });
          }
          return scrolls;
        })(),
      });
      const frames = async () => {
        for (let frame = 0; frame < 4; frame += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      };
      const click = async (target: HTMLElement) => { await userEvent.click(target); await frames(); };
      // Synthetic keyboard geometry: exercise the same reduced shell box the
      // visual viewport tracker applies, without pretending to open an OS keyboard.
      if (visualHeight !== undefined) {
        document.documentElement.classList.add("keyboard-viewport");
        document.documentElement.style.setProperty("--app-viewport-height", `${visualHeight}px`);
        document.documentElement.style.setProperty("--app-viewport-top", "0px");
        await frames();
      }
      const dockBottom = visualHeight ?? height;
      const shots = import.meta.env.VITE_JOB_DOCK_SHOTS as string | undefined;
      const inspect = (state: string) => {
        const geometry = measure();
        if (shots) console.log(`${label} ${state}`, JSON.stringify(geometry));
        expect.soft(Math.abs(geometry.footerBottom - dockBottom), state).toBeLessThanOrEqual(1);
        const padding = Number.parseFloat(getComputedStyle(footer).paddingBottom);
        expect.soft(Math.abs(geometry.composerBottom - (dockBottom - padding)), state).toBeLessThanOrEqual(1);
        for (const { name, overflow, top } of geometry.ancestors) {
          if (overflow === "hidden") expect.soft(top, `${state}: ${name}`).toBe(0);
        }
        return geometry;
      };
      const unchanged = (before: ReturnType<typeof measure>, state: string) => {
        const after = inspect(state);
        for (const key of ["composerBottom", "transcriptHeight", "exposedTranscript"] as const) {
          expect.soft(Math.abs(before[key] - after[key]), `${state}: ${key}`).toBeLessThanOrEqual(1);
        }
        for (const [index, ancestor] of after.ancestors.entries()) {
          expect.soft(Math.abs(ancestor.top - before.ancestors[index]!.top), `${state}: ${ancestor.name} scroll`).toBeLessThanOrEqual(1);
        }
      };

      await click(screen.getByRole("button", { name: /^Background jobs/u }));
      const card = get<HTMLDetailsElement>(".process-job-card[data-kind='command']");
      const summary = card.querySelector("summary")!;
      const beforeCard = inspect("before card");
      expect(beforeCard.exposedTranscript).toBeGreaterThan(0);
      await click(summary);
      expect(card.open).toBe(true);
      unchanged(beforeCard, "opened card");
      if (shots && visualHeight === undefined) await page.screenshot({ path: `${shots}/synthetic-${label}-card-open.png` });
      await click(summary);
      expect(card.open).toBe(false);
      unchanged(beforeCard, "closed card");

      await click(get(".process-job-group > summary"));
      const call = get("button.process-job-call-head");
      const beforeCall = inspect("before call");
      await click(call);
      expect(call).toHaveAttribute("aria-expanded", "true");
      unchanged(beforeCall, "opened call");
      expect(shelfBody.scrollHeight).toBeGreaterThan(shelfBody.clientHeight);
      const previousShelfTop = shelfBody.scrollTop;
      shelfBody.scrollTop = shelfBody.scrollHeight;
      await frames();
      expect(shelfBody.scrollTop).toBeGreaterThan(previousShelfTop);
      unchanged(beforeCall, "scrolled shelf body");
      await click(call);
      expect(call).toHaveAttribute("aria-expanded", "false");
      unchanged(beforeCall, "closed call");
    } finally {
      if (visualHeight !== undefined) {
        document.documentElement.classList.remove("keyboard-viewport");
        document.documentElement.style.removeProperty("--app-viewport-height");
        document.documentElement.style.removeProperty("--app-viewport-top");
      }
      cleanup();
      root.remove();
    }
  });
});

describe("conversation switching through the real Chromium store and runtime", () => {
  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("shows pending creation before the create response at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    let resolveCreate!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <App />
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );
    await expectEntrance(mobile);
    await enterConversation("Alpha thread", mobile);
    expect(await screen.findByText("Alpha transcript")).toBeVisible();
    await waitForLiveConsole();

    const surface = await dashboard(mobile);
    await userEvent.click(within(surface).getByRole("button", { name: "New conversation" }));
    // Starting a conversation IS navigating, so on a phone it is pushed.
    if (mobile) await waitFor(() => expect(chatRegion()).not.toHaveAttribute("inert"));

    expect(await screen.findByRole("button", { name: "Creating conversation…" })).toBeDisabled();
    expect(screen.getByRole("status", { name: "Creating conversation" })).toBeVisible();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(api.createThread).toHaveBeenCalledTimes(1);

    await act(async () => resolveCreate(thread("created-thread", "alpha")));
    expect(await screen.findByRole("heading", { name: "What should we work on?" })).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("never paints new-conversation copy while an uncached persisted selection restores at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    await saveHydratedShell([alphaThread]);
    let resolveBootstrap!: () => void;
    let resolveThread!: () => void;
    vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
      resolveBootstrap = () => resolve(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
        alphaThread.id,
        { threadsSourceId: "alpha" },
      ));
    }));
    vi.mocked(api.thread).mockImplementation(() => new Promise((resolve) => {
      resolveThread = () => resolve(detail(alphaThread, "Alpha restored transcript"));
    }));

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <App />
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );
    await expectEntrance(mobile);
    await enterConversation("Alpha thread", mobile);

    expect(await screen.findByRole("button", { name: "Loading conversation…" })).toBeDisabled();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    // Both reads are still held open, so waiting for the request cannot let the
    // state under test settle -- it only stops racing the store's first tick.
    await waitFor(() =>
      expect(api.thread).toHaveBeenCalledWith(alphaThread.id, expect.any(AbortSignal)));

    await act(async () => {
      resolveBootstrap();
      resolveThread();
    });
    expect(await screen.findByText("Alpha restored transcript")).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps a deferred cron route loading without opening the persisted fallback at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    const cronAgent = agent("alpha", {
      label: "Alpha",
      cron: { read: true, actions: false },
    });
    await saveHydratedShell([alphaThread], [cronAgent, agent("beta", { label: "Beta" })]);
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    let resolveBootstrap!: () => void;
    let resolveOverview!: (value: CronOverview) => void;
    vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
      resolveBootstrap = () => resolve(bootstrap(
        [cronAgent, agent("beta", { label: "Beta" })],
        [alphaThread],
        alphaThread.id,
        { threadsSourceId: "alpha" },
      ));
    }));
    vi.mocked(api.cronOverview).mockImplementation(() => new Promise((resolve) => {
      resolveOverview = resolve;
    }));
    vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === cronThread.id
      ? detail(cronThread, "Cron restored transcript")
      : detail(alphaThread, "Wrong fallback transcript"));

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <App />
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );
    // A cron channel has an address, so a phone lands on the conversation.
    if (mobile) await waitFor(() => expect(chatRegion()).not.toHaveAttribute("inert"));

    expect(await screen.findByRole("button", { name: "Loading conversation…" })).toBeDisabled();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(api.thread).not.toHaveBeenCalled();
    const overview: CronOverview = {
      generatedAt: "2026-09-08T08:00:00.000Z",
      actionsEnabled: false,
      jobs: [{
        jobId: "daily:report",
        expression: "0 8 * * *",
        timezone: "Europe/Amsterdam",
        conversationId: "cron:daily:report",
        configured: true,
        declaredEnabled: true,
        effectiveEnabled: true,
        health: "healthy",
        threadId: cronThread.id,
      }],
    };
    if (mobile) {
      // Exercise the opposite race too: a hydrated cron-capable agent can
      // answer its overview before the live bootstrap. The bootstrap must
      // recognize the already-resolved route instead of re-arming it.
      await act(async () => resolveOverview(overview));
      expect(await screen.findByText("Cron restored transcript")).toBeVisible();
      await act(async () => resolveBootstrap());
    } else {
      await act(async () => resolveBootstrap());
      expect(api.thread).not.toHaveBeenCalled();
      expect(screen.queryByText("Wrong fallback transcript")).toBeNull();
      await act(async () => resolveOverview(overview));
    }
    expect(await screen.findByText("Cron restored transcript")).toBeVisible();
    expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).toEqual([cronThread.id]);
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("switches the list to Automations without refetching at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    const cronAgent = agent("alpha", {
      label: "Alpha",
      cron: { read: true, actions: false },
    });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [cronAgent, agent("beta", { label: "Beta" })],
      [alphaThread],
      alphaThread.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.cronOverview).mockResolvedValue({
      generatedAt: "2026-09-08T08:00:00.000Z",
      actionsEnabled: false,
      jobs: [{
        jobId: "daily:report",
        expression: "0 8 * * *",
        timezone: "Europe/Amsterdam",
        conversationId: "cron:daily:report",
        configured: true,
        declaredEnabled: true,
        effectiveEnabled: true,
        health: "healthy",
        threadId: cronThread.id,
      }],
    });

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );
    await expectTranscript("Alpha transcript", mobile);
    await waitForLiveConsole();
    await waitFor(() => expect(api.cronOverview).toHaveBeenCalledTimes(1));

    const scope = await dashboard(mobile);
    expect(within(scope).getByRole("heading", { name: "Recent" })).toBeVisible();
    await userEvent.click(within(scope).getByRole("button", { name: "Automations, 1 job" }));

    expect(within(scope).getByRole("heading", { name: "Automations" })).toBeVisible();
    const search = within(scope).getByRole("searchbox", { name: "Search automations" });
    await userEvent.type(search, "daily");
    expect(within(scope).getByRole("button", { name: "Open run history for daily:report" })).toBeVisible();
    expect(api.cronOverview).toHaveBeenCalledTimes(1);
    await userEvent.click(within(scope).getByRole("button", { name: "Chats" }));
    expect(within(scope).getByRole("searchbox", { name: "Search conversations" })).toHaveValue("");
    expect(within(scope).getByRole("heading", { name: "Recent" })).toBeVisible();
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps a synthetic delayed B to A to B switch owned at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    let resolveBeta!: (answer: { readonly threads: readonly ThreadSummary[] }) => void;
    vi.mocked(api.threads).mockImplementation(() => new Promise((resolve) => {
      resolveBeta = resolve;
    }));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );

    await expectTranscript("Alpha transcript", mobile);
    await waitForLiveConsole();
    await chooseAgent("Beta", mobile);
    expect(await loadingControl()).toBeDisabled();
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(screen.queryByText("Something went wrong")).toBeNull();
    await expectNewConversationDisabled(mobile);
    await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(1));

    await chooseAgent("Alpha", mobile);
    await expectTranscript("Alpha transcript", mobile);
    await chooseAgent("Beta", mobile);
    expect(await loadingControl()).toBeDisabled();
    expect(api.threads).toHaveBeenCalledTimes(1);

    await act(async () => { resolveBeta({ threads: [betaThread] }); });
    await expectTranscript("Beta transcript", mobile);
    expect(screen.queryByText("Alpha transcript")).toBeNull();
    expect(screen.queryByText("Something went wrong")).toBeNull();
    expect(api.threads).toHaveBeenCalledTimes(1);
    expect(consoleError.mock.calls.flat().some((value) =>
      String(value).includes("render failed") || String(value).includes("useClientLookup"),
    )).toBe(false);
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
    consoleError.mockRestore();
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps an uncached archive replacement failure explicit and retryable at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
      [alphaThread, olderAlphaThread],
      alphaThread.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.patchThread).mockResolvedValue({
      ...alphaThread,
      archivedAt: "2026-09-08T09:00:00.000Z",
    });
    let replacementReads = 0;
    vi.mocked(api.thread).mockImplementation(async (threadId) => {
      if (threadId === olderAlphaThread.id) {
        replacementReads += 1;
        if (replacementReads === 1) throw new Error("Archive replacement unavailable");
        return detail(olderAlphaThread, "Older Alpha transcript");
      }
      return detail(alphaThread, "Alpha transcript");
    });

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );

    await enterConversation("Alpha thread", mobile);
    expect(await screen.findByText("Alpha transcript")).toBeVisible();
    await waitForLiveConsole();
    // Filing a conversation happens from the conversation itself: the rows in
    // the dashboard are for going somewhere, and carry no archive control.
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Archive conversation" }));
    confirmSpy.mockRestore();

    const failure = await conversationFailure();
    expect(failure).toHaveTextContent("Archive replacement unavailable");
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(screen.queryByText("Start a conversation")).toBeNull();
    await expectNewConversationDisabled(mobile);

    const retry = screen.getByText("Retry conversation", { selector: "button" });
    retry.scrollIntoView({ block: "center" });
    await userEvent.click(retry);
    expect(await screen.findByText("Older Alpha transcript")).toBeVisible();
    expect(document.querySelector(".chat-empty[role='alert']")).toBeNull();
    expect(replacementReads).toBe(2);
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
  });

  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("keeps a cold bucket transcript failure explicit and retryable at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
    let betaReads = 0;
    vi.mocked(api.thread).mockImplementation(async (threadId) => {
      if (threadId !== betaThread.id) return detail(alphaThread, "Alpha transcript");
      betaReads += 1;
      if (betaReads === 1) throw new Error("Beta transcript unavailable");
      return detail(betaThread, "Beta transcript");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <StrictMode>
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <App />
          </WebRuntimeProvider>
        </ConsoleStoreProvider>
      </StrictMode>,
    );

    await expectTranscript("Alpha transcript", mobile);
    await waitForLiveConsole();
    await chooseAgent("Beta", mobile);
    await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(1));

    const failure = await conversationFailure();
    expect(failure).toHaveTextContent("Beta transcript unavailable");
    expect(screen.queryByText("Start a new conversation")).toBeNull();
    expect(screen.queryByText("Start a conversation")).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading conversation" })).toBeNull();
    await expectNewConversationDisabled(mobile);
    expect(api.threads).toHaveBeenCalledTimes(1);
    expect(betaReads).toBe(1);

    // The failure and its retry live on the conversation; a phone reaches
    // them through the row the listing did deliver.
    await enterConversation("Beta thread", mobile);
    const retry = screen.getByText("Retry conversation", { selector: "button" });
    retry.scrollIntoView({ block: "center" });
    await userEvent.click(retry);
    await waitFor(() => expect(betaReads).toBe(2));
    expect(api.threads).toHaveBeenCalledTimes(1);
    await expectTranscript("Beta transcript", mobile);
    expect(document.querySelector(".chat-empty[role='alert']")).toBeNull();
    expect(screen.queryByText("Alpha transcript")).toBeNull();
    expect(consoleError.mock.calls.flat().some((value) =>
      String(value).includes("render failed") || String(value).includes("useClientLookup"),
    )).toBe(false);
    await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width));
    consoleError.mockRestore();
  });
});

describe("restart proposals in cached conversations", () => {
  it.each([
    { width: 1_280, height: 800, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ])("restores a used and a superseded proposal at $label size", async ({ width, height, label }) => {
    await page.viewport(width, height);
    const mobile = label === "mobile";
    const summary = { ...alphaThread, messageCount: 2 };
    const settled: RestartOperation = {
      id: "fixture-restart", sourceId: "alpha", stage: "back_online", outcome: "success",
      requestedAt: "2026-09-08T08:01:00Z", deadline: "2026-09-08T08:03:00Z",
    };
    const make = (id: string, text: string, restartable: RestartProposalPart["restartable"]): WebMessage => {
      const message = detail(summary, text).messages[0]!;
      return { ...message, id, parts: [...message.parts, { type: "restart_proposal", id, restartable }] };
    };
    let restarted = false;
    const proposals = () => [
      make("apply-change", "Apply a local configuration change.", restarted
        ? { state: "used", operationId: settled.id } : { state: "available" }),
      make("alternate-suggestion", "An earlier restart suggestion.", restarted
        ? { state: "stale", reason: "The agent has restarted since this suggestion." } : { state: "available" }),
    ];
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })], [summary, olderAlphaThread], summary.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.thread).mockImplementation(async (id) => id === summary.id
      ? { thread: summary, messages: proposals() } : detail(olderAlphaThread, "Other conversation"));
    let warmReadGate: Promise<void> | undefined;
    vi.mocked(api.message).mockImplementation(async (_threadId, id) => {
      await warmReadGate;
      return proposals().find((item) => item.id === id)!;
    });
    vi.mocked(api.restartFromProposal).mockImplementation(async () => {
      restarted = true;
      return settled;
    });
    vi.mocked(api.restartStatus).mockResolvedValue(settled);
    const openConsole = () => render(<ConsoleStoreProvider><WebRuntimeProvider><App /></WebRuntimeProvider></ConsoleStoreProvider>);
    const openThread = async (title: string) => {
      const surface = await dashboard(mobile);
      await userEvent.click(within(surface).getByRole("button", { name: `Open ${title}` }));
    };
    const assertSettled = async () => {
      expect(await screen.findByText("Restarted — agent is back online.")).toBeVisible();
      expect(await screen.findByText("The agent has restarted since this suggestion.")).toBeVisible();
      for (const card of screen.getAllByRole("region", { name: "Agent restart" })) {
        expect(within(card).queryByRole("button")).toBeNull();
      }
    };

    const first = openConsole();
    await enterConversation(summary.title, mobile);
    const actions = await screen.findAllByRole("button", { name: "Restart Alpha" });
    await userEvent.click(actions[0]!);
    await userEvent.click(await screen.findByRole("button", { name: "Confirm restart" }));
    expect(await screen.findByText("Restarted — agent is back online.")).toBeVisible();
    expect(api.restartFromProposal).toHaveBeenCalledExactlyOnceWith(summary.id, "apply-change", "apply-change");
    await openThread(olderAlphaThread.title);
    expect(await screen.findByText("Other conversation")).toBeVisible();
    const priorThreadReads = vi.mocked(api.thread).mock.calls.length;
    let releaseWarmReads!: () => void;
    warmReadGate = new Promise((resolve) => { releaseWarmReads = resolve; });
    await openThread(summary.title);
    // The full transcript is held with its original availability and is not
    // reread just because the user switches conversations.
    expect(await screen.findByText("Apply a local configuration change.")).toBeVisible();
    expect(screen.queryAllByRole("button", { name: "Restart Alpha" })).toHaveLength(0);
    expect(screen.getAllByText("Checking restart status…")).toHaveLength(2);
    await act(async () => releaseWarmReads());
    await assertSettled();
    expect(api.thread).toHaveBeenCalledTimes(priorThreadReads);
    const shots = import.meta.env.VITE_RESTART_PROPOSAL_SHOTS;
    if (shots) await page.screenshot({ path: `${shots}/restart-proposals-synthetic-${label}.png` });

    first.unmount();
    await persistence.clearAll();
    window.history.replaceState(null, "", "/");
    openConsole();
    await expectEntrance(mobile);
    await enterConversation(summary.title, mobile);
    await assertSettled();
    expect(api.restartFromProposal).toHaveBeenCalledTimes(1);
  });
});

// Use persisted stale transcripts and hold the read open: every intermediate
// commit goes through the real assistant-ui providers, messages and parts.
describe("changing cached transcript shapes", () => {
  it.each(["shrink", "grow", "settle"] as const)("survives %s and rapid cached switches", async (shape) => {
    await page.viewport(1280, 800);
    const other = { ...olderAlphaThread };
    const make = (summary: ThreadSummary, count: number): ThreadDetail => ({
      thread: { ...summary, messageCount: count },
      messages: Array.from({ length: count }, (_, index) => ({
        ...detail(summary, `${summary.id} body ${index}`).messages[0]!,
        id: `${summary.id}-${index}`,
      })),
    });
    const rich = make(alphaThread, 4);
    const running: WebMessage = {
      ...rich.messages[3]!, status: "running",
      parts: [
        { type: "text", text: " " },
        { type: "reasoning", text: "Inspecting the fixture" },
        { type: "tool-call", toolCallId: "fixture-tool", toolName: "Read", status: "running", args: {} },
        { type: "text", text: "Streaming fixture" },
      ],
    };
    const cached = shape === "grow" ? make(alphaThread, 1) : { ...rich, messages: [...rich.messages.slice(0, 3), running] };
    const refreshed = shape === "shrink" ? make(alphaThread, 1)
      : shape === "grow" ? rich
      : { ...rich, messages: [...rich.messages.slice(0, 3), {
          ...running, seq: 1, status: "complete" as const,
          parts: [
            { type: "reasoning" as const, text: "." },
            { type: "text" as const, text: "Settled fixture" },
            { type: "tool-call" as const, toolCallId: "fixture-tool", toolName: "Read", status: "complete" as const, result: "done" },
          ],
        }] };
    const empty = make(other, 0);
    await saveHydratedShell([cached.thread, empty.thread]);
    await persistence.save({ entries: [cached, empty].map((value) => ({
      ...value, stale: true, syncedAt: Date.now(),
      repairedToolCallIds: new Set<string>(), pagedInIds: new Set<string>(),
    })) });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })], [cached.thread, empty.thread], alphaThread.id,
      { threadsSourceId: "alpha" },
    ));
    let resolveRefresh!: (value: ThreadDetail) => void;
    vi.mocked(api.thread).mockImplementation((id) => id === alphaThread.id
      ? new Promise((resolve) => { resolveRefresh = resolve; }) : Promise.resolve(empty));
    const commits: { selected: string | null; runtime: string | null; count: number; viewport: Element | null }[] = [];
    function ObserveCommits() {
      const { selectedThreadId } = useConsoleStore();
      const runtime = useAuiState((state) =>
        (state.thread.extras as { selectedThreadId: string | null }).selectedThreadId);
      const count = useAuiState((state) => state.thread.messages.length);
      useLayoutEffect(() => {
        commits.push({ selected: selectedThreadId, runtime, count, viewport: document.querySelector(".thread-viewport") });
      });
      return null;
    }
    render(<StrictMode><ConsoleStoreProvider><WebRuntimeProvider><App /><ObserveCommits /></WebRuntimeProvider></ConsoleStoreProvider></StrictMode>);
    await screen.findByText("alpha-thread body 0");
    await waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
    expect(renderReports).not.toHaveBeenCalled();
    const panel = document.querySelector(".chat-panel");
    // Separate browser events, not one React batch: each selection commits.
    for (let index = 0; index < 4; index += 1) {
      await userEvent.click(screen.getByRole("button", { name: "Open Older Alpha thread" }));
      await waitFor(() => expect(screen.queryByText("alpha-thread body 0")).toBeNull());
      expect(renderReports).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Open Alpha thread" }));
      await screen.findByText("alpha-thread body 0");
      expect(document.querySelector(".chat-panel")).toBe(panel);
      expect(renderReports).not.toHaveBeenCalled();
    }
    await act(async () => resolveRefresh({ ...refreshed, thread: { ...refreshed.thread, revision: (cached.thread.revision ?? 0) + 1 } }));
    if (shape === "settle") await screen.findByText("Settled fixture");
    else if (shape === "grow") await screen.findByText("alpha-thread body 3");
    else await waitFor(() => expect(screen.queryByText("Streaming fixture")).toBeNull());
    expect(renderReports).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Open Older Alpha thread" }));
    await waitFor(() => expect(screen.queryByText("alpha-thread body 0")).toBeNull());
    expect(renderReports).not.toHaveBeenCalled();
    const lagging = commits.find((commit) => commit.selected === other.id && commit.runtime === alphaThread.id);
    expect(lagging).toBeDefined();
    expect(lagging?.count).toBe(cached.messages.length);
    const before = commits.find((commit) => commit.selected === alphaThread.id && commit.count === cached.messages.length);
    // Selection does not blank or remount the old transcript. The viewport
    // changes only with the runtime snapshot which supplies its index lookups.
    expect(lagging?.viewport).toBe(before?.viewport);
    const settled = commits.find((commit) => commit.runtime === other.id);
    expect(settled?.count).toBe(0);
    expect(settled?.viewport).not.toBe(lagging?.viewport);
  });
});
