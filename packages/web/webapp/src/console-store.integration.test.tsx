// The console keeps recent conversations on the device now, so every test in
// this file runs the persistence path as well: hydration before the first read,
// and the debounced write-through behind it. Each case owns a fresh IndexedDB
// factory, so even a previous case's late write cannot reach what it hydrates.
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { ThreadPrimitive } from "@assistant-ui/react";
import { act, cleanup as cleanupDom, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changeComposer, composerValue } from "./test/composer-input";
import {
  api,
  ApiError,
  LEAN_MESSAGE_PAGE_LIMIT,
  LEAN_THREAD_PAGE_LIMIT,
  MESSAGE_PAGE_LIMIT,
  NOT_MODIFIED,
  THREAD_PAGE_LIMIT,
} from "./api";
import { writeDataModeSetting } from "./data-mode";
import { mobileHistoryEntry, ownedSettingsEntry, pushMobileHistoryEntry, replaceMobileHistoryEntry } from "./mobile-history";
import { closeSettingsHistory } from "./settings-navigation";
import {
  readComposerDraft,
  resetComposerDraft,
  writeComposerDraft,
} from "./composer-draft";
import { resetCronReplyRecoveryMemory } from "./cron-reply-recovery";
import { resetServerClock, serverNow } from "./server-clock";
import {
  ACTIVE_THREADS_REFRESH_INTERVAL_MS,
  CATALOG_TTL_MS,
  ConsoleStoreProvider,
  LEAN_DELTA_BATCH_MS,
  HYDRATION_DEADLINE_MS,
  PERSIST_DEBOUNCE_MS,
  cronChannelPath,
  preferenceKeyForThread,
  reconcileFailedDelete,
  REMOVED_THREAD_TTL_MS,
  RUN_PREFERENCES_STORAGE_KEY,
  SELECTED_AGENT_STORAGE_KEY,
  SELECTED_THREADS_STORAGE_KEY,
  STREAM_SILENCE_LIMIT_MS,
  THREAD_LIST_REVALIDATE_DEBOUNCE_MS,
  THREAD_READ_TIMEOUT_MS,
  THREAD_WRITE_TIMEOUT_MS,
  threadBucketKey,
  useConsoleStore,
} from "./console-store";
import type { RequestLanding } from "./console-store";
import { canSendInConsole } from "./capabilities";
import { agent, bootstrap, processJob, project, thread, uploadLimits } from "./test/fixtures";
import type { ThreadCacheEntry } from "./thread-cache";
import {
  acquireReplyImageBlob,
  clearReplyImageBlobs,
  publishReplyImageBlob,
  releaseReplyImageBlob,
  replyImageKey,
  retainedReplyImageBytes,
} from "./components/reply-image-cache";
import { createThreadPersistence } from "./thread-persistence";
import type {
  AgentSkillRegistry,
  AgentSummary,
  CronOverview,
  MessageDelta,
  MessagePart,
  ThreadDetail,
  ThreadPage,
  ThreadSummary,
  WebEvent,
  WebMessage,
} from "./types";
import { subscribeThreadUsageChanged } from "./thread-usage-events";
import { WebRuntimeProvider } from "./runtime";
import { threadPresentation } from "./thread-presentation";
import { forgetAgentAccess } from "./agent-access";
import { NotificationsProvider } from "./notifications";
import { Chat } from "./components/Chat";
import { ConversationTags } from "./components/tag/ConversationTags";
import { Composer } from "./components/Composer";
import { AssistantMessage, SystemMessage, UserMessage } from "./components/Messages";
import { ProcessJobStack } from "./components/ProcessJobStack";
import { Dashboard } from "./components/dashboard/Dashboard";
import { projectRunPresets } from "./components/run-presets";

// `importOriginal` so `ApiError` stays the REAL class: the store branches on
// `instanceof ApiError` and on its status to tell a server that refused a
// delete from a transport that lost the answer, and a look-alike declared here
// would take the wrong branch in every test that models a server refusal.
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
    patchAgentRunPresets: vi.fn(),
    agentSkills: vi.fn(),
    agentModels: vi.fn(),
    startTurn: vi.fn(),
    cancelTurn: vi.fn(),
    cronOverview: vi.fn(),
    cronRuns: vi.fn(),
    cronRun: vi.fn(),
    cronReply: vi.fn(),
    toolCallPart: vi.fn(),
    message: vi.fn(),
    threadIfChanged: vi.fn(),
    liveInput: vi.fn(),
    submit: vi.fn(),
    submission: vi.fn(),
    threadJob: vi.fn(),
    listTags: vi.fn(), createTag: vi.fn(), patchTag: vi.fn(), deleteTag: vi.fn(),
    projects: vi.fn(),
    createProject: vi.fn(),
    patchProject: vi.fn(),
    deleteProject: vi.fn(),
    projectThreads: vi.fn(),
    stopAgentAccess: vi.fn(),
    browserOff: vi.fn(),
  },
}));

/**
 * Never emits `ready` and never calls `onopen` unless a test does so itself.
 *
 * Which is deliberate -- most tests are about what an EVENT costs -- but it
 * means the read counts in the cache describe are not production request
 * counts: a real console's first `ready` and every reconnect's resync are
 * absent unless the test emits them.
 */
class FakeEventSource {
  static latest: FakeEventSource | undefined;
  /** Every stream this render opened, in order: a reconnect is a new entry. */
  static instances: FakeEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  /** `EventSource.CLOSED` is 2; tests set it to model a socket the OS killed. */
  readyState = 1;
  readonly url: string;
  closed = false;
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.latest = this;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  emit(type: string, data: unknown): void {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

type Store = ReturnType<typeof useConsoleStore>;

function StoreProbe({ onChange }: { readonly onChange: (store: Store) => void }) {
  const store = useConsoleStore();
  useEffect(() => onChange(store), [onChange, store]);
  return null;
}

const renderStore = async () => {
  let current: Store | undefined;
  const onChange = (store: Store) => { current = store; };
  render(
    <ConsoleStoreProvider>
      <StoreProbe onChange={onChange} />
    </ConsoleStoreProvider>,
  );
  await waitFor(() => expect(current?.loading).toBe(false));
  return {
    get current() {
      if (!current) throw new Error("Store did not initialize.");
      return current;
    },
  };
};

const cronThread = thread("cron-thread", "alpha", {
  title: "Cron · daily:report",
  trigger: { kind: "cron", jobId: "daily:report", configured: true },
  canSend: false,
  canUpload: false,
});

const cronOverview = (overrides: Partial<CronOverview> = {}): CronOverview => ({
  generatedAt: "2026-08-14T08:00:00.000Z",
  actionsEnabled: true,
  jobs: [{
    jobId: "daily:report",
    expression: "0 8 * * *",
    timezone: "Europe/Amsterdam",
    conversationId: "cron:daily:report",
    configured: true,
    declaredEnabled: true,
    effectiveEnabled: true,
    nextRunAt: "2026-08-15T06:00:00.000Z",
    health: "healthy",
    threadId: cronThread.id,
  }],
  ...overrides,
});

const detail = (threadSummary = cronThread, text = "first"): ThreadDetail => ({
  thread: threadSummary,
  messages: [{
    id: `message-${text}`,
    threadId: threadSummary.id,
    role: "assistant",
    parts: [{ type: "text", text }],
    attachments: [],
    createdAt: "2026-08-14T08:00:00.000Z",
    updatedAt: "2026-08-14T08:00:00.000Z",
    status: "complete",
  }],
});

/**
 * Another owner of the same device store -- which is what a second tab is, and
 * what these tests use to seed a visit and to read back what one wrote.
 */
let deviceStore: ReturnType<typeof createThreadPersistence>;

/** The real (fake-indexeddb) factory, kept for the tests that stub a broken one. */
let realIndexedDb: IDBFactory;

/** An `indexedDB.open` that answers nothing at all -- WebKit, after a suspension. */
const deafIndexedDb = (): IDBFactory => ({
  open: () => ({
    onsuccess: null,
    onerror: null,
    onblocked: null,
    onupgradeneeded: null,
  }) as unknown as IDBOpenDBRequest,
}) as unknown as IDBFactory;

/** A real open, answered late or held until the test explicitly releases it. */
const slowIndexedDb = (delay: number | Promise<void>): IDBFactory => ({
  open: (name: string, version?: number) => {
    const inner = version === undefined
      ? realIndexedDb.open(name)
      : realIndexedDb.open(name, version);
    const proxy: Record<string, unknown> = {
      result: undefined,
      onsuccess: null,
      onerror: null,
      onblocked: null,
      onupgradeneeded: null,
    };
    inner.onupgradeneeded = (event) => {
      proxy.result = inner.result;
      (proxy.onupgradeneeded as ((value: Event) => void) | null)?.(event);
    };
    const answer = (callback: () => void) => {
      if (typeof delay === "number") setTimeout(callback, delay);
      else void delay.then(callback);
    };
    inner.onsuccess = () => {
      proxy.result = inner.result;
      answer(() => (proxy.onsuccess as (() => void) | null)?.());
    };
    inner.onerror = () => {
      answer(() => (proxy.onerror as (() => void) | null)?.());
    };
    return proxy as unknown as IDBOpenDBRequest;
  },
}) as unknown as IDBFactory;

describe("ConsoleStoreProvider integration", () => {
  beforeEach(async () => {
    // Clearing a shared database does not fence a save still awaiting open:
    // its transaction can start after the clear commits, even after unmount.
    // Keep late operations on the previous case's factory, not this one's.
    realIndexedDb = new IDBFactory();
    vi.stubGlobal("indexedDB", realIndexedDb);
    deviceStore = createThreadPersistence();
    resetComposerDraft();
    vi.clearAllMocks();
    // `clearAllMocks` forgets CALLS, not implementations. A `mockImplementation`
    // one case installs for `api.thread` or `api.threadIfChanged` would answer
    // every case after it, and a case that passes on the strength of an answer
    // it never asked for is one that breaks the moment the file is reordered.
    // Reset both; every case installs what it needs.
    vi.mocked(api.thread).mockReset();
    vi.mocked(api.threadIfChanged).mockReset();
    // Queued `mockReturnValueOnce` answers survive `clearAllMocks` too. A case
    // that fails before its writes leaves a held save queued for the next case,
    // whose own `act` then never settles, and the cases after it stall at
    // their first render.
    vi.mocked(api.patchThread).mockReset();
    vi.mocked(api.submit).mockReset();
    vi.mocked(api.submission).mockReset();
    vi.mocked(api.stopAgentAccess).mockReset();
    vi.mocked(api.browserOff).mockReset();
    vi.mocked(api.cronOverview).mockReset().mockRejectedValue(
      new ApiError(
        "This agent does not expose first-class cron operator state.",
        404,
        "cron_unavailable",
      ),
    );
    vi.mocked(api.cronRuns).mockReset();
    vi.mocked(api.cronRun).mockReset();
    vi.mocked(api.cronReply).mockReset();
    localStorage.clear();
    sessionStorage.clear();
    resetCronReplyRecoveryMemory();
    window.history.replaceState(null, "", "/");
    FakeEventSource.latest = undefined;
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.mocked(api.bootstrap).mockResolvedValue(
      bootstrap([
        agent("alpha", { label: "Alpha" }),
        agent("beta", { label: "Beta" }),
      ], []),
    );
    // Every render reads the fleet listing, so every case needs an answer for
    // it. A case that is ABOUT the listing installs its own.
    vi.mocked(api.activeThreads).mockReset().mockResolvedValue({
      threads: [], total: 0, truncated: false, runningCounts: {},
    });
    vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
    vi.mocked(api.threads).mockResolvedValue({ threads: [] });
    vi.mocked(api.messages).mockResolvedValue({ messages: [] });
    vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
    vi.mocked(api.listTags).mockReset().mockResolvedValue([]);
    vi.mocked(api.projects).mockReset().mockResolvedValue([]);
    vi.mocked(api.projectThreads).mockReset().mockResolvedValue({ threads: [] });
  });

  afterEach(() => {
    // The setup-file cleanup runs later (Vitest stacks afterEach hooks). Unmount
    // while the stream and device globals are still available to passive effects.
    cleanupDom();
    deviceStore.close();
    vi.useRealTimers();
    resetServerClock();
    vi.unstubAllGlobals();
  });

  it("invalidates live usage only for selected-thread upkeep accounting changes", async () => {
    const selected = thread("fictional-upkeep-live", "alpha", { runState: { status: "running" } });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha")], [selected], selected.id));
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(selected.id));
    const changed = vi.fn(), unsubscribe = subscribeThreadUsageChanged(changed);
    const publish = (costUsd: number, id = selected.id) => act(() => FakeEventSource.latest?.emit("turn.changed", {
      version: 1, type: "turn.changed", at: "2026-05-17T10:00:00Z", threadId: id,
      payload: { turn: { status: "running", activity: { toolCallCount: 0, phase: "working", upkeep: { operations: 1, models: ["fictional:extractor"], costUsd } } } },
    }));
    try {
      publish(0.02); publish(0.02); publish(0.03, "fictional-background"); publish(0.03);
      expect(changed).toHaveBeenCalledTimes(2);
      expect(changed).toHaveBeenLastCalledWith(selected.id, true);
    } finally { unsubscribe(); }
  });

  describe.sequential("device-store isolation across cases", () => {
    let pending: { release: () => void; write: Promise<void> } | undefined;

    it("leaves a teardown write waiting for its database open", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const factory = slowIndexedDb(gate);
      const writer = createThreadPersistence({ factory: () => factory });
      const summary = thread("alpha-first", "alpha", { title: "Alpha first", messageCount: 1 });
      const write = writer.save({ entries: [{
        thread: summary,
        messages: [{ ...detail(summary, "Previous case answer").messages[0]!,
          id: "alpha-first-assistant-1" }],
        stale: false,
        syncedAt: 0,
        repairedToolCallIds: new Set<string>(),
        pagedInIds: new Set<string>(),
      }] });
      // Like a debounce that fired just before unmount: close does not wait for
      // the save already awaiting open. Release it only AFTER the next setup.
      writer.close();
      pending = { release, write };
    });

    it("cannot hydrate a previous case's late transcript", async () => {
      if (pending !== undefined) {
        pending.release();
        await pending.write;
        pending = undefined;
      }
      const summary = thread("alpha-first", "alpha", { title: "Alpha first", messageCount: 1 });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha")], [summary], summary.id));
      vi.mocked(api.thread).mockResolvedValue({
        ...detail(summary, "Current case answer"),
        messages: [{ ...detail(summary, "Current case answer").messages[0]!,
          id: "alpha-first-assistant-1" }],
      });
      const store = await renderStore();
      await waitFor(() => expect(store.current.detail?.messages[0]?.parts)
        .toEqual([{ type: "text", text: "Current case answer" }]));
    });
  });

  it("keeps an init handoff source pending until discovery finds it, without falling back", async () => {
    window.history.replaceState({ fictionalMarker: true }, "", "/?agent=garden&settings=capabilities&keep=1#example");
    const store = await renderStore();
    expect(store.current.selectedAgentId).toBe("garden");
    expect(store.current.selectedAgent).toBeNull();
    expect(new URL(window.location.href).searchParams.get("agent")).toBe("garden");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha"), agent("garden")], []));
    act(() => FakeEventSource.latest?.emit("agents.changed", {
      id: "garden-discovered", version: 1, type: "agents.changed", at: "2026-08-01T10:00:00Z",
    }));
    await waitFor(() => expect(store.current.selectedAgent?.sourceId).toBe("garden"));
    expect(store.current.selectedAgentId).toBe("garden");
    expect(new URL(window.location.href).searchParams.has("agent")).toBe(false);
    expect(new URL(window.location.href).searchParams.get("settings")).toBe("capabilities");
    expect(new URL(window.location.href).searchParams.get("keep")).toBe("1");
    expect(window.location.hash).toBe("#example");
    expect(window.history.state).toMatchObject({ fictionalMarker: true });
    await act(async () => { await store.current.selectAgent("alpha"); });
    expect(store.current.selectedAgentId).toBe("alpha");
    expect(new URL(window.location.href).searchParams.has("agent")).toBe(false);
  });

  it("keeps the consumed handoff settings entry owned so one mobile Back returns to Dashboard", async () => {
    window.history.replaceState({ fictionalMarker: true }, "", "/?agent=garden");
    replaceMobileHistoryEntry({ version: 1, surface: "dashboard" });
    pushMobileHistoryEntry({ version: 1, surface: "settings", section: "capabilities", depth: 1 });
    const length = window.history.length;
    const store = await renderStore();
    expect(store.current.selectedAgentId).toBe("garden");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha"), agent("garden")], []));
    act(() => FakeEventSource.latest?.emit("agents.changed", {
      id: "garden-mobile-discovered", version: 1, type: "agents.changed", at: "2026-08-01T10:00:00Z",
    }));
    await waitFor(() => expect(store.current.selectedAgent?.sourceId).toBe("garden"));
    expect(new URL(window.location.href).searchParams.has("agent")).toBe(false);
    expect(ownedSettingsEntry()).toMatchObject({ section: "capabilities", href: window.location.href });
    expect(window.history.state).toMatchObject({ fictionalMarker: true });
    expect(window.history.length).toBe(length);
    // This is the real mobile Back implementation; a stale embedded href makes
    // it a no-op and would also defeat App's conversation-entry de-duplication.
    closeSettingsHistory();
    await waitFor(() => expect(mobileHistoryEntry(window.history.state)?.surface).toBe("dashboard"));
    expect(ownedSettingsEntry()).toBeNull();
  });

  it("keeps the server's clock from the stamp on every event", async () => {
    await renderStore();
    const before = Date.now();
    // Only `Date` is faked, so React and Testing Library keep their real
    // timers. Without this the drift is measured across two live readings of
    // the wall clock, and a runner whose clock is being slewed can report
    // 2,999 ms for a three-second-old stamp -- a property of NTP, not of the
    // projection under test. Pinned, the expected drift is exact.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(before);
    act(() => FakeEventSource.latest?.emit("agents.changed", {
      id: "event-clock",
      version: 1,
      type: "agents.changed",
      at: new Date(before - 3_000).toISOString(),
    }));
    expect(Date.now() - serverNow()).toBe(3_000);
  });

  it("recovers a persisted submission reference with GET only and clears it after a known receipt", async () => {
    const submissionId = "11111111-1111-4111-8111-111111111111";
    sessionStorage.setItem("mono-agent.web.pending-submissions", JSON.stringify([{
      threadId: "thread-one",
      submissionId,
    }]));
    vi.mocked(api.submission).mockResolvedValue({
      submissionId,
      threadId: "thread-one",
      outcome: "rejected",
      reason: "active_attachments_unsupported",
    });

    await renderStore();
    await waitFor(() => expect(api.submission).toHaveBeenCalledWith("thread-one", submissionId));
    expect(api.submit).not.toHaveBeenCalled();
    await waitFor(() => expect(sessionStorage.getItem("mono-agent.web.pending-submissions")).toBeNull());
  });

  it("keeps the real console shell mounted while switching agents and conversations", async () => {
    const alphaAgent = agent("alpha", {
      label: "Alpha",
      models: ["provider/alpha"],
      defaultModel: "provider/alpha",
      runSettings: {
        config: { model: "provider/alpha" },
        override: null,
        effective: { model: "provider/alpha", modelSource: "config", effortSource: "config" },
      },
    });
    const betaAgent = agent("beta", {
      label: "Beta",
      models: ["provider/beta"],
      defaultModel: "provider/beta",
      runSettings: {
        config: { model: "provider/beta" },
        override: null,
        effective: { model: "provider/beta", modelSource: "config", effortSource: "config" },
      },
    });
    const alphaFirst = thread("alpha-first", "alpha", { title: "Alpha first", messageCount: 2 });
    const alphaSecond = thread("alpha-second", "alpha", { title: "Alpha second", messageCount: 2 });
    const betaFirst = thread("beta-first", "beta", { title: "Beta first", messageCount: 2 });
    const messagesFor = (summary: ThreadSummary, model: string): readonly WebMessage[] => [
      {
        id: `${summary.id}-assistant-1`,
        threadId: summary.id,
        role: "assistant",
        parts: [{ type: "text", text: `${summary.title} first answer` }],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:00.000Z",
        status: "complete",
        attribution: {
          requested: { model: "provider/other" },
          disposition: "requested",
          attempted: { model: "provider/other" },
          executed: { model: "provider/other" },
          transitions: [],
          retries: [],
        },
      },
      {
        id: `${summary.id}-assistant-2`,
        threadId: summary.id,
        role: "assistant",
        parts: [{ type: "text", text: `${summary.title} second answer` }],
        attachments: [],
        createdAt: "2026-08-14T08:01:00.000Z",
        updatedAt: "2026-08-14T08:01:00.000Z",
        status: "complete",
        attribution: {
          requested: { model: "provider/requested" },
          disposition: "fallback",
          attempted: { model },
          executed: { model },
          transitions: [{ from: "provider/requested", to: model, reason: "overloaded" }],
          retries: [],
        },
      },
    ];
    const details = new Map<string, ThreadDetail>([
      [alphaFirst.id, { thread: alphaFirst, messages: messagesFor(alphaFirst, "provider/alpha") }],
      [alphaSecond.id, { thread: alphaSecond, messages: messagesFor(alphaSecond, "provider/alpha") }],
      [betaFirst.id, { thread: betaFirst, messages: messagesFor(betaFirst, "provider/beta") }],
    ]);
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alphaFirst.id }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [alphaAgent, betaAgent],
      [alphaFirst, alphaSecond],
      alphaFirst.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.threads).mockImplementation(async (sourceId) => ({
      threads: sourceId === "beta" ? [betaFirst] : [alphaFirst, alphaSecond],
    }));
    vi.mocked(api.thread).mockImplementation(async (threadId) => {
      const next = details.get(threadId);
      if (next === undefined) throw new Error(`Unexpected detail read: ${threadId}`);
      return next;
    });
    vi.stubGlobal("Notification", {
      permission: "default",
      requestPermission: vi.fn().mockResolvedValue("default"),
    });
    const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: vi.fn(),
    });
    const uncaught = vi.fn();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    window.addEventListener("error", uncaught);

    try {
      render(
        <StrictMode>
          <ConsoleStoreProvider>
            <NotificationsProvider>
              <WebRuntimeProvider>
                <div className="app-shell">
                  <Dashboard />
                  <Chat onBack={() => {}} />
                </div>
              </WebRuntimeProvider>
            </NotificationsProvider>
          </ConsoleStoreProvider>
        </StrictMode>,
      );

      expect(await screen.findByText("Alpha first second answer")).toBeInTheDocument();
      // The first answer ran on a model the agent is no longer set to; only the
      // fallback turn carries attribution.
      expect(screen.queryByText("Ran with provider/other")).not.toBeInTheDocument();
      expect(screen.getByText("Fallback: provider/requested → provider/alpha · overloaded")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open Alpha second" }));
      expect(await screen.findByText("Alpha second second answer")).toBeInTheDocument();
      expect(screen.queryByText("Ran with provider/other")).not.toBeInTheDocument();
      expect(screen.getByText("Fallback: provider/requested → provider/alpha · overloaded")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Beta, online" }));
      expect(await screen.findByText("Beta first second answer")).toBeInTheDocument();
      expect(screen.queryByText("Ran with provider/other")).not.toBeInTheDocument();
      expect(screen.getByText("Fallback: provider/requested → provider/beta · overloaded")).toBeInTheDocument();

      expect(uncaught).not.toHaveBeenCalled();
      expect(consoleError.mock.calls.flat().some(
        (value) => String(value).includes("useClientLookup"),
      )).toBe(false);
      expect(screen.getByRole("navigation", { name: "Agents" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Recent" })).toBeInTheDocument();
      expect(screen.getByRole("main")).toBeInTheDocument();
      expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    } finally {
      window.removeEventListener("error", uncaught);
      consoleError.mockRestore();
      cleanupDom();
      if (scrollToDescriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
      else Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollToDescriptor);
    }
  });

  // The full shell (dashboard + chat) renders under CI's parallel package load;
  // the default 1 s find and 5 s test timeouts are too tight for it.
  const REAL_SHELL_RENDER_TIMEOUT_MS = 5_000;
  const REAL_SHELL_TEST_TIMEOUT_MS = 30_000;
  it("keeps unsent composer text when the operator switches conversations in the real shell", async () => {
    const alphaAgent = agent("alpha", { label: "Alpha" });
    const first = thread("alpha-first", "alpha", { title: "Alpha first", messageCount: 1 });
    const second = thread("alpha-second", "alpha", { title: "Alpha second", messageCount: 1 });
    const detail = (summary: ThreadSummary): ThreadDetail => ({
      thread: summary,
      messages: [{
        id: `${summary.id}-assistant-1`,
        threadId: summary.id,
        role: "assistant",
        parts: [{ type: "text", text: `${summary.title} answer` }],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:00.000Z",
        status: "complete",
      }],
    });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: first.id }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [alphaAgent],
      [first, second],
      first.id,
      { threadsSourceId: "alpha" },
    ));
    vi.mocked(api.threads).mockResolvedValue({ threads: [first, second] });
    vi.mocked(api.thread).mockImplementation(async (threadId) => {
      if (threadId === first.id) return detail(first);
      if (threadId === second.id) return detail(second);
      throw new Error(`Unexpected detail read: ${threadId}`);
    });
    vi.stubGlobal("Notification", {
      permission: "default",
      requestPermission: vi.fn().mockResolvedValue("default"),
    });
    const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
    // A failed findByText prints only the truncated dashboard DOM in CI. Observe
    // which stage the initial read reached without changing the assertion or its
    // deadline; these spies retain the real IndexedDB and console.debug behavior.
    let observedStore: Store | undefined;
    const deviceOpens = vi.spyOn(indexedDB, "open");
    const deviceLogs = vi.spyOn(console, "debug");

    try {
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={(store) => { observedStore = store; }} />
          <NotificationsProvider>
            <WebRuntimeProvider>
              <div className="app-shell">
                <Dashboard />
                <Chat onBack={() => {}} />
              </div>
            </WebRuntimeProvider>
          </NotificationsProvider>
        </ConsoleStoreProvider>,
      );

      try {
        expect(await screen.findByText("Alpha first answer", {}, { timeout: REAL_SHELL_RENDER_TIMEOUT_MS })).toBeInTheDocument();
      } catch (error) {
        // No transcript or prompt text: bounded facts that distinguish a stuck
        // hydration, selection, detail request, and runtime projection on the
        // next failure. Keep the original Testing Library failure and DOM dump.
        console.error("Real-shell initial detail diagnostic:", JSON.stringify({
          store: observedStore === undefined ? null : {
            loading: observedStore.loading,
            error: observedStore.error,
            selectedAgentId: observedStore.selectedAgentId,
            selectedThreadId: observedStore.selectedThreadId,
            detailThreadId: observedStore.detail?.thread.id ?? null,
            detailMessages: observedStore.detail?.messages.length ?? null,
            detailLoading: observedStore.detailLoading,
            selectionLoading: observedStore.selectionLoading,
          },
          calls: {
            bootstrap: vi.mocked(api.bootstrap).mock.calls.length,
            threads: vi.mocked(api.threads).mock.calls.slice(0, 8).map(([sourceId]) => sourceId),
            thread: vi.mocked(api.thread).mock.calls.slice(0, 8).map(([threadId]) => threadId),
            threadIfChanged: vi.mocked(api.threadIfChanged).mock.calls.slice(0, 8).map(([threadId]) => threadId),
          },
          deviceOpens: deviceOpens.mock.results.slice(0, 8).map((result) =>
            result.type === "return" ? result.value.readyState : result.type),
          deviceLogs: deviceLogs.mock.calls.flat().map(String)
            .filter((message) => message.includes("device") || message.includes("conversation store"))
            .slice(-3).map((message) => message.slice(0, 160)),
          chat: {
            status: document.querySelector(".chat-status")?.textContent?.trim() ?? null,
            messageColumn: document.querySelector(".message-column")?.textContent?.trim().slice(0, 120) ?? null,
          },
        }));
        throw error;
      }
      const input = () => screen.getByRole("combobox", { name: "Message" });
      changeComposer(input(), "unfinished thought");
      await waitFor(() => expect(readComposerDraft("alpha", first.id)).toBe("unfinished thought"));

      fireEvent.click(screen.getByRole("button", { name: "Open Alpha second" }));
      expect(await screen.findByText("Alpha second answer", {}, { timeout: REAL_SHELL_RENDER_TIMEOUT_MS })).toBeInTheDocument();
      await waitFor(() => expect(composerValue(input())).toBe(""));
      // The other conversation's composer must not have inherited the text, and
      // the draft must survive being switched away from.
      expect(readComposerDraft("alpha", second.id)).toBe("");
      expect(readComposerDraft("alpha", first.id)).toBe("unfinished thought");

      fireEvent.click(screen.getByRole("button", { name: "Open Alpha first" }));
      expect(await screen.findByText("Alpha first answer", {}, { timeout: REAL_SHELL_RENDER_TIMEOUT_MS })).toBeInTheDocument();
      await waitFor(() => expect(composerValue(input())).toBe("unfinished thought"));
      expect(readComposerDraft("alpha", first.id)).toBe("unfinished thought");
    } finally {
      cleanupDom();
      deviceOpens.mockRestore();
      deviceLogs.mockRestore();
      if (scrollToDescriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
      else Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollToDescriptor);
    }
  }, REAL_SHELL_TEST_TIMEOUT_MS);

  it("voice resolves a new conversation once through the ordinary creation path", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const created = thread("voice-created", "alpha");
    vi.mocked(api.createThread).mockResolvedValue(created);
    vi.mocked(api.submit).mockResolvedValue({ submissionId: "fixture", threadId: created.id, outcome: "turn" });
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectionLoading).toBe(false));
    const captured = store.current.captureAttachmentSubmission();
    writeComposerDraft("alpha", null, "Owned creation draft");
    let destination: string | undefined;
    await act(async () => { destination = await captured.prepare(); });
    expect(destination).toBe(created.id);
    expect(captured.isCurrent()).toBe(true);
    expect(readComposerDraft("alpha", null)).toBe("");
    expect(readComposerDraft("alpha", created.id)).toBe("Owned creation draft");
    await captured.submit("A new voice conversation");
    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.submit).toHaveBeenCalledWith(created.id, expect.any(String), expect.objectContaining({ text: "A new voice conversation" }));
  });

  it("voice keeps its new destination after navigation without stealing selection", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    let resolve!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((done) => { resolve = done; }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectionLoading).toBe(false));
    const captured = store.current.captureAttachmentSubmission();
    const preparing = captured.prepare();
    act(() => store.current.selectAgent("beta"));
    await act(async () => { resolve(thread("late-voice", "alpha")); expect(await preparing).toBe("late-voice"); });
    expect(captured.isCurrent()).toBe(true);
    expect(store.current.selectedAgentId).toBe("beta");
    expect(api.submit).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)("voice cancellation fences late create %s without changing selection", async (outcome) => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    let resolve!: (value: ThreadSummary) => void;
    let reject!: (error: Error) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectionLoading).toBe(false));
    const generation = store.current.selectionGeneration;
    const captured = store.current.captureAttachmentSubmission();
    const controller = new AbortController();
    const preparing = captured.prepare(controller.signal);
    const assertion = expect(preparing).rejects.toThrow(outcome === "resolve" ? "aborted" : "Synthetic refusal");
    controller.abort();
    expect(captured.isCurrent()).toBe(false);
    await act(async () => {
      if (outcome === "resolve") resolve(thread("cancelled-voice", "alpha")); else reject(new Error("Synthetic refusal"));
      await assertion;
    });
    expect(store.current.selectedThreadId).toBeNull();
    expect(store.current.selectionGeneration).toBe(generation);
    expect(store.current.actionError).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("voice retains its created thread without overriding an independent selection", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const created = thread("voice-sse-created", "alpha");
    let resolve!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((done) => { resolve = done; }));
    vi.mocked(api.thread).mockResolvedValue(detail(created));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectionLoading).toBe(false));
    const captured = store.current.captureAttachmentSubmission();
    const preparing = captured.prepare();
    // The thread may appear through SSE before POST acknowledgement; selecting
    // it is still an independent operator choice, not this voice session's handoff.
    act(() => store.current.selectThread(created.id));
    expect(captured.isCurrent()).toBe(true);
    await waitFor(() => expect(store.current.selectedThreadId).toBe(created.id));
    await act(async () => { resolve(created); expect(await preparing).toBe(created.id); });
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("publishes an owned pending create immediately and reconciles the server identity", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const prior = thread("prior", "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })],
      [prior],
      prior.id,
    ));
    vi.mocked(api.thread).mockResolvedValue(detail(prior, "prior transcript"));
    let resolveCreate!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(prior.id));

    const creating = store.current.createThread();
    await waitFor(() => expect(store.current.creatingThread).toBe(true));
    expect(store.current.selectionLoading).toBe(true);
    expect(store.current.selectedThreadId).toBe(prior.id);
    expect(api.createThread).toHaveBeenCalledTimes(1);

    const created = thread("created", "alpha");
    await act(async () => {
      resolveCreate(created);
      await creating;
    });

    expect(store.current.creatingThread).toBe(false);
    expect(store.current.selectedThreadId).toBe(created.id);
    expect(store.current.detail).toMatchObject({ thread: { id: created.id }, messages: [] });
  });

  it("coalesces a second create while the first still owns the current selection", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    let resolveCreate!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    const store = await renderStore();

    const first = store.current.createThread();
    await waitFor(() => expect(store.current.creatingThread).toBe(true));
    await expect(store.current.createThread()).rejects.toThrow(/finish creating/iu);
    expect(api.createThread).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCreate(thread("created", "alpha"));
      await first;
    });
  });

  it("rolls a failed create back to the prior selection and reports the action error", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const prior = thread("prior", "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })],
      [prior],
      prior.id,
    ));
    vi.mocked(api.thread).mockResolvedValue(detail(prior, "prior transcript"));
    let rejectCreate!: (reason: Error) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((_resolve, reject) => {
      rejectCreate = reject;
    }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(prior.id));

    const creating = store.current.createThread();
    await waitFor(() => expect(store.current.creatingThread).toBe(true));
    await act(async () => {
      rejectCreate(new Error("create unavailable"));
      await expect(creating).rejects.toThrow("create unavailable");
    });

    expect(store.current.creatingThread).toBe(false);
    expect(store.current.selectedThreadId).toBe(prior.id);
    expect(store.current.detail?.thread.id).toBe(prior.id);
    expect(store.current.actionError).toBe("create unavailable");
  });

  it("times out a pending create and restores the prior selection", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const prior = thread("prior", "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
      [agent("alpha", { label: "Alpha" })],
      [prior],
      prior.id,
    ));
    vi.mocked(api.thread).mockResolvedValue(detail(prior, "prior transcript"));
    vi.mocked(api.createThread).mockImplementation(() => new Promise<never>(() => undefined));
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(prior.id));

    vi.useFakeTimers();
    try {
      const creating = store.current.createThread();
      const timedOut = expect(creating).rejects.toThrow(/timed out/iu);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(store.current.creatingThread).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(THREAD_WRITE_TIMEOUT_MS);
        await timedOut;
      });
    } finally {
      vi.useRealTimers();
    }
    expect(store.current.creatingThread).toBe(false);
    expect(store.current.selectedThreadId).toBe(prior.id);
    expect(store.current.actionError).toMatch(/timed out/iu);
  });

  it("shows pending creation before an implicit legacy send and sends only after creation", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const created = thread("implicit-legacy", "alpha");
    let resolveCreate!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    vi.mocked(api.startTurn).mockResolvedValue({
      thread: created,
      turn: { id: "turn-1", status: "running" },
    });
    const store = await renderStore();

    const sending = store.current.sendTurn({ text: "hello" });
    await waitFor(() => expect(store.current.creatingThread).toBe(true));
    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.startTurn).not.toHaveBeenCalled();
    await act(async () => {
      resolveCreate(created);
      await sending;
    });

    expect(api.startTurn).toHaveBeenCalledWith(created.id, { text: "hello" });
    expect(store.current.creatingThread).toBe(false);
  });

  it("does not legacy-send when its implicit create fails", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.createThread).mockRejectedValue(new Error("implicit create failed"));
    const store = await renderStore();

    await act(async () => {
      await expect(store.current.sendTurn({ text: "hello" })).rejects.toThrow("implicit create failed");
    });

    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.startTurn).not.toHaveBeenCalled();
    expect(store.current.actionError).toBe("implicit create failed");
    expect(store.current.creatingThread).toBe(false);
  });

  it("never falls back to a receipt on mode conflict and requires resolution before an ambiguous mode change", async () => {
    const selected = thread("browser-recovery", "alpha");
    const instance = crypto.randomUUID();
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([agent("alpha", { browserIntentInstance: instance, agentEntry: { version: 1 }, chromeEntry: { version: 1 } })], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1, agentEntryVersion: 1, chromeEntryVersion: 1 } });
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(selected.id));
    vi.mocked(api.submit).mockRejectedValueOnce(new ApiError("Conflicting mode", 409, "submission_conflict"));
    await expect(store.current.sendSubmission({ text: "Scroll down" })).rejects.toThrow("Conflicting mode");
    expect(api.submission).not.toHaveBeenCalled();
    vi.mocked(api.submit).mockRejectedValueOnce(new Error("Lost response"));
    vi.mocked(api.submission).mockRejectedValue(new Error("Unknown receipt"));
    await expect(store.current.sendSubmission({ text: "Scroll down" })).rejects.toThrow("Lost response");
    const [first, second] = vi.mocked(api.submit).mock.calls;
    expect(first![1]).not.toBe(second![1]);
    expect(second![3]).toEqual({ mode: "off", instance, agentEntry: { browser: "auto-with-chrome" } });
    vi.mocked(api.browserOff).mockResolvedValueOnce({ stopped: false, thread: selected });
    act(() => store.current.browserChoice.choose("off"));
    await expect(store.current.sendSubmission({ text: "Scroll down" })).rejects.toThrow("Review the previous send");
    act(() => store.current.browserChoice.allowAgent());
    await expect(store.current.sendSubmission({ text: "Scroll down" })).rejects.toThrow("Review the previous send");
    vi.mocked(api.submission).mockResolvedValue({ threadId: selected.id, submissionId: second![1], outcome: "turn", turnId: "recovered" });
    act(() => store.current.submissionReview.current!.check());
    await waitFor(() => expect(store.current.submissionReview.current?.status).toBe("accepted"));
    await expect(store.current.sendSubmission({ text: "Scroll down" })).rejects.toThrow("Review the previous send");
    expect(api.browserOff).toHaveBeenCalledExactlyOnceWith(selected.id);
    expect(api.stopAgentAccess).not.toHaveBeenCalled();
    act(() => store.current.submissionReview.current!.acknowledge());
    expect(store.current.submissionReview.current).toBeUndefined();
    expect(api.submit).toHaveBeenCalledTimes(2);
    expect(sessionStorage.getItem("mono-agent.web.pending-submissions") ?? "").not.toContain("shared");
  });

  it.each(["idle", "running"] as const)("sends one turn-free Browser Off despite a stale %s projection after acceptance", async status => {
    const selected = thread("receipt-gap", "alpha", { runState: { status, id: "previous" } });
    const offering = agent("alpha", { browserIntentInstance: crypto.randomUUID(), agentEntry: { version: 1 }, chromeEntry: { version: 1 } });
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([offering], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1, agentEntryVersion: 1, chromeEntryVersion: 1 } });
    vi.mocked(api.thread).mockResolvedValue(detail(selected)); // still showing the previous projection
    vi.mocked(api.submit).mockImplementationOnce(async (threadId, submissionId) => ({ threadId, submissionId, outcome: "turn", turnId: "accepted" }));
    vi.mocked(api.browserOff).mockResolvedValueOnce({ stopped: true, thread: selected });
    const store = await renderStore();
    await waitFor(() => expect(store.current.agentEntrySupported).toBe(true));
    await act(async () => { await store.current.sendSubmission({ text: "Review this example" }); });
    expect(store.current.selectedThread?.runState).toMatchObject({ status, id: "previous" });
    expect(api.browserOff).not.toHaveBeenCalled();
    act(() => store.current.browserChoice.choose("off"));
    expect(api.browserOff).toHaveBeenCalledExactlyOnceWith(selected.id);
    expect(api.stopAgentAccess).not.toHaveBeenCalled();
  });

  it("refuses an in-flight Auto send if Auto is reconfirmed before Off", async () => {
    const selected = thread("browser-revoked", "alpha");
    const offering = agent("alpha", { browserIntentInstance: crypto.randomUUID(), agentEntry: { version: 1 }, chromeEntry: { version: 1 } });
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([offering], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1, agentEntryVersion: 1, chromeEntryVersion: 1 } });
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    vi.mocked(api.browserOff).mockResolvedValueOnce({ stopped: false, thread: selected });
    const store = await renderStore();
    await waitFor(() => expect(store.current.agentEntrySupported).toBe(true));
    // sendSubmission captures the browser choice before awaiting pending thread writes.
    const pending = store.current.sendSubmission({ text: "Review this example" });
    act(() => store.current.browserChoice.allowAgent());
    act(() => store.current.browserChoice.choose("off"));
    await expect(pending).rejects.toThrow("Browser access changed");
    expect(api.submit).not.toHaveBeenCalled();
    expect(api.browserOff).toHaveBeenCalledExactlyOnceWith(selected.id);
  });

  it.each(["current", "legacy"])("does not replay thread Off for a delayed receipt after re-enabling (%s console)", async version => {
    const selected = thread("browser-off", "alpha");
    const instance = crypto.randomUUID();
    const offering = agent("alpha", { browserIntentInstance: instance, agentEntry: { version: 1 }, chromeEntry: { version: 1 } });
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([offering], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1, agentEntryVersion: 1, ...(version === "current" ? { chromeEntryVersion: 1 as const } : {}) } });
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    const store = await renderStore();
    await waitFor(() => expect(store.current.agentEntrySupported).toBe(true));
    let accept!: () => void;
    vi.mocked(api.submit).mockImplementationOnce((threadId, submissionId) => new Promise(resolve => {
      accept = () => resolve({ threadId, submissionId, outcome: "turn", turnId: "accepted" });
    }));
    if (version === "current") vi.mocked(api.browserOff).mockResolvedValueOnce({ stopped: false, thread: selected });
    else vi.mocked(api.stopAgentAccess).mockResolvedValueOnce({ stopped: true, thread: selected });
    const pending = store.current.sendSubmission({ text: "Review this example" });
    await waitFor(() => expect(api.submit).toHaveBeenCalledOnce());
    // Repeating Auto while a send is pending must not detach its receipt from Off.
    act(() => store.current.browserChoice.allowAgent());
    act(() => store.current.browserChoice.choose("off"));
    expect(api.browserOff).toHaveBeenCalledTimes(version === "current" ? 1 : 0);
    expect(api.stopAgentAccess).not.toHaveBeenCalled();
    act(() => store.current.browserChoice.allowAgent());
    await act(async () => { accept(); await pending; });
    if (version === "current") {
      expect(api.browserOff).toHaveBeenCalledExactlyOnceWith(selected.id);
      expect(api.stopAgentAccess).not.toHaveBeenCalled();
    } else {
      expect(api.browserOff).not.toHaveBeenCalled();
      expect(api.stopAgentAccess).toHaveBeenCalledExactlyOnceWith(selected.id, "accepted", "browser");
    }
    const legacy = store.current.captureAttachmentSubmission({ ...store.current.captureAttachmentSubmission().snapshot(), browserMode: "shared" });
    await expect(legacy.submit("Original", [])).rejects.toThrow(/retired browser selection/u);
    expect(api.submit).toHaveBeenCalledOnce();
  });

  it("sends Use Computer independently of the browser mode, keeps an explicit off distinct from the default and recordings on their own choice", async () => {
    const selected = thread("computer-choice", "alpha");
    const instance = crypto.randomUUID();
    const offering = agent("alpha", { browserIntentInstance: instance, computerUse: { configured: true } });
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([offering], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1 } });
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    vi.mocked(api.submit).mockImplementation(async (threadId, submissionId) => ({ submissionId, threadId, outcome: "turn" }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(selected.id));
    expect(store.current.computerChoice.state).toBe("default");
    act(() => store.current.computerChoice.choose(true));
    await store.current.sendSubmission({ text: "Check the notes window" });
    expect(vi.mocked(api.submit).mock.calls.at(-1)![3]).toEqual({ mode: "off", computer: true, instance });
    act(() => store.current.computerChoice.choose(false));
    expect(store.current.computerChoice.state).toBe("off");
    await store.current.sendSubmission({ text: "Plain follow-up" });
    expect(vi.mocked(api.submit).mock.calls.at(-1)).toHaveLength(3);
    // A recording keeps its own choice; an older recording never gains it.
    act(() => store.current.computerChoice.choose(true));
    expect(store.current.captureAttachmentSubmission().snapshot()).toMatchObject({ computerUse: true, browserMode: "off" });
    expect(store.current.captureAttachmentSubmission({ sourceId: "alpha", threadId: selected.id, submissionId: crypto.randomUUID(), settings: {} }).snapshot()).not.toHaveProperty("computerUse");
  });

  it("lets the agent start only neutral capabilities, sends explicit Off as off, never for recordings, and drops it when the agent changed", async () => {
    const selected = thread("agent-entry", "alpha");
    const instance = crypto.randomUUID();
    const offering = agent("alpha", { browserIntentInstance: instance, computerUse: { configured: true }, agentEntry: { version: 1 } } as never);
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([offering], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1, agentEntryVersion: 1 } } as never);
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    vi.mocked(api.submit).mockImplementation(async (threadId, submissionId) => ({ submissionId, threadId, outcome: "turn" }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(selected.id));
    await waitFor(() => expect(store.current.agentEntrySupported).toBe(true));
    await store.current.sendSubmission({ text: "Tidy the example notes" });
    expect(vi.mocked(api.submit).mock.calls.at(-1)![3]).toEqual({ mode: "off", instance, agentEntry: { browser: "auto", computer: "auto" } });
    // Explicit Off per capability; a pin replaces the agent's own start for that capability.
    act(() => { store.current.computerChoice.choose(false); store.current.browserChoice.choose("off"); });
    await store.current.sendSubmission({ text: "Only text please" });
    expect(vi.mocked(api.submit).mock.calls.at(-1)![3]).toEqual({ mode: "off", instance, agentEntry: { browser: "off", computer: "off" } });
    act(() => { store.current.computerChoice.choose(true); store.current.browserChoice.allowAgent(); });
    await store.current.sendSubmission({ text: "Use the desktop" });
    expect(vi.mocked(api.submit).mock.calls.at(-1)![3]).toEqual({ mode: "off", computer: true, instance, agentEntry: { browser: "auto" } });
    // Recordings never carry it, in the first attempt or a restored one.
    act(() => { store.current.computerChoice.reset(); });
    expect(store.current.captureAttachmentSubmission().snapshot()).not.toHaveProperty("agentEntry");
    // A changed agent instance drops it instead of refusing the send.
    await store.current.sendSubmission({ text: "Plain" }, undefined, undefined, undefined, undefined,
      { mode: "off", instance: crypto.randomUUID(), agentEntry: { computer: "auto" } });
    expect(vi.mocked(api.submit).mock.calls.at(-1)).toHaveLength(3);
  });

  it("shows agent-started access from live events, honours Stop and never lets a stale read, late answer or reconnect bring it back", async () => {
    forgetAgentAccess();
    const instance = crypto.randomUUID();
    const offering = agent("alpha", { browserIntentInstance: instance, computerUse: { configured: true }, agentEntry: { version: 1 } } as never);
    const base = thread("agent-access", "alpha");
    const at = (turnId: string, revision: number, agentAccess?: object) => ({ ...base, revision, runState: { status: "running" as const, id: turnId },
      ...(agentAccess === undefined ? {} : { agentAccess }) }) as ThreadSummary;
    const computer = { state: "active", origin: "agent" } as const;
    const started = at("turn-two", 2);
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([offering], [started], started.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1, agentEntryVersion: 1 } } as never);
    vi.mocked(api.thread).mockResolvedValue(detail(started));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(started.id));
    let sequence = 0;
    const emitThread = (next: ThreadSummary) => {
      sequence += 1;
      act(() => FakeEventSource.latest?.emit("thread.changed", { id: `access-${String(sequence)}`, version: 1, type: "thread.changed", threadId: next.id,
        at: "2026-08-14T09:00:00.000Z", payload: { thread: next } }));
    };
    const shown = () => store.current.agentAccess(store.current.selectedThread);
    const listed = () => threadPresentation(store.current.threads.find((item) => item.id === base.id)!).text;
    expect(shown()).toBeUndefined();

    // SSE: starting, then active; the open chat and the list agree.
    emitThread(at("turn-two", 2, { turnId: "turn-two", revision: 3, computer: { state: "starting", origin: "agent" } }));
    await waitFor(() => expect(shown()?.computer?.state).toBe("starting"));
    emitThread(at("turn-two", 2, { turnId: "turn-two", revision: 4, computer }));
    await waitFor(() => expect(shown()?.computer).toEqual(computer));
    expect(listed()).toBe("Working… · Agent using this computer");
    // An out-of-order older event changes nothing.
    emitThread(at("turn-two", 2, { turnId: "turn-two", revision: 3, computer: { state: "starting", origin: "agent" } }));
    await waitFor(() => expect(shown()?.computer).toEqual(computer));

    // Stop: only the server's answer clears it.
    vi.mocked(api.stopAgentAccess).mockResolvedValueOnce({ stopped: true, thread: at("turn-two", 2, { turnId: "turn-two", revision: 5 }) });
    await act(async () => { expect(await store.current.stopAgentAccess(base.id, "turn-two", "computer")).toBe(true); });
    expect(vi.mocked(api.stopAgentAccess).mock.calls.at(-1)).toEqual([base.id, "turn-two", "computer"]);
    expect(shown()).toBeUndefined();
    expect(listed()).toBe("Working…");

    // A reconnect re-reads the conversation; a stale snapshot (older projection) cannot bring it back.
    vi.mocked(api.thread).mockResolvedValue(detail(at("turn-two", 2, { turnId: "turn-two", revision: 4, computer })));
    vi.mocked(api.threadIfChanged).mockResolvedValue(detail(at("turn-two", 2, { turnId: "turn-two", revision: 4, computer })) as never);
    act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
    await waitFor(() => expect(store.current.connection).toBe("reconnecting"));
    act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
    act(() => FakeEventSource.latest?.emit("ready", { id: "access-ready", version: 1, type: "ready", at: "2026-08-14T09:00:00.000Z", payload: { version: 1 } }));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    // The stale read did land in the store; the newest projection still wins.
    await waitFor(() => expect((store.current.selectedThread as ThreadSummary & { agentAccess?: { revision: number } }).agentAccess?.revision).toBe(4));
    expect(shown()).toBeUndefined();
    expect(listed()).toBe("Working…");

    // The next response starts the browser; a late Stop answer about the previous one cannot touch it.
    emitThread(at("turn-three", 3, { turnId: "turn-three", revision: 6, browser: { state: "active", origin: "agent" } }));
    await waitFor(() => expect(shown()?.browser?.state).toBe("active"));
    let answer!: (value: { stopped: boolean; thread: ThreadSummary }) => void;
    vi.mocked(api.stopAgentAccess).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    let late!: Promise<boolean>;
    act(() => { late = store.current.stopAgentAccess(base.id, "turn-two", "browser"); });
    await act(async () => { answer({ stopped: false, thread: at("turn-two", 2, { turnId: "turn-two", revision: 5 }) }); await late; });
    expect(shown()?.browser?.state).toBe("active");
    expect(listed()).toBe("Working… · Agent using an isolated browser");

    // A restarted console counts revisions from 1 again; its new turn still shows.
    emitThread(at("turn-four", 4, { turnId: "turn-four", revision: 1, computer }));
    await waitFor(() => expect(shown()?.computer).toEqual(computer));
    expect(shown()?.browser).toBeUndefined();
    // A finished response shows nothing.
    emitThread({ ...base, revision: 5, runState: { status: "complete" } } as ThreadSummary);
    await waitFor(() => expect(shown()).toBeUndefined());
    // A Stop answered after the conversation was removed never brings it back.
    let removedAnswer!: (value: { stopped: boolean; thread: ThreadSummary }) => void;
    vi.mocked(api.stopAgentAccess).mockImplementationOnce(() => new Promise((resolve) => { removedAnswer = resolve; }));
    let afterRemoval!: Promise<boolean>;
    act(() => { afterRemoval = store.current.stopAgentAccess(base.id, "turn-four", "computer"); });
    act(() => FakeEventSource.latest?.emit("thread.changed", { id: "access-removed", version: 1, type: "thread.changed", threadId: base.id,
      at: "2026-08-14T09:00:00.000Z", payload: { threadId: base.id, removed: true } }));
    await waitFor(() => expect(store.current.threads.some((item) => item.id === base.id)).toBe(false));
    await act(async () => { removedAnswer({ stopped: true, thread: at("turn-four", 6, { turnId: "turn-four", revision: 2 }) }); await afterRemoval; });
    expect(store.current.threads.some((item) => item.id === base.id)).toBe(false);
    forgetAgentAccess();
  });

  it("names both selections when a combined browser and Use Computer send can no longer apply", async () => {
    const selected = thread("computer-combined", "alpha");
    const instance = crypto.randomUUID();
    vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([agent("alpha", { browserIntentInstance: instance, computerUse: { configured: false } })], [selected], selected.id),
      browserExtension: { ids: [], composerSubmissionVersion: 1 } });
    vi.mocked(api.thread).mockResolvedValue(detail(selected));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(selected.id));
    await expect(store.current.sendSubmission({ text: "Compare the page with my notes" }, undefined, undefined, undefined, undefined,
      { mode: "shared", computer: true, instance })).rejects.toThrow("Browser or Use Computer access changed");
    await expect(store.current.sendSubmission({ text: "Check my notes" }, undefined, undefined, undefined, undefined,
      { mode: "off", computer: true, instance })).rejects.toThrow("Use Computer is no longer available");
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("shows pending creation before an implicit guarded submission", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const created = thread("implicit-guarded", "alpha");
    let resolveCreate!: (value: ThreadSummary) => void;
    vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
      resolveCreate = resolve;
    }));
    vi.mocked(api.submit).mockImplementation(async (threadId, submissionId) => ({
      submissionId,
      threadId,
      outcome: "turn",
    }));
    const store = await renderStore();

    const sending = store.current.sendSubmission({ text: "hello" });
    await waitFor(() => expect(store.current.creatingThread).toBe(true));
    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.submit).not.toHaveBeenCalled();
    await act(async () => {
      resolveCreate(created);
      await sending;
    });

    expect(api.submit).toHaveBeenCalledWith(created.id, expect.any(String), { text: "hello" });
    expect(store.current.creatingThread).toBe(false);
  });

  it("does not submit when its implicit guarded create fails", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.createThread).mockRejectedValue(new Error("guarded create failed"));
    const store = await renderStore();

    await act(async () => {
      await expect(store.current.sendSubmission({ text: "hello" }))
        .rejects.toThrow("guarded create failed");
    });

    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.submit).not.toHaveBeenCalled();
    expect(store.current.actionError).toBe("guarded create failed");
    expect(store.current.creatingThread).toBe(false);
  });

  it("self-heals a stale ineligible context draft before creating a conversation", async () => {
    const ref = "synthetic:standard";
    const selected = agent("alpha", { defaultModel: ref, models: [ref], modelOptions: { [ref]: {} } });
    const key = preferenceKeyForThread("alpha", null);
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify({ [key]: { model: ref, effort: "", context1M: true } }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], []));
    vi.mocked(api.createThread).mockResolvedValue(thread("healed", "alpha", { runModel: ref }));
    const store = await renderStore();
    expect(store.current.context1M).toBeUndefined();
    await waitFor(() => expect(JSON.parse(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY) ?? "{}")[key]?.context1M).toBeUndefined());
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenLastCalledWith("alpha", { model: ref, effort: null }, expect.any(AbortSignal), undefined);
  });

  it.each([true, false])("uses a selected draft model's own configured policy (%s), not another model's defaults", async (enabled) => {
    const primary = "synthetic:primary", other = "synthetic:other";
    const selected = agent("alpha", { defaultModel: primary, models: [primary, other], modelOptions: {
      [primary]: { supportsContext1M: true, context1M: !enabled }, [other]: { supportsContext1M: true, context1M: enabled },
    }, runSettings: { config: { model: primary, context1M: !enabled }, override: null,
      effective: { model: primary, modelSource: "config", effortSource: "config", context1M: !enabled } } });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify({ [preferenceKeyForThread("alpha", null)]: { model: other, effort: "" } }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], []));
    const store = await renderStore();
    expect(store.current.context1M).toBe(enabled);
  });

  it("creates a pinned model with its own policy rather than copying an unrelated explicit web flag", async () => {
    const primary = "synthetic:primary", other = "synthetic:other";
    const selected = agent("alpha", { defaultModel: primary, models: [primary, other], modelOptions: {
      [primary]: { supportsContext1M: true, context1M: false }, [other]: { supportsContext1M: true, context1M: true },
    }, runSettings: { config: { model: primary, context1M: false }, override: { context1M: false },
      effective: { model: primary, modelSource: "config", effortSource: "config", context1M: false } } });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify({ [preferenceKeyForThread("alpha", null)]: { model: other, effort: "" } }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], []));
    vi.mocked(api.createThread).mockResolvedValue(thread("context-created", "alpha", { runModel: other, runContext1M: null }));
    const store = await renderStore(); expect(store.current.context1M).toBe(true);
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenLastCalledWith("alpha", { model: other, effort: null, context1M: null }, expect.any(AbortSignal), undefined);
    expect(store.current.context1M).toBe(true);
  });

  it("inherits a bound model's own policy when its durable context column is null", async () => {
    const primary = "synthetic:primary", other = "synthetic:other";
    const selected = agent("alpha", { defaultModel: primary, models: [primary, other], modelOptions: {
      [primary]: { supportsContext1M: true, context1M: false }, [other]: { supportsContext1M: true, context1M: true },
    }, runSettings: { config: { model: primary, context1M: false }, override: null,
      effective: { model: primary, modelSource: "config", effortSource: "config", context1M: false } } });
    const bound = thread("context-bound", "alpha", { runModel: other, runContext1M: null });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: bound.id }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], [bound]));
    vi.mocked(api.thread).mockResolvedValue({ thread: bound, messages: [] });
    const store = await renderStore(); expect(store.current.context1M).toBe(true);
  });

  it("uses configured model policy for model-only defaults, but honors an explicit inherited web flag", async () => {
    const primary = "synthetic:primary", other = "synthetic:other";
    const selected = agent("alpha", { defaultModel: primary, models: [primary, other], modelOptions: {
      [primary]: { supportsContext1M: true, context1M: false }, [other]: { supportsContext1M: true, context1M: true },
    }, runSettings: { config: { model: primary, context1M: false }, override: { model: other },
      effective: { model: other, modelSource: "override", effortSource: "config", context1M: false } } });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], []));
    let store = await renderStore(); expect(store.current.context1M).toBe(true);
    cleanupDom();
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([{ ...selected, runSettings: { ...selected.runSettings,
      override: { model: other, context1M: false }, effective: { ...selected.runSettings.effective, context1M: false } } }], []));
    store = await renderStore(); expect(store.current.context1M).toBe(false);
  });

  it.each([true, false])("sanitizes adoption and drops its context preference key (eligible %s)", async (eligible) => {
    const ref = "synthetic:selected";
    const selected = agent("alpha", { defaultModel: ref, models: [ref], modelOptions: { [ref]: eligible ? { supportsContext1M: true, context1M: false } : {} } });
    const original = thread("context-adoption", "alpha", { runModel: null, runEffort: null, runContext1M: null });
    const adopted = { ...original, runModel: ref, ...(eligible ? { runContext1M: true } : {}) };
    const key = preferenceKeyForThread("alpha", original.id);
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: original.id }));
    localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify({ [key]: { model: ref, effort: "", context1M: true } }));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], [original]));
    vi.mocked(api.thread).mockResolvedValue({ thread: original, messages: [] });
    vi.mocked(api.patchThread).mockResolvedValue(adopted);
    let store = await renderStore();
    await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(original.id, { model: ref, effort: null, ...(eligible ? { context1M: true } : {}), ifRunConfigUnset: true }, expect.any(AbortSignal)));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY) ?? "{}")[key]).toBeUndefined());
    expect(store.current.actionError).toBeNull();
    cleanupDom();
    vi.mocked(api.patchThread).mockClear();
    // A reset in another tab must not resurrect the adopted browser-local flag.
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], [original]));
    vi.mocked(api.thread).mockResolvedValue({ thread: original, messages: [] });
    store = await renderStore();
    expect(store.current.context1M).toBe(eligible ? false : undefined);
    expect(api.patchThread).not.toHaveBeenCalled();
  });

  it("persists an explicit false 1M draft, reloads it and clears it only on an ineligible model switch", async () => {
    const ref = "openai-codex:gpt-6.1-sol";
    const alternate = "openai:gpt-6-sol";
    const ineligible = "openai-codex:gpt-5.3-codex-spark";
    const selected = agent("alpha", { defaultModel: ref, models: [ref, alternate, ineligible], modelOptions: {
      [ref]: { supportsContext1M: true, context1M: true }, [alternate]: { supportsContext1M: true, context1M: false }, [ineligible]: {},
    }, runSettings: { config: { model: ref, context1M: true }, override: null,
      effective: { model: ref, modelSource: "config", effortSource: "config", context1M: true, context1MSource: "config" } } });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([selected], []));
    let store = await renderStore();
    act(() => { store.current.setContext1M(false); });
    expect(store.current.context1M).toBe(false);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY)!)[preferenceKeyForThread("alpha", null)].context1M).toBe(false));
    cleanupDom(); store = await renderStore();
    expect(store.current.context1M).toBe(false);
    act(() => { store.current.setModel(alternate); });
    expect(store.current.context1M).toBe(false);
    act(() => { store.current.setModel(ineligible); });
    expect(store.current.context1M).toBeUndefined();
    act(() => { store.current.setModel(ref); });
    expect(store.current.context1M).toBe(true);
    act(() => { store.current.setContext1M(false); });
    vi.mocked(api.createThread).mockResolvedValue(thread("created-1m", "alpha", { runModel: ref, runContext1M: false }));
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenLastCalledWith("alpha", { model: ref, context1M: false, effort: null }, expect.any(AbortSignal), undefined);
  });

  describe("starred run presets", () => {
    const ref = "openai-codex:gpt-6.1-sol";
    const steady = "atlas:steady";
    // Fictional agent whose configured default runs on 1M.
    const presetAgent = (overrides: Partial<AgentSummary> = {}) => agent("alpha", {
      defaultModel: ref, models: [ref, steady], modelOptions: {
        [ref]: { supportsContext1M: true, context1M: true, reasoning: true, effortLevels: ["low", "high"] },
        [steady]: { reasoning: true, effortLevels: ["low"] },
      },
      runSettings: { config: { model: ref, context1M: true }, override: null,
        effective: { model: ref, modelSource: "config", effortSource: "config", context1M: true, context1MSource: "config" } },
      runPresets: [],
      ...overrides,
    });

    it("applies one to a conversation as one queued PATCH, with Undo and failure rollback", async () => {
      const existing = thread("preset-thread", "alpha", { runModel: null, runEffort: null, runContext1M: null });
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: existing.id }));
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent()], [existing]));
      vi.mocked(api.thread).mockResolvedValue({ thread: existing, messages: [] });
      let release!: (value: ThreadSummary) => void;
      vi.mocked(api.patchThread).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThread?.id).toBe(existing.id));
      // Inherited 1M from the agent's configuration.
      expect(store.current.context1M).toBe(true);
      const revision = store.current.runOverrideRevision;
      const previous = store.current.runOverride;

      let applied = false;
      act(() => { applied = store.current.applyRunPreset({ model: ref, effort: "high", context1M: false }); });
      expect(applied).toBe(true);
      expect(store.current.runOverrideRevision).toBe(revision + 1);
      // All three fields change together, optimistically, and explicit
      // Standard overrides the inherited 1M.
      expect([store.current.model, store.current.effort, store.current.context1M]).toEqual([ref, "high", false]);
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(1));
      expect(api.patchThread).toHaveBeenCalledWith(existing.id, { model: ref, effort: "high", context1M: false }, expect.any(AbortSignal));
      await act(async () => { release({ ...existing, runModel: ref, runEffort: "high", runContext1M: false, revision: existing.revision + 1 }); });
      expect(store.current.runOverride).toEqual({ model: ref, effort: "high", context1M: false });

      // Undo restores the previous authored state as one write.
      vi.mocked(api.patchThread).mockResolvedValueOnce({ ...existing, revision: existing.revision + 2 });
      act(() => store.current.restoreRunOverride(previous));
      await waitFor(() => expect(api.patchThread).toHaveBeenLastCalledWith(existing.id, { model: null, effort: null, context1M: null }, expect.any(AbortSignal)));
      await waitFor(() => expect(store.current.context1M).toBe(true));
      expect(api.patchThread).toHaveBeenCalledTimes(2);

      // A rejected apply drops its intent and keeps the server's state.
      vi.mocked(api.patchThread).mockRejectedValueOnce(new ApiError("This agent did not advertise the selected effort for this model.", 400, "invalid_effort"));
      act(() => { store.current.applyRunPreset({ model: steady, effort: "low", context1M: null }); });
      await waitFor(() => expect(store.current.actionError).toMatch(/selected effort/u));
      expect([store.current.model, store.current.effort, store.current.context1M]).toEqual(["", "", true]);
      expect(api.patchThread).toHaveBeenCalledTimes(3);
      expect(api.setAgentRunDefaults).not.toHaveBeenCalled();
    });

    it("sets a draft's fields together and refuses a tuple creation would normalize", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent()], []));
      const store = await renderStore();
      const revision = store.current.runOverrideRevision;
      act(() => { expect(store.current.applyRunPreset({ model: steady, effort: "low", context1M: null })).toBe(true); });
      expect([store.current.model, store.current.effort, store.current.context1M]).toEqual([steady, "low", undefined]);
      expect(store.current.runOverrideRevision).toBe(revision + 1);

      let refused = true;
      act(() => { refused = !store.current.applyRunPreset({ model: steady, effort: "high", context1M: null }); });
      expect(refused).toBe(true);
      expect(store.current.effort).toBe("low");
      expect(store.current.runOverrideRevision).toBe(revision + 1);
      expect(store.current.actionError).toMatch(/can't run/u);

      act(() => { store.current.applyRunPreset({ model: ref, effort: null, context1M: false }); });
      expect([store.current.model, store.current.effort, store.current.context1M]).toEqual([ref, "", false]);
      vi.mocked(api.createThread).mockResolvedValue(thread("created-preset", "alpha", { runModel: ref, runContext1M: false }));
      await act(async () => { await store.current.createThread(); });
      expect(api.createThread).toHaveBeenLastCalledWith("alpha", { model: ref, effort: null, context1M: false }, expect.any(AbortSignal), undefined);
      expect(api.patchThread).not.toHaveBeenCalled();
    });

    it("creates a draft from a star with an explicit null effort instead of the inherited web default", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      const star = { model: steady, effort: null, context1M: false };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent({
        runPresets: [star],
        runSettings: { config: { model: ref, context1M: true }, override: { effort: "low" },
          effective: { model: ref, modelSource: "config", effort: "low", effortSource: "override", context1M: true, context1MSource: "config" } },
      })], []));
      const store = await renderStore();
      act(() => store.current.setModel(steady));
      // Only the model is authored; the effort still inherits the web default.
      expect(store.current.runOverride).toMatchObject({ model: steady });
      expect(store.current.runOverride).not.toHaveProperty("effort");
      const project = () => projectRunPresets({ agent: store.current.selectedAgent, catalog: store.current.catalogByProvider,
        authored: store.current.runOverride, draft: store.current.selectedThread === null, now: Date.now(), ttlMs: 60_000 })![0]!;
      expect(project().authored).toBe(false);
      act(() => { expect(store.current.applyRunPreset(project().application!)).toBe(true); });
      expect(project().authored).toBe(true);
      vi.mocked(api.createThread).mockResolvedValue(thread("created-null-effort", "alpha", { runModel: steady }));
      await act(async () => { await store.current.createThread(); });
      expect(api.createThread).toHaveBeenLastCalledWith("alpha", { model: steady, effort: null }, expect.any(AbortSignal), undefined);
    });

    it("never lets a run-defaults answer roll back a newer star list", async () => {
      const swift = { model: ref, effort: "high", context1M: true };
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent({ runPresets: [swift] })], []));
      const store = await renderStore();
      const savedDefaults = presetAgent({ runPresets: [], runSettings: { config: { model: ref, context1M: true }, override: { model: steady },
        effective: { model: steady, modelSource: "override", effortSource: "config" } } });
      // Answer with no newer list in between: only runSettings is merged.
      vi.mocked(api.setAgentRunDefaults).mockResolvedValueOnce(savedDefaults);
      await act(async () => { await store.current.setAgentRunDefaults("alpha", steady, null); });
      expect(store.current.selectedAgent?.runSettings.override).toEqual({ model: steady });
      expect(store.current.selectedAgent?.runPresets).toEqual([swift]);

      // A delayed answer after another device's star reached this tab.
      let answer!: (value: AgentSummary) => void;
      vi.mocked(api.clearAgentRunDefaults).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      let pending!: Promise<void>;
      act(() => { pending = store.current.clearAgentRunDefaults("alpha"); });
      const other = { model: steady, effort: null, context1M: false };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent({ runPresets: [swift, other] })], []));
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id: "event-other-star", version: 1, type: "agents.changed", at: "2026-08-14T08:00:00.000Z",
      }));
      await waitFor(() => expect(store.current.selectedAgent?.runPresets).toEqual([swift, other]));
      await act(async () => { answer(presetAgent({ runPresets: [] })); await pending; });
      expect(store.current.selectedAgent?.runPresets).toEqual([swift, other]);
    });

    it("keeps the newer agent list when the initial bootstrap answers after an event-driven one", async () => {
      const swift = { model: ref, effort: "high", context1M: true };
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      let releaseInitial!: (value: ReturnType<typeof bootstrap>) => void;
      vi.mocked(api.bootstrap)
        .mockImplementationOnce(() => new Promise((resolve) => { releaseInitial = resolve; }))
        .mockResolvedValue(bootstrap([presetAgent({ runPresets: [swift] })], []));
      let current: Store | undefined;
      render(<ConsoleStoreProvider><StoreProbe onChange={(store) => { current = store; }} /></ConsoleStoreProvider>);
      await waitFor(() => expect(FakeEventSource.latest).toBeDefined());
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id: "event-before-initial", version: 1, type: "agents.changed", at: "2026-08-14T08:00:00.000Z",
      }));
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2), { timeout: 3_000 });
      await waitFor(() => expect(current?.selectedAgent?.runPresets).toEqual([swift]));
      await act(async () => { releaseInitial(bootstrap([presetAgent({ runPresets: [] })], [])); });
      await waitFor(() => expect(current?.loading).toBe(false));
      expect(current?.selectedAgent?.runPresets).toEqual([swift]);
    });

    for (const [label, staleAgents] of [["an older list without it", ["alpha"]], ["an empty older list", []]] as const) {
      it(`keeps an agent selected from the newer list when a stale bootstrap carries ${label}`, async () => {
        localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
        let releaseInitial!: (value: ReturnType<typeof bootstrap>) => void;
        const beta = agent("beta", { status: "online" });
        vi.mocked(api.bootstrap)
          .mockImplementationOnce(() => new Promise((resolve) => { releaseInitial = resolve; }))
          .mockResolvedValue(bootstrap([presetAgent(), beta], []));
        let current: Store | undefined;
        render(<ConsoleStoreProvider><StoreProbe onChange={(store) => { current = store; }} /></ConsoleStoreProvider>);
        await waitFor(() => expect(FakeEventSource.latest).toBeDefined());
        // A newly connected agent arrives through an event-driven read.
        act(() => FakeEventSource.latest?.emit("agents.changed", {
          id: "event-membership", version: 1, type: "agents.changed", at: "2026-08-14T08:00:00.000Z",
        }));
        await waitFor(() => expect(current?.agents.map((item) => item.sourceId)).toEqual(["alpha", "beta"]), { timeout: 3_000 });
        act(() => current!.selectAgent("beta"));
        await waitFor(() => expect(current?.selectedAgentId).toBe("beta"));
        // The mount read, issued first, answers last with the old membership.
        await act(async () => {
          releaseInitial(bootstrap(staleAgents.map((id) => id === "alpha" ? presetAgent() : agent(id)), []));
        });
        await waitFor(() => expect(current?.loading).toBe(false));
        expect(current?.agents.map((item) => item.sourceId)).toEqual(["alpha", "beta"]);
        expect(current?.selectedAgentId).toBe("beta");
        expect(localStorage.getItem(SELECTED_AGENT_STORAGE_KEY)).toBe("beta");
      });
    }

    it("stars through the server and reconciles with another device on agents.changed", async () => {
      const swift = { model: ref, effort: "high", context1M: true };
      const plain = { model: steady, effort: null, context1M: false };
      const third = { model: ref, effort: "low", context1M: false };
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent()], []));
      const store = await renderStore();
      expect(store.current.selectedAgent?.runPresets).toEqual([]);

      vi.mocked(api.patchAgentRunPresets).mockResolvedValueOnce(presetAgent({ runPresets: [swift] }));
      vi.mocked(api.bootstrap).mockClear().mockResolvedValue(bootstrap([presetAgent({ runPresets: [swift] })], []));
      await act(async () => { await store.current.setAgentRunPreset("alpha", "star", swift); });
      expect(api.patchAgentRunPresets).toHaveBeenCalledWith("alpha", { action: "star", preset: swift });
      expect(store.current.selectedAgent?.runPresets).toEqual([swift]);
      // The bootstrap stays the authority after a local write.
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalled());

      // Another device stars; the payload-less event re-reads the list.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent({ runPresets: [swift, plain] })], []));
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id: "event-other-device", version: 1, type: "agents.changed", at: "2026-08-14T08:00:00.000Z",
      }));
      await waitFor(() => expect(store.current.selectedAgent?.runPresets).toEqual([swift, plain]));

      // An answer older than a list this tab has already seen is not applied.
      let answer!: (value: AgentSummary) => void;
      vi.mocked(api.patchAgentRunPresets).mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      let pending!: Promise<void>;
      act(() => { pending = store.current.setAgentRunPreset("alpha", "unstar", swift); });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent({ runPresets: [plain, third] })], []));
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id: "event-newer", version: 1, type: "agents.changed", at: "2026-08-14T08:00:01.000Z",
      }));
      await waitFor(() => expect(store.current.selectedAgent?.runPresets).toEqual([plain, third]));
      await act(async () => { answer(presetAgent({ runPresets: [plain] })); await pending; });
      expect(store.current.selectedAgent?.runPresets).toEqual([plain, third]);

      // A server without the route: the failure surfaces and the bootstrap
      // (with no `runPresets` at all) replaces the advertised capability.
      vi.mocked(api.patchAgentRunPresets).mockRejectedValueOnce(new ApiError("Not found.", 404, "not_found"));
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([presetAgent({ runPresets: undefined })], []));
      await act(async () => {
        await expect(store.current.setAgentRunPreset("alpha", "star", swift)).rejects.toThrow("Not found.");
      });
      await waitFor(() => expect(store.current.selectedAgent?.runPresets).toBeUndefined());
    });
  });

  it("sends authored draft run choices atomically with thread creation", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.createThread).mockResolvedValue(thread("created", "alpha", {
      runModel: "provider/model",
      runEffort: "high",
    }));
    const store = await renderStore();

    act(() => {
      store.current.setModel("provider/model");
      store.current.setEffort("high");
    });
    await act(async () => { await store.current.createThread(); });

    expect(api.createThread).toHaveBeenCalledWith(
      "alpha",
      { model: "provider/model", effort: "high" },
      expect.any(AbortSignal),
      undefined,
    );
    expect(store.current.selectedThread).toMatchObject({
      id: "created",
      runModel: "provider/model",
      runEffort: "high",
    });
  });

  it("moves only the selected agent's new-conversation text onto the created thread", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    writeComposerDraft("alpha", null, "follows the created thread");
    writeComposerDraft("beta", null, "other agent draft");
    writeComposerDraft("alpha", "existing", "existing thread draft");
    vi.mocked(api.createThread).mockResolvedValue(thread("created", "alpha"));
    const store = await renderStore();

    await act(async () => { await store.current.createThread(); });

    expect(readComposerDraft("alpha", null)).toBe("");
    expect(readComposerDraft("alpha", "created")).toBe("follows the created thread");
    expect(readComposerDraft("beta", null)).toBe("other agent draft");
    expect(readComposerDraft("alpha", "existing")).toBe("existing thread draft");
  });

  it("shows and snapshots blank-draft web defaults without sending redundant fields", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", {
      models: ["provider/config", "provider/web"],
      defaultModel: "provider/config",
      defaultEffort: "medium",
      modelOptions: {
        "provider/config": { reasoning: true, effortLevels: ["medium", "high"] },
        "provider/web": { reasoning: true, effortLevels: ["medium", "high"] },
      },
      runSettings: {
        config: { model: "provider/config", effort: "medium" },
        override: { model: "provider/web", effort: "high" },
        effective: {
          model: "provider/web",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    })], []));
    vi.mocked(api.createThread).mockResolvedValue(thread("created", "alpha", {
      runModel: "provider/web",
      runEffort: "high",
    }));
    const store = await renderStore();

    expect([store.current.effectiveModel, store.current.effectiveEffort])
      .toEqual(["provider/web", "high"]);
    await act(async () => { await store.current.createThread(); });

    expect(api.createThread).toHaveBeenCalledWith("alpha", {}, expect.any(AbortSignal), undefined);
    expect([store.current.selectedThread?.runModel, store.current.selectedThread?.runEffort])
      .toEqual(["provider/web", "high"]);
  });

  it("preserves field-wise omission for compatible model-only and effort-only drafts", async () => {
    const defaulted = agent("alpha", {
      models: ["provider/config", "provider/web", "provider/other"],
      defaultModel: "provider/config",
      defaultEffort: "medium",
      modelOptions: {
        "provider/config": { reasoning: true, effortLevels: ["low", "medium", "high"] },
        "provider/web": { reasoning: true, effortLevels: ["low", "medium", "high"] },
        "provider/other": { reasoning: true, effortLevels: ["low", "high"] },
      },
      runSettings: {
        config: { model: "provider/config", effort: "medium" },
        override: { model: "provider/web", effort: "high" },
        effective: {
          model: "provider/web",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    });
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([defaulted], []));
    vi.mocked(api.createThread).mockResolvedValueOnce(thread("model", "alpha", {
      runModel: "provider/other",
      runEffort: "high",
    }));
    let store = await renderStore();

    act(() => store.current.setModel("provider/other"));
    expect([store.current.effectiveModel, store.current.effectiveEffort])
      .toEqual(["provider/other", "high"]);
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenLastCalledWith(
      "alpha",
      { model: "provider/other" },
      expect.any(AbortSignal),
      undefined,
    );

    cleanupDom();
    localStorage.clear();
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    window.history.replaceState(null, "", "/");
    vi.mocked(api.createThread).mockResolvedValueOnce(thread("effort", "alpha", {
      runModel: "provider/web",
      runEffort: "low",
    }));
    store = await renderStore();
    act(() => store.current.setEffort("low"));
    expect([store.current.effectiveModel, store.current.effectiveEffort])
      .toEqual(["provider/web", "low"]);
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenLastCalledWith(
      "alpha",
      { effort: "low" },
      expect.any(AbortSignal),
      undefined,
    );
  });

  it("sends explicit null only for an authored reset or incompatible inherited effort", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", {
      models: ["provider/config", "provider/web", "provider/low-only"],
      defaultModel: "provider/config",
      modelOptions: {
        "provider/config": { reasoning: true, effortLevels: ["low", "high"] },
        "provider/web": { reasoning: true, effortLevels: ["low", "high"] },
        "provider/low-only": { reasoning: true, effortLevels: ["low"] },
      },
      runSettings: {
        config: { model: "provider/config" },
        override: { model: "provider/web", effort: "high" },
        effective: {
          model: "provider/web",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    })], []));
    vi.mocked(api.createThread).mockResolvedValue(thread("created", "alpha", {
      runModel: "provider/low-only",
      runEffort: null,
    }));
    const store = await renderStore();

    act(() => store.current.setModel("provider/low-only"));
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenCalledWith(
      "alpha",
      { model: "provider/low-only", effort: null },
      expect.any(AbortSignal),
      undefined,
    );
  });

  it("distinguishes an explicit blank draft field from web-default inheritance", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", {
      models: ["provider/config", "provider/web"],
      defaultModel: "provider/config",
      defaultEffort: "medium",
      modelOptions: {
        "provider/config": { reasoning: true, effortLevels: ["medium", "high"] },
        "provider/web": { reasoning: true, effortLevels: ["medium", "high"] },
      },
      runSettings: {
        config: { model: "provider/config", effort: "medium" },
        override: { model: "provider/web", effort: "high" },
        effective: {
          model: "provider/web",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    })], []));
    vi.mocked(api.createThread).mockResolvedValue(thread("created", "alpha", {
      runModel: null,
      runEffort: "high",
    }));
    const store = await renderStore();

    const inherited = store.current.runOverride;
    expect(inherited).toEqual({});
    act(() => store.current.setModel(""));
    const explicit = store.current.runOverride;
    expect(explicit).toEqual({ model: "" });
    act(() => store.current.restoreRunOverride(inherited));
    expect(store.current.effectiveModel).toBe("provider/web");
    act(() => store.current.restoreRunOverride(explicit));
    expect([store.current.effectiveModel, store.current.effectiveEffort])
      .toEqual(["provider/config", "high"]);
    expect(store.current.hasRunOverride).toBe(true);
    await act(async () => { await store.current.createThread(); });
    expect(api.createThread).toHaveBeenCalledWith(
      "alpha",
      { model: null },
      expect.any(AbortSignal),
      undefined,
    );
  });

  it("keeps an existing thread on its snapshot while web defaults change", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const existing = thread("existing", "alpha", {
      runModel: "provider/existing",
      runEffort: "low",
    });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", {
      models: ["provider/config", "provider/web", "provider/existing"],
      defaultModel: "provider/config",
      defaultEffort: "medium",
      runSettings: {
        config: { model: "provider/config", effort: "medium" },
        override: { model: "provider/web", effort: "high" },
        effective: {
          model: "provider/web",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    })], [existing], existing.id));
    vi.mocked(api.thread).mockResolvedValue({ thread: existing, messages: [] });
    const store = await renderStore();

    expect([store.current.effectiveModel, store.current.effectiveEffort])
      .toEqual(["provider/existing", "low"]);
  });

  it("resolves a thread without an override to the agent config model", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    const existing = thread("existing", "alpha", {
      runModel: null,
      runEffort: null,
    });
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", {
      models: ["provider/config", "provider/web"],
      defaultModel: "provider/config",
      defaultEffort: "medium",
      runSettings: {
        config: { model: "provider/config", effort: "medium" },
        override: { model: "provider/web", effort: "high" },
        effective: {
          model: "provider/web",
          modelSource: "override",
          effort: "high",
          effortSource: "override",
        },
      },
    })], [existing], existing.id));
    vi.mocked(api.thread).mockResolvedValue({ thread: existing, messages: [] });
    const store = await renderStore();

    expect([store.current.effectiveModel, store.current.effectiveEffort])
      .toEqual(["provider/config", "medium"]);
  });

  it("writes settings defaults to the explicit source without retargeting the Dashboard", async () => {
    localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
    vi.mocked(api.setAgentRunDefaults).mockResolvedValue(agent("beta", {
      label: "Beta",
      runSettings: {
        config: { model: "provider/model" },
        override: { effort: "high" },
        effective: {
          model: "provider/model",
          modelSource: "config",
          effort: "high",
          effortSource: "override",
        },
      },
    }));
    vi.mocked(api.clearAgentRunDefaults).mockResolvedValue(agent("beta", { label: "Beta" }));
    const store = await renderStore();

    await act(async () => { await store.current.setAgentRunDefaults("beta", null, "high"); });
    expect(api.setAgentRunDefaults).toHaveBeenCalledWith("beta", { model: null, effort: "high" });
    expect(store.current.agents.find(item => item.sourceId === "beta")?.runSettings.override).toEqual({ effort: "high" });
    expect(store.current.selectedAgent?.sourceId).toBe("alpha");
    await act(async () => { await store.current.clearAgentRunDefaults("beta"); });
    expect(api.clearAgentRunDefaults).toHaveBeenCalledWith("beta");
    expect(store.current.agents.find(item => item.sourceId === "beta")?.runSettings.override).toBeNull();
    expect(store.current.selectedAgent?.sourceId).toBe("alpha");
  });

  it("applies the returned pin state and moves the agent into the favorite group", async () => {
    vi.mocked(api.patchAgent).mockResolvedValue(agent("beta", {
      label: "Beta",
      pinned: true,
    }));
    const store = await renderStore();

    await act(async () => store.current.setAgentPinned("beta", true));

    expect(api.patchAgent).toHaveBeenCalledWith("beta", true);
    expect(store.current.agents.map((item) => [item.sourceId, item.pinned])).toEqual([
      ["beta", true],
      ["alpha", false],
    ]);
    expect(store.current.actionError).toBeNull();
  });

  it("keeps the pin the PATCH returned without asking the server again", async () => {
    // The PATCH answers with the agent row it just wrote, and the store applies
    // it. The bootstrap that used to follow re-read every agent and every
    // conversation to learn one boolean this tab already had.
    vi.mocked(api.patchAgent).mockResolvedValue(agent("beta", {
      label: "Beta",
      pinned: true,
    }));
    const store = await renderStore();

    await act(async () => store.current.setAgentPinned("beta", true));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });

    expect(api.bootstrap).toHaveBeenCalledTimes(1);
    expect(store.current.agents.map((item) => [item.sourceId, item.pinned])).toEqual([
      ["beta", true],
      ["alpha", false],
    ]);
  });

  it("keeps authoritative state unchanged and exposes a failed mutation", async () => {
    vi.mocked(api.patchAgent).mockRejectedValue(new Error("pin unavailable"));
    const store = await renderStore();

    await act(async () => {
      await expect(store.current.setAgentPinned("beta", true)).rejects.toThrow(
        "pin unavailable",
      );
    });

    expect(store.current.agents.map((item) => item.pinned)).toEqual([false, false]);
    expect(store.current.actionError).toBe("pin unavailable");
  });

  it("ignores an obsolete registry response after the active agent changes", async () => {
    let resolveAlpha!: (registry: AgentSkillRegistry) => void;
    vi.mocked(api.agentSkills).mockImplementation(async (sourceId) => {
      if (sourceId === "alpha") {
        return await new Promise<AgentSkillRegistry>((resolve) => { resolveAlpha = resolve; });
      }
      return {
        status: "ready",
        items: [{
          name: "beta-skill",
          description: "For Beta",
          availability: "on-demand",
          reference: "$beta-skill",
        }],
        total: 1,
      };
    });
    const store = await renderStore();
    // The third argument is the validator a conditional re-read quotes; there
    // is none to quote on a first read of this agent.
    await waitFor(() => expect(api.agentSkills)
      .toHaveBeenCalledWith("alpha", expect.any(AbortSignal), undefined));

    act(() => store.current.selectAgent("beta"));
    await waitFor(() => expect(store.current.skillRegistry).toMatchObject({
      status: "ready",
      items: [{ name: "beta-skill" }],
    }));
    await act(async () => {
      resolveAlpha({
        status: "ready",
        items: [{
          name: "alpha-skill",
          description: "For Alpha",
          availability: "inlined",
          reference: "$alpha-skill",
        }],
        total: 1,
      });
      await Promise.resolve();
    });

    expect(store.current.selectedAgentId).toBe("beta");
    expect(store.current.skillRegistry.items[0]?.name).toBe("beta-skill");
  });

  it("keeps the selected agent and conversation across stopped and restarted bootstrap snapshots", async () => {
    const alphaThread = thread("alpha-thread", "alpha");
    const betaThread = thread("beta-thread", "beta");
    const onlineAlpha = agent("alpha", { generation: "generation-one" });
    const onlineBeta = agent("beta");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([onlineAlpha, onlineBeta], [alphaThread]));
    vi.mocked(api.thread).mockImplementation(async (id) => detail(id === alphaThread.id ? alphaThread : betaThread));
    vi.mocked(api.threads).mockImplementation(async (sourceId) => ({ threads: [sourceId === "alpha" ? alphaThread : betaThread] }));
    const store = await renderStore();
    act(() => store.current.selectThread(alphaThread.id));
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));

    for (const nextAlpha of [
      agent("alpha", { generation: "generation-one", status: "offline", health: "stopped", restart: { supported: false, reason: "Agent is offline." } }),
      agent("alpha", { generation: "generation-two" }),
    ]) {
      // A different default bucket must not override a still-present selection.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([onlineBeta, nextAlpha], [betaThread]));
      const reads = vi.mocked(api.bootstrap).mock.calls.length;
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id: `event-${nextAlpha.status}`,
        version: 1,
        type: "agents.changed",
        at: "2026-08-13T08:00:00.000Z",
      }));
      await waitFor(() => expect(vi.mocked(api.bootstrap).mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(store.current.selectedAgent).toMatchObject({
        sourceId: "alpha", status: nextAlpha.status, generation: nextAlpha.generation,
      }));
      expect(store.current.selectedAgentId).toBe("alpha");
      expect(store.current.selectedThreadId).toBe(alphaThread.id);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      expect(store.current.visibleAgents.map((item) => item.sourceId)).toContain("alpha");
      expect(localStorage.getItem(SELECTED_AGENT_STORAGE_KEY)).toBe("alpha");
    }
  });

  it("refreshes on agents.changed and marks the last good snapshot stale on disconnect", async () => {
    vi.mocked(api.agentSkills)
      .mockResolvedValueOnce({
        status: "ready",
        items: [{
          name: "first",
          description: "First version",
          availability: "inlined",
          reference: "$first",
        }],
        total: 1,
      })
      .mockResolvedValue({
        status: "ready",
        items: [{
          name: "second",
          description: "Second version",
          availability: "on-demand",
          reference: "$second",
        }],
        total: 1,
      });
    const store = await renderStore();
    await waitFor(() => expect(store.current.skillRegistry.items[0]?.name).toBe("first"));

    act(() => FakeEventSource.latest?.emit("agents.changed", {
      id: "event-1",
      version: 1,
      type: "agents.changed",
      at: "2026-08-13T08:00:00.000Z",
    }));
    await waitFor(() => expect(store.current.skillRegistry.items[0]?.name).toBe("second"));

    act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
    await waitFor(() => expect(store.current.skillRegistry).toMatchObject({
      status: "stale",
      items: [{ name: "second" }],
    }));

    act(() => store.current.selectAgent("beta"));
    await waitFor(() => expect(store.current.skillRegistry).toEqual({
      status: "loading",
      items: [],
    }));
  });

  it("dispatches push acknowledgements without a redundant bootstrap refresh", async () => {
    await renderStore();
    const pending = vi.fn();
    window.addEventListener("mono-agent:push-pending", pending);
    try {
      await act(async () => {
        FakeEventSource.latest?.emit("push.pending", {
          version: 1,
          type: "push.pending",
          payload: { eventId: "event-1", threadId: "thread-1", ackToken: "token" },
        });
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));
      });
      expect(pending).toHaveBeenCalledTimes(1);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("mono-agent:push-pending", pending);
    }
  });

  it("restores a stable source-qualified cron route from the bounded bootstrap", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.thread).mockResolvedValue(detail());
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());

    const store = await renderStore();

    await waitFor(() => expect(store.current.detail?.thread.id).toBe(cronThread.id));
    expect(store.current.selectedAgentId).toBe("alpha");
    expect(store.current.selectedThread?.canSend).toBe(false);
    expect(store.current.navigationDestination).toBe("automations");
    expect(window.location.pathname).toBe("/agents/alpha/cron/daily%3Areport");
    expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).toEqual([cronThread.id]);
  });

  it("resolves a cron route whose channel is outside the bootstrap window", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: false } }),
    ], []));
    let resolveOverview!: (value: CronOverview) => void;
    vi.mocked(api.cronOverview).mockImplementation(() => new Promise((resolve) => {
      resolveOverview = resolve;
    }));
    vi.mocked(api.thread).mockResolvedValue(detail());

    const store = await renderStore();

    expect(store.current.selectedThreadId).toBeNull();
    expect(store.current.selectionLoading).toBe(true);
    expect(api.thread).not.toHaveBeenCalled();
    await act(async () => resolveOverview(cronOverview({ actionsEnabled: false })));

    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));
    expect(api.thread).toHaveBeenCalledWith(cronThread.id, expect.any(AbortSignal));
    expect(api.thread).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/agents/alpha/cron/daily%3Areport");
  });

  it("opens an overview job on its canonical durable history route", async () => {
    const ordinary = thread("ordinary", "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: false } }),
    ], [ordinary], ordinary.id));
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview({ actionsEnabled: false }));
    vi.mocked(api.thread).mockImplementation(async (threadId) =>
      threadId === cronThread.id ? detail() : detail(ordinary, "ordinary"));

    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(ordinary.id));
    await waitFor(() => expect(api.cronOverview).toHaveBeenCalledTimes(1));

    await act(async () => {
      store.current.setNavigationDestination("automations");
      await Promise.resolve();
    });
    expect(api.cronOverview).toHaveBeenCalledTimes(1);

    act(() => store.current.selectCronJob("alpha", "daily:report", cronThread.id));

    expect(window.location.pathname).toBe("/agents/alpha/cron/daily%3Areport");
    expect(store.current.navigationDestination).toBe("automations");
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(cronThread.id));
    expect(api.thread).toHaveBeenCalledWith(cronThread.id, expect.any(AbortSignal));
    expect(api.cronOverview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.cronRuns).toHaveBeenCalledWith("alpha", "daily:report"));

    act(() => store.current.setNavigationDestination("chats"));
    expect(window.location.pathname).toBe("/");
  });

  it("uses the real agent-switch route writer instead of copying a settings marker (N18/N19)", async () => {
    const store = await renderStore();
    window.history.replaceState(null, "", "/agents/alpha/cron/fictional");
    pushMobileHistoryEntry({ version: 1, surface: "settings", section: "providers", depth: 2 });
    expect(mobileHistoryEntry(window.history.state)?.surface).toBe("settings");
    act(() => store.current.selectAgent("beta"));
    expect(window.location.pathname).toBe("/");
    expect(mobileHistoryEntry(window.history.state)?.surface).toBe("conversation");
    closeSettingsHistory(); // Current entry is NOT owned: close is state-only.
    expect(window.location.pathname).toBe("/");
    window.history.back();
    await waitFor(() => expect(mobileHistoryEntry(window.history.state)?.surface).toBe("settings"));
    expect(ownedSettingsEntry()?.section).toBe("providers");
    window.history.forward();
    await waitFor(() => expect(mobileHistoryEntry(window.history.state)?.surface).toBe("conversation"));
  });

  it("uses the real cron selection writer to leave a conversation marker (N20)", async () => {
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: false } }),
    ], [cronThread], cronThread.id));
    vi.mocked(api.thread).mockResolvedValue(detail(cronThread, "cron-thread"));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));
    window.history.replaceState(null, "", "/");
    pushMobileHistoryEntry({ version: 1, surface: "settings", section: "agent", depth: 2 });
    act(() => store.current.selectCronJob("alpha", "daily:report", cronThread.id));
    expect(window.location.pathname).toBe("/agents/alpha/cron/daily%3Areport");
    expect(mobileHistoryEntry(window.history.state)?.surface).toBe("conversation");
    closeSettingsHistory();
    expect(window.location.pathname).toBe("/agents/alpha/cron/daily%3Areport");
    window.history.back();
    await waitFor(() => expect(mobileHistoryEntry(window.history.state)?.surface).toBe("settings"));
    expect(ownedSettingsEntry()?.section).toBe("agent");
  });

  it("reports a truncated cron overview honestly without selecting a bootstrap fallback", async () => {
    const fallback = thread("fallback", "alpha");
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: false } }),
    ], [fallback], fallback.id));
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview({
      jobs: [],
      jobsTruncated: true,
    }));
    vi.mocked(api.thread).mockResolvedValue(detail(fallback, "wrong fallback"));

    const store = await renderStore();

    await waitFor(() => expect(store.current.selectionError ?? "").toMatch(/not in the jobs loaded/iu));
    expect(store.current.selectedThreadId).toBeNull();
    expect(store.current.selectionLoading).toBe(false);
    expect(api.thread).not.toHaveBeenCalled();
  });

  it("settles a cron route whose agent exposes no cron capability instead of loading forever", async () => {
    const fallback = thread("fallback", "alpha");
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha"),
    ], [fallback], fallback.id));
    vi.mocked(api.thread).mockResolvedValue(detail(fallback, "wrong fallback"));

    const store = await renderStore();

    // `?? ""` so a slow settle fails as "expected '' to match /…/" instead of
    // `.toMatch() expects to receive a string, but got object` -- `typeof null`
    // is "object", and that TypeError hid the actual state (still null) behind
    // a matcher complaint every time this timed out on a loaded runner.
    await waitFor(() => expect(store.current.selectionError ?? "").toMatch(/does not expose first-class cron/iu));
    expect(store.current.selectedThreadId).toBeNull();
    expect(store.current.selectionLoading).toBe(false);
    expect(api.cronOverview).toHaveBeenCalledWith("alpha");
    expect(api.thread).not.toHaveBeenCalled();
  });

  it("follows browser history back onto a cron route the overview already names", async () => {
    const ordinary = thread("ordinary", "alpha");
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread, ordinary]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread, ordinary] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.thread).mockImplementation(async (id) =>
      id === ordinary.id ? detail(ordinary, "ordinary") : detail());

    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));
    expect(store.current.navigationDestination).toBe("automations");

    act(() => store.current.selectThread(ordinary.id));
    await waitFor(() => expect(store.current.selectedThreadId).toBe(ordinary.id));
    expect(store.current.navigationDestination).toBe("chats");
    expect(window.location.pathname).toBe("/");

    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    act(() => window.dispatchEvent(new PopStateEvent("popstate")));

    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));
    expect(store.current.navigationDestination).toBe("automations");
    expect(store.current.selectionLoading).toBe(false);
    expect(store.current.selectionError).toBeNull();
  });

  it("fetches, archives, and conditionally removes an empty out-of-window thread", async () => {
    const canonical = thread("canonical-thread", "alpha", { archivedAt: null });
    vi.mocked(api.thread).mockResolvedValue({ thread: canonical, messages: [] });
    vi.mocked(api.patchThread).mockResolvedValue({
      ...canonical,
      archivedAt: "2026-08-14T09:00:00.000Z",
    });
    vi.mocked(api.deleteThread).mockResolvedValue(undefined);
    writeComposerDraft("alpha", "canonical-thread", "canonical draft");
    const store = await renderStore();

    await act(async () => store.current.archiveThread("redirected-legacy-id"));

    expect(api.thread).toHaveBeenCalledWith("redirected-legacy-id", expect.any(AbortSignal));
    expect(api.patchThread).toHaveBeenCalledWith(
      "canonical-thread",
      { archived: true },
      expect.any(AbortSignal),
    );
    expect(api.deleteThread).toHaveBeenCalledWith(
      "canonical-thread",
      expect.any(AbortSignal),
      true,
    );
    expect(store.current.threads.find((item) => item.id === "canonical-thread")).toBeUndefined();
    expect(readComposerDraft("alpha", "canonical-thread")).toBe("");
  });

  it("converges a selected cron feed on a live event without a manual refresh", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    let currentDetail = detail(cronThread, "first");
    vi.mocked(api.thread).mockImplementation(async () => currentDetail);
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.messages[0]?.parts).toEqual([
      { type: "text", text: "first" },
    ]));
    const initialRunReads = vi.mocked(api.cronRuns).mock.calls.length;

    currentDetail = detail(cronThread, "answered elsewhere");
    act(() => FakeEventSource.latest?.emit("cron.changed", {
      id: "event-cron-converged",
      version: 1,
      type: "cron.changed",
      at: "2026-08-14T09:00:00.000Z",
      payload: { sourceId: "alpha" },
    }));

    await waitFor(() => expect(store.current.detail?.messages[0]?.parts).toEqual([
      { type: "text", text: "answered elsewhere" },
    ]));
    expect(vi.mocked(api.cronRuns).mock.calls.length).toBeGreaterThan(initialRunReads);
  });

  it("evicts already-paged cron rows on a revision advance and rejects an old activity answer", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { cron: { read: true, actions: true } })], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    const initial = { ...detail(), messagesNextCursor: "older" };
    vi.mocked(api.thread).mockResolvedValue(initial);
    vi.mocked(api.messages).mockResolvedValue({ messages: [{ ...initial.messages[0]!, id: "paged-silent" }] });
    let finish: (message: WebMessage) => void = () => undefined;
    vi.mocked(api.cronRun).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.messages).toHaveLength(1));
    await act(async () => store.current.loadOlderMessages());
    expect(store.current.detail?.messages).toHaveLength(2);
    let activity: Promise<void>;
    act(() => { activity = store.current.loadCronRunActivity("old-run"); });
    const changed = { ...cronThread, revision: cronThread.revision + 1, messageCount: 0 };
    vi.mocked(api.thread).mockResolvedValue({ thread: changed, messages: [] });
    act(() => FakeEventSource.latest?.emit("thread.changed", { version: 1, type: "thread.changed", threadId: cronThread.id,
      at: "2026-08-14T09:00:00.000Z", payload: { thread: changed } }));
    await waitFor(() => expect(store.current.detail?.messages).toEqual([]));
    await act(async () => { finish(initial.messages[0]!); await activity!; });
    expect(store.current.detail?.messages).toEqual([]);
    const reads = vi.mocked(api.thread).mock.calls.length;
    act(() => FakeEventSource.latest?.emit("thread.changed", { version: 1, type: "thread.changed", threadId: cronThread.id,
      at: "2026-08-14T09:00:00.000Z", payload: { thread: changed } }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    expect(api.thread).toHaveBeenCalledTimes(reads);
  });

  it("evicts an unselected cached cron thread before it is opened again", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    const other = thread("other", "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { cron: { read: true, actions: true } })], [cronThread, other]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread, other] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    let currentCron = detail();
    vi.mocked(api.thread).mockImplementation(async (id) => id === other.id ? detail(other) : currentCron);
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(cronThread.id));
    await act(async () => store.current.selectThread(other.id));
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(other.id));
    const changed = { ...cronThread, revision: cronThread.revision + 1, messageCount: 0 };
    currentCron = { thread: changed, messages: [] };
    act(() => FakeEventSource.latest?.emit("thread.changed", { version: 1, type: "thread.changed", threadId: cronThread.id,
      at: "2026-08-14T09:00:00.000Z", payload: { thread: changed } }));
    expect(store.current.detail?.thread.id).toBe(other.id);
    await act(async () => store.current.selectThread(cronThread.id));
    await waitFor(() => expect(store.current.detail?.messages).toEqual([]));
  });

  it("keeps a running cron summary in the staged-build guard while its transcript is evicted", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    const other = thread("other", "alpha");
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { cron: { read: true, actions: true } })], [cronThread, other]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread, other] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.thread).mockImplementation(async (id) => detail(id === other.id ? other : cronThread));
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(cronThread.id));
    await act(async () => store.current.selectThread(other.id));
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(other.id));
    const running = { ...cronThread, revision: cronThread.revision + 1, runState: { status: "running" as const, id: "cron-turn" } };
    act(() => FakeEventSource.latest?.emit("thread.changed", { version: 1, type: "thread.changed", threadId: cronThread.id,
      at: "2026-08-14T09:00:00.000Z", payload: { thread: running } }));
    expect(store.current.hasRunningThread).toBe(true);
    expect(store.current.detail?.thread.id).toBe(other.id);
    const settled = { ...running, revision: running.revision + 1, messageCount: 0, runState: { status: "idle" as const } };
    act(() => FakeEventSource.latest?.emit("thread.changed", { version: 1, type: "thread.changed", threadId: cronThread.id,
      at: "2026-08-14T09:01:00.000Z", payload: { thread: settled } }));
    expect(store.current.hasRunningThread).toBe(false);
  });

  it("discards held cron history and its run cursor when a reconnect discovers a newer revision", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { cron: { read: true, actions: true } })], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.cronRuns).mockResolvedValue({ runs: [], nextCursor: "old-run-cursor" });
    vi.mocked(api.thread).mockResolvedValue(detail());
    const store = await renderStore();
    await waitFor(() => expect(store.current.hasOlderMessages).toBe(true));
    act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
    const changed = { ...cronThread, revision: cronThread.revision + 1, messageCount: 0 };
    vi.mocked(api.thread).mockResolvedValue({ thread: changed, messages: [] });
    vi.mocked(api.cronRuns).mockResolvedValue({ runs: [] });
    act(() => FakeEventSource.latest?.emit("ready", { version: 1, type: "ready", at: "2026-08-14T09:00:00.000Z", payload: { version: 1 } }));
    await waitFor(() => expect(store.current.detail?.messages).toEqual([]));
    expect(store.current.hasOlderMessages).toBe(false);
  });

  it("treats a silent cron detail 404 as transcript invalidation with no error placeholder", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { cron: { read: true, actions: true } })], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.thread).mockResolvedValue(detail());
    const store = await renderStore();
    await waitFor(() => expect(store.current.detail?.messages).toHaveLength(1));
    vi.mocked(api.thread).mockResolvedValue({ thread: { ...cronThread, revision: cronThread.revision + 1 }, messages: [] });
    vi.mocked(api.cronRun).mockRejectedValue(new ApiError("hidden", 404, "cron_run_not_visible"));
    await act(async () => store.current.loadCronRunActivity("silent"));
    await waitFor(() => expect(store.current.detail?.messages).toEqual([]));
    expect(store.current.cronError).toBeNull();
  });

  it("keeps an unrelated mutation error through a successful periodic cron refresh", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.thread).mockResolvedValue(detail());
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.patchAgent).mockRejectedValue(new Error("pin mutation failed"));
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));

    await act(async () => {
      await expect(store.current.setAgentPinned("alpha", true)).rejects.toThrow("pin mutation failed");
    });
    expect(store.current.actionError).toBe("pin mutation failed");
    await act(async () => store.current.refreshCron());
    expect(store.current.cronError).toBeNull();
    expect(store.current.actionError).toBe("pin mutation failed");
  });

  it("replaces the selected canonical run message after loading activity detail", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.thread).mockResolvedValue(detail(cronThread, "compact"));
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    const detailedMessage = {
      ...detail(cronThread, "compact").messages[0]!,
      parts: [
        { type: "text" as const, text: "selected detail" },
        {
          type: "telemetry" as const,
          event: "cron_run",
          data: { runId: "cron:daily:report:one", activityLoaded: true, eventsTruncated: true },
        },
      ],
    };
    vi.mocked(api.cronRun).mockResolvedValue(detailedMessage);
    const store = await renderStore();
    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));

    await act(async () => store.current.loadCronRunActivity("cron:daily:report:one"));

    expect(api.cronRun).toHaveBeenCalledWith("alpha", "daily:report", "cron:daily:report:one");
    expect(store.current.detail?.messages[0]?.parts).toEqual(detailedMessage.parts);
    expect(store.current.cronError).toBeNull();
  });

  it("loads older agent-owned cron pages into the canonical message feed", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.thread).mockResolvedValue(detail());
    vi.mocked(api.cronRuns)
      .mockResolvedValueOnce({ runs: [], nextCursor: "older-page" })
      .mockResolvedValue({
        runs: [],
        messages: [{
          id: "message-older",
          threadId: cronThread.id,
          role: "assistant",
          parts: [{ type: "text", text: "older" }],
          attachments: [],
          createdAt: "2026-08-13T08:00:00.000Z",
          updatedAt: "2026-08-13T08:00:00.000Z",
          status: "complete",
        }],
      });
    const store = await renderStore();
    await waitFor(() => expect(store.current.hasOlderMessages).toBe(true));

    await act(async () => store.current.loadOlderMessages());

    expect(api.cronRuns).toHaveBeenLastCalledWith("alpha", "daily:report", "older-page");
    expect(store.current.detail?.messages.map((message) => message.id)).toEqual([
      "message-older",
      "message-first",
    ]);
    expect(store.current.hasOlderMessages).toBe(false);
  });

  it("labels a job stack as loaded when only the cron-run cursor has older history", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([
      agent("alpha", { cron: { read: true, actions: true } }),
    ], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview());
    vi.mocked(api.cronRuns).mockResolvedValue({ runs: [], nextCursor: "older-run-page" });
    const job = processJob({
      origin: {
        ...processJob().origin,
        conversationId: `web:${cronThread.id}`,
        historyBoundary: `web:${cronThread.id}`,
      },
    });
    vi.mocked(api.thread).mockResolvedValue({
      thread: cronThread,
      messages: [{
        id: "cron-job-message",
        threadId: cronThread.id,
        role: "assistant",
        parts: [{ type: "process-job", job }],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:03.000Z",
        status: "complete",
      }],
    });

    render(
      <ConsoleStoreProvider>
        <WebRuntimeProvider>
          <ThreadPrimitive.Root>
            <ProcessJobStack />
          </ThreadPrimitive.Root>
        </WebRuntimeProvider>
      </ConsoleStoreProvider>,
    );

    // The shelf is closed by default; its History control is inside it.
    fireEvent.click(await screen.findByRole("button", { name: /^Background jobs/u }));
    expect(await screen.findByRole("button", { name: "Background job history" }))
      .toHaveAttribute("aria-pressed", "false");
    expect(await screen.findByText("Background jobs: 1 done.")).toBeInTheDocument();
    // Bounded: History carries the short note saying where older jobs are.
    expect(await screen.findByText("Older jobs are in earlier messages.")).toBeInTheDocument();
    expect(api.cronRuns).toHaveBeenCalled();
  });

  it("loads a stored cron overview and keeps its cached channel read-only with an old agent", async () => {
    window.history.replaceState(null, "", cronChannelPath("alpha", "daily:report"));
    vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha")], [cronThread]));
    vi.mocked(api.threads).mockResolvedValue({ threads: [cronThread] });
    vi.mocked(api.thread).mockResolvedValue(detail());
    vi.mocked(api.cronOverview).mockResolvedValue(cronOverview({ actionsEnabled: false }));

    const store = await renderStore();

    await waitFor(() => expect(store.current.selectedThreadId).toBe(cronThread.id));
    await waitFor(() => expect(store.current.cronOverview?.actionsEnabled).toBe(false));
    expect(api.cronOverview).toHaveBeenCalledWith("alpha");
    expect(api.cronRuns).toHaveBeenCalledWith("alpha", "daily:report");
    expect(store.current.navigationDestination).toBe("automations");
    expect(store.current.selectedThread?.canSend).toBe(false);
  });

  describe("legacy run-preference migration", () => {
    const alphaThread = thread("alpha-thread", "alpha");

    const seedLocalOverride = (sourceId: string, threadId: string | null) => {
      localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify({
        [preferenceKeyForThread(sourceId, threadId)]: {
          model: "anthropic:opus-5",
          effort: "high",
        },
      }));
    };

    const seedTwoAgentsOneThread = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
    };

    const settle = async () => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    };

    it("adopts a browser-local override into the thread it was recorded for", async () => {
      seedTwoAgentsOneThread();
      seedLocalOverride("alpha", "alpha-thread");
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        runModel: "anthropic:opus-5",
        runEffort: "high",
      });

      const store = await renderStore();

      // Conditional: the server applies it only while the conversation still
      // has no override, so a write from another tab cannot be overwritten by
      // this stale local value.
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(
        "alpha-thread",
        { model: "anthropic:opus-5", effort: "high", ifRunConfigUnset: true },
        expect.any(AbortSignal),
      ));
      await waitFor(() => expect(store.current.selectedThread?.runModel).toBe("anthropic:opus-5"));
      expect(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY)).toBe("{}");
    });

    it("never adopts one agent's override onto the previous agent's thread", async () => {
      // `selectedThread` falls back to `detail?.thread` when the selection
      // resolves to nothing, so switching to an agent with no conversation
      // still pointed at the PREVIOUS agent's thread while `preferenceKey`
      // already named the new one -- and the adoption PATCH landed there.
      seedTwoAgentsOneThread();
      seedLocalOverride("beta", null);

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThread?.id).toBe("alpha-thread"));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedAgentId).toBe("beta"));
      await settle();

      expect(api.patchThread).not.toHaveBeenCalled();
    });

    it("abandons the adoption when the operator changes effort inside its read", async () => {
      // The migration re-reads the thread before patching. A selection made in
      // that window is already on its way to the server, so restoring the
      // browser-local value afterwards would silently undo it.
      seedTwoAgentsOneThread();
      seedLocalOverride("alpha", "alpha-thread");
      let releaseFreshRead: (() => void) | undefined;
      const freshRead = new Promise<void>((resolve) => { releaseFreshRead = resolve; });
      let threadReads = 0;
      vi.mocked(api.thread).mockImplementation(async () => {
        threadReads += 1;
        // Read 1 is the detail load; read 2 is the migration's re-check.
        if (threadReads > 1) await freshRead;
        return detail(alphaThread, "hello");
      });
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        runModel: null,
        runEffort: "low",
      });

      const store = await renderStore();
      await waitFor(() => expect(threadReads).toBeGreaterThan(1));

      act(() => { store.current.setEffort("low"); });
      releaseFreshRead?.();
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(
        "alpha-thread",
        { effort: "low" },
        expect.any(AbortSignal),
      ));
      await settle();

      // Exactly one write reached the server, and it is the operator's.
      expect(api.patchThread).toHaveBeenCalledTimes(1);
      expect(store.current.selectedThread?.runEffort).toBe("low");
    });

    it("keeps a thread's migration waiting on ITS own writes, not another thread's", async () => {
      // The write generation used to be one shared counter, so any override
      // write anywhere read as a write to the migrating conversation. Changing
      // thread B made A's migration abandon: it dropped A's browser-local
      // preference and sent no PATCH, so the preference was deleted outright
      // while A's server override stayed null.
      const betaThread = thread("beta-thread", "beta");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread, betaThread],
      ));
      vi.mocked(api.threads).mockImplementation(async (sourceId) => ({
        threads: sourceId === "alpha" ? [alphaThread] : [betaThread],
      }));
      seedLocalOverride("alpha", "alpha-thread");
      let releaseAlphaRead: (() => void) | undefined;
      const alphaRead = new Promise<void>((resolve) => { releaseAlphaRead = resolve; });
      let alphaReads = 0;
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId === "alpha-thread") {
          alphaReads += 1;
          // Read 1 is the detail load; read 2 is the migration's re-check.
          if (alphaReads > 1) await alphaRead;
          return detail(alphaThread, "hello");
        }
        return detail(betaThread, "hi");
      });
      vi.mocked(api.patchThread).mockImplementation(async (threadId, patch) => ({
        ...(threadId === "alpha-thread" ? alphaThread : betaThread),
        runModel: "model" in patch ? patch.model ?? null : null,
        runEffort: "effort" in patch ? patch.effort ?? null : null,
      }));

      const store = await renderStore();
      await waitFor(() => expect(alphaReads).toBeGreaterThan(1));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("beta-thread"));
      act(() => { store.current.setEffort("low"); });
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(
        "beta-thread",
        { effort: "low" },
        expect.any(AbortSignal),
      ));

      releaseAlphaRead?.();
      // Alpha's own preference is still adopted: nothing was written to alpha.
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(
        "alpha-thread",
        { model: "anthropic:opus-5", effort: "high", ifRunConfigUnset: true },
        expect.any(AbortSignal),
      ));
      await settle();
      expect(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY)).toBe("{}");
    });

    it("sends an operator choice made after the migration PATCH only once it lands", async () => {
      // The migration's PATCH is already in flight, so the generation guard is
      // behind us: only ordering can keep the operator's choice last. Released
      // concurrently, the adopted legacy value landed after it and became the
      // conversation's final state.
      seedTwoAgentsOneThread();
      seedLocalOverride("alpha", "alpha-thread");
      let releaseMigrationPatch: (() => void) | undefined;
      const migrationPatch = new Promise<void>((resolve) => { releaseMigrationPatch = resolve; });
      vi.mocked(api.patchThread).mockImplementation(async (_threadId, patch) => {
        if ("ifRunConfigUnset" in patch) {
          await migrationPatch;
          return { ...alphaThread, runModel: "anthropic:opus-5", runEffort: "high" };
        }
        return {
          ...alphaThread,
          runModel: null,
          runEffort: "effort" in patch ? patch.effort ?? null : null,
        };
      });

      const store = await renderStore();
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(1));

      act(() => { store.current.setEffort("low"); });
      await settle();
      // Still queued: issuing it now would let the adoption land last.
      expect(api.patchThread).toHaveBeenCalledTimes(1);

      releaseMigrationPatch?.();
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(2));
      await settle();
      expect(vi.mocked(api.patchThread).mock.calls[1]?.[1]).toEqual({ effort: "low" });
      expect(store.current.selectedThread?.runEffort).toBe("low");
      expect(store.current.selectedThread?.runModel).toBeNull();
    });

    it("adopts the override another tab wrote instead of overwriting it", async () => {
      // The fresh read is still a projection: another tab can write between it
      // and the PATCH. The write is therefore conditional, and the server
      // hands back whatever it kept -- which is what this tab must show.
      seedTwoAgentsOneThread();
      seedLocalOverride("alpha", "alpha-thread");
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        runModel: "anthropic:sonnet-5",
        runEffort: "low",
      });

      const store = await renderStore();

      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(
        "alpha-thread",
        { model: "anthropic:opus-5", effort: "high", ifRunConfigUnset: true },
        expect.any(AbortSignal),
      ));
      await waitFor(() => expect(store.current.selectedThread?.runModel).toBe("anthropic:sonnet-5"));
      expect(store.current.selectedThread?.runEffort).toBe("low");
      expect(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY)).toBe("{}");
    });

    it("does not resurrect a deleted conversation with a late migration response", async () => {
      seedTwoAgentsOneThread();
      seedLocalOverride("alpha", "alpha-thread");
      let releaseFreshRead: (() => void) | undefined;
      const freshRead = new Promise<void>((resolve) => { releaseFreshRead = resolve; });
      let threadReads = 0;
      vi.mocked(api.thread).mockImplementation(async () => {
        threadReads += 1;
        if (threadReads > 1) await freshRead;
        return detail(alphaThread, "hello");
      });
      vi.mocked(api.deleteThread).mockResolvedValue(undefined);
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        runModel: "anthropic:opus-5",
        runEffort: "high",
      });

      const store = await renderStore();
      await waitFor(() => expect(threadReads).toBeGreaterThan(1));

      await act(async () => { await store.current.deleteThread("alpha-thread"); });
      expect(store.current.threads.map((item) => item.id)).toEqual([]);

      releaseFreshRead?.();
      await settle();
      // The adoption answered for a conversation the server no longer has, and
      // `mergeThreads` would have put it back in the sidebar.
      expect(store.current.threads.map((item) => item.id)).toEqual([]);
      // It must not have written to it either.
      expect(api.patchThread).not.toHaveBeenCalled();
    });
  });

  describe("per-conversation write ordering", () => {
    const alphaThread = thread("alpha-thread", "alpha", { messageCount: 1 });

    const seedOneThread = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
    };

    /**
     * Records what the server SAW, in order, and lets each call be released by
     * hand. It never looks at a request body: an earlier chain that serialized
     * only the conditional migration write passed the previous ordering test
     * once its mock recognised the old request shape, so nothing here is
     * allowed to know what any of these writes looks like.
     */
    const patchRecorder = () => {
      const order: string[] = [];
      const gates: (() => void)[] = [];
      let issued = 0;
      vi.mocked(api.patchThread).mockImplementation(async (_threadId, patch) => {
        const index = issued;
        issued += 1;
        order.push(`start:${String(index)}`);
        await new Promise<void>((resolve) => { gates[index] = resolve; });
        order.push(`end:${String(index)}`);
        return {
          ...alphaThread,
          ...("title" in patch ? { title: patch.title ?? alphaThread.title } : {}),
          ...("archived" in patch
            ? { archivedAt: patch.archived === true ? "2026-08-14T09:00:00.000Z" : null }
            : {}),
        };
      });
      return { order, release: (index: number) => { gates[index]?.(); } };
    };

    it("holds a rename and an archive to the order they were issued", async () => {
      // Both PATCH the same row and both apply the COMPLETE thread the server
      // returns, so released together the older response overwrites the newer
      // state: holding the rename until the archive had completed put
      // `archivedAt` back to null.
      seedOneThread();
      const { order, release } = patchRecorder();
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const renamed = store.current.renameThread("alpha-thread", "Renamed");
      const archived = store.current.archiveThread("alpha-thread");
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(order).toEqual(["start:0"]);

      await act(async () => {
        release(0);
        await renamed;
      });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(order).toEqual(["start:0", "end:0", "start:1"]);

      await act(async () => {
        release(1);
        await archived;
      });
      expect(order).toEqual(["start:0", "end:0", "start:1", "end:1"]);
      const [, first, second] = order;
      expect([first, second]).toEqual(["end:0", "start:1"]);
      expect(store.current.threads.find((item) => item.id === "alpha-thread")?.archivedAt)
        .toBe("2026-08-14T09:00:00.000Z");
    });

    it("queues an exact route Undo behind the selection and ahead of immediate Send", async () => {
      seedOneThread();
      const { order, release } = patchRecorder();
      vi.mocked(api.startTurn).mockImplementation(async () => {
        order.push("startTurn");
        return { thread: alphaThread, turn: { id: "turn-1", status: "running" } };
      });
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      const before = store.current.runOverride;
      act(() => store.current.setModel("provider/model"));
      await waitFor(() => expect(order).toEqual(["start:0"]));
      expect(store.current.runOverride).toEqual({ model: "provider/model" });
      act(() => store.current.restoreRunOverride(before));
      const sent = store.current.sendTurn({ text: "go" });
      expect(api.startTurn).not.toHaveBeenCalled();
      await act(async () => { release(0); });
      await waitFor(() => expect(order).toEqual(["start:0", "end:0", "start:1"]));
      expect(api.patchThread).toHaveBeenLastCalledWith(alphaThread.id, { model: null, effort: null, context1M: null }, expect.any(AbortSignal));
      await act(async () => { release(1); await sent; });
      expect(order).toEqual(["start:0", "end:0", "start:1", "end:1", "startTurn"]);
    });

    it("restores effort and an explicit standard window discarded by a model change", async () => {
      const previous = { model: "local:one", effort: "high", context1M: false };
      const owner = agent("alpha", {
        models: ["local:one", "local:two"], defaultModel: "local:one",
        modelOptions: {
          "local:one": { reasoning: true, effortLevels: ["high"], supportsContext1M: true },
          "local:two": { reasoning: false },
        },
      });
      const selected = { ...alphaThread, runModel: previous.model, runEffort: previous.effort, runContext1M: false };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([owner], [selected]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
      vi.mocked(api.thread).mockResolvedValue(detail(selected));
      const { order, release } = patchRecorder();
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      const snapshot = store.current.runOverride;
      expect(snapshot).toEqual(previous);
      act(() => store.current.setModel("local:two"));
      await waitFor(() => expect(order).toEqual(["start:0"]));
      expect(api.patchThread).toHaveBeenCalledWith(alphaThread.id, { model: "local:two", effort: null, context1M: null }, expect.any(AbortSignal));
      expect(store.current.runOverride).toEqual({ model: "local:two" });
      act(() => store.current.restoreRunOverride(snapshot));
      expect(store.current.runOverride).toEqual(previous);
      await act(async () => { release(0); });
      await waitFor(() => expect(order).toEqual(["start:0", "end:0", "start:1"]));
      expect(api.patchThread).toHaveBeenLastCalledWith(alphaThread.id, previous, expect.any(AbortSignal));
      await act(async () => { release(1); });
    });

    it("rolls back a rejected route and invalidates its optimistic Undo", async () => {
      seedOneThread();
      vi.mocked(api.patchThread).mockRejectedValue(new Error("Route unavailable"));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      const revision = store.current.runOverrideRevision;
      act(() => store.current.setModel("provider/model"));
      expect(store.current.runOverride).toEqual({ model: "provider/model" });
      await waitFor(() => expect(store.current.actionError).toContain("Route unavailable"));
      expect(store.current.runOverride).toEqual({});
      expect(store.current.runOverrideRevision).toBeGreaterThan(revision + 1);
    });

    it("does not start a turn until the override writes issued before it have landed", async () => {
      // A blank selection is omitted from the turn POST and the server then
      // falls back to the conversation's PERSISTED override, so a
      // reset-then-send ran the very override the reset had just cleared.
      seedOneThread();
      const { order, release } = patchRecorder();
      vi.mocked(api.startTurn).mockImplementation(async () => {
        order.push("startTurn");
        return { thread: alphaThread, turn: { id: "turn-1", status: "running" } };
      });
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      act(() => { store.current.resetRunOverride(); });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(order).toEqual(["start:0"]);

      const sent = store.current.sendTurn({ text: "go" });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(api.startTurn).not.toHaveBeenCalled();

      await act(async () => {
        release(0);
        await sent;
      });
      expect(order).toEqual(["start:0", "end:0", "startTurn"]);
    });

    it("loads an unlisted restored voice destination on demand without stealing selection", async () => {
      seedOneThread();
      const unlisted = thread("synthetic-unlisted", "alpha", { messageCount: 1 });
      vi.mocked(api.thread).mockImplementation(async id => detail(id === unlisted.id ? unlisted : alphaThread));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      const captured = store.current.captureAttachmentSubmission({ sourceId: "alpha", threadId: unlisted.id,
        submissionId: "synthetic-restored", settings: { inheritRunSettings: false } });
      expect(await captured.prepare()).toBe(unlisted.id);
      expect(api.thread).toHaveBeenCalledWith(unlisted.id);
      expect(store.current.selectedThreadId).toBe(alphaThread.id);
      vi.mocked(api.submit).mockResolvedValue({ threadId: unlisted.id, submissionId: "synthetic-restored", outcome: "turn" });
      await captured.submit("Synthetic restored request");
      expect(api.submit).toHaveBeenCalledWith(unlisted.id, "synthetic-restored", expect.objectContaining({ text: "Synthetic restored request" }));
    });

    it("continues captured voice sessions across A → B → A with the frozen destination", async () => {
      seedOneThread();
      const beta = thread("voice-beta", "alpha", { messageCount: 1 });
      vi.mocked(api.thread).mockImplementation(async (id) => detail(id === beta.id ? beta : alphaThread));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      const captured = store.current.captureAttachmentSubmission();
      vi.mocked(api.submit).mockResolvedValue({ submissionId: captured.submissionId, threadId: alphaThread.id, outcome: "turn" });
      act(() => store.current.selectThread(beta.id));
      await waitFor(() => expect(store.current.selectedThreadId).toBe(beta.id));
      act(() => store.current.selectThread(alphaThread.id));
      await waitFor(() => expect(store.current.selectionLoading).toBe(false));
      expect(captured.isCurrent()).toBe(true);
      await captured.submit("Synthetic recording");
      expect(api.submit).toHaveBeenCalledWith(alphaThread.id, captured.submissionId, expect.objectContaining({ text: "Synthetic recording" }));
    });

    it("recorded attachment attempts retain explicit UUID/settings across interleaved ordinary sends and receipt recovery", async () => {
      seedOneThread();
      vi.mocked(api.patchThread).mockResolvedValue(alphaThread);
      vi.mocked(api.submit).mockRejectedValue(new Error("submission response lost"));
      vi.mocked(api.submission).mockRejectedValue(new Error("receipt unavailable"));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      const captured = store.current.captureAttachmentSubmission();
      const recordedModel = store.current.effectiveModel;
      act(() => store.current.setModel("provider/fallback"));
      await expect(captured.submit("A synthetic voice request")).rejects.toThrow("submission response lost");
      const firstAttempt = vi.mocked(api.submit).mock.calls[0]!;
      expect(firstAttempt[1]).toBe(captured.submissionId);
      vi.mocked(api.submit).mockResolvedValueOnce({ submissionId: "interleaved", threadId: alphaThread.id, outcome: "turn" });
      await store.current.sendSubmission({ text: "An interleaved ordinary request" });
      await expect(captured.submit("A synthetic voice request")).rejects.toThrow("submission response lost");
      expect(api.submit).toHaveBeenCalledTimes(3);
      expect(vi.mocked(api.submit).mock.calls[2]).toEqual(firstAttempt);
      expect(vi.mocked(api.submit).mock.calls[0]![2].model).toBe(recordedModel || undefined);
      const receipt = { threadId: alphaThread.id, submissionId: vi.mocked(api.submit).mock.calls[0]![1], outcome: "turn" as const, turnId: "voice-turn" };
      vi.mocked(api.submission).mockResolvedValue(receipt);
      await captured.submit("A synthetic voice request");
      expect(vi.mocked(api.submission).mock.calls.at(-1)![1]).toBe(receipt.submissionId);
      expect(sessionStorage.getItem("mono-agent.web.pending-submissions") ?? "").not.toContain("synthetic voice");
    });

    it("a captured voice session survives hiding and showing the conversation", async () => {
      seedOneThread();
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));
      act(() => store.current.setConversationVisible(true));
      const captured = store.current.captureAttachmentSubmission();
      act(() => { store.current.setConversationVisible(false); store.current.setConversationVisible(true); });
      expect(captured.isCurrent()).toBe(true);
      await expect(captured.prepare()).resolves.toBe(alphaThread.id);
    });

    it("reuses one submission UUID after an unknown transport result without persisting authored text", async () => {
      seedOneThread();
      vi.mocked(api.submit).mockRejectedValue(new Error("submission response lost"));
      vi.mocked(api.submission).mockRejectedValue(new Error("receipt unavailable"));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      const input = { text: "Do not persist this authored draft" };

      await expect(store.current.sendSubmission(input)).rejects.toThrow("submission response lost");
      await expect(store.current.sendSubmission(input)).rejects.toThrow("submission response lost");

      expect(api.submit).toHaveBeenCalledTimes(2);
      const submissionIds = vi.mocked(api.submit).mock.calls.map((call) => call[1]);
      expect(new Set(submissionIds).size).toBe(1);
      expect(vi.mocked(api.submission).mock.calls.map((call) => call[1])).toEqual(submissionIds);
      const persisted = sessionStorage.getItem("mono-agent.web.pending-submissions") ?? "";
      expect(persisted).toContain(submissionIds[0]!);
      expect(persisted).not.toContain(input.text);
    });

    it("does not offer live input until prior writes land and keeps its captured conversation", async () => {
      const betaThread = thread("beta-thread", "alpha", { messageCount: 1 });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread, betaThread],
        alphaThread.id,
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread, betaThread] });
      vi.mocked(api.thread).mockImplementation(async (threadId) =>
        detail(threadId === betaThread.id ? betaThread : alphaThread, "hello"));
      const { order, release } = patchRecorder();
      const liveMessage: WebMessage = {
        id: "live-input-message",
        threadId: alphaThread.id,
        role: "user",
        parts: [{ type: "text", text: "use the settled route" }],
        attachments: [],
        createdAt: "2026-08-14T09:00:00.000Z",
        updatedAt: "2026-08-14T09:00:00.000Z",
        status: "complete",
        liveInputStatus: "queued",
      };
      vi.mocked(api.liveInput).mockResolvedValue({
        message: liveMessage,
        disposition: "queued",
      });
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alphaThread.id));

      act(() => { store.current.setEffort("high"); });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(order).toEqual(["start:0"]);

      const sent = store.current.sendLiveInput("use the settled route");
      act(() => { store.current.selectThread(betaThread.id); });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(api.liveInput).not.toHaveBeenCalled();

      await act(async () => {
        release(0);
        await sent;
      });
      expect(order).toEqual(["start:0", "end:0"]);
      expect(api.liveInput).toHaveBeenCalledWith(alphaThread.id, "use the settled route");
      expect(store.current.selectedThreadId).toBe(betaThread.id);
    });
  });

  describe("deleted-conversation tombstones", () => {
    const alphaThread = thread("alpha-thread", "alpha");

    /**
     * A full snapshot refresh, the way the console still does one: discovery
     * reported a change, so the bootstrap is re-read. Nothing else asks for a
     * bootstrap any more -- see the event table.
     */
    const refresh = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id,
        version: 1,
        type: "agents.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    };

    /** A listing event naming no conversation: one debounced bucket page. */
    const revalidateThreadList = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("threads.changed", {
        id,
        version: 1,
        type: "threads.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
        });
      });
    };

    it("keeps a deleted conversation out of every response that outlived it", async () => {
      // The tombstone used to be consulted at three of eleven insertion points
      // and recorded only AFTER the delete answered. `refreshNow` issues a
      // bootstrap on every SSE event behind a 300 ms debounce, so a bootstrap
      // in flight across a delete is ordinary, not exotic.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      let releaseDelete: (() => void) | undefined;
      const deletion = new Promise<void>((resolve) => { releaseDelete = resolve; });
      vi.mocked(api.deleteThread).mockImplementation(async () => { await deletion; });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      writeComposerDraft("alpha", "alpha-thread", "delete me after confirmation");

      const deleted = store.current.deleteThread("alpha-thread");
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(readComposerDraft("alpha", "alpha-thread")).toBe("delete me after confirmation");

      // Still in flight. A page and a bootstrap that both still list the
      // conversation land here, and neither may put it back.
      await revalidateThreadList("event-page");
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual([]);

      await act(async () => {
        releaseDelete?.();
        await deleted;
      });
      // And a bootstrap that answers after the delete completed is still stale.
      await refresh("event-2");
      expect(store.current.threads.map((item) => item.id)).toEqual([]);
      expect(store.current.selectedThreadId).toBeNull();
      expect(readComposerDraft("alpha", "alpha-thread")).toBe("");
    });

    it("restores a conversation whose delete failed", async () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      vi.mocked(api.deleteThread).mockRejectedValue(new Error("delete failed"));

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      writeComposerDraft("alpha", "alpha-thread", "keep after refusal");

      await act(async () => {
        await expect(store.current.deleteThread("alpha-thread")).rejects.toThrow("delete failed");
      });
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
      expect(readComposerDraft("alpha", "alpha-thread")).toBe("keep after refusal");
    });
  });

  describe("provider catalog freshness", () => {
    const withProvider = (generation: string) => agent("alpha", {
      label: "Alpha",
      generation,
      models: ["localx:one"],
      defaultModel: "localx:one",
      providers: [{ id: "localx", label: "Local X" }],
    });

    const seedCatalog = (generation: string) => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([withProvider(generation)], []));
      vi.mocked(api.threads).mockResolvedValue({ threads: [] });
    };

    beforeEach(() => {
      vi.mocked(api.agentModels).mockResolvedValue({
        models: [{ id: "one", name: "One", provider: "localx", providerLabel: "Local X" }],
        truncated: false,
      });
    });

    it("retains a persisted catalog-only model before its provider page loads", async () => {
      const providerOnly = agent("alpha", {
        label: "Alpha",
        generation: "gen-1",
        models: ["localx:one"],
        defaultModel: "localx:one",
        providers: [
          { id: "localx", label: "Local X" },
          { id: "openai", label: "OpenAI" },
        ],
      });
      const selected = thread("alpha-thread", "alpha", {
        runModel: "openai:gpt-x",
        runEffort: "high",
      });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([providerOnly], [selected]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
      vi.mocked(api.thread).mockResolvedValue(detail(selected));
      vi.mocked(api.agentModels).mockResolvedValue({
        models: [{ id: "gpt-x", name: "GPT X", provider: "openai", providerLabel: "OpenAI" }],
        truncated: false,
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      expect(store.current.catalogByProvider.openai).toBeUndefined();
      expect(store.current.model).toBe("openai:gpt-x");
      expect(store.current.effort).toBe("high");
      expect(store.current.hasRunOverride).toBe(true);

      await act(async () => { await store.current.ensureProviderCatalog("openai"); });
      expect(store.current.model).toBe("openai:gpt-x");
      expect(store.current.effort).toBe("high");
      expect(store.current.catalogByProvider.openai?.models[0]?.name).toBe("GPT X");
    });

    it("retains a catalog-only model when its loaded provider page omits it", async () => {
      const providerOnly = agent("alpha", {
        label: "Alpha",
        generation: "gen-1",
        models: ["localx:one"],
        defaultModel: "localx:one",
        providers: [
          { id: "localx", label: "Local X" },
          { id: "openai", label: "OpenAI" },
        ],
      });
      const selected = thread("alpha-thread", "alpha", {
        runModel: "openai:gpt-x",
        runEffort: "medium",
      });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([providerOnly], [selected]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
      vi.mocked(api.thread).mockResolvedValue(detail(selected));
      vi.mocked(api.agentModels).mockResolvedValue({ models: [], truncated: false });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      await act(async () => { await store.current.ensureProviderCatalog("openai"); });

      expect(store.current.catalogByProvider.openai).toMatchObject({
        status: "loaded",
        models: [],
      });
      expect(store.current.model).toBe("openai:gpt-x");
      expect(store.current.effort).toBe("medium");
      expect(store.current.effortOptions).toContain("medium");
    });

    it("refetches a provider once the agent process behind it is a different one", async () => {
      // A source id outlives the process behind it. Keyed on the id alone the
      // tab kept offering the retired generation's models until it was
      // reloaded, and the server rejected every turn that used one.
      seedCatalog("gen-1");
      const store = await renderStore();
      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(api.agentModels).toHaveBeenCalledTimes(1);

      // Same source id, same everything else: only the process is new.
      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(api.agentModels).toHaveBeenCalledTimes(1);

      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([withProvider("gen-2")], []));
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id: "event-1",
        version: 1,
        type: "agents.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await waitFor(() => expect(store.current.selectedAgent?.generation).toBe("gen-2"));
      await waitFor(() => expect(store.current.catalogByProvider.localx).toBeUndefined());

      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(api.agentModels).toHaveBeenCalledTimes(2);
    });

    it("scopes an explicit catalog read to a non-selected source and ignores its retired generation", async () => {
      const alpha = withProvider("gen-1");
      const beta = { ...alpha, sourceId: "beta", label: "Beta" };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([alpha, beta], []));
      vi.mocked(api.threads).mockResolvedValue({ threads: [] });
      const store = await renderStore();
      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(api.agentModels).toHaveBeenLastCalledWith("alpha", "localx", undefined);

      let release!: () => void;
      vi.mocked(api.agentModels).mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve({ models: [{ id: "retired", name: "Retired", provider: "localx", providerLabel: "Local X" }], nextCursor: "stale", truncated: false });
      }));
      let oldRead!: Promise<void>;
      act(() => { oldRead = store.current.ensureProviderCatalog("localx", "beta"); });
      expect(store.current.catalogBySource.beta?.localx?.status).toBe("loading");
      expect(store.current.catalogByProvider.localx?.models.map(model => model.id)).toEqual(["one"]);

      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([alpha, { ...beta, generation: "gen-2" }], []));
      act(() => FakeEventSource.latest?.emit("agents.changed", { id: "event-1", version: 1, type: "agents.changed", at: "2030-01-02T09:00:00.000Z" }));
      await waitFor(() => expect(store.current.agents.find(item => item.sourceId === "beta")?.generation).toBe("gen-2"));
      expect(store.current.catalogBySource.beta).toBeUndefined();
      vi.mocked(api.agentModels).mockResolvedValueOnce({ models: [{ id: "beta-only", name: "Beta only", provider: "localx", providerLabel: "Local X" }], truncated: false });
      await act(async () => { await store.current.ensureProviderCatalog("localx", "beta"); });
      await act(async () => { release(); await oldRead; });
      expect(store.current.catalogBySource.beta?.localx?.models.map(model => model.id)).toEqual(["beta-only"]);
      expect(store.current.catalogByProvider.localx?.models.map(model => model.id)).toEqual(["one"]);
      expect(store.current.selectedAgent?.sourceId).toBe("alpha");
      expect(vi.mocked(api.agentModels).mock.calls).toEqual([["alpha", "localx", undefined], ["beta", "localx", undefined], ["beta", "localx", undefined]]);
    });

    it("revalidates a provider once its page is older than the catalog lifetime", async () => {
      // Nothing pushes a catalog change, and a live process can gain or lose
      // models without ever restarting -- so generation alone cannot see it.
      seedCatalog("gen-1");
      const store = await renderStore();
      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(api.agentModels).toHaveBeenCalledTimes(1);

      // Fresh: asking again must not put the same page back on the wire.
      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(api.agentModels).toHaveBeenCalledTimes(1);

      const realNow = Date.now;
      const shifted = realNow() + CATALOG_TTL_MS + 1;
      vi.spyOn(Date, "now").mockImplementation(() => shifted);
      try {
        await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      expect(api.agentModels).toHaveBeenCalledTimes(2);
    });

    it("replaces a revalidated page instead of merging a retired model back in", async () => {
      seedCatalog("gen-1");
      const store = await renderStore();
      await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      expect(store.current.catalogByProvider.localx?.models.map((item) => item.id)).toEqual(["one"]);

      vi.mocked(api.agentModels).mockResolvedValue({
        models: [{ id: "two", name: "Two", provider: "localx", providerLabel: "Local X" }],
        truncated: false,
      });
      const shifted = Date.now() + CATALOG_TTL_MS + 1;
      vi.spyOn(Date, "now").mockImplementation(() => shifted);
      try {
        await act(async () => { await store.current.ensureProviderCatalog("localx"); });
      } finally {
        vi.mocked(Date.now).mockRestore();
      }
      expect(store.current.catalogByProvider.localx?.models.map((item) => item.id)).toEqual(["two"]);
    });
  });

  describe("thread override writes", () => {
    const alphaThread = thread("alpha-thread", "alpha");

    const seedOneThread = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
    };

    it("serializes rapid operator choices so the newest one lands last", async () => {
      // Two choices released together raced: by delaying the first PATCH, the
      // newer selection landed first and the older landed last, becoming the
      // conversation's final server and UI state.
      seedOneThread();
      let releaseFirst: (() => void) | undefined;
      const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
      let patches = 0;
      vi.mocked(api.patchThread).mockImplementation(async (_threadId, patch) => {
        patches += 1;
        if (patches === 1) await first;
        return {
          ...alphaThread,
          runModel: null,
          runEffort: "effort" in patch ? patch.effort ?? null : null,
        };
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      act(() => { store.current.setEffort("low"); });
      act(() => { store.current.setEffort("high"); });
      await new Promise((resolve) => { setTimeout(resolve, 0); });
      // The second choice must not be in flight while the first is unresolved.
      expect(api.patchThread).toHaveBeenCalledTimes(1);

      releaseFirst?.();
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(2));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(vi.mocked(api.patchThread).mock.calls.map((call) => call[1])).toEqual([
        { effort: "low" },
        { effort: "high" },
      ]);
      expect(store.current.selectedThread?.runEffort).toBe("high");
    });

    it("lets the next write through after one fails, instead of wedging the queue", async () => {
      // Writes to one conversation are serialized, so a failed one must hand
      // the queue on rather than keep it: every later write to that
      // conversation would be dropped, silently, behind an optimistic UI.
      seedOneThread();
      vi.mocked(api.patchThread)
        .mockRejectedValueOnce(new Error("write failed"))
        .mockResolvedValue({ ...alphaThread, runModel: null, runEffort: "high" });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      act(() => { store.current.setEffort("low"); });
      await waitFor(() => expect(store.current.actionError).toBe("write failed"));

      act(() => { store.current.setEffort("high"); });
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.selectedThread?.runEffort).toBe("high"));
    });

    describe("1M switching on an already-used conversation", () => {
      const ref = "openai-codex:gpt-6.1-sol";
      const used = thread("used-thread", "alpha", { runModel: ref, runEffort: null, runContext1M: null, revision: 4 });
      const seedUsed = () => {
        localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
        localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: used.id }));
        vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha", defaultModel: ref, models: [ref],
          modelOptions: { [ref]: { supportsContext1M: true, context1M: false } } })], [used]));
        vi.mocked(api.threads).mockResolvedValue({ threads: [used] });
        vi.mocked(api.thread).mockResolvedValue(detail(used, "synthetic earlier answer"));
      };
      const flush = async () => { await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); }); };
      const held = () => {
        const releases: (() => void)[] = [];
        let revision = used.revision;
        vi.mocked(api.patchThread).mockImplementation(async (_threadId, patch) => {
          await new Promise<void>((resolve) => { releases.push(resolve); });
          revision += 1;
          return { ...used, revision, runContext1M: patch.context1M ?? null };
        });
        return releases;
      };

      it("keeps the newest choice through an earlier write's answer and a same-revision event", async () => {
        seedUsed();
        const releases = held();
        const store = await renderStore();
        await waitFor(() => expect(store.current.selectedThreadId).toBe(used.id));
        expect(store.current.context1M).toBe(false);

        act(() => { store.current.setContext1M(true); });
        expect(store.current.context1M).toBe(true);
        act(() => { store.current.setContext1M(false); });
        expect(store.current.context1M).toBe(false);
        // An event at the same revision that disagrees with the pending
        // choice used to overwrite it.
        act(() => FakeEventSource.latest?.emit("thread.changed", { version: 1, type: "thread.changed", threadId: used.id,
          at: "2026-08-14T09:00:00.000Z", payload: { thread: { ...used, runContext1M: true } } }));
        expect(store.current.selectedThread?.runContext1M).toBe(false);
        expect(store.current.context1M).toBe(false);
        await waitFor(() => expect(releases).toHaveLength(1));
        // The ON write answers first: it is the server's truth, not the operator's latest choice.
        releases[0]!(); await flush();
        expect(store.current.selectedThread?.runContext1M).toBe(false);
        expect(store.current.context1M).toBe(false);
        await waitFor(() => expect(releases).toHaveLength(2));
        releases[1]!(); await flush();
        expect(vi.mocked(api.patchThread).mock.calls.map((call) => call[1])).toEqual([{ context1M: true }, { context1M: false }]);
        expect(store.current.selectedThread?.runContext1M).toBe(false);
        expect(store.current.context1M).toBe(false);
      });

      it("falls back to the server's answer, not an unlanded earlier choice, when writes fail", async () => {
        seedUsed();
        vi.mocked(api.patchThread)
          .mockRejectedValueOnce(new Error("synthetic write failed"))
          .mockRejectedValueOnce(new Error("synthetic write failed"));
        const store = await renderStore();
        await waitFor(() => expect(store.current.selectedThreadId).toBe(used.id));

        // 1M, then Standard, both refused: the server still inherits the
        // configured window. The second write was issued while 1M was only
        // an optimistic choice; rolling back to that snapshot showed 1M.
        act(() => { store.current.setContext1M(true); });
        act(() => { store.current.setContext1M(false); });
        await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(2));
        await flush();
        expect(store.current.actionError).toBe("synthetic write failed");
        expect(store.current.selectedThread?.runContext1M).toBeNull();
        expect(store.current.context1M).toBe(false);
      });

      it("keeps a landed choice when a later one is refused", async () => {
        seedUsed();
        vi.mocked(api.patchThread)
          .mockResolvedValueOnce({ ...used, revision: 5, runContext1M: true })
          .mockRejectedValueOnce(new Error("synthetic write failed"));
        const store = await renderStore();
        await waitFor(() => expect(store.current.selectedThreadId).toBe(used.id));
        act(() => { store.current.setContext1M(true); });
        act(() => { store.current.setContext1M(false); });
        await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(2));
        await flush();
        expect(store.current.actionError).toBe("synthetic write failed");
        expect(store.current.selectedThread?.runContext1M).toBe(true);
        expect(store.current.context1M).toBe(true);
      });

      it("rolls a lone failed switch back to the inherited window", async () => {
        seedUsed();
        vi.mocked(api.patchThread).mockRejectedValueOnce(new Error("synthetic write failed"));
        const store = await renderStore();
        await waitFor(() => expect(store.current.selectedThreadId).toBe(used.id));
        act(() => { store.current.setContext1M(true); });
        expect(store.current.context1M).toBe(true);
        await waitFor(() => expect(store.current.actionError).toBe("synthetic write failed"));
        expect(store.current.selectedThread?.runContext1M).toBeNull();
        expect(store.current.context1M).toBe(false);
      });

      it("sends after the switch has landed and inherits it rather than naming the window", async () => {
        seedUsed();
        const releases = held();
        vi.mocked(api.submit).mockResolvedValue({ threadId: used.id, submissionId: "synthetic", outcome: "turn" } as Awaited<ReturnType<typeof api.submit>>);
        const store = await renderStore();
        await waitFor(() => expect(store.current.selectedThreadId).toBe(used.id));
        act(() => { store.current.setContext1M(true); });
        let sent!: Promise<void>;
        act(() => { sent = store.current.sendSubmission({ text: "synthetic follow-up", model: store.current.model || undefined }); });
        await flush();
        expect(api.submit).not.toHaveBeenCalled();
        await waitFor(() => expect(releases).toHaveLength(1));
        releases[0]!();
        await act(async () => { await sent; });
        expect(api.submit).toHaveBeenCalledTimes(1);
        expect(vi.mocked(api.submit).mock.calls[0]?.[2]).toEqual({ text: "synthetic follow-up", model: ref });
        expect(store.current.context1M).toBe(true);
      });
    });

    it("does not resurrect a conversation deleted while its write was in flight", async () => {
      // Any response can outlive the conversation it describes -- the write's
      // own result, or the rollback of a failed one. `mergeThreads` re-adds
      // whatever it is handed, so the sidebar showed a conversation the server
      // had already destroyed until the next refresh.
      seedOneThread();
      let releasePatch: (() => void) | undefined;
      const held = new Promise<void>((resolve) => { releasePatch = resolve; });
      vi.mocked(api.patchThread).mockImplementation(async () => {
        await held;
        return { ...alphaThread, runModel: null, runEffort: "low" };
      });
      vi.mocked(api.deleteThread).mockResolvedValue(undefined);

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      act(() => { store.current.setEffort("low"); });
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(1));
      await act(async () => { await store.current.deleteThread("alpha-thread"); });
      expect(store.current.threads.map((item) => item.id)).toEqual([]);

      releasePatch?.();
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
      expect(store.current.threads.map((item) => item.id)).toEqual([]);
    });
  });

  /**
   * Round 4's cluster. Every one of these is the same shape: an operation that
   * FAILS or answers LATE leaves state only the success path knows how to
   * repair. The suite that shipped with the tombstones proved the success paths
   * and the "a later refresh fixes it" paths; none of it fails against the
   * broken failure handlers, which is what makes each of these a repro rather
   * than a regression test.
   */
  describe("failed and late responses repaired where they fail", () => {
    const alphaThread = thread("alpha-thread", "alpha");
    const preferenceKey = preferenceKeyForThread("alpha", "alpha-thread");

    const settle = async () => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    };

    const seedOneThread = (overrides: Partial<AgentSummary> = {}) => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha", ...overrides })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
    };

    /** A DELETE the test releases by hand, either way. */
    const heldDelete = () => {
      let reject: ((error: Error) => void) | undefined;
      let resolve: (() => void) | undefined;
      vi.mocked(api.deleteThread).mockImplementation(async () => {
        await new Promise<void>((ok, no) => { resolve = ok; reject = no; });
      });
      return {
        fail: () => reject?.(new Error("delete failed")),
        succeed: () => resolve?.(),
      };
    };

    /**
     * A full snapshot refresh, the way the console still does one: discovery
     * reported a change, so the bootstrap is re-read. Nothing else asks for a
     * bootstrap any more -- see the event table.
     */
    const refresh = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id,
        version: 1,
        type: "agents.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    };

    /** A listing event naming no conversation: one debounced bucket page. */
    const revalidateThreadList = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("threads.changed", {
        id,
        version: 1,
        type: "threads.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
        });
      });
    };

    it("keeps the legacy run preference when the delete that tombstoned it fails", async () => {
      // P0. The migration marks the key migrated BEFORE any I/O and drops both
      // local values the moment it sees a tombstone. A DELETE that then fails
      // only forgets the tombstone: the server override is still unset, the
      // browser copy is gone, and the key is marked migrated, so nothing --
      // including a reload -- can recover what the operator chose.
      // The agent must ADVERTISE the model, or `validateRunPreference` empties
      // the stored preference on the first render and the repro would pass
      // against the broken code for the wrong reason.
      seedOneThread({ models: ["anthropic:opus-5"], defaultModel: "anthropic:opus-5" });
      localStorage.setItem(RUN_PREFERENCES_STORAGE_KEY, JSON.stringify({
        [preferenceKey]: { model: "anthropic:opus-5", effort: "high" },
      }));
      let releaseMigrationRead: (() => void) | undefined;
      const migrationRead = new Promise<void>((resolve) => { releaseMigrationRead = resolve; });
      let reads = 0;
      vi.mocked(api.thread).mockImplementation(async () => {
        reads += 1;
        // The migration's own confirming read, held open.
        if (reads > 1) await migrationRead;
        return detail(alphaThread, "hello");
      });
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(reads).toBeGreaterThan(1));
      expect(store.current.model).toBe("anthropic:opus-5");

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();
      releaseMigrationRead?.();
      await settle();
      await act(async () => {
        deletion.fail();
        await expect(deleted).rejects.toThrow("delete failed");
      });
      await settle();

      expect(store.current.model).toBe("anthropic:opus-5");
      expect(store.current.effort).toBe("high");
      expect(JSON.parse(localStorage.getItem(RUN_PREFERENCES_STORAGE_KEY) ?? "null"))
        .toEqual({ [preferenceKey]: { model: "anthropic:opus-5", effort: "high" } });
      // It must not have written the operator's choice to the server the delete
      // failed against either -- the conversation is still theirs.
      expect(api.patchThread).not.toHaveBeenCalled();

      // And the adoption has to still be ELIGIBLE. Keeping the values while
      // leaving the key marked migrated would look identical here and still be
      // a one-way door: the preference would stay browser-local for the life of
      // the tab and never reach the conversation.
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        runModel: "anthropic:opus-5",
        runEffort: "high",
      });
      const later = { ...alphaThread, updatedAt: "2026-08-14T09:00:00.000Z" };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", {
          label: "Alpha",
          models: ["anthropic:opus-5"],
          defaultModel: "anthropic:opus-5",
        })],
        [later],
      ));
      await refresh("event-1");
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(
        "alpha-thread",
        { model: "anthropic:opus-5", effort: "high", ifRunConfigUnset: true },
        expect.any(AbortSignal),
      ));
    });

    it("restores a conversation an overlapping refresh dropped when its delete fails", async () => {
      // P1-7. The failure handler forgets the tombstone and nothing else, so a
      // response that arrived DURING the delete -- `refreshNow` fires one on
      // every SSE event -- has already filtered the conversation out of the
      // projection and nobody puts it back. The shipped test injects a LATER
      // SSE before asserting restoration, which proves a future refresh can
      // repair it, not that the failure did.
      seedOneThread();
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();
      // The refresh carries a NEWER projection than the one the delete read.
      // Whatever the failure hands back has to be that one: restoring the
      // delete-time snapshot instead would silently roll a rename back.
      const renamed = { ...alphaThread, title: "Renamed elsewhere", revision: 2 };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [renamed],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [renamed] });
      vi.mocked(api.thread).mockResolvedValue(detail(renamed, "hello"));
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual([]);

      await act(async () => {
        deletion.fail();
        await expect(deleted).rejects.toThrow("delete failed");
      });
      await settle();
      // No further event, and no further refresh: the failure itself repairs.
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
      expect(store.current.threads[0]?.title).toBe("Renamed elsewhere");
      expect(store.current.selectedThreadId).toBe("alpha-thread");
    });

    it("does not start a turn when a run-setting write issued before it failed", async () => {
      // P1-6. Queue settlement collapses fulfilment AND rejection to `void`, so
      // a send waits for a failed reset and then POSTs anyway. A blank
      // selection is omitted from that POST and the server falls back to the
      // conversation's stored override -- exactly the override the reset was
      // clearing.
      seedOneThread();
      let rejectPatch: ((error: Error) => void) | undefined;
      vi.mocked(api.patchThread).mockImplementation(async () => {
        await new Promise<never>((_ok, no) => { rejectPatch = no; });
        throw new Error("unreachable");
      });
      vi.mocked(api.startTurn).mockResolvedValue({
        thread: alphaThread,
        turn: { id: "turn-1", status: "running" },
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      act(() => { store.current.resetRunOverride(); });
      await settle();
      expect(api.patchThread).toHaveBeenCalledTimes(1);

      const sent = store.current.sendTurn({ text: "go" });
      await settle();
      expect(api.startTurn).not.toHaveBeenCalled();

      await act(async () => {
        rejectPatch?.(new Error("reset failed"));
        await expect(sent).rejects.toThrow();
      });
      expect(api.startTurn).not.toHaveBeenCalled();
    });

    it("still starts a turn once a later write supersedes the failed one", async () => {
      // The refusal above must not wedge the composer: a write that SUCCEEDS
      // after a failed one is the operator's newest intent and the server has
      // it, so the next send is honest.
      //
      // The superseding write is HELD across the send deliberately. Released
      // first, the queue drains before `sendTurn` asks, the settle takes its
      // nothing-outstanding path, and the test would pass even if a success
      // never cleared the failure -- which it did, until this held it open.
      seedOneThread();
      let releaseSecond: (() => void) | undefined;
      const second = new Promise<void>((resolve) => { releaseSecond = resolve; });
      let patches = 0;
      vi.mocked(api.patchThread).mockImplementation(async () => {
        patches += 1;
        if (patches === 1) throw new Error("reset failed");
        await second;
        return { ...alphaThread, runModel: null, runEffort: "high" };
      });
      vi.mocked(api.startTurn).mockResolvedValue({
        thread: alphaThread,
        turn: { id: "turn-1", status: "running" },
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      act(() => { store.current.resetRunOverride(); });
      await waitFor(() => expect(store.current.actionError).toBe("reset failed"));
      act(() => { store.current.setEffort("high"); });
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledTimes(2));

      const sent = store.current.sendTurn({ text: "go" });
      await settle();
      expect(api.startTurn).not.toHaveBeenCalled();

      await act(async () => {
        releaseSecond?.();
        await sent;
      });
      expect(api.startTurn).toHaveBeenCalledTimes(1);
    });

    it("does not resurrect a deleted conversation with a late create response", async () => {
      // P1-8. The server commits and emits before the POST answers, so the SSE
      // can expose a conversation the create call has not returned yet. The
      // create then prepends its response with neither `admitThreads` nor a
      // dedup, so a delete made in that window is undone by the create's own
      // answer.
      const fresh = thread("fresh-thread", "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], []));
      vi.mocked(api.threads).mockResolvedValue({ threads: [] });
      vi.mocked(api.thread).mockResolvedValue(detail(fresh, "hello"));
      let releaseCreate: (() => void) | undefined;
      const creation = new Promise<void>((resolve) => { releaseCreate = resolve; });
      vi.mocked(api.createThread).mockImplementation(async () => {
        await creation;
        return fresh;
      });
      vi.mocked(api.deleteThread).mockResolvedValue(undefined);

      const store = await renderStore();
      const pending = store.current.createThread();
      await waitFor(() => expect(store.current.creatingThread).toBe(true));

      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [fresh]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [fresh] });
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual(["fresh-thread"]);

      await act(async () => { await store.current.deleteThread("fresh-thread"); });
      expect(store.current.threads.map((item) => item.id)).toEqual([]);

      await act(async () => {
        releaseCreate?.();
        await expect(pending).rejects.toThrow(/deleted/iu);
      });
      expect(store.current.threads.map((item) => item.id)).toEqual([]);
      expect(store.current.selectedThreadId).toBeNull();
    });

    it("abandons a read the transport never answers, inside the tombstone lifetime", async () => {
      // The tombstone's ten minutes only bounds a late response if the response
      // itself is bounded. Reads had no deadline at all: a bootstrap, a page or
      // a selection fetch on a transport that never answers stayed pending
      // forever, so it could land after its tombstone expired and re-admit a
      // conversation the server had destroyed.
      seedOneThread();
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread], nextCursor: "cursor-1" });
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      // Only a page response carries a cursor; the bootstrap has none, and it
      // is what seeds the sidebar now.
      await revalidateThreadList("event-page");
      expect(store.current.hasMoreThreads).toBe(true);

      // A transport that answers neither the request nor its abort.
      vi.mocked(api.threads).mockImplementation(() => new Promise<never>(() => undefined));
      let settledWith: unknown;
      vi.useFakeTimers();
      try {
        const page = store.current.loadMoreThreads().then(
          () => { settledWith = "resolved"; },
          (error: unknown) => { settledWith = error; },
        );
        for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
        expect(settledWith).toBeUndefined();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_READ_TIMEOUT_MS);
          await page;
        });
      } finally {
        vi.useRealTimers();
      }
      expect(settledWith).toBeInstanceOf(Error);
      expect((settledWith as Error).message).toMatch(/timed out/iu);
      expect(THREAD_READ_TIMEOUT_MS).toBeLessThan(REMOVED_THREAD_TTL_MS);
    });

    it("does not list a conversation twice when its create and its event race", async () => {
      // The same hole without a delete: the SSE admits the conversation, then
      // the create prepends the very same row again.
      const fresh = thread("fresh-thread", "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], []));
      vi.mocked(api.threads).mockResolvedValue({ threads: [] });
      vi.mocked(api.thread).mockResolvedValue(detail(fresh, "hello"));
      let releaseCreate: (() => void) | undefined;
      const creation = new Promise<void>((resolve) => { releaseCreate = resolve; });
      vi.mocked(api.createThread).mockImplementation(async () => {
        await creation;
        return fresh;
      });

      const store = await renderStore();
      const pending = store.current.createThread();
      await settle();

      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [fresh]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [fresh] });
      await refresh("event-1");

      await act(async () => {
        releaseCreate?.();
        await pending;
      });
      expect(store.current.threads.map((item) => item.id)).toEqual(["fresh-thread"]);
      expect(store.current.selectedThreadId).toBe(fresh.id);
      expect(store.current.creatingThread).toBe(false);
    });
  });

  /**
   * Round 5's cluster, and all one shape: the repair round 4 added treats a
   * FAILED delete as proof that nothing happened and that nothing has moved
   * since. A failed request proves neither. It proves the answer did not
   * arrive.
   */
  describe("failed deletes reconciled rather than assumed", () => {
    const alphaThread = thread("alpha-thread", "alpha");

    const settle = async () => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    };

    const seedOneThread = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
    };

    const heldDelete = () => {
      let reject: ((error: Error) => void) | undefined;
      vi.mocked(api.deleteThread).mockImplementation(async () => {
        await new Promise<void>((_ok, no) => { reject = no; });
      });
      return { fail: (error: Error) => reject?.(error) };
    };

    /**
     * A full snapshot refresh, the way the console still does one: discovery
     * reported a change, so the bootstrap is re-read. Nothing else asks for a
     * bootstrap any more -- see the event table.
     */
    const refresh = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id,
        version: 1,
        type: "agents.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    };

    // Two shapes of the same non-answer: a lost answer, and one the far side of
    // the server produced itself. Neither says the delete was not applied.
    it.each([
      ["a request that never answered", () => new Error("The web console request timed out.")],
      ["a gateway that answered for the server", () => new ApiError("Bad gateway", 502)],
    ] as const)(
      "does not resurrect a conversation the server deleted before %s failed",
      async (_label, failure) => {
      // P1-3. The server COMMITS the row deletion and only then awaits
      // attachment cleanup and emits its invalidations, so a rejection can
      // arrive after the delete is authoritative -- a proxy that dropped the
      // answer, or this console's own deadline. Restoring on every rejection
      // therefore puts back a conversation the server no longer has, over an
      // authoritative refresh that had already removed it.
      //
      // The deleted conversation is NOT the selected one, deliberately: a
      // refresh reads the selected conversation alongside the bootstrap and
      // discards both if that read fails, so a server that has genuinely
      // deleted the SELECTED conversation cannot deliver the authoritative
      // refresh this defect needs. Deleting a second conversation reproduces it
      // with every response consistent with a server that committed.
      const gammaThread = thread("gamma-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread, gammaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread, gammaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("gamma-thread");
      await settle();

      // The server has committed: the row is gone from every later response,
      // and a read of it is answered "not found".
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockImplementation(async (id: string) => {
        if (id !== "alpha-thread") {
          throw new ApiError("Conversation not found.", 404, "thread_not_found");
        }
        return detail(alphaThread, "hello");
      });
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);

      let settledWith: "resolved" | "rejected" = "resolved";
      await act(async () => {
        deletion.fail(failure());
        await deleted.catch(() => { settledWith = "rejected"; });
      });
      await settle();

      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
      expect(store.current.selectedThreadId).toBe("alpha-thread");
      // Reconciliation ASKED the server and was told the conversation is gone,
      // so the operator gets the outcome they asked for rather than an error
      // beside a sidebar that already agrees with the server.
      expect(settledWith).toBe("resolved");
      expect(store.current.actionError).toBeNull();
    },
    );

    it("leaves an unreconcilable delete to the server instead of guessing", async () => {
      // The third state, and the one a boolean cannot hold: the delete failed
      // AND the read that would settle what happened failed too. Restoring is a
      // guess that can resurrect a deleted conversation; keeping the tombstone
      // is a guess that hides a live one for its whole lifetime. So neither --
      // drop the tombstone, assert nothing, and let the server's next answer
      // decide.
      seedOneThread();
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();
      // A refresh answers while the tombstone stands, so the projection has
      // already dropped the conversation -- which is what makes restoring it a
      // decision rather than a no-op.
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual([]);

      // The transport is down for the reconciling read as well.
      vi.mocked(api.thread).mockRejectedValue(new Error("The web console request timed out."));
      await act(async () => {
        deletion.fail(new Error("The web console request timed out."));
        await expect(deleted).rejects.toThrow(/timed out/iu);
      });
      await settle();

      expect(store.current.threads.map((item) => item.id)).toEqual([]);
      expect(store.current.actionError).toMatch(/timed out/iu);

      // The tombstone is gone, so the next authoritative answer is obeyed
      // either way: still there means still there.
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      await refresh("event-2");
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
    });

    it("restores the selection a failed delete lost to an automatic one", async () => {
      // P1-4a. `selectedThreadRef.current === null` was standing in for "the
      // operator has not chosen anything since". A bootstrap that answered
      // while the conversation was tombstoned re-resolves the selection to a
      // surviving conversation, so the ref is not null -- and the repair the
      // failure owes the operator is skipped.
      const betaThread = thread("beta-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread, betaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread, betaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();
      await refresh("event-1");
      expect(store.current.selectedThreadId).toBe("beta-thread");

      await act(async () => {
        // 409: the server refused before it touched anything.
        deletion.fail(new ApiError("Cancel the active turn before deleting this conversation.", 409, "turn_active"));
        await expect(deleted).rejects.toBeInstanceOf(ApiError);
      });
      await settle();

      expect(store.current.threads.map((item) => item.id).sort())
        .toEqual(["alpha-thread", "beta-thread"]);
      expect(store.current.selectedThreadId).toBe("alpha-thread");
    });

    it("leaves a selection the operator moved alone when a delete fails", async () => {
      // P1-4b. The same null check the other way: the operator deliberately
      // switched to another agent, so the ref IS null -- and the repair put
      // Alpha's conversation id back under Beta, which every later model action
      // then targets while the console shows Beta's capabilities.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();
      act(() => { store.current.selectAgent("beta"); });
      await settle();
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBeNull();

      await act(async () => {
        deletion.fail(new ApiError("Archive the conversation before deleting it.", 409, "thread_not_archived"));
        await expect(deleted).rejects.toBeInstanceOf(ApiError);
      });
      await settle();

      // The conversation comes back -- the delete was refused -- but the
      // operator's own choice of where to be outranks the repair.
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBeNull();
    });

    it("restores the newest suppressed projection, not the last one to arrive", async () => {
      // P1-5. "Newest" meant "last response received". Responses arrive out of
      // order, so a delayed older projection overwrote a newer one and the
      // restore rolled back a title, an archive state or a run override the
      // server had already accepted.
      seedOneThread();
      const deletion = heldDelete();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();

      const revisionThree = { ...alphaThread, title: "Renamed again", revision: 3 };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [revisionThree],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [revisionThree] });
      await refresh("event-1");

      // A response issued BEFORE that one, answered after it.
      const revisionTwo = { ...alphaThread, title: "Renamed once", revision: 2 };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [revisionTwo],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [revisionTwo] });
      await refresh("event-2");

      await act(async () => {
        deletion.fail(new ApiError("Cancel the active turn before deleting this conversation.", 409, "turn_active"));
        await expect(deleted).rejects.toBeInstanceOf(ApiError);
      });
      await settle();

      expect(store.current.threads.map((item) => item.title)).toEqual(["Renamed again"]);
      expect(store.current.threads[0]?.revision).toBe(3);
    });
  });

  /**
   * Round 6's cluster, and all one shape: RECONCILIATION WAS TREATED AS
   * AUTHORITATIVE WHEN IT CANNOT BE.
   *
   * A follow-up GET is not a linearization point while the original DELETE is
   * still on the wire, and a refusal only describes the request -- never the
   * conversation as it stands now, which another client may have removed while
   * the answer was in flight.
   */
  describe("reconcileFailedDelete", () => {
    const alphaThread = thread("alpha-thread", "alpha");
    const landed = (landing: RequestLanding) => Promise.resolve(landing);

    it("withholds a refusal when the failure was not an ANSWER, and reports the row", async () => {
      // A `fetch` rejection that is not an answer says this client lost the
      // exchange, not that the server is done with the request -- so the read
      // below is not a linearization point and the row it saw may be removed a
      // millisecond later. The row is still worth reporting: it is the freshest
      // thing the server has said and the caller repairs its projection from
      // it. The VERDICT is what may not be claimed.
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));

      const outcome = await reconcileFailedDelete(
        "alpha-thread",
        landed({ outcome: "failed", error: new TypeError("Failed to fetch") }),
      );

      expect(outcome.verdict).toBe("unknown");
      expect(outcome.thread?.id).toBe("alpha-thread");
    });

    it("withholds it for a gateway that answered for a server it never reached", async () => {
      // A 502 is an answer from the wrong machine. `classifyDeleteFailure`
      // already refuses to read it as the server's, and reconciliation must not
      // put it back by treating a sighting as the missing proof.
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));

      const outcome = await reconcileFailedDelete(
        "alpha-thread",
        landed({ outcome: "failed", error: new ApiError("Bad gateway", 502) }),
      );

      expect(outcome.verdict).toBe("unknown");
      expect(outcome.thread?.id).toBe("alpha-thread");
    });

    it("calls it a refusal when the server answered with a code it publishes", async () => {
      // The two-sided test, both sides satisfied: the server ANSWERED that it
      // refused, and a read issued after that still found the row.
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));

      const outcome = await reconcileFailedDelete(
        "alpha-thread",
        landed({
          outcome: "failed",
          error: new ApiError("Cancel the active turn first.", 409, "turn_active"),
        }),
      );

      expect(outcome.verdict).toBe("refused");
      expect(outcome.thread?.id).toBe("alpha-thread");
    });

    it("still reads an affirmative not-found as applied, however the request failed", async () => {
      // The one thing a read CAN settle on its own: the row is gone, so the
      // postcondition the operator asked for holds however it got there.
      vi.mocked(api.thread).mockRejectedValue(
        new ApiError("Conversation not found.", 404, "thread_not_found"),
      );

      const outcome = await reconcileFailedDelete(
        "alpha-thread",
        landed({ outcome: "failed", error: new TypeError("Failed to fetch") }),
      );

      expect(outcome.verdict).toBe("applied");
      expect(outcome.thread).toBeUndefined();
    });
  });

  describe("delete reconciliation ordered against what is still outstanding", () => {
    const alphaThread = thread("alpha-thread", "alpha");
    const gammaThread = thread("gamma-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });

    /** A message in the open conversation: one read of that conversation. */
    const refreshSelected = async (id: string, threadId: string) => {
      act(() => FakeEventSource.latest?.emit("message.changed", {
        id,
        version: 1,
        type: "message.changed",
        at: "2026-08-14T09:00:00.000Z",
        threadId,
        payload: { messageId: "message-hello", updatedAt: "2026-08-14T09:00:00.000Z" },
      }));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    };

    const settle = async () => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });
    };

    /**
     * A full snapshot refresh, the way the console still does one: discovery
     * reported a change, so the bootstrap is re-read. Nothing else asks for a
     * bootstrap any more -- see the event table.
     */
    const refresh = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id,
        version: 1,
        type: "agents.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    };

    /** A listing event naming no conversation: one debounced bucket page. */
    const revalidateThreadList = async (id: string) => {
      act(() => FakeEventSource.latest?.emit("threads.changed", {
        id,
        version: 1,
        type: "threads.changed",
        at: "2026-08-14T09:00:00.000Z",
      }));
      await act(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
        });
      });
    };

    const seedTwoThreads = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread, gammaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread, gammaThread] });
      vi.mocked(api.thread).mockImplementation(async (id: string) =>
        detail(id === "gamma-thread" ? gammaThread : alphaThread, "hello"));
    };

    /** The conversation is gone server-side, whoever removed it. */
    const serverHasOnlyAlpha = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alphaThread] });
      vi.mocked(api.thread).mockImplementation(async (id: string) => {
        if (id !== "alpha-thread") {
          throw new ApiError("Conversation not found.", 404, "thread_not_found");
        }
        return detail(alphaThread, "hello");
      });
    };

    /**
     * A DELETE that behaves the way `fetch` does under a deadline: the abort
     * rejects THIS CALLER at once, and the request it already transmitted goes
     * on running through the proxy and the server.
     *
     * A mock that ignores the signal and stays pending until it is resolved by
     * hand asserts a state production `fetch` cannot be in after an abort, so
     * it cannot test what an abort does -- it tests a transport that has none.
     */
    const deleteStillRunningAfterAbort = () => {
      let finish: (() => void) | undefined;
      const onServer = new Promise<void>((resolve) => { finish = resolve; });
      vi.mocked(api.deleteThread).mockImplementation(async (_threadId, signal) =>
        new Promise<void>((resolve, reject) => {
          // The server keeps going whatever this caller does about it.
          void onServer.then(resolve);
          if (signal === undefined) return;
          const abort = () => {
            reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
        }));
      return { finishOnServer: () => { finish?.(); } };
    };

    it("does not restore a conversation another client deleted while the refusal was in flight", async () => {
      // P1-1a. A 4xx short-circuits reconciliation entirely, so a DELAYED
      // refusal is applied to a projection that has moved underneath it. The
      // refusal is true about the request -- the server refused it before it
      // touched anything -- and says nothing about a row another client has
      // since removed.
      seedTwoThreads();
      let refuse: ((error: unknown) => void) | undefined;
      vi.mocked(api.deleteThread).mockImplementation(async () => {
        await new Promise<void>((_ok, no) => { refuse = no; });
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("gamma-thread");
      await settle();

      serverHasOnlyAlpha();
      await refresh("event-1");
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);

      let settledWith: "resolved" | "rejected" = "resolved";
      await act(async () => {
        refuse?.(new ApiError(
          "Cancel the active turn before deleting this conversation.",
          409,
          "turn_active",
        ));
        await deleted.catch(() => { settledWith = "rejected"; });
      });
      await settle();

      // Reconciled: the read that follows the refusal is answered "not found",
      // so the postcondition the operator asked for holds however it got there.
      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
      expect(settledWith).toBe("resolved");
      expect(store.current.actionError).toBeNull();
    });

    it("asserts nothing about a delete its own deadline abandoned", async () => {
      // P1-1. Waiting for the request to settle was the right shape, but the
      // thing waited on was the BROWSER promise, and the deadline's signal goes
      // straight to `fetch`: an abort rejects it the instant it is seen, while
      // the DELETE it already transmitted is still running server-side. So the
      // promise settling said "finished" when all that happened was that this
      // caller stopped listening. The reconciling read went out anyway, saw the
      // row, called the delete refused -- and the DELETE then removed it.
      //
      // Abandoning a request destroys the only evidence there was. `unknown`,
      // and a refresh, is the whole of what is left to say.
      seedTwoThreads();
      const server = deleteStillRunningAfterAbort();

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        // Settled-with is captured at issue, not awaited later: a rejection
        // nothing is listening for yet is an unhandled rejection.
        const deleted = store.current.deleteThread("gamma-thread")
          .then(() => "resolved" as const, () => "rejected" as const);
        await act(async () => { await vi.advanceTimersByTimeAsync(THREAD_WRITE_TIMEOUT_MS + 1); });

        // The abort has rejected the browser promise and the DELETE is still on
        // the wire. Nothing may be read ABOUT this conversation on the strength
        // of that: such a read cannot order itself against the delete.
        expect(vi.mocked(api.thread).mock.calls.map(([id]) => id)).not.toContain("gamma-thread");

        // The server finishes the delete it was already doing.
        serverHasOnlyAlpha();
        let settledWith: "resolved" | "rejected" | undefined;
        await act(async () => {
          server.finishOnServer();
          await vi.advanceTimersByTimeAsync(400);
          settledWith = await deleted;
        });

        // Reported as the failure it was, and the row left the sidebar because
        // the queued refresh asked the server -- not because the console
        // guessed which way an abandoned request had gone.
        expect(settledWith).toBe("rejected");
        expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks the server once however many times the operator asks for one delete", async () => {
      // P2. The delete button stays enabled while its request is outstanding --
      // which is exactly when an operator clicks it again -- and every re-entry
      // took out a SECOND tombstone for the same row. `remember` replaces the
      // entry it finds, so the second ask discarded the newest projection the
      // first had recorded, and whichever ask reconciled first then released or
      // forgot a tombstone the other was still relying on, with its DELETE
      // still on the wire.
      seedTwoThreads();
      const refusals: ((error: unknown) => void)[] = [];
      vi.mocked(api.deleteThread).mockImplementation(async () => {
        await new Promise<void>((_ok, no) => { refusals.push(no); });
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const first = store.current.deleteThread("gamma-thread");
      await settle();
      const second = store.current.deleteThread("gamma-thread");
      await settle();

      // One conversation, one delete. Asking twice is one intent.
      expect(refusals).toHaveLength(1);

      const refusal = new ApiError(
        "Cancel the active turn before deleting this conversation.",
        409,
        "turn_active",
      );
      await act(async () => {
        for (const refuse of refusals) refuse(refusal);
        await expect(first).rejects.toBe(refusal);
        // The second ask is answered by the delete it joined, not by one of
        // its own.
        await expect(second).rejects.toBe(refusal);
      });
      await settle();

      expect(store.current.threads.map((item) => item.id).sort())
        .toEqual(["alpha-thread", "gamma-thread"]);

      // Refused, not applied -- so the conversation is still there and still
      // deletable. Nothing may outlive the request it stood for.
      const again = store.current.deleteThread("gamma-thread");
      await settle();
      expect(refusals).toHaveLength(2);
      await act(async () => {
        refusals[1]?.(refusal);
        await expect(again).rejects.toBe(refusal);
      });
      await settle();
    });

    it("calls a delete that never settles unknown rather than reading past it", async () => {
      // The bound this fix accepts and does not hide: a transport that neither
      // answers nor releases the request leaves NOTHING to linearize against,
      // so the console asserts nothing at all -- no tombstone, no restore, no
      // claim about the server.
      seedTwoThreads();
      vi.mocked(api.deleteThread).mockImplementation(async () => {
        await new Promise<void>(() => undefined);
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const deleted = store.current.deleteThread("gamma-thread")
          .then(() => "resolved" as const, () => "rejected" as const);
        let settledWith: "resolved" | "rejected" | undefined;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_WRITE_TIMEOUT_MS + 1);
          await vi.advanceTimersByTimeAsync(THREAD_WRITE_TIMEOUT_MS + 1);
          settledWith = await deleted;
        });

        expect(settledWith).toBe("rejected");
        expect(vi.mocked(api.thread).mock.calls.map(([id]) => id)).not.toContain("gamma-thread");
        // Nothing answered while the tombstone stood, so the projection is
        // still the last thing the server actually said.
        expect(store.current.threads.map((item) => item.id).sort())
          .toEqual(["alpha-thread", "gamma-thread"]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never re-admits a page its delete outran, even once the tombstone is dropped", async () => {
      // P1-2a. The tombstone filters while it stands and is dropped the moment
      // a delete proves unreconcilable -- so a read issued BEFORE the delete,
      // answered after that, walks straight back into the projection over the
      // refresh that had just removed the row.
      const selected = thread("selected-thread", "alpha");
      const stale = thread("stale-thread", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [selected, stale],
      ));
      vi.mocked(api.thread).mockImplementation(async (id: string) => {
        if (id === "stale-thread") throw new Error("The web console request timed out.");
        return detail(selected, "hello");
      });
      vi.mocked(api.threads).mockImplementation(async (_sourceId, archived) => archived
        ? { threads: [stale], nextCursor: "cursor-1" }
        : { threads: [selected] });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("selected-thread"));
      act(() => { store.current.setShowArchived(true); });
      // The archived bucket arrives with the bootstrap, which carries no
      // cursor: a page response is what tells the sidebar there is more.
      await revalidateThreadList("event-page");
      await waitFor(() => expect(store.current.hasMoreThreads).toBe(true));

      // The operator scrolls the archived list: an older page goes out, and is
      // still on the wire when the delete is issued.
      let releasePage: (() => void) | undefined;
      const heldPage = new Promise<void>((resolve) => { releasePage = resolve; });
      vi.mocked(api.threads).mockImplementation(async () => {
        await heldPage;
        return { threads: [stale] };
      });
      const olderPage = store.current.loadMoreThreads();
      await settle();

      vi.mocked(api.deleteThread).mockRejectedValue(new Error("The web console request timed out."));
      await act(async () => {
        await expect(store.current.deleteThread("stale-thread")).rejects.toThrow(/timed out/iu);
      });
      // Unreconcilable, so the tombstone is dropped and a refresh is queued.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [selected],
      ));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
      expect(store.current.threads.map((item) => item.id)).toEqual(["selected-thread"]);

      await act(async () => {
        releasePage?.();
        await olderPage;
      });

      expect(store.current.threads.map((item) => item.id)).toEqual(["selected-thread"]);
    });

    it("keeps the fence when the row outlived a delete the server never answered", async () => {
      // The abandoned case, one door along. `fetch` also rejects on a reset
      // connection or a proxy that dropped the socket, and neither of those is
      // an ANSWER: the DELETE this console transmitted may still be running.
      // The reconciling read then sees the row -- proving only that it existed
      // at that instant -- and calling that a REFUSAL dropped the fence. The
      // delete commits, the refresh removes the row, and the page issued before
      // the delete walks the conversation straight back into the sidebar.
      const selected = thread("selected-thread", "alpha");
      const stale = thread("stale-thread", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [selected, stale],
      ));
      // The row is STILL THERE when the reconciliation asks -- which is the
      // whole point: the sighting is true, and it is not a promise.
      vi.mocked(api.thread).mockImplementation(async (id: string) =>
        detail(id === "stale-thread" ? stale : selected, "hello"));
      vi.mocked(api.threads).mockImplementation(async (_sourceId, archived) => archived
        ? { threads: [stale], nextCursor: "cursor-1" }
        : { threads: [selected] });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("selected-thread"));
      act(() => { store.current.setShowArchived(true); });
      // The archived bucket arrives with the bootstrap, which carries no
      // cursor: a page response is what tells the sidebar there is more.
      await revalidateThreadList("event-page");
      await waitFor(() => expect(store.current.hasMoreThreads).toBe(true));

      // An older archived page goes out, and is still on the wire when the
      // delete is issued.
      let releasePage: (() => void) | undefined;
      const heldPage = new Promise<void>((resolve) => { releasePage = resolve; });
      vi.mocked(api.threads).mockImplementation(async () => {
        await heldPage;
        return { threads: [stale] };
      });
      const olderPage = store.current.loadMoreThreads();
      await settle();

      // A transport rejection, NOT an ApiError: no server ever answered this.
      vi.mocked(api.deleteThread).mockRejectedValue(new TypeError("Failed to fetch"));
      await act(async () => {
        await expect(store.current.deleteThread("stale-thread")).rejects.toThrow(/failed to fetch/iu);
      });
      await settle();

      // The DELETE was running all along and has now committed server-side, so
      // the authoritative refresh removes the row.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [selected],
      ));
      vi.mocked(api.thread).mockImplementation(async (id: string) => {
        if (id !== "selected-thread") {
          throw new ApiError("Conversation not found.", 404, "thread_not_found");
        }
        return detail(selected, "hello");
      });
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
      expect(store.current.threads.map((item) => item.id)).toEqual(["selected-thread"]);

      await act(async () => {
        releasePage?.();
        await olderPage;
      });

      expect(store.current.threads.map((item) => item.id)).toEqual(["selected-thread"]);
    });

    it("restores the newest projection a tombstoned DETAIL carried, not the newest listing", async () => {
      // P1-2b. The detail paths drop a tombstoned projection instead of
      // recording it, so the newest thing this tab ever saw about the
      // conversation is not what a failed delete hands back -- and the
      // reconciling read is not a floor either: it is one more response, and
      // responses do not arrive in the order the server produced them.
      const revisionOne = thread("alpha-thread", "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [revisionOne],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [revisionOne] });
      vi.mocked(api.thread).mockResolvedValue(detail(revisionOne, "hello"));
      let refuse: ((error: unknown) => void) | undefined;
      vi.mocked(api.deleteThread).mockImplementation(async () => {
        await new Promise<void>((_ok, no) => { refuse = no; });
      });

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      const deleted = store.current.deleteThread("alpha-thread");
      await settle();

      // A refresh lands while the tombstone stands: its LISTING still carries
      // the pre-rename row, its DETAIL carries the rename.
      const revisionThree = { ...revisionOne, title: "Renamed thrice", revision: 3 };
      vi.mocked(api.thread).mockResolvedValue(detail(revisionThree, "hello"));
      // The DETAIL read first: the bootstrap re-resolves the selection off a
      // conversation its listing no longer carries, and an unselected
      // conversation is not read.
      await refreshSelected("event-1", "alpha-thread");
      await refresh("event-2");

      // The reconciling read is answered by a lagging replica.
      const revisionTwo = { ...revisionOne, title: "Renamed twice", revision: 2 };
      vi.mocked(api.thread).mockResolvedValue(detail(revisionTwo, "hello"));

      await act(async () => {
        refuse?.(new ApiError(
          "Cancel the active turn before deleting this conversation.",
          409,
          "turn_active",
        ));
        await expect(deleted).rejects.toBeInstanceOf(ApiError);
      });
      await settle();

      expect(store.current.threads.map((item) => item.revision)).toEqual([3]);
      expect(store.current.threads[0]?.title).toBe("Renamed thrice");
    });
  });

  /**
   * One bucket per bootstrap.
   *
   * A bootstrap used to carry EVERY agent's conversations -- 187 KB of a 219 KB
   * payload on a 13-agent fleet -- and the sidebar then re-read the one bucket
   * it actually shows. It now asks for that bucket and nothing else, which
   * makes every other bucket something to go and fetch.
   */
  describe("one bucket per bootstrap", () => {
    const alphaThread = thread("alpha-thread", "alpha");
    const olderAlpha = thread("older-alpha", "alpha", { updatedAt: "2026-07-16T09:00:00.000Z" });
    const betaThread = thread("beta-thread", "beta");
    let eventSequence = 0;

    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `bucket-event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-08-14T09:00:00.000Z",
        ...extra,
      }));
    };

    const quiet = async (ms = 400) => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
    };

    const openOnAlpha = async (
      threads: readonly ThreadSummary[] = [alphaThread],
      scope: { readonly threadsSourceId?: string | null; readonly threadsNextCursor?: string | null } = {},
    ) => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        threads,
        undefined,
        { threadsSourceId: "alpha", ...scope },
      ));
      vi.mocked(api.thread).mockImplementation(async (threadId) => detail(
        [alphaThread, olderAlpha, betaThread].find((item) => item.id === threadId) ?? alphaThread,
        "hello",
      ));
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedAgentId).toBe("alpha"));
      return store;
    };

    it("asks for the bucket it is about to show, and pages it from the cursor it came with", async () => {
      const store = await openOnAlpha([alphaThread], { threadsNextCursor: "cursor-1" });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledWith(expect.any(AbortSignal), {
        sourceId: "alpha",
        archived: false,
        limit: THREAD_PAGE_LIMIT,
        scope: "chats",
      });
      // The bucket the bootstrap carried is not re-read...
      expect(api.threads).not.toHaveBeenCalled();
      // ...and it arrives with the cursor that makes "load more" work on it.
      expect(store.current.hasMoreThreads).toBe(true);
      vi.mocked(api.threads).mockResolvedValue({ threads: [olderAlpha] });
      await act(async () => { await store.current.loadMoreThreads(); });
      expect(api.threads).toHaveBeenCalledWith("alpha", false, "cursor-1", expect.any(AbortSignal), THREAD_PAGE_LIMIT);
      expect(store.current.visibleThreads.map((item) => item.id))
        .toEqual(["alpha-thread", "older-alpha"]);
    });

    it("fetches the bucket an agent switch lands on instead of another bootstrap", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.visibleThreads.map((item) => item.id))
        .toEqual(["beta-thread"]));
      await quiet();

      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(api.threads).toHaveBeenCalledWith("beta", false, undefined, expect.any(AbortSignal), THREAD_PAGE_LIMIT);
      // The page is what resolves the conversation to open: the bootstrap no
      // longer carries the other agents' rows for `selectAgent` to look in.
      expect(store.current.selectedThreadId).toBe("beta-thread");
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("keeps a current bucket rejection visible when its known transcript settles first", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      emit("thread.changed", {
        threadId: betaThread.id,
        payload: { thread: betaThread },
      });
      await waitFor(() => expect(store.current.threads.some((item) => item.id === betaThread.id)).toBe(true));

      let resolveTranscript!: (value: ThreadDetail) => void;
      let rejectBucket!: (error: Error) => void;
      vi.mocked(api.thread).mockImplementation((threadId) => threadId === betaThread.id
        ? new Promise((resolve) => { resolveTranscript = resolve; })
        : Promise.resolve(detail(alphaThread, "alpha")));
      vi.mocked(api.threads).mockImplementation(() => new Promise((_resolve, reject) => {
        rejectBucket = reject;
      }));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(api.thread).toHaveBeenCalledWith(betaThread.id, expect.any(AbortSignal)));
      await act(async () => { resolveTranscript(detail(betaThread, "beta transcript")); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();

      await act(async () => { rejectBucket(new Error("beta conversations unavailable")); });
      await waitFor(() => expect(store.current.actionError).toBe("beta conversations unavailable"));
      expect(store.current.detail?.thread.id).toBe(betaThread.id);
      expect(store.current.selectionError).toBeNull();
      expect(store.current.threadListError).toBe("beta conversations unavailable");
      expect(store.current.selectionLoading).toBe(false);

      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      act(() => { store.current.retryThreadList(); });
      await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.threadListError).toBeNull());
      expect(store.current.actionError).toBeNull();
      expect(store.current.detail?.thread.id).toBe(betaThread.id);
      expect(vi.mocked(api.thread).mock.calls.filter(([threadId]) => threadId === betaThread.id))
        .toHaveLength(1);
    });

    it("does not misclassify an early current bucket rejection as a transcript failure", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      emit("thread.changed", {
        threadId: betaThread.id,
        payload: { thread: betaThread },
      });
      await waitFor(() => expect(store.current.threads.some((item) => item.id === betaThread.id)).toBe(true));

      let resolveTranscript!: (value: ThreadDetail) => void;
      let rejectBucket!: (error: Error) => void;
      vi.mocked(api.thread).mockImplementation((threadId) => threadId === betaThread.id
        ? new Promise((resolve) => { resolveTranscript = resolve; })
        : Promise.resolve(detail(alphaThread, "alpha")));
      vi.mocked(api.threads).mockImplementation(() => new Promise((_resolve, reject) => {
        rejectBucket = reject;
      }));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(api.thread).toHaveBeenCalledWith(betaThread.id, expect.any(AbortSignal)));
      await act(async () => { rejectBucket(new Error("beta conversations unavailable")); });
      await waitFor(() => expect(store.current.actionError).toBe("beta conversations unavailable"));
      expect(store.current.selectionError).toBeNull();
      expect(store.current.threadListError).toBe("beta conversations unavailable");
      expect(store.current.selectionLoading).toBe(true);

      await act(async () => { resolveTranscript(detail(betaThread, "beta transcript")); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      expect(store.current.selectionError).toBeNull();
      expect(store.current.threadListError).toBe("beta conversations unavailable");
      expect(store.current.selectionLoading).toBe(false);

      vi.mocked(api.patchAgent).mockRejectedValueOnce(new Error("newer pin failure"));
      await act(async () => {
        await expect(store.current.setAgentPinned("beta", true)).rejects.toThrow("newer pin failure");
      });
      expect(store.current.actionError).toBe("newer pin failure");

      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      act(() => { store.current.retryThreadList(); });
      await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.threadListError).toBeNull());
      expect(store.current.actionError).toBe("newer pin failure");
      expect(vi.mocked(api.thread).mock.calls.filter(([threadId]) => threadId === betaThread.id))
        .toHaveLength(1);
    });

    it("ignores a known-thread bucket rejection after a newer agent selection", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      emit("thread.changed", {
        threadId: betaThread.id,
        payload: { thread: betaThread },
      });
      await waitFor(() => expect(store.current.threads.some((item) => item.id === betaThread.id)).toBe(true));

      let rejectBucket!: (error: Error) => void;
      vi.mocked(api.threads).mockImplementation(() => new Promise((_resolve, reject) => {
        rejectBucket = reject;
      }));
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === betaThread.id
        ? detail(betaThread, "beta transcript")
        : detail(alphaThread, "alpha transcript"));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      act(() => { store.current.selectAgent("alpha"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));

      await act(async () => { rejectBucket(new Error("stale beta conversations failure")); });
      await quiet();
      expect(store.current.selectedAgentId).toBe("alpha");
      expect(store.current.threadListError).toBeNull();
      expect(store.current.selectionError).toBeNull();
      expect(store.current.actionError).toBeNull();
    });

    it("keeps a cold agent switch loading and blocks implicit conversation creation", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let resolveBeta!: (page: { readonly threads: readonly ThreadSummary[] }) => void;
      vi.mocked(api.threads).mockImplementation(() => new Promise((resolve) => {
        resolveBeta = resolve;
      }));
      const createCalls = vi.mocked(api.createThread).mock.calls.length;
      const turnCalls = vi.mocked(api.startTurn).mock.calls.length;

      act(() => { store.current.selectAgent("beta"); });

      await waitFor(() => expect(store.current.selectionLoading).toBe(true));
      expect(store.current.selectedThreadId).toBeNull();
      await expect(store.current.createThread()).rejects.toThrow(/finish loading/iu);
      await expect(store.current.sendTurn({ text: "must not escape" })).rejects.toThrow(/finish loading/iu);
      expect(api.createThread).toHaveBeenCalledTimes(createCalls);
      expect(api.startTurn).toHaveBeenCalledTimes(turnCalls);

      await act(async () => { resolveBeta({ threads: [betaThread] }); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("beta-thread"));
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.actionError).toBeNull();
    });

    it("coalesces a cold B to A to B switch while only the newest visit consumes it", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let resolveBeta!: (page: { readonly threads: readonly ThreadSummary[] }) => void;
      vi.mocked(api.threads).mockImplementation(() => new Promise((resolve) => {
        resolveBeta = resolve;
      }));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectionLoading).toBe(true));
      act(() => { store.current.selectAgent("alpha"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectionLoading).toBe(true));

      expect(api.threads).toHaveBeenCalledTimes(1);
      await act(async () => { resolveBeta({ threads: [betaThread] }); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("beta-thread"));
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBe("beta-thread");
      expect(store.current.selectionLoading).toBe(false);
      expect(api.threads).toHaveBeenCalledTimes(1);
    });

    it("keeps a failed current cold bucket explicit after its notice expires", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads).mockRejectedValue(new Error("bucket unavailable"));
      const createCalls = vi.mocked(api.createThread).mock.calls.length;
      const turnCalls = vi.mocked(api.startTurn).mock.calls.length;
      const liveInputCalls = vi.mocked(api.liveInput).mock.calls.length;

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.actionError).toBe("bucket unavailable"));
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBe("bucket unavailable");
      expect(api.threads).toHaveBeenCalledTimes(1);

      act(() => { store.current.clearActionError(); });
      expect(store.current.actionError).toBeNull();
      expect(store.current.selectionError).toBe("bucket unavailable");
      await expect(store.current.createThread()).rejects.toThrow(/retry or switch/iu);
      await expect(store.current.sendTurn({ text: "must not escape" })).rejects.toThrow(/retry or switch/iu);
      await expect(store.current.sendLiveInput("must not escape live")).rejects.toThrow(/retry or switch/iu);
      expect(api.createThread).toHaveBeenCalledTimes(createCalls);
      expect(api.startTurn).toHaveBeenCalledTimes(turnCalls);
      expect(api.liveInput).toHaveBeenCalledTimes(liveInputCalls);
    });

    it("retries a failed current cold bucket through its owned recovery action", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads)
        .mockRejectedValueOnce(new Error("bucket unavailable"))
        .mockResolvedValueOnce({ threads: [betaThread] });

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectionError).toBe("bucket unavailable"));

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      expect(store.current.selectionError).toBeNull();
      expect(store.current.actionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
      expect(api.threads).toHaveBeenCalledTimes(2);
    });

    it("keeps a cold bucket owned through repeated transcript failure and explicit retry", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      let betaReads = 0;
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId !== betaThread.id) return detail(alphaThread, "alpha");
        betaReads += 1;
        if (betaReads === 1) throw new Error("first transcript failure");
        if (betaReads === 2) throw new Error("second transcript failure");
        return detail(betaThread, "recovered transcript");
      });
      const createCalls = vi.mocked(api.createThread).mock.calls.length;
      const turnCalls = vi.mocked(api.startTurn).mock.calls.length;
      const liveInputCalls = vi.mocked(api.liveInput).mock.calls.length;

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.actionError).toBe("first transcript failure"));
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBe("first transcript failure");
      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(betaReads).toBe(1);

      act(() => { store.current.clearActionError(); });
      expect(store.current.selectionError).toBe("first transcript failure");
      await expect(store.current.createThread()).rejects.toThrow(/retry or switch/iu);
      await expect(store.current.sendTurn({ text: "must not escape" })).rejects.toThrow(/retry or switch/iu);
      await expect(store.current.sendLiveInput("must not escape live")).rejects.toThrow(/retry or switch/iu);
      expect(api.createThread).toHaveBeenCalledTimes(createCalls);
      expect(api.startTurn).toHaveBeenCalledTimes(turnCalls);
      expect(api.liveInput).toHaveBeenCalledTimes(liveInputCalls);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.selectionError).toBe("second transcript failure"));
      expect(store.current.selectionLoading).toBe(false);
      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(betaReads).toBe(2);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      expect(store.current.selectionError).toBeNull();
      expect(store.current.actionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(betaReads).toBe(3);
    });

    it("keeps an uncached archive replacement failure explicit until retry succeeds", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        archivedAt: "2026-08-14T09:00:00.000Z",
        messageCount: 1,
      });
      vi.mocked(api.thread)
        .mockRejectedValueOnce(new Error("replacement transcript unavailable"))
        .mockRejectedValueOnce(new Error("replacement transcript still unavailable"))
        .mockResolvedValueOnce(detail(olderAlpha, "replacement transcript"));
      const createCalls = vi.mocked(api.createThread).mock.calls.length;
      const turnCalls = vi.mocked(api.startTurn).mock.calls.length;
      const liveInputCalls = vi.mocked(api.liveInput).mock.calls.length;

      await act(async () => { await store.current.archiveThread(alphaThread.id); });
      await waitFor(() => expect(store.current.actionError).toBe("replacement transcript unavailable"));
      expect(store.current.selectedThreadId).toBe(olderAlpha.id);
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBe("replacement transcript unavailable");

      act(() => { store.current.clearActionError(); });
      expect(store.current.actionError).toBeNull();
      expect(store.current.selectionError).toBe("replacement transcript unavailable");
      await expect(store.current.createThread()).rejects.toThrow(/retry or switch/iu);
      await expect(store.current.sendTurn({ text: "must not escape" })).rejects.toThrow(/retry or switch/iu);
      await expect(store.current.sendLiveInput("must not escape live")).rejects.toThrow(/retry or switch/iu);
      expect(api.createThread).toHaveBeenCalledTimes(createCalls);
      expect(api.startTurn).toHaveBeenCalledTimes(turnCalls);
      expect(api.liveInput).toHaveBeenCalledTimes(liveInputCalls);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.selectionError)
        .toBe("replacement transcript still unavailable"));
      expect(store.current.selectionLoading).toBe(false);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(olderAlpha.id));
      expect(store.current.selectionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("keeps an uncached unarchive replacement failure explicit until retry succeeds", async () => {
      const archivedAlpha = { ...alphaThread, archivedAt: "2026-08-14T09:00:00.000Z", messageCount: 1 };
      const archivedOlder = { ...olderAlpha, archivedAt: "2026-08-13T09:00:00.000Z", messageCount: 1 };
      const store = await openOnAlpha([archivedAlpha, archivedOlder]);
      vi.mocked(api.threads).mockResolvedValue({ threads: [archivedAlpha, archivedOlder] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => detail(
        threadId === archivedOlder.id ? archivedOlder : archivedAlpha,
        "archived transcript",
      ));
      act(() => { store.current.setShowArchived(true); });
      await waitFor(() => expect(store.current.visibleThreads.map((item) => item.id))
        .toEqual([archivedAlpha.id, archivedOlder.id]));
      act(() => { store.current.selectThread(archivedAlpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(archivedAlpha.id));

      vi.mocked(api.patchThread).mockResolvedValue({ ...archivedAlpha, archivedAt: null });
      vi.mocked(api.thread)
        .mockRejectedValueOnce(new Error("unarchive replacement unavailable"))
        .mockResolvedValueOnce(detail(archivedOlder, "recovered archived transcript"));
      await act(async () => { await store.current.unarchiveThread(archivedAlpha.id); });
      await waitFor(() => expect(store.current.selectionError).toBe("unarchive replacement unavailable"));
      expect(store.current.selectedThreadId).toBe(archivedOlder.id);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(archivedOlder.id));
      expect(store.current.selectionError).toBeNull();
    });

    it("keeps an uncached confirmed-delete replacement failure explicit until retry succeeds", async () => {
      const selected = { ...alphaThread, messageCount: 1 };
      const store = await openOnAlpha([selected, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(selected.id));
      vi.mocked(api.deleteThread).mockResolvedValue(undefined);
      vi.mocked(api.thread)
        .mockRejectedValueOnce(new Error("delete replacement unavailable"))
        .mockResolvedValueOnce(detail(olderAlpha, "recovered replacement"));

      await act(async () => { await store.current.deleteThread(selected.id); });
      await waitFor(() => expect(store.current.selectionError).toBe("delete replacement unavailable"));
      expect(store.current.selectedThreadId).toBe(olderAlpha.id);
      await expect(store.current.sendTurn({ text: "must not escape" })).rejects.toThrow(/retry or switch/iu);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(olderAlpha.id));
      expect(store.current.selectionError).toBeNull();
    });

    it("keeps an uncached remote-removal replacement failure explicit until retry succeeds", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      vi.mocked(api.thread)
        .mockRejectedValueOnce(new Error("remote replacement unavailable"))
        .mockResolvedValueOnce(detail(olderAlpha, "recovered remote replacement"));

      emit("thread.changed", {
        threadId: alphaThread.id,
        payload: { threadId: alphaThread.id, removed: true },
      });
      await waitFor(() => expect(store.current.selectionError).toBe("remote replacement unavailable"));
      expect(store.current.selectedThreadId).toBe(olderAlpha.id);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(olderAlpha.id));
      expect(store.current.selectionError).toBeNull();
    });

    it("keeps replacement transcript not-found authoritative", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        archivedAt: "2026-08-14T09:00:00.000Z",
        messageCount: 1,
      });
      vi.mocked(api.thread).mockRejectedValue(
        new ApiError("Conversation not found.", 404, "thread_not_found"),
      );

      await act(async () => { await store.current.archiveThread(alphaThread.id); });
      await waitFor(() => expect(store.current.actionError).toBe("This conversation was deleted."));
      expect(store.current.selectedThreadId).toBeNull();
      expect(store.current.detail).toBeNull();
      expect(store.current.selectionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("ignores an archive replacement rejection after the operator switches away", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        archivedAt: "2026-08-14T09:00:00.000Z",
        messageCount: 1,
      });
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      let rejectReplacement!: (error: Error) => void;
      vi.mocked(api.thread).mockImplementation((threadId) => {
        if (threadId === olderAlpha.id) {
          return new Promise((_resolve, reject) => { rejectReplacement = reject; });
        }
        return Promise.resolve(detail(betaThread, "beta transcript"));
      });

      await act(async () => { await store.current.archiveThread(alphaThread.id); });
      await waitFor(() => expect(store.current.selectionLoading).toBe(true));
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      await act(async () => { rejectReplacement(new Error("stale replacement failure")); });
      await quiet();

      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBe(betaThread.id);
      expect(store.current.selectionError).toBeNull();
      expect(store.current.actionError).toBeNull();
    });

    it("publishes a cached archive replacement without entering selection loading", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      act(() => { store.current.selectThread(olderAlpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(olderAlpha.id));
      act(() => { store.current.selectThread(alphaThread.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      const detailReads = vi.mocked(api.thread).mock.calls.length;
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        archivedAt: "2026-08-14T09:00:00.000Z",
        messageCount: 1,
      });

      await act(async () => { await store.current.archiveThread(alphaThread.id); });

      expect(store.current.selectedThreadId).toBe(olderAlpha.id);
      expect(store.current.detail?.thread.id).toBe(olderAlpha.id);
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();
      expect(api.thread).toHaveBeenCalledTimes(detailReads);
    });

    it("settles a selected archive with no replacement as an intentional empty state", async () => {
      const store = await openOnAlpha([alphaThread]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      vi.mocked(api.patchThread).mockResolvedValue({
        ...alphaThread,
        archivedAt: "2026-08-14T09:00:00.000Z",
        messageCount: 1,
      });

      await act(async () => { await store.current.archiveThread(alphaThread.id); });

      expect(store.current.selectedThreadId).toBeNull();
      expect(store.current.detail).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();
    });

    it("ignores a cold bucket transcript rejection after the operator switches away", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      let rejectBeta!: (error: Error) => void;
      vi.mocked(api.thread).mockImplementation((threadId) => {
        if (threadId === betaThread.id) {
          return new Promise((_resolve, reject) => { rejectBeta = reject; });
        }
        return Promise.resolve(detail(alphaThread, "alpha"));
      });

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe(betaThread.id));
      await waitFor(() => expect(store.current.selectionLoading).toBe(true));
      act(() => { store.current.selectAgent("alpha"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));

      await act(async () => { rejectBeta(new Error("stale transcript failure")); });
      await quiet();

      expect(store.current.selectedAgentId).toBe("alpha");
      expect(store.current.selectedThreadId).toBe(alphaThread.id);
      expect(store.current.detail?.thread.id).toBe(alphaThread.id);
      expect(store.current.selectionError).toBeNull();
      expect(store.current.actionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("keeps a cold bucket transcript not-found authoritative", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId === betaThread.id) {
          throw new ApiError("Conversation not found.", 404, "thread_not_found");
        }
        return detail(alphaThread, "alpha");
      });

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.actionError).toBe("This conversation was deleted."));

      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBeNull();
      expect(store.current.detail).toBeNull();
      expect(store.current.selectionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("keeps repeated bucket failures explicit until a retry confirms an empty agent", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads)
        .mockRejectedValueOnce(new Error("first failure"))
        .mockRejectedValueOnce(new Error("second failure"))
        .mockResolvedValueOnce({ threads: [] });

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectionError).toBe("first failure"));
      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.selectionError).toBe("second failure"));
      expect(store.current.selectionLoading).toBe(false);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(store.current.selectionError).toBeNull());
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBeNull();
      expect(store.current.detail).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("clears a failed bucket selection when the operator switches away", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.threads).mockRejectedValue(new Error("bucket unavailable"));

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectionError).toBe("bucket unavailable"));
      act(() => { store.current.selectAgent("alpha"); });

      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      expect(store.current.selectionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("retries a failed uncached listed conversation when the same row is selected again", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let olderReads = 0;
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId !== olderAlpha.id) return detail(alphaThread, "alpha");
        olderReads += 1;
        if (olderReads === 1) throw new Error("detail unavailable");
        return detail(olderAlpha, "older");
      });

      act(() => { store.current.selectThread(olderAlpha.id); });
      await waitFor(() => expect(store.current.actionError).toBe("detail unavailable"));
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBe("detail unavailable");
      expect(store.current.detail).toBeNull();

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(olderAlpha.id));
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();
      expect(store.current.actionError).toBeNull();
      expect(olderReads).toBe(2);
    });

    it("retries a failed current unlisted conversation without losing its destination", async () => {
      const outside = thread("outside-beta", "beta");
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.thread)
        .mockRejectedValueOnce(new Error("detail unavailable"))
        .mockResolvedValueOnce(detail(outside, "recovered"));

      act(() => { store.current.selectThread(outside.id); });
      await waitFor(() => expect(store.current.selectionError).toBe("detail unavailable"));
      expect(store.current.selectedThreadId).toBe(outside.id);
      expect(store.current.detail).toBeNull();

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(outside.id));
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
      expect(api.thread).toHaveBeenCalledTimes(3);
    });

    it("keeps an authoritative current unlisted not-found as deletion rather than retryable failure", async () => {
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      vi.mocked(api.thread).mockRejectedValueOnce(
        new ApiError("Conversation not found.", 404, "thread_not_found"),
      );

      act(() => { store.current.selectThread("deleted-outside"); });
      await waitFor(() => expect(store.current.actionError).toBe("This conversation was deleted."));

      expect(store.current.selectedThreadId).toBeNull();
      expect(store.current.detail).toBeNull();
      expect(store.current.selectionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
    });

    it("lets only the newest unlisted selection publish agent, route, detail, and errors", async () => {
      const outsideA = thread("outside-a", "alpha", { title: "Outside A" });
      const outsideB = thread("outside-b", "beta", { title: "Outside B" });
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let resolveA!: (answer: ThreadDetail) => void;
      let resolveB!: (answer: ThreadDetail) => void;
      vi.mocked(api.thread).mockImplementation((threadId) => {
        if (threadId === outsideA.id) return new Promise((resolve) => { resolveA = resolve; });
        if (threadId === outsideB.id) return new Promise((resolve) => { resolveB = resolve; });
        return Promise.resolve(detail(alphaThread, "alpha"));
      });

      act(() => { store.current.selectThread(outsideA.id); });
      act(() => { store.current.selectThread(outsideB.id); });
      await act(async () => { resolveB(detail(outsideB, "newest")); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(outsideB.id));
      await act(async () => { resolveA(detail(outsideA, "stale")); });
      await quiet();

      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBe(outsideB.id);
      expect(store.current.detail?.messages[0]?.parts).toEqual([{ type: "text", text: "newest" }]);
      expect(window.location.pathname).toBe("/");
      expect(store.current.actionError).toBeNull();
      expect(store.current.threads.some((item) => item.id === outsideA.id)).toBe(false);
    });

    it.each([
      ["network rejection", new Error("stale failure")],
      ["not-found rejection", new ApiError("Conversation not found.", 404, "thread_not_found")],
    ])("ignores an old unlisted %s after a newer navigation settles", async (_label, failure) => {
      const outsideA = thread("outside-a", "alpha");
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let rejectA!: (error: Error) => void;
      vi.mocked(api.thread).mockImplementation((threadId) => {
        if (threadId === outsideA.id) {
          return new Promise((_resolve, reject) => { rejectA = reject; });
        }
        return Promise.resolve(detail(
          threadId === betaThread.id ? betaThread : alphaThread,
          threadId === betaThread.id ? "beta" : "alpha",
        ));
      });
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });

      act(() => { store.current.selectThread(outsideA.id); });
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      await act(async () => { rejectA(failure); });
      await quiet();

      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBe(betaThread.id);
      expect(store.current.actionError).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();
    });

    it("does not let a late create response take navigation back from another agent", async () => {
      const created = thread("created-late", "alpha");
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let resolveCreate!: (answer: ThreadSummary) => void;
      vi.mocked(api.createThread).mockImplementation(() => new Promise((resolve) => {
        resolveCreate = resolve;
      }));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });

      const creating = store.current.createThread();
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      await act(async () => {
        resolveCreate(created);
        await creating;
      });

      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.selectedThreadId).toBe(betaThread.id);
      expect(store.current.detail?.thread.id).toBe(betaThread.id);
      expect(store.current.threads.some((item) => item.id === created.id)).toBe(true);
    });

    it("allows a new create after navigation while the superseded create is still pending", async () => {
      const createdA = thread("created-alpha-late", "alpha");
      const createdB = thread("created-beta", "beta");
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      let resolveA!: (answer: ThreadSummary) => void;
      let resolveB!: (answer: ThreadSummary) => void;
      vi.mocked(api.createThread).mockImplementation((sourceId) => new Promise((resolve) => {
        if (sourceId === "alpha") resolveA = resolve;
        else resolveB = resolve;
      }));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });

      const createA = store.current.createThread();
      await waitFor(() => expect(store.current.creatingThread).toBe(true));
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(betaThread.id));
      expect(store.current.creatingThread).toBe(false);

      const createB = store.current.createThread();
      await waitFor(() => expect(api.createThread).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.creatingThread).toBe(true));
      await act(async () => {
        resolveB(createdB);
        await createB;
      });
      expect(store.current.selectedThreadId).toBe(createdB.id);

      await act(async () => {
        resolveA(createdA);
        await createA;
      });
      expect(store.current.selectedThreadId).toBe(createdB.id);
      expect(store.current.threads.some((item) => item.id === createdA.id)).toBe(true);
      expect(store.current.creatingThread).toBe(false);
    });

    it("opens the conversation the operator last had with the agent they switch to", async () => {
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ beta: "beta-older" }));
      const olderBeta = thread("beta-older", "beta", { updatedAt: "2026-07-16T09:00:00.000Z" });
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread, olderBeta] });

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("beta-older"));
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(api.threads).toHaveBeenCalledTimes(1);
    });

    it("keeps the open conversation a refreshed bucket does not happen to list", async () => {
      // One page of fifty rows is not the whole bucket, so "not in the answer"
      // is the ordinary case for an older conversation -- and yanking the
      // operator to another one for it is not a refresh, it is a jump.
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      act(() => { store.current.selectThread("older-alpha"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("older-alpha"));
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
        undefined,
        { threadsSourceId: "alpha" },
      ));

      emit("agents.changed");
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
      await quiet();

      expect(store.current.selectedThreadId).toBe("older-alpha");
      expect(store.current.selectedThread?.id).toBe("older-alpha");
    });

    it("keeps refreshing after the remount StrictMode does on every mount", async () => {
      // React 19 StrictMode -- which `main.tsx` wraps the console in -- runs
      // every effect setup, cleanup, setup, and refs survive all three. A
      // "still mounted" flag that is only ever CLEARED by a cleanup is false
      // for the rest of the session after that, and every SSE-driven refresh
      // routed through the debounce is silently dead in `vite dev`.
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.thread).mockResolvedValue(detail(alphaThread, "hello"));
      let current: Store | undefined;
      render(
        <StrictMode>
          <ConsoleStoreProvider>
            <StoreProbe onChange={(store) => { current = store; }} />
          </ConsoleStoreProvider>
        </StrictMode>,
      );
      await waitFor(() => expect(current?.selectedThreadId).toBe("alpha-thread"));
      await waitFor(() => expect(current?.detail?.thread.id).toBe("alpha-thread"));
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("message.changed", {
        threadId: "alpha-thread",
        payload: { messageId: "message-1", updatedAt: "2026-08-14T09:00:00.000Z" },
      });

      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 1));
    });

    it("closes a restored conversation the server no longer has", async () => {
      // The stored id outlives the browser, so a conversation deleted from
      // another client is resolved again on every load. One bucket page cannot
      // say it is gone -- the detail read can, and it is the only thing that
      // does.
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: "deleted-elsewhere" }));
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.thread).mockRejectedValue(
        new ApiError("Conversation not found.", 404, "thread_not_found"),
      );
      const store = await renderStore();

      await waitFor(() => expect(store.current.selectedThreadId).toBeNull());
      await quiet();

      expect(store.current.detail).toBeNull();
      expect(store.current.actionError).toBe("This conversation was deleted.");
      expect(JSON.parse(localStorage.getItem(SELECTED_THREADS_STORAGE_KEY) ?? "{}"))
        .toEqual({});
      // The sidebar it landed on is still the bucket the bootstrap carried.
      expect(store.current.visibleThreads.map((item) => item.id)).toEqual(["alpha-thread"]);
    });

    it("does not open a restored conversation archived from another client", async () => {
      // Archiving one HERE moves the selection to the next active row (see
      // `archiveThread`), and a restored id the console finds archived is no
      // more the active view's selection than that one was. The active bucket
      // cannot show it, so keeping it opened a conversation the sidebar does
      // not list and the archive toggle says nothing about.
      const archivedElsewhere = thread("archived-elsewhere", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: "archived-elsewhere" }));
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alphaThread],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.thread).mockImplementation(async (threadId) => detail(
        threadId === "archived-elsewhere" ? archivedElsewhere : alphaThread,
        "hello",
      ));
      const store = await renderStore();

      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      await quiet();

      expect(store.current.showArchived).toBe(false);
      expect(store.current.detail?.thread.id).toBe("alpha-thread");
      expect(JSON.parse(localStorage.getItem(SELECTED_THREADS_STORAGE_KEY) ?? "{}"))
        .toEqual({ alpha: "alpha-thread" });
    });

    it("keeps an uncached replacement for a restored archived conversation owned", async () => {
      const archivedElsewhere = thread("archived-elsewhere", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: archivedElsewhere.id }));
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      let replacementReads = 0;
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId === archivedElsewhere.id) return detail(archivedElsewhere, "archived");
        replacementReads += 1;
        if (replacementReads === 1) throw new Error("restored replacement unavailable");
        return detail(alphaThread, "replacement");
      });
      const store = await renderStore();

      await waitFor(() => expect(store.current.selectionError).toBe("restored replacement unavailable"));
      expect(store.current.selectedThreadId).toBe(alphaThread.id);
      expect(store.current.selectionLoading).toBe(false);
      await expect(store.current.createThread()).rejects.toThrow(/retry or switch/iu);

      act(() => { store.current.retrySelection(); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alphaThread.id));
      expect(store.current.selectionError).toBeNull();
      expect(replacementReads).toBe(2);
    });

    it("keeps an archived conversation the operator opened themselves", async () => {
      // Conversation search and push deep links both reach archived
      // conversations while the active view is showing, and both are the
      // operator's choice. Only a selection the console RESTORED is second-
      // guessed by the detail read.
      const archivedElsewhere = thread("archived-elsewhere", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      const store = await openOnAlpha([alphaThread]);
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      vi.mocked(api.thread).mockImplementation(async (threadId) => detail(
        threadId === "archived-elsewhere" ? archivedElsewhere : alphaThread,
        "hello",
      ));

      act(() => { store.current.selectThread("archived-elsewhere"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("archived-elsewhere"));
      await quiet();

      expect(store.current.selectedThreadId).toBe("archived-elsewhere");
      expect(store.current.showArchived).toBe(false);
    });

    it("keeps a conversation the operator opened when a bootstrap lands before its read", async () => {
      // `agents.changed` alone re-applies a bootstrap, and a conversation the
      // operator deliberately opened from search or a push link is by
      // definition absent from the active bucket. Re-arming the restore marker
      // for a selection that did not CHANGE turned that routine refresh into an
      // ejection out of the conversation they had just opened.
      const archivedElsewhere = thread("archived-elsewhere", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      const store = await openOnAlpha([alphaThread]);
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      let release: (() => void) | undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId !== "archived-elsewhere") return detail(alphaThread, "hello");
        await held;
        return detail(archivedElsewhere, "hello");
      });

      act(() => { store.current.selectThread("archived-elsewhere"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("archived-elsewhere"));
      emit("agents.changed");
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
      await act(async () => {
        release?.();
        await held;
      });
      await quiet();

      expect(store.current.selectedThreadId).toBe("archived-elsewhere");
      expect(store.current.detail?.thread.id).toBe("archived-elsewhere");
    });

    it("leaves the conversation the operator created while a restored read was in flight", async () => {
      // The restored read answers late and about a conversation nobody is
      // looking at any more. Applying its repair blind blanked the pane the
      // operator had just opened.
      const archivedElsewhere = thread("archived-elsewhere", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      const fresh = thread("fresh-thread", "alpha", { updatedAt: "2026-07-17T13:00:00.000Z" });
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: "archived-elsewhere" }));
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alphaThread],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      let release: (() => void) | undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId === "fresh-thread") return detail(fresh, "hello");
        if (threadId !== "archived-elsewhere") return detail(alphaThread, "hello");
        await held;
        return detail(archivedElsewhere, "hello");
      });
      vi.mocked(api.createThread).mockResolvedValue(fresh);
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("archived-elsewhere"));

      await act(async () => { await store.current.createThread(); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("fresh-thread"));
      await act(async () => {
        release?.();
        await held;
      });
      await quiet();

      expect(store.current.selectedThreadId).toBe("fresh-thread");
      expect(store.current.detail?.thread.id).toBe("fresh-thread");
    });

    it("drops a conversation a listing event says was removed, without a page", async () => {
      // The removal arrives as a pair, and the `threads.changed` half names a
      // conversation this tab does not list. Read as a bare listing event it
      // bought a page of the bucket to look for something the same event had
      // just said was gone.
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));

      emit("threads.changed", {
        threadId: "outside-the-window",
        payload: { threadId: "outside-the-window", removed: true },
      });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);

      expect(api.threads).not.toHaveBeenCalled();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("updates a sidebar row from the summary an event carries, without reading anything", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("thread.changed", {
        threadId: "older-alpha",
        payload: { thread: { ...olderAlpha, title: "Renamed by another tab", revision: 2 } },
      });
      await waitFor(() => expect(
        store.current.threads.find((item) => item.id === "older-alpha")?.title,
      ).toBe("Renamed by another tab"));
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(api.threads).not.toHaveBeenCalled();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);
    });

    it("applies scheduled wake create, pause and deletion summaries to a paged row without reloading", async () => {
      const store = await openOnAlpha([alphaThread, olderAlpha]);
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      const scheduled = { state: "active" as const, kind: "weekly" as const,
        nextFireAt: "2027-01-04T09:00:00Z", revision: 1 };
      emit("threads.changed", { threadId: olderAlpha.id,
        payload: { thread: { ...olderAlpha, revision: 2, wakeSchedule: scheduled } } });
      await waitFor(() => expect(store.current.threads.find((item) => item.id === olderAlpha.id)?.wakeSchedule?.state).toBe("active"));
      emit("thread.changed", { threadId: olderAlpha.id,
        payload: { thread: { ...olderAlpha, revision: 3,
          wakeSchedule: { ...scheduled, state: "paused", nextFireAt: null, revision: 2 } } } });
      await waitFor(() => expect(store.current.threads.find((item) => item.id === olderAlpha.id)?.wakeSchedule?.state).toBe("paused"));
      emit("threads.changed", { threadId: olderAlpha.id,
        payload: { thread: { ...olderAlpha, revision: 4 } } });
      await waitFor(() => expect(store.current.threads.find((item) => item.id === olderAlpha.id)?.wakeSchedule).toBeUndefined());
      expect(api.threads).not.toHaveBeenCalled();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("applies the summary an event carries and reads nothing for it", async () => {
      // The summary IS the sidebar row, and applying it is the whole of what
      // this event means. It used to re-read the entire conversation for the
      // transcript, because a finished turn, a reconciled cron run and an
      // appended notification all ended here and nothing else said the
      // transcript had moved. Every one of those writes now names its message.
      const store = await openOnAlpha();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("thread.changed", {
        threadId: "alpha-thread",
        payload: { thread: { ...alphaThread, title: "Named by the agent", revision: 3 } },
      });
      await quiet();

      expect(store.current.threads.find((item) => item.id === "alpha-thread")?.title)
        .toBe("Named by the agent");
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);

      // A transcript move DOES still cost a read -- through the event built for
      // it. A hint naming a row this tab does not hold is a new message, and
      // only the conversation read can place it.
      emit("message.changed", {
        threadId: "alpha-thread",
        payload: { messageId: "appended", updatedAt: "2026-08-14T09:00:00.000Z" },
      });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 1));
    });
  });

  /**
   * The event table. Every SSE event used to fall through to one
   * `Promise.all([api.bootstrap(), api.thread(selected)])` -- for any type, for
   * any agent, for any conversation -- so watching one turn run cost a full
   * bootstrap plus the whole open conversation every 300 ms. Each event now
   * says exactly what it invalidated, and the console re-reads that alone.
   */
  describe("one refresh per event, and only what the event invalidated", () => {
    const selected = thread("alpha-thread", "alpha");
    const other = thread("other-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });
    let eventSequence = 0;

    const seedTwoThreads = () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [selected, other],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected, other] });
      vi.mocked(api.thread).mockResolvedValue(detail(selected, "hello"));
    };

    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-08-14T09:00:00.000Z",
        ...extra,
      }));
    };

    /** Long enough for the refresh debounce to have fired if anything asked. */
    const quiet = async (ms = 400) => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
    };

    const openedOnAlpha = async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe("alpha-thread"));
      await waitFor(() => expect(store.current.detail?.thread.id).toBe("alpha-thread"));
      return store;
    };

    it("applies a pin the event named, and asks the server for nothing", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("agents.changed", { payload: { sourceId: "alpha", pinned: true } });
      await quiet();

      expect(store.current.agents.map((item) => [item.sourceId, item.pinned]))
        .toEqual([["alpha", true]]);
      // The whole point: a one-boolean write no longer costs a bootstrap, the
      // skill registry and the cron overview in every open tab.
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);
      expect(api.agentSkills).toHaveBeenCalledTimes(1);
    });

    it("still re-reads everything for an agents.changed that names nothing", async () => {
      seedTwoThreads();
      await openedOnAlpha();

      emit("agents.changed");
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
    });

    it("replaces the message a truncated tool call sits in, rather than repairing it in place", async () => {
      const truncated = {
        id: "message-tool",
        threadId: selected.id,
        role: "assistant" as const,
        parts: [
          {
            type: "tool-call" as const,
            toolCallId: "tool-big",
            toolName: "Exec",
            args: { command: "run" },
            result: "HEAD",
            resultTruncated: true,
            resultBytes: 20 * 1_024,
            status: "complete" as const,
          },
        ],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:00.000Z",
        status: "complete" as const,
      };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [selected]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
      vi.mocked(api.thread).mockResolvedValue({ thread: selected, messages: [truncated] });
      vi.mocked(api.toolCallPart).mockResolvedValue({
        type: "tool-call",
        toolCallId: "tool-big",
        toolName: "Exec",
        args: { command: "run" },
        result: "THE WHOLE BODY",
        status: "complete",
      });
      const store = await openedOnAlpha();
      const before = store.current.detail?.messages[0];

      await act(async () => { await store.current.loadFullToolCall("tool-big"); });

      // Bounded like every other read, so the call carries the deadline's signal.
      expect(api.toolCallPart).toHaveBeenCalledWith(
        selected.id, "message-tool", "tool-big", expect.any(AbortSignal));
      const after = store.current.detail?.messages[0];
      // assistant-ui caches its part conversions by object identity, so the
      // repair has to arrive as new objects or the row keeps its preview.
      expect(after).not.toBe(before);
      expect(after?.parts[0]).not.toBe(before?.parts[0]);
      expect(after?.parts[0]).toEqual({
        type: "tool-call",
        toolCallId: "tool-big",
        toolName: "Exec",
        args: { command: "run" },
        result: "THE WHOLE BODY",
        status: "complete",
      });
      // The preview and its marker are gone together.
      expect(before).toMatchObject({ parts: [{ resultTruncated: true }] });
    });

    it("keeps both repairs when two calls in one message come back together", async () => {
      // Two "Load full output" clicks on one message -- a cluster, or two
      // subagent steps -- can have both responses queued before React commits
      // either. A repair that substitutes a message it built from a pre-commit
      // snapshot loses the other one, and both still report success.
      const truncatedCall = (toolCallId: string) => ({
        type: "tool-call" as const,
        toolCallId,
        toolName: "Exec",
        result: "HEAD",
        resultTruncated: true,
        resultBytes: 20 * 1_024,
        status: "complete" as const,
      });
      const truncated = {
        id: "message-tool",
        threadId: selected.id,
        role: "assistant" as const,
        parts: [truncatedCall("tool-a"), truncatedCall("tool-b")],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:00.000Z",
        status: "complete" as const,
      };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [selected]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
      vi.mocked(api.thread).mockResolvedValue({ thread: selected, messages: [truncated] });
      const answers = new Map<string, (part: MessagePart) => void>();
      vi.mocked(api.toolCallPart).mockImplementation(async (_threadId, _messageId, toolCallId) =>
        new Promise<MessagePart>((resolve) => answers.set(toolCallId, resolve)));
      const store = await openedOnAlpha();

      const first = store.current.loadFullToolCall("tool-a");
      const second = store.current.loadFullToolCall("tool-b");
      await waitFor(() => expect(answers.size).toBe(2));

      // Both answers land before React commits either repair.
      await act(async () => {
        answers.get("tool-a")?.({
          type: "tool-call", toolCallId: "tool-a", toolName: "Exec", result: "WHOLE A", status: "complete",
        });
        answers.get("tool-b")?.({
          type: "tool-call", toolCallId: "tool-b", toolName: "Exec", result: "WHOLE B", status: "complete",
        });
        await Promise.all([first, second]);
      });

      await expect(first).resolves.toBe(true);
      await expect(second).resolves.toBe(true);
      const parts = store.current.detail?.messages[0]?.parts ?? [];
      expect(parts.map((part) => (part as { result?: unknown }).result)).toEqual(["WHOLE A", "WHOLE B"]);
      expect(parts.every((part) => (part as { resultTruncated?: boolean }).resultTruncated !== true)).toBe(true);
    });

    it("abandons a full-body read the transport never answers", async () => {
      // Every other read is bounded; this one was not. A stalled request left
      // the notice stuck on "Loading…" with no way back to the button, because
      // nothing ever settled the promise it was waiting on.
      const truncated = {
        id: "message-tool",
        threadId: selected.id,
        role: "assistant" as const,
        parts: [{
          type: "tool-call" as const,
          toolCallId: "tool-big",
          toolName: "Exec",
          result: "HEAD",
          resultTruncated: true,
          resultBytes: 20 * 1_024,
          status: "complete" as const,
        }],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:00.000Z",
        status: "complete" as const,
      };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [selected]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
      vi.mocked(api.thread).mockResolvedValue({ thread: selected, messages: [truncated] });
      const store = await openedOnAlpha();

      // A transport that answers neither the request nor its abort.
      vi.mocked(api.toolCallPart).mockImplementation(() => new Promise<never>(() => undefined));
      let settledWith: unknown;
      vi.useFakeTimers();
      try {
        const repairing = store.current.loadFullToolCall("tool-big").then(
          (replaced) => { settledWith = replaced; },
          (error: unknown) => { settledWith = error; },
        );
        for (let tick = 0; tick < 8; tick += 1) await Promise.resolve();
        expect(settledWith).toBeUndefined();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_READ_TIMEOUT_MS);
          await repairing;
        });
      } finally {
        vi.useRealTimers();
      }
      // Rejected, so the row's notice reports the failure instead of waiting
      // forever on a promise nothing will settle.
      expect(settledWith).toBeInstanceOf(Error);
      expect((settledWith as Error).message).toMatch(/timed out/iu);
      expect(JSON.stringify(store.current.detail?.messages)).toContain("resultTruncated");
    });

    it("reports no repair when the operator leaves the conversation mid-fetch", async () => {
      // The full body is a round trip, and the operator can walk away from the
      // conversation during it. Reporting success for a replacement that never
      // landed leaves the row looking settled on the preview it still shows.
      const truncated = {
        id: "message-tool",
        threadId: selected.id,
        role: "assistant" as const,
        parts: [{
          type: "tool-call" as const,
          toolCallId: "tool-big",
          toolName: "Exec",
          result: "HEAD",
          resultTruncated: true,
          resultBytes: 20 * 1_024,
          status: "complete" as const,
        }],
        attachments: [],
        createdAt: "2026-08-14T08:00:00.000Z",
        updatedAt: "2026-08-14T08:00:00.000Z",
        status: "complete" as const,
      };
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [selected, other]));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected, other] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === selected.id
        ? { thread: selected, messages: [truncated] }
        : detail(other, "elsewhere"));
      let answer!: (part: MessagePart) => void;
      vi.mocked(api.toolCallPart).mockImplementation(async () =>
        new Promise<MessagePart>((resolve) => { answer = resolve; }));
      const store = await openedOnAlpha();

      const repairing = store.current.loadFullToolCall("tool-big");
      await waitFor(() => expect(api.toolCallPart).toHaveBeenCalledTimes(1));
      act(() => { store.current.selectThread(other.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(other.id));

      await act(async () => {
        answer({
          type: "tool-call",
          toolCallId: "tool-big",
          toolName: "Exec",
          result: "THE WHOLE BODY",
          status: "complete",
        });
        await repairing;
      });
      await expect(repairing).resolves.toBe(false);
      expect(store.current.detail?.thread.id).toBe(other.id);
      expect(JSON.stringify(store.current.detail?.messages)).not.toContain("THE WHOLE BODY");
    });

    it("fetches nothing for a message in a conversation nobody is looking at", async () => {
      seedTwoThreads();
      await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("message.changed", {
        threadId: "other-thread",
        payload: { messageId: "message-1", updatedAt: "2026-08-14T09:00:00.000Z" },
      });
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);
    });

    it("answers a burst on the open conversation with one read of it", async () => {
      seedTwoThreads();
      await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      for (let index = 0; index < 5; index += 1) {
        emit("message.changed", {
          threadId: "alpha-thread",
          payload: { messageId: `message-${String(index)}`, updatedAt: "2026-08-14T09:00:00.000Z" },
        });
      }
      await quiet();

      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 1);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("applies the run state a turn event carries instead of asking for it", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("turn.changed", {
        threadId: "alpha-thread",
        payload: { turn: { id: "turn-1", status: "running", startedAt: "2026-08-14T09:00:00.000Z" } },
      });
      await waitFor(() => expect(store.current.selectedThread?.runState.status).toBe("running"));
      await quiet();

      expect(store.current.selectedThread?.runState.id).toBe("turn-1");
      expect(store.current.detail?.thread.runState.status).toBe("running");
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);
    });

    it("does not reapply a cleared manual compaction flag from equal-revision SSE after failure", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();
      const running = { ...selected, compaction: {
        status: "running" as const, trigger: "manual" as const, startedAt: "2026-09-28T10:00:00Z",
      } };
      emit("thread.changed", { threadId: selected.id, payload: { thread: running } });
      await waitFor(() => expect(store.current.selectedThread?.compaction?.status).toBe("running"));
      emit("thread.changed", { threadId: selected.id, payload: { thread: selected } });
      await waitFor(() => expect(store.current.selectedThread?.compaction).toBeUndefined());
      emit("thread.changed", { threadId: selected.id, payload: { thread: running } });
      await quiet();
      expect(store.current.selectedThread?.compaction).toBeUndefined();
      expect(store.current.detail?.thread.compaction).toBeUndefined();
    });

    it("updates background job status in a closed conversation and rejects stale summaries", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;
      const running = { ...other, revision: 2, jobActivity: { queued: 0, starting: 0, running: 2 } };
      const row = () => store.current.threads.find((item) => item.id === other.id)!;
      emit("threads.changed", { threadId: other.id, payload: { thread: running } });
      await waitFor(() => expect(threadPresentation(row())).toEqual({
        text: "2 background jobs running", active: true,
      }));
      const complete = { ...running, revision: 3, jobActivity: {
        queued: 0, starting: 0, running: 0,
        latestTerminal: { state: "succeeded" as const, completedAt: "2026-08-14T09:00:00.000Z",
          replyPreview: "Background results" },
      } };
      emit("thread.changed", { threadId: other.id, payload: { thread: complete } });
      await waitFor(() => expect(threadPresentation(row())).toEqual({
        text: "", active: false,
      }));
      emit("threads.changed", { threadId: other.id, payload: { thread: running } });
      emit("thread.changed", { threadId: other.id, payload: { thread: running } });
      await quiet();
      expect(row().revision).toBe(3);
      expect(threadPresentation(row())).toEqual({ text: "", active: false });
      expect(store.current.selectedThreadId).toBe(selected.id);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);
      expect(api.threads).not.toHaveBeenCalled();
    });

    it("repairs closed-conversation job status after a stream gap", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();
      const running = { ...other, revision: 2, jobActivity: { queued: 0, starting: 0, running: 1 } };
      emit("thread.changed", { threadId: other.id, payload: { thread: running } });
      await waitFor(() => expect(store.current.threads.find((item) => item.id === other.id)?.jobActivity?.running).toBe(1));
      const complete = { ...running, revision: 3, jobActivity: {
        queued: 0, starting: 0, running: 0,
        latestTerminal: { state: "cancelled" as const, completedAt: "2026-08-14T09:00:00.000Z" },
      } };
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected, complete] });
      vi.mocked(api.threadIfChanged).mockResolvedValue(detail(selected, "hello"));
      act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      emit("ready", { payload: { version: 1 } });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
      await waitFor(() => expect(store.current.threads.find((item) => item.id === other.id)?.revision).toBe(3));
      expect(threadPresentation(store.current.threads.find((item) => item.id === other.id)!))
        .toEqual({ text: "Background job cancelled", active: false });
    });

    it("merges the conversation an event already carries rather than refetching it", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();

      emit("threads.changed", {
        threadId: "other-thread",
        payload: { thread: { ...other, title: "Renamed elsewhere", revision: 2 } },
      });
      await waitFor(() => expect(
        store.current.threads.find((item) => item.id === "other-thread")?.title,
      ).toBe("Renamed elsewhere"));
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(api.threads).not.toHaveBeenCalled();
    });

    it("ignores a listing event about a conversation it already lists", async () => {
      seedTwoThreads();
      await openedOnAlpha();

      emit("threads.changed", { threadId: "other-thread" });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(api.threads).not.toHaveBeenCalled();
    });

    it("re-reads one bucket page when a listing event names nothing", async () => {
      seedTwoThreads();
      await openedOnAlpha();

      emit("threads.changed");
      emit("threads.changed");
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);

      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(api.threads).toHaveBeenCalledWith("alpha", false, undefined, expect.any(AbortSignal), THREAD_PAGE_LIMIT);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("removes a conversation another client deleted without a bootstrap", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();

      emit("thread.changed", {
        threadId: "other-thread",
        payload: { threadId: "other-thread", removed: true },
      });
      await waitFor(() => expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]));
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("re-requests no bucket a bootstrap carried, and one page for each it did not", async () => {
      // A bootstrap carries ONE bucket, so the archive shelf and every other
      // agent are pages to fetch -- one each, and never another bootstrap.
      const betaThread = thread("beta-thread", "beta");
      const archived = thread("archived-thread", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [selected],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.thread).mockImplementation(async (threadId) =>
        detail(threadId === "beta-thread" ? betaThread : selected, "hello"));
      const store = await openedOnAlpha();
      expect(api.threads).not.toHaveBeenCalled();

      vi.mocked(api.threads).mockResolvedValue({ threads: [archived] });
      act(() => { store.current.setShowArchived(true); });
      await waitFor(() => expect(store.current.visibleThreads.map((item) => item.id))
        .toEqual(["archived-thread"]));
      act(() => { store.current.setShowArchived(false); });
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("beta-thread"));
      await quiet();

      expect(vi.mocked(api.threads).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([["alpha", true], ["beta", false]]);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("spends a ready with a gap behind it on the open conversation, and every other one on nothing", async () => {
      seedTwoThreads();
      vi.mocked(api.agentSkills).mockResolvedValue({ status: "ready", items: [], total: 0 });
      const store = await openedOnAlpha();
      await waitFor(() => expect(store.current.skillRegistry.status).toBe("ready"));
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      // A fresh browser has no stored selection to seed the subscription from,
      // so the stream this tab opened before the snapshot resolved one is
      // re-pointed at it -- and the round trip between those two sockets is a
      // gap like any other. It costs ONE conditional read of the open
      // conversation, and no snapshot.
      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 1);
      const skillReads = vi.mocked(api.agentSkills).mock.calls.length;

      // A `ready` with nothing behind it -- the same socket, still open --
      // costs nothing at all.
      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 1);
      expect(vi.mocked(api.agentSkills).mock.calls.length).toBe(skillReads);

      // A REAL reconnect, in the order a browser produces it: the stream
      // errors, the connection is re-established, and only then does the
      // server say `ready`. Emitting `ready` alone models nothing -- it is the
      // `onerror` leg that marks the registry stale, which is what made a
      // "refetch only when it is not ready" guard fire every single time.
      act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
      await waitFor(() => expect(store.current.connection).toBe("reconnecting"));
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      emit("ready", { payload: { version: 1 } });
      await quiet();

      // The snapshot is NOT re-bought: the gap invalidated the conversation on
      // screen and the listing, and each is answered on its own -- the
      // conversation with one read, the listing with one merge page.
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 2);
      // Exactly one registry read for the reconnect, from the connection
      // transition alone.
      expect(vi.mocked(api.agentSkills).mock.calls.length).toBe(skillReads + 1);
      expect(api.cronOverview).not.toHaveBeenCalled();
    });

    it("ignores a cron event for an agent the operator is not looking at", async () => {
      seedTwoThreads();
      await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      emit("cron.changed", { payload: { sourceId: "beta" } });
      await quiet();

      expect(api.cronOverview).not.toHaveBeenCalled();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads);
    });

    it("refreshes only the open conversation after starting a turn", async () => {
      seedTwoThreads();
      vi.mocked(api.startTurn).mockResolvedValue({
        thread: selected,
        turn: { id: "turn-1", status: "running" },
      });
      const store = await openedOnAlpha();
      const detailReads = vi.mocked(api.thread).mock.calls.length;

      await act(async () => { await store.current.sendTurn({ text: "go" }); });
      await quiet();

      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(detailReads + 1);
    });

    it("keeps a streamed terminal turn settled when its stale start response arrives", async () => {
      seedTwoThreads();
      const started = thread(selected.id, selected.sourceId, {
        ...selected,
        revision: 2,
        updatedAt: "2026-08-14T09:00:01.000Z",
        messageCount: 3,
        runState: {
          id: "turn-1",
          status: "running",
          startedAt: "2026-08-14T09:00:00.000Z",
        },
      });
      const settled = thread(selected.id, selected.sourceId, {
        ...started,
        revision: 3,
        updatedAt: "2026-08-14T09:00:03.000Z",
        runState: {
          id: "turn-1",
          status: "complete",
          startedAt: "2026-08-14T09:00:00.000Z",
          finishedAt: "2026-08-14T09:00:03.000Z",
        },
      });
      const completedJob = processJob();
      const runningJob = processJob({
        state: "running",
        origin: { ...completedJob.origin, conversationId: `web:${selected.id}` },
        timestamps: { ...completedJob.timestamps, completedAt: null },
        output: { ...completedJob.output, preview: "still working\n" },
        wake: { ...completedJob.wake, state: "pending", attempts: 0, lastAttemptAt: null },
        exitCode: null,
        durationMs: null,
      });
      const turnMessage: WebMessage = {
        id: "turn-message",
        threadId: selected.id,
        turnId: "turn-1",
        role: "assistant",
        parts: [{ type: "text", text: "The background job is running." }],
        attachments: [],
        createdAt: "2026-08-14T09:00:00.000Z",
        updatedAt: "2026-08-14T09:00:01.000Z",
        status: "running",
        seq: 1,
      };
      const jobMessage: WebMessage = {
        id: "job-message",
        threadId: selected.id,
        role: "assistant",
        parts: [{ type: "process-job", job: runningJob }],
        attachments: [],
        createdAt: "2026-08-14T09:00:01.000Z",
        updatedAt: "2026-08-14T09:00:01.000Z",
        status: "running",
        seq: 1,
      };
      const settledTurnMessage: WebMessage = {
        ...turnMessage,
        updatedAt: "2026-08-14T09:00:03.000Z",
        finishedAt: "2026-08-14T09:00:03.000Z",
        status: "complete",
        seq: 2,
      };
      let releaseStart!: () => void;
      vi.mocked(api.startTurn).mockReturnValue(new Promise((resolve) => {
        releaseStart = () => resolve({
          thread: started,
          turn: { id: "turn-1", status: "running" },
        });
      }));
      vi.mocked(api.threadJob).mockImplementation(() => new Promise(() => undefined));

      let current: Store | undefined;
      const onChange = (store: Store) => { current = store; };
      const view = render(
        <ConsoleStoreProvider>
          <WebRuntimeProvider>
            <StoreProbe onChange={onChange} />
            <ThreadPrimitive.Root>
              <ThreadPrimitive.Messages components={{
                AssistantMessage,
                SystemMessage,
                UserMessage,
              }} />
              <ProcessJobStack />
              <Composer />
            </ThreadPrimitive.Root>
          </WebRuntimeProvider>
        </ConsoleStoreProvider>,
      );
      await waitFor(() => expect(current?.selectedThreadId).toBe(selected.id));
      await waitFor(() => expect(current?.detail?.thread.id).toBe(selected.id));
      const store = {
        get current() {
          if (!current) throw new Error("Store did not initialize.");
          return current;
        },
      };
      const sending = store.current.sendTurn({ text: "go" });
      await waitFor(() => expect(api.startTurn).toHaveBeenCalledTimes(1));

      emit("turn.changed", {
        threadId: selected.id,
        payload: { turn: started.runState },
      });
      emit("thread.changed", {
        threadId: selected.id,
        payload: { thread: started },
      });
      vi.mocked(api.thread).mockResolvedValue({
        thread: started,
        messages: [turnMessage, jobMessage],
      });
      emit("message.changed", {
        threadId: selected.id,
        payload: { messageId: turnMessage.id, updatedAt: turnMessage.updatedAt },
      });
      await waitFor(() => expect(store.current.detail?.messages.map((message) => message.id))
        .toEqual([turnMessage.id, jobMessage.id]));
      await waitFor(() => expect(api.threadJob).toHaveBeenCalledWith(
        selected.id,
        runningJob.jobId,
        expect.any(AbortSignal),
      ));

      emit("message.delta", {
        threadId: selected.id,
        payload: {
          messageId: turnMessage.id,
          baseSeq: 1,
          seq: 2,
          status: "complete",
          updatedAt: settledTurnMessage.updatedAt,
          finishedAt: settledTurnMessage.finishedAt,
          ops: [],
        },
      });
      emit("turn.changed", {
        threadId: selected.id,
        payload: { turn: settled.runState },
      });
      emit("thread.changed", {
        threadId: selected.id,
        payload: { thread: settled },
      });
      emit("threads.changed", {
        threadId: selected.id,
        payload: { thread: settled },
      });
      await waitFor(() => expect(store.current.selectedThread?.runState.status).toBe("complete"));
      expect(store.current.detail?.thread.runState.status).toBe("complete");
      expect(store.current.detail?.messages.find((message) => message.id === turnMessage.id)?.status)
        .toBe("complete");

      vi.mocked(api.thread).mockResolvedValue({
        thread: settled,
        messages: [settledTurnMessage, jobMessage],
      });
      await act(async () => {
        releaseStart();
        await sending;
      });
      await quiet();

      expect(store.current.selectedThread?.runState.status).toBe("complete");
      expect(store.current.threads.find((item) => item.id === selected.id)?.runState.status)
        .toBe("complete");
      expect(store.current.detail?.thread.runState.status).toBe("complete");
      expect(store.current.detail?.messages.find((message) => message.id === jobMessage.id))
        .toMatchObject({ status: "running", parts: [{ type: "process-job", job: { state: "running" } }] });
      // The running row lives in the closed jobs shelf: mounted, not shown.
      expect(screen.getByRole("group", { name: "Exec background job running", hidden: true }))
        .toHaveClass("is-running");
      expect(view.container.querySelectorAll(".thinking-indicator")).toHaveLength(0);
      expect(view.container.querySelectorAll(".process-job-card .process-job-glyph")).toHaveLength(1);
      expect(view.container.querySelectorAll(".activity-dot")).toHaveLength(0);
      expect(screen.queryByRole("button", { name: "Stop response" })).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: "Message" }))
        .toHaveAttribute("aria-placeholder", "Message Alpha…");
      changeComposer(screen.getByRole("combobox", { name: "Message" }), "next turn");
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);

      await quiet(PERSIST_DEBOUNCE_MS + 400);
      const persisted = await deviceStore.hydrate();
      expect(persisted?.buckets
        .flatMap((bucket) => bucket.threads)
        .find((item) => item.id === selected.id)?.runState.status).toBe("complete");
      expect(persisted?.threads.find((item) => item.id === selected.id)?.thread.runState.status)
        .toBe("complete");
    });

    it("does not resurrect a remotely removed conversation from its stale start response", async () => {
      seedTwoThreads();
      const started = thread(selected.id, selected.sourceId, {
        ...selected,
        revision: 2,
        updatedAt: "2026-08-14T09:00:01.000Z",
        runState: {
          id: "turn-1",
          status: "running",
          startedAt: "2026-08-14T09:00:00.000Z",
        },
      });
      let rejectDeletedThreadRead = false;
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId === selected.id && rejectDeletedThreadRead) {
          throw new Error("deletion reconciliation unavailable");
        }
        return detail(
          threadId === other.id ? other : selected,
          threadId === other.id ? "other" : "hello",
        );
      });
      let releaseStart!: () => void;
      vi.mocked(api.startTurn).mockReturnValue(new Promise((resolve) => {
        releaseStart = () => resolve({
          thread: started,
          turn: { id: "turn-1", status: "running" },
        });
      }));
      const store = await openedOnAlpha();

      const sending = store.current.sendTurn({ text: "go" });
      await waitFor(() => expect(api.startTurn).toHaveBeenCalledTimes(1));

      // The remote removal wins while this tab's own delete is between its
      // already-resolved summary lookup and request issuance. Its later
      // transport failure cannot prove what happened, so reconciliation drops
      // the live tombstone but deliberately retains the removal fence. That is
      // the state where a response must quote the epoch from when ITS request
      // was issued: quoting the current epoch would admit the deleted row.
      rejectDeletedThreadRead = true;
      vi.mocked(api.deleteThread).mockRejectedValue(new Error("delete response lost"));
      vi.mocked(api.bootstrap).mockRejectedValue(new Error("refresh unavailable"));
      const deletionError = store.current.deleteThread(selected.id).catch((error: unknown) => error);
      emit("thread.changed", {
        threadId: selected.id,
        payload: { threadId: selected.id, removed: true },
      });
      await waitFor(() => expect(store.current.threads.map((item) => item.id))
        .toEqual([other.id]));
      await waitFor(() => expect(store.current.selectedThreadId).toBe(other.id));
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(other.id));
      await act(async () => {
        await expect(deletionError).resolves.toEqual(expect.objectContaining({
          message: "delete response lost",
        }));
      });

      await act(async () => {
        releaseStart();
        await sending;
      });
      await quiet();

      expect(store.current.threads.map((item) => item.id)).toEqual([other.id]);
      expect(store.current.selectedThreadId).toBe(other.id);
      expect(store.current.detail?.thread.id).toBe(other.id);
      expect(store.current.selectedThread?.id).toBe(other.id);
      expect(api.bootstrap).toHaveBeenCalledTimes(2);

      await quiet(PERSIST_DEBOUNCE_MS + 400);
      const persisted = await deviceStore.hydrate();
      expect(persisted?.buckets.flatMap((bucket) => bucket.threads)
        .some((item) => item.id === selected.id)).toBe(false);
      expect(persisted?.threads.some((item) => item.id === selected.id)).toBe(false);
    });

    it("tombstones a conversation another client deleted, so a slow response cannot restore it", async () => {
      // The removal used to fall through to a bootstrap, and that bootstrap
      // settled the question. Now nothing re-reads afterwards, so a response
      // ISSUED BEFORE the removal and answered after it is the last word --
      // and it still lists the conversation the server has destroyed.
      seedTwoThreads();
      const store = await openedOnAlpha();
      let releaseBootstrap: (() => void) | undefined;
      const heldBootstrap = new Promise<void>((resolve) => { releaseBootstrap = resolve; });
      vi.mocked(api.bootstrap).mockImplementationOnce(async () => {
        await heldBootstrap;
        return bootstrap([agent("alpha", { label: "Alpha" })], [selected, other]);
      });

      emit("agents.changed");
      await quiet();

      emit("thread.changed", {
        threadId: "other-thread",
        payload: { threadId: "other-thread", removed: true },
      });
      await waitFor(() => expect(store.current.threads.map((item) => item.id))
        .toEqual(["alpha-thread"]));

      releaseBootstrap?.();
      await quiet();

      expect(store.current.threads.map((item) => item.id)).toEqual(["alpha-thread"]);
    });

    it("removes the selected listed conversation on a remote delete", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();

      emit("thread.changed", {
        threadId: "alpha-thread",
        payload: { threadId: "alpha-thread", removed: true },
      });

      await waitFor(() => expect(store.current.threads.map((item) => item.id))
        .toEqual(["other-thread"]));
      expect(store.current.selectedThreadId).not.toBe("alpha-thread");
      await quiet();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("keeps the rows a revalidation page does not carry", async () => {
      // `loadThreadBucket` replaces the bucket it reads, which is right for the
      // authoritative fill and wrong for a revalidation: answering one bare
      // event would have cut a bootstrap-seeded window down to one page.
      const older = thread("older-thread", "alpha", { updatedAt: "2026-07-16T09:00:00.000Z" });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [selected, other, older],
      ));
      vi.mocked(api.thread).mockResolvedValue(detail(selected, "hello"));
      // The page carries only the top of the bucket.
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected, other], nextCursor: "cursor-1" });
      const store = await openedOnAlpha();
      expect([...store.current.threads].map((item) => item.id).sort())
        .toEqual(["alpha-thread", "older-thread", "other-thread"]);

      emit("threads.changed");
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);

      expect(api.threads).toHaveBeenCalledTimes(1);
      expect([...store.current.threads].map((item) => item.id).sort())
        .toEqual(["alpha-thread", "older-thread", "other-thread"]);
      // The bucket had no cursor -- a bootstrap carries none -- so it adopts
      // this one and "load more" works again.
      expect(store.current.hasMoreThreads).toBe(true);

      // A later revalidation must NOT overwrite it: its page starts at the top
      // of the bucket, so its cursor walks rows already merged rather than the
      // older ones the bucket is pointing at.
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected, other], nextCursor: "cursor-2" });
      emit("threads.changed");
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
      await act(async () => { await store.current.loadMoreThreads(); });

      expect(vi.mocked(api.threads).mock.calls.at(-1)?.[2]).toBe("cursor-1");
    });

    it("asks one page about a conversation it will never list, and no more", async () => {
      // These events name no agent, so a turn on a BACKGROUND agent emits two
      // of them -- one at the start, one at the finish -- for a conversation
      // this tab will never hold.
      seedTwoThreads();
      await openedOnAlpha();

      emit("threads.changed", { threadId: "background-agent-thread" });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
      expect(api.threads).toHaveBeenCalledTimes(1);

      emit("threads.changed", { threadId: "background-agent-thread" });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);

      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("spends no page request on a bootstrap that failed", async () => {
      // There is no projection for a page to land in -- `loadThreadBucket`
      // no-ops without one -- so the request would be spent and discarded.
      //
      // The persisted agent is what makes this test reach that guard at all:
      // without it `selectedAgentId` is null and the effect returns one clause
      // earlier, which is a different reason and would pass either way.
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockRejectedValue(new Error("bootstrap unavailable"));
      const store = await renderStore();
      await waitFor(() => expect(store.current.error).toBe("bootstrap unavailable"));
      expect(store.current.selectedAgentId).toBe("alpha");
      await quiet();

      expect(api.threads).not.toHaveBeenCalled();
    });

    it("clears the sidebar's responding marker from the cancel's own answer", async () => {
      seedTwoThreads();
      const store = await openedOnAlpha();
      emit("turn.changed", {
        threadId: "alpha-thread",
        payload: { turn: { id: "turn-1", status: "running", startedAt: "2026-08-14T09:00:00.000Z" } },
      });
      await waitFor(() => expect(
        store.current.threads.find((item) => item.id === "alpha-thread")?.runState.status,
      ).toBe("running"));
      vi.mocked(api.cancelTurn).mockResolvedValue({
        cancelled: true,
        thread: { ...selected, runState: { id: "turn-1", status: "cancelled" } },
      });

      await act(async () => { await store.current.cancelTurn(); });

      expect(store.current.threads.find((item) => item.id === "alpha-thread")?.runState.status)
        .toBe("cancelled");
    });

    it("does not carry one bucket's unlisted answer over to another agent's", async () => {
      // A page of agent A's bucket says nothing about agent B's. Remembered by
      // id alone, a conversation that had simply fallen outside A's window
      // silenced every later event for it -- and B's bucket is
      // bootstrap-seeded, so nothing else would ever go and look.
      const betaThread = thread("beta-thread", "beta");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [selected, other],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.thread).mockImplementation(async (threadId) =>
        detail(threadId === "beta-thread" ? betaThread : selected, "hello"));
      vi.mocked(api.threads).mockResolvedValue({ threads: [selected, other] });
      const store = await openedOnAlpha();

      emit("threads.changed", { threadId: "outside-the-window" });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);
      expect(api.threads).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.threads).mock.calls[0]?.[0]).toBe("alpha");

      // The switch itself costs beta's page, because a bootstrap carries only
      // the bucket it was asked for.
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread] });
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedAgentId).toBe("beta"));
      await waitFor(() => expect(api.threads).toHaveBeenCalledTimes(2));

      emit("threads.changed", { threadId: "outside-the-window" });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 200);

      expect(api.threads).toHaveBeenCalledTimes(3);
      expect(vi.mocked(api.threads).mock.calls[2]?.[0]).toBe("beta");
    });

    it("closes a conversation deleted while this tab was still fetching it by id", async () => {
      // The other half of the removal arm: selected, and this tab holds no
      // projection of it at all -- no row in the listing, and its detail read
      // still on the wire. A push deep link opens a conversation exactly like
      // this. There is nothing to name it with, so nothing to tombstone; what
      // it must not do is leave a destroyed conversation on screen.
      seedTwoThreads();
      const store = await openedOnAlpha();
      let answerOutside: ((error: Error) => void) | undefined;
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId !== "outside-thread") return detail(selected, "hello");
        return await new Promise<never>((_resolve, reject) => { answerOutside = reject; });
      });

      act(() => { store.current.selectThread("outside-thread"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe("outside-thread"));
      expect(store.current.detail).toBeNull();

      emit("thread.changed", {
        threadId: "outside-thread",
        payload: { threadId: "outside-thread", removed: true },
      });

      await waitFor(() => expect(store.current.selectedThreadId).toBeNull());
      expect(store.current.actionError).toBe("This conversation was deleted.");
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);

      // The read the selection started is answered the way a server answers for
      // a conversation it no longer has, and puts nothing back.
      await act(async () => {
        answerOutside?.(new ApiError("Conversation not found.", 404, "thread_not_found"));
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      });
      expect(store.current.detail).toBeNull();
      expect(store.current.selectionLoading).toBe(false);
      expect(store.current.selectionError).toBeNull();
      expect([...store.current.threads].map((item) => item.id).sort())
        .toEqual(["alpha-thread", "other-thread"]);
    });
  });
  describe("a conversation cache, message deltas applied to it", () => {
    const alpha = thread("alpha-thread", "alpha");
    const beta = thread("beta-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });
    let eventSequence = 0;

    const streamed = (
      id: string,
      text: string,
      overrides: Partial<WebMessage> = {},
    ): WebMessage => ({
      id,
      threadId: alpha.id,
      role: "assistant",
      parts: [{ type: "text", text }],
      attachments: [],
      createdAt: "2026-08-14T08:00:00.000Z",
      updatedAt: "2026-08-14T08:00:00.000Z",
      status: "running",
      seq: 1,
      ...overrides,
    });

    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `cache-event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-08-14T09:00:00.000Z",
        ...extra,
      }));
    };

    const emitDelta = (threadId: string, delta: Partial<MessageDelta> = {}) => {
      emit("message.delta", {
        threadId,
        payload: {
          messageId: "m1",
          baseSeq: 1,
          seq: 2,
          status: "running",
          updatedAt: "2026-08-14T09:00:00.000Z",
          ops: [],
          ...delta,
        },
      });
    };

    const quiet = async (ms = 400) => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
    };

    /**
     * Every render's (selection, transcript) pair, captured DURING render.
     *
     * An effect cannot see this: `act` flushes effects, so a transcript
     * published one commit late still looks right by the time the test asks.
     * What the operator sees is the commit itself.
     */
    let paints: readonly (readonly [string | null, string | undefined])[] = [];
    function PaintProbe() {
      const store = useConsoleStore();
      paints = [...paints, [store.selectedThreadId, store.detail?.thread.id]];
      return null;
    }

    /** A commit that drew ANOTHER conversation's transcript under this header. */
    const mispaints = () =>
      paints.filter(([selected, shown]) => shown !== undefined && shown !== selected);

    /** The transcript the operator is actually looking at, as text. */
    function Transcript() {
      const store = useConsoleStore();
      return (
        <ol>
          {(store.detail?.messages ?? []).map((message) => (
            <li key={message.id} data-testid={`message-${message.id}`}>
              {message.parts
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("")}
            </li>
          ))}
        </ol>
      );
    }

    const renderConsole = async () => {
      let current: Store | undefined;
      const onChange = (store: Store) => { current = store; };
      paints = [];
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={onChange} />
          <PaintProbe />
          <Transcript />
        </ConsoleStoreProvider>,
      );
      await waitFor(() => expect(current?.loading).toBe(false));
      return {
        get current() {
          if (!current) throw new Error("Store did not initialize.");
          return current;
        },
      };
    };

    const seedTwo = (messages: readonly WebMessage[] = [streamed("m1", "Hel")]) => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alpha, beta],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alpha, beta] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === alpha.id
        ? { thread: alpha, messages }
        : { thread: beta, messages: [streamed("b1", "beta", { threadId: beta.id, seq: 1 })] });
    };

    const openedOnAlpha = async () => {
      const store = await renderConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      return store;
    };

    it("reads a conversation once however often the operator comes back to it", async () => {
      seedTwo();
      const store = await openedOnAlpha();

      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();

      // One read each, and the return trip is answered from what this tab
      // already holds. It used to cost a full transcript every single time.
      expect(vi.mocked(api.thread).mock.calls.map((call) => call[0]))
        .toEqual([alpha.id, beta.id]);
      expect(store.current.detailLoading).toBe(false);
      expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hel");
    });

    it("keeps the history the operator paged back to through a refresh", async () => {
      const recent = streamed("recent", "recent", { createdAt: "2026-08-14T08:00:00.000Z" });
      seedTwo([recent]);
      vi.mocked(api.thread).mockImplementation(async () =>
        ({ thread: alpha, messages: [recent], messagesNextCursor: "cursor-1" }));
      vi.mocked(api.messages).mockResolvedValue({
        messages: [streamed("older", "older", { createdAt: "2026-08-14T07:00:00.000Z" })],
      });
      const store = await openedOnAlpha();

      await act(async () => { await store.current.loadOlderMessages(); });
      expect(store.current.detail?.messages.map((message) => message.id))
        .toEqual(["older", "recent"]);

      // A hint naming a message this transcript does not hold re-reads the
      // conversation -- and that read carries only the newest window.
      emit("message.changed", {
        threadId: alpha.id,
        payload: { messageId: "brand-new", updatedAt: "2026-08-14T09:00:00.000Z" },
      });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(2));
      await quiet();

      expect(store.current.detail?.messages.map((message) => message.id))
        .toEqual(["older", "recent"]);
      // The page it walked back to is still reachable from the cursor that
      // reached it, not from the one the window read carries.
      expect(store.current.hasOlderMessages).toBe(false);
    });

    it("asks for half a page of everything on a lean link", async () => {
      writeDataModeSetting("lean");
      const recent = streamed("recent", "recent", { createdAt: "2026-08-14T08:00:00.000Z" });
      seedTwo([recent]);
      vi.mocked(api.thread).mockImplementation(async () =>
        ({ thread: alpha, messages: [recent], messagesNextCursor: "cursor-1" }));
      vi.mocked(api.messages).mockResolvedValue({ messages: [] });
      const store = await openedOnAlpha();

      expect(api.bootstrap).toHaveBeenCalledWith(
        expect.any(AbortSignal),
        expect.objectContaining({ limit: LEAN_THREAD_PAGE_LIMIT }),
      );
      expect(LEAN_THREAD_PAGE_LIMIT).toBeLessThan(THREAD_PAGE_LIMIT);

      act(() => { store.current.setShowArchived(true); });
      await waitFor(() => { expect(api.threads).toHaveBeenCalled(); });
      expect(vi.mocked(api.threads).mock.calls.at(-1)?.[4]).toBe(LEAN_THREAD_PAGE_LIMIT);

      await act(async () => { await store.current.loadOlderMessages(); });
      expect(vi.mocked(api.messages).mock.calls.at(-1)?.[3]).toBe(LEAN_MESSAGE_PAGE_LIMIT);
      expect(LEAN_MESSAGE_PAGE_LIMIT).toBeLessThan(MESSAGE_PAGE_LIMIT);
    });

    it("applies a running turn's writes on one tick on a lean link, and a finish at once", async () => {
      writeDataModeSetting("lean");
      seedTwo([streamed("m1", "Hel")]);
      const store = await openedOnAlpha();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        emitDelta(alpha.id, { ops: [{ op: "append", index: 0, delta: "l" }] });
        emitDelta(alpha.id, { baseSeq: 2, seq: 3, ops: [{ op: "append", index: 0, delta: "o" }] });

        // Both writes are in the cache; neither has been painted yet. A phone
        // rendering every frame of a running turn spends battery, not bytes,
        // and this is the one that costs battery.
        expect(screen.getByTestId("message-m1").textContent).toBe("Hel");

        await act(async () => { await vi.advanceTimersByTimeAsync(LEAN_DELTA_BATCH_MS); });
        expect(screen.getByTestId("message-m1").textContent).toBe("Hello");

        // The write that ENDS the turn is not batched: a finished answer that
        // arrives a second late reads as a console that is still thinking.
        emitDelta(alpha.id, {
          baseSeq: 3,
          seq: 4,
          status: "complete",
          ops: [{ op: "append", index: 0, delta: "!" }],
        });
        expect(screen.getByTestId("message-m1").textContent).toBe("Hello!");
      } finally {
        vi.useRealTimers();
      }
      expect(vi.mocked(api.thread).mock.calls.length).toBe(1);
      expect(store.current.detail?.messages.at(-1)?.status).toBe("complete");
    });

    it("applies a streamed write to the open transcript and asks for nothing", async () => {
      const settled = streamed("m0", "earlier", {
        createdAt: "2026-08-14T07:00:00.000Z",
        status: "complete",
        seq: 3,
      });
      seedTwo([settled, streamed("m1", "Hel")]);
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;
      const before = store.current.detail?.messages ?? [];

      emitDelta(alpha.id, { ops: [{ op: "append", index: 0, delta: "lo" }] });
      await waitFor(async () =>
        expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hello"));
      await quiet();

      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(api.message).not.toHaveBeenCalled();
      const after = store.current.detail?.messages ?? [];
      // The message the write did not touch is the SAME object: assistant-ui
      // caches its conversion under that identity, so replacing it re-converts
      // a transcript nothing happened to.
      expect(after[0]).toBe(before[0]);
      expect(after[1]).not.toBe(before[1]);
      expect(after[1]?.seq).toBe(2);
    });

    it("converges full-read and streamed attribution, then preserves it through one-message repair", async () => {
      const initialAttribution = {
        requested: { model: "provider:primary", effort: "high" },
        attempted: { model: "provider:primary", effort: "high", effectiveEffort: "high" },
        disposition: "requested" as const,
        transitions: [],
        retries: [],
      };
      const fallbackAttribution = {
        requested: { model: "provider:primary", effort: "high" },
        attempted: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "max" },
        disposition: "fallback" as const,
        transitions: [{ from: "provider:primary", to: "provider:fallback", reason: "overloaded" }],
        retries: [{ model: "provider:primary", retryIndex: 1, reason: "overloaded" }],
      };
      seedTwo([streamed("m1", "Hel", { attribution: initialAttribution })]);
      const store = await openedOnAlpha();
      const conversationReads = vi.mocked(api.thread).mock.calls.length;

      emitDelta(alpha.id, {
        ops: [{ op: "append", index: 0, delta: "lo" }],
        attribution: fallbackAttribution,
      });
      await waitFor(() => expect(store.current.detail?.messages[0]?.attribution).toEqual(fallbackAttribution));
      expect(vi.mocked(api.thread).mock.calls.length).toBe(conversationReads);
      expect(api.message).not.toHaveBeenCalled();

      vi.mocked(api.message).mockResolvedValue(streamed("m1", "Hello!", {
        seq: 9,
        status: "complete",
        attribution: { ...fallbackAttribution, executed: fallbackAttribution.attempted },
      }));
      emitDelta(alpha.id, {
        baseSeq: 8,
        seq: 9,
        status: "complete",
        attribution: { ...fallbackAttribution, executed: fallbackAttribution.attempted },
      });

      await waitFor(() => expect(api.message).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(store.current.detail?.messages[0]?.attribution).toMatchObject({
        disposition: "fallback",
        executed: { model: "provider:fallback", effectiveEffort: "max" },
      }));
      expect(vi.mocked(api.thread).mock.calls.length).toBe(conversationReads);
    });

    it("learns the address of a reply file's copy made after the answer was on screen", async () => {
      const talk = {
        type: "attachment" as const,
        id: "talk-part",
        artifactId: "artifact-talk",
        name: "talk.mp3",
        mediaType: "audio/mpeg",
        sizeBytes: 2048,
        integrityId: `sha256:${"a".repeat(64)}`,
      };
      const answer = streamed("m1", "Here it is", { status: "complete", seq: 4, parts: [{ type: "text", text: "Here it is" }, talk] });
      seedTwo([answer]);
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;
      const storedUrl = "/api/v1/uploads/reply%3Am1%3Atalk-part/content";
      // The copy is finished: the service says the message changed, and answers
      // it at the version this tab already holds.
      vi.mocked(api.message).mockResolvedValue({ ...answer, parts: [answer.parts[0]!, { ...talk, storedUrl }] });

      emit("message.changed", { threadId: alpha.id, payload: { messageId: "m1", updatedAt: answer.updatedAt } });

      await waitFor(() => expect(store.current.detail?.messages[0]?.parts[1]).toEqual({ ...talk, storedUrl }));
      expect(store.current.detail?.messages[0]?.seq).toBe(4);
      expect(api.message).toHaveBeenCalledTimes(1);
      // The one message, never the conversation around it.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
    });

    it("consumes a status-only write so the next one still applies", async () => {
      seedTwo();
      const store = await openedOnAlpha();

      emitDelta(alpha.id, { baseSeq: 1, seq: 2, status: "complete", ops: [] });
      await waitFor(() => expect(store.current.detail?.messages[0]?.status).toBe("complete"));
      emitDelta(alpha.id, {
        baseSeq: 2,
        seq: 3,
        status: "complete",
        ops: [{ op: "append", index: 0, delta: "lo" }],
      });
      await waitFor(async () =>
        expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hello"));

      expect(api.message).not.toHaveBeenCalled();
    });

    it("reads the one message a missed write moved, and reads it once", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;
      let answer!: (message: WebMessage) => void;
      vi.mocked(api.message).mockImplementation(async () =>
        new Promise<WebMessage>((resolve) => { answer = resolve; }));

      // Three frames of a turn this tab has fallen behind on. Without the join
      // every frame of the rest of the turn would buy its own request.
      emitDelta(alpha.id, { baseSeq: 4, seq: 5, ops: [{ op: "append", index: 0, delta: "a" }] });
      emitDelta(alpha.id, { baseSeq: 5, seq: 6, ops: [{ op: "append", index: 0, delta: "b" }] });
      emitDelta(alpha.id, { baseSeq: 6, seq: 7, ops: [{ op: "append", index: 0, delta: "c" }] });
      await waitFor(() => expect(api.message).toHaveBeenCalledTimes(1));

      await act(async () => {
        answer(streamed("m1", "Helloabc", { seq: 7, status: "complete" }));
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      });
      await quiet();

      expect(api.message).toHaveBeenCalledTimes(1);
      expect(api.message).toHaveBeenCalledWith(alpha.id, "m1", expect.any(AbortSignal));
      // ONE message, never the conversation around it.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(store.current.detail?.messages[0]?.seq).toBe(7);
      expect(await screen.findByTestId("message-m1")).toHaveTextContent("Helloabc");
    });

    it("spends no message read on a conversation it has not opened yet", async () => {
      // The cold read of the conversation the operator just opened is on the
      // wire when a delta for it arrives. There is nothing to apply it to and
      // nowhere for a message read to land -- one issued here bought an answer
      // the cache then dropped on the floor.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alpha, beta],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alpha, beta] });
      vi.mocked(api.thread).mockResolvedValue({
        thread: alpha,
        messages: [streamed("m1", "Hello", { seq: 2, status: "complete" })],
      });
      let releaseRead!: (detail: ThreadDetail) => void;
      vi.mocked(api.thread).mockImplementationOnce(async () =>
        new Promise<ThreadDetail>((resolve) => { releaseRead = resolve; }));
      const store = await renderConsole();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alpha.id));
      await waitFor(() => expect(releaseRead).toBeDefined());

      emitDelta(alpha.id, { baseSeq: 1, seq: 2, ops: [{ op: "append", index: 0, delta: "lo" }] });
      await quiet();
      expect(api.message).not.toHaveBeenCalled();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(1);

      // The answer this read carries predates that write, so it lands BEHIND --
      // and costs exactly one more read rather than leaving a transcript on
      // screen that looks settled and is not.
      await act(async () => {
        releaseRead({ thread: alpha, messages: [streamed("m1", "Hel", { seq: 1 })] });
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(2));
      await waitFor(async () =>
        expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hello"));
      await quiet();

      expect(api.message).not.toHaveBeenCalled();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(2);
    });

    it("follows up on a deep-link read a write overtook", async () => {
      // A push notification or a search hit opens a conversation this tab holds
      // no row for, and THAT read goes out from `selectThread` rather than from
      // the selection effect. It is the same race, and it was the one read that
      // did not quote the clock: a write landing while it was on the wire left
      // it looking like the newest thing the server had said.
      //
      // The deep-link read is the ONLY read this open makes -- the selection
      // effect stands aside for it -- so the delta has to be answered by the
      // clock that read quoted, and by nothing else.
      seedTwo();
      const store = await openedOnAlpha();
      const deepLinked = thread("deep-linked", "alpha");
      const stale = (): ThreadDetail => ({
        thread: deepLinked,
        messages: [streamed("d1", "Hel", { threadId: deepLinked.id, seq: 1 })],
      });
      const opens: ((detail: ThreadDetail) => void)[] = [];
      vi.mocked(api.thread).mockImplementation(async (threadId) => {
        if (threadId !== deepLinked.id) return { thread: alpha, messages: [streamed("m1", "Hel")] };
        // The FIRST open -- `selectThread`'s own -- is held; the follow-up
        // answers at once, with the version the delta described.
        if (opens.length === 0) {
          return new Promise<ThreadDetail>((resolve) => { opens.push(resolve); });
        }
        opens.push(() => undefined);
        return {
          thread: deepLinked,
          messages: [streamed("d1", "Hello", {
            threadId: deepLinked.id, seq: 2, status: "complete",
          })],
        };
      });
      const reads = vi.mocked(api.thread).mock.calls.length;

      act(() => {
        store.current.selectThread(deepLinked.id);
        // While the deep-link request is on the wire.
        FakeEventSource.latest?.emit("message.delta", {
          id: "deep-link-delta",
          version: 1,
          type: "message.delta",
          at: "2026-08-14T09:00:00.000Z",
          threadId: deepLinked.id,
          payload: {
            messageId: "d1",
            baseSeq: 1,
            seq: 2,
            status: "complete",
            updatedAt: "2026-08-14T09:00:00.000Z",
            ops: [{ op: "append", index: 0, delta: "lo" }],
          },
        });
      });
      await waitFor(() => expect(opens.length).toBe(1));
      // Nothing was spent on a conversation there was nowhere to land it in.
      expect(api.message).not.toHaveBeenCalled();

      await act(async () => {
        opens[0]?.(stale());
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      });

      // The deep-link answer predates the write, so it costs one follow-up --
      // and exactly one: the open itself is a single read now.
      await waitFor(async () =>
        expect(await screen.findByTestId("message-d1")).toHaveTextContent("Hello"));
      await quiet();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads + 2);
      expect(api.message).not.toHaveBeenCalled();
    });

    it("reads again for a version that became known while the repair was out", async () => {
      // The join is what keeps a copy that fell behind from buying a request
      // per streamed frame. It must not also swallow the frames: the read on
      // the wire was issued before those versions existed.
      seedTwo();
      const store = await openedOnAlpha();
      const answers: ((message: WebMessage) => void)[] = [];
      vi.mocked(api.message).mockImplementation(async () =>
        new Promise<WebMessage>((resolve) => { answers.push(resolve); }));

      emitDelta(alpha.id, { baseSeq: 4, seq: 5, ops: [{ op: "append", index: 0, delta: "a" }] });
      await waitFor(() => expect(answers.length).toBe(1));
      // A LATER version, learned while the first read was still out.
      emitDelta(alpha.id, { baseSeq: 5, seq: 6, ops: [{ op: "append", index: 0, delta: "b" }] });

      await act(async () => {
        answers[0]?.(streamed("m1", "Helloa", { seq: 5 }));
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      });
      await waitFor(() => expect(answers.length).toBe(2));

      await act(async () => {
        answers[1]?.(streamed("m1", "Helloab", { seq: 6, status: "complete" }));
        await new Promise((resolve) => { setTimeout(resolve, 0); });
      });
      await quiet();

      expect(api.message).toHaveBeenCalledTimes(2);
      expect(store.current.detail?.messages[0]?.seq).toBe(6);
      expect(await screen.findByTestId("message-m1")).toHaveTextContent("Helloab");
      // Still never the conversation around it.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(1);
    });

    it("ignores a write it is already past instead of reading for it", async () => {
      seedTwo([streamed("m1", "Hello", { seq: 6 })]);
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;

      emitDelta(alpha.id, { baseSeq: 3, seq: 4, ops: [{ op: "append", index: 0, delta: "!" }] });
      await quiet();

      expect(api.message).not.toHaveBeenCalled();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(store.current.detail?.messages[0]?.seq).toBe(6);
    });

    it("repairs the one message a hint names when the transcript already holds it", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;
      vi.mocked(api.message).mockResolvedValue(
        streamed("m1", "reconciled", { seq: 4, status: "complete" }),
      );

      emit("message.changed", {
        threadId: alpha.id,
        payload: { messageId: "m1", updatedAt: "2026-08-14T09:00:00.000Z" },
      });
      await waitFor(async () =>
        expect(await screen.findByTestId("message-m1")).toHaveTextContent("reconciled"));
      await quiet();

      expect(api.message).toHaveBeenCalledTimes(1);
      // The four reconciliation write paths bump a version with no delta, and
      // this is the read they cost: one message, not the conversation.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(store.current.detail?.messages[0]?.status).toBe("complete");
    });

    it("keeps a background conversation's run state without reading it again", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      const reads = vi.mocked(api.thread).mock.calls.length;

      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { id: "turn-9", status: "running", startedAt: "2026-08-14T09:00:00.000Z" } },
      });
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();

      expect(store.current.detail?.thread.runState).toEqual({
        id: "turn-9",
        status: "running",
        startedAt: "2026-08-14T09:00:00.000Z",
      });
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
    });

    it("re-reads a conversation whose transcript moved while it was not on screen", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      const reads = vi.mocked(api.thread).mock.calls.length;

      // Nothing is fetched WHILE it is in the background...
      emit("message.changed", {
        threadId: alpha.id,
        payload: { messageId: "m1", updatedAt: "2026-08-14T09:00:00.000Z" },
      });
      await quiet();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(api.message).not.toHaveBeenCalled();

      // ...and opening it is what pays for what it missed.
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(reads + 1));
    });

    it("knows a turn is running on a conversation the listing does not show", async () => {
      // The sidebar shows one agent's one bucket. A turn running on another
      // agent -- or past the listed page -- is still one this tab is watching,
      // and everything that defers to a running turn has to be able to see it.
      // Read off the CACHE's held set for exactly that reason.
      const runningAlpha = { ...alpha, runState: { status: "running" as const, id: "turn-1" } };
      const gamma = thread("gamma-thread", "beta");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [runningAlpha],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [gamma] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === gamma.id
        ? { thread: gamma, messages: [] }
        : { thread: runningAlpha, messages: [streamed("m1", "Hel")] });
      const store = await openedOnAlpha();
      expect(store.current.hasRunningThread).toBe(true);

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(gamma.id));
      await quiet();

      // Beta's bucket is what the sidebar draws, and alpha is nowhere in it...
      expect(store.current.visibleThreads.map((row) => row.id)).toEqual([gamma.id]);
      expect(store.current.selectedThread?.id).toBe(gamma.id);
      expect(store.current.selectedThread?.runState.status).not.toBe("running");
      // ...but alpha is still held, and still running.
      expect(store.current.hasRunningThread).toBe(true);
    });

    it("buys each bucket's page once, however often the operator switches back", async () => {
      const gamma = thread("gamma-thread", "beta");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alpha],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [gamma] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === gamma.id
        ? { thread: gamma, messages: [] }
        : { thread: alpha, messages: [streamed("m1", "Hel")] });
      const store = await openedOnAlpha();

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(gamma.id));
      act(() => { store.current.selectAgent("alpha"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(gamma.id));
      await quiet();

      // Alpha's bucket came with the bootstrap and beta's was read once. The
      // return trips cost neither a page nor a transcript.
      expect(vi.mocked(api.threads).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([["beta", false]]);
      expect(vi.mocked(api.thread).mock.calls.map((call) => call[0]))
        .toEqual([alpha.id, gamma.id]);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("never paints the conversation the operator just left under the new header", async () => {
      // The selection is state and the transcript is state, and publishing the
      // cached one from an EFFECT puts them in different commits: the header,
      // the composer and the run controls switch a frame before the transcript
      // does, so a cached A->B->A flashes the previous conversation.
      seedTwo();
      const store = await openedOnAlpha();
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));

      paints = [];
      act(() => { store.current.selectThread(alpha.id); });

      expect(store.current.detail?.thread.id).toBe(alpha.id);
      expect(mispaints()).toEqual([]);
      // And the same on the way back, where the cache is warm both ways.
      paints = [];
      act(() => { store.current.selectThread(beta.id); });
      expect(mispaints()).toEqual([]);
    });

    it("never paints another agent's conversation while switching agents", async () => {
      const gamma = thread("gamma-thread", "beta");
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [alpha],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [gamma] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === gamma.id
        ? { thread: gamma, messages: [] }
        : { thread: alpha, messages: [streamed("m1", "Hel")] });
      const store = await openedOnAlpha();
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(gamma.id));

      paints = [];
      act(() => { store.current.selectAgent("alpha"); });

      expect(mispaints()).toEqual([]);
    });

    it("keeps the current conversation selected when restoring another conversation", async () => {
      const archived = thread("archived-thread", "alpha", {
        archivedAt: "2026-07-17T09:30:00.000Z",
        updatedAt: "2026-07-17T09:30:00.000Z",
      });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alpha, archived],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alpha, archived] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === archived.id
        ? { thread: archived, messages: [streamed("a1", "archived", { threadId: archived.id })] }
        : { thread: alpha, messages: [streamed("m1", "Hel")] });
      vi.mocked(api.patchThread).mockResolvedValue({ ...archived, archivedAt: null, revision: 2 });
      const store = await openedOnAlpha();

      paints = [];
      await act(async () => { await store.current.unarchiveThread(archived.id); });

      expect(store.current.selectedThreadId).toBe(alpha.id);
      await quiet();
      expect(mispaints()).toEqual([]);
    });

    it("never paints the old transcript when a failed delete gives the selection back", async () => {
      // A bootstrap that answered while the conversation was tombstoned moves
      // the selection to a survivor; the refusal then gives it back. Both are
      // selection moves, and the second one used to leave the survivor's
      // transcript under the restored conversation's header.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alpha, beta],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alpha, beta] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === beta.id
        ? { thread: beta, messages: [streamed("b1", "beta", { threadId: beta.id })] }
        : { thread: alpha, messages: [streamed("m1", "Hel")] });
      let failDelete!: (error: unknown) => void;
      vi.mocked(api.deleteThread).mockImplementation(async () =>
        new Promise<void>((_resolve, reject) => { failDelete = reject; }));
      const store = await openedOnAlpha();

      const deleted = store.current.deleteThread(alpha.id);
      await waitFor(() => expect(failDelete).toBeDefined());
      // The bootstrap answers while the tombstone stands and re-resolves the
      // selection onto the survivor.
      emit("agents.changed");
      await waitFor(() => expect(store.current.selectedThreadId).toBe(beta.id));
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));

      paints = [];
      await act(async () => {
        failDelete(new ApiError("Cancel the active turn first.", 409, "turn_active"));
        await expect(deleted).rejects.toBeInstanceOf(ApiError);
      });
      await waitFor(() => expect(store.current.selectedThreadId).toBe(alpha.id));
      await quiet();

      expect(mispaints()).toEqual([]);
    });

    it("re-reads a background conversation whose summary event moved its transcript", async () => {
      // A cron page that reconciled and a turn that started both move a
      // transcript and say so only through the conversation's own summary
      // event. Held from before, it would answer the next open from a
      // transcript that is behind, with nothing left to correct it.
      seedTwo();
      const store = await openedOnAlpha();
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      const reads = vi.mocked(api.thread).mock.calls.length;

      emit("thread.changed", {
        threadId: alpha.id,
        payload: { thread: { ...alpha, revision: 2, messageCount: 4 } },
      });
      await quiet();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);

      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(reads + 1));
    });

    it("re-reads the conversation on screen at once, and each kept one when it is opened", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      // The stream's own first `ready`, so the one below is known to have a
      // GAP behind it rather than being the snapshot the mount already read.
      emit("ready", { payload: { version: 1 } });
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      const reads = vi.mocked(api.thread).mock.calls.length;

      act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
      await waitFor(() => expect(store.current.connection).toBe("reconnecting"));
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      emit("ready", { payload: { version: 1 } });
      await quiet();

      // ONE read now -- the conversation on screen. A reconnect used to buy the
      // whole snapshot on top of it.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads + 1);
      expect(vi.mocked(api.thread).mock.calls.at(-1)?.[0]).toBe(beta.id);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);

      // And ONE for the conversation it kept, deferred to the moment it is
      // opened. Both are unconditional only because this fixture serves no
      // validator -- see "re-reads every conversation it kept across a gap,
      // conditionally".
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 400);
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(reads + 2));
      await quiet();
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads + 2);
      expect(store.current.detail?.thread.id).toBe(alpha.id);
    }, 15_000);

    it("hands a transcript nothing touched back as the very array it held", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      const before = store.current.detail?.messages;

      emit("message.changed", {
        threadId: alpha.id,
        payload: { messageId: "unheld", updatedAt: "2026-08-14T09:00:00.000Z" },
      });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(2));
      await quiet();

      // assistant-ui short-circuits its entire store update on this identity,
      // so a refresh that rebuilt the array re-converted every message in it.
      expect(store.current.detail?.messages).toBe(before);
    });
  });

  describe("a stream subscribed to the conversation on screen", () => {
    const alpha = thread("alpha-thread", "alpha");
    const beta = thread("beta-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });
    const gamma = thread("gamma-thread", "alpha", { updatedAt: "2026-07-17T08:00:00.000Z" });
    let eventSequence = 0;

    const held = (
      id: string,
      text: string,
      overrides: Partial<WebMessage> = {},
    ): WebMessage => ({
      id,
      threadId: alpha.id,
      role: "assistant",
      parts: [{ type: "text", text }],
      attachments: [],
      createdAt: "2026-08-14T08:00:00.000Z",
      updatedAt: "2026-08-14T08:00:00.000Z",
      status: "running",
      seq: 1,
      ...overrides,
    });

    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `stream-event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-08-14T09:00:00.000Z",
        ...extra,
      }));
    };

    const quiet = async (ms = 400) => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
    };

    /** The stream currently open, and what conversation it named. */
    const liveUrl = () => FakeEventSource.instances.at(-1)?.url;
    const streamCount = () => FakeEventSource.instances.length;

    const seedTwo = (messages: readonly WebMessage[] = [held("m1", "Hel")]) => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [alpha, beta],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [alpha, beta] });
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === alpha.id
        ? { thread: alpha, messages, etag: 'W/"alpha-1"' }
        : { thread: beta, messages: [held("b1", "beta", { threadId: beta.id })], etag: 'W/"beta-1"' });
    };

    /** The transcript the operator is actually looking at, as text. */
    function StreamTranscript() {
      const store = useConsoleStore();
      return (
        <ol>
          {(store.detail?.messages ?? []).map((message) => (
            <li key={message.id} data-testid={`message-${message.id}`}>
              {message.parts
                .map((part) => (part.type === "text" ? part.text : ""))
                .join("")}
            </li>
          ))}
        </ol>
      );
    }

    const openedOnAlpha = async () => {
      let current: Store | undefined;
      const onChange = (store: Store) => { current = store; };
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={onChange} />
          <StreamTranscript />
        </ConsoleStoreProvider>,
      );
      await waitFor(() => expect(current?.loading).toBe(false));
      const store = {
        get current() {
          if (!current) throw new Error("Store did not initialize.");
          return current;
        },
      };
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();
      return store;
    };

    /** The stream drops the way a browser reports it: an error, then an open. */
    const dropAndReopen = () => {
      act(() => FakeEventSource.latest?.onerror?.(new Event("error")));
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
    };

    it("repairs an idle snapshot when a turn starts before the first stream subscribes", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      seedTwo([]);
      const store = await openedOnAlpha();

      // The stored selection lets the first socket subscribe to Alpha before
      // the bootstrap answers. No subscription rebuild may accidentally turn
      // this into the already-covered reconnect path.
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);
      expect(store.current.selectedThread?.runState.status).toBe("idle");

      // Another client starts the turn after the idle snapshot was sampled but
      // before this socket registers. SSE has no replay, so the browser sees no
      // start event; its first `ready` is the only proof the subscription now
      // covers future transitions.
      const running = thread(alpha.id, "alpha", {
        revision: 2,
        updatedAt: "2026-08-14T09:00:00.000Z",
        messageCount: 1,
        runState: { status: "running", id: "turn-1" },
      });
      vi.mocked(api.threadIfChanged).mockResolvedValue({
        thread: running,
        messages: [held("m1", "Working")],
        etag: 'W/"alpha-2"',
      });

      emit("ready", { payload: { version: 1 } });

      await waitFor(() => expect(api.threadIfChanged)
        .toHaveBeenCalledWith(alpha.id, 'W/"alpha-1"', expect.any(AbortSignal)));
      await waitFor(() => expect(store.current.selectedThread?.runState)
        .toEqual({ status: "running", id: "turn-1" }));
      expect(store.current.visibleThreads.find((item) => item.id === alpha.id)?.runState)
        .toEqual({ status: "running", id: "turn-1" });
      expect(store.current.detail?.thread.runState)
        .toEqual({ status: "running", id: "turn-1" });
      expect(store.current.hasRunningThread).toBe(true);

      const reads = vi.mocked(api.threadIfChanged).mock.calls.length;
      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(api.threadIfChanged).toHaveBeenCalledTimes(reads);
    });

    it("repairs a running snapshot when a turn finishes before the first stream subscribes", async () => {
      const running = thread(alpha.id, "alpha", {
        revision: 2,
        runState: { status: "running", id: "turn-1" },
      });
      const complete = thread(alpha.id, "alpha", {
        revision: 3,
        updatedAt: "2026-08-14T09:00:00.000Z",
        runState: { status: "complete", id: "turn-1" },
      });
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [running, beta],
      ));
      vi.mocked(api.threads).mockResolvedValue({ threads: [running, beta] });
      vi.mocked(api.thread).mockResolvedValue({ thread: running, messages: [], etag: 'W/"alpha-2"' });
      vi.mocked(api.threadIfChanged).mockResolvedValue({
        thread: complete,
        messages: [],
        etag: 'W/"alpha-3"',
      });
      const store = await openedOnAlpha();
      expect(store.current.hasRunningThread).toBe(true);

      emit("ready", { payload: { version: 1 } });

      await waitFor(() => expect(store.current.selectedThread?.runState.status).toBe("complete"));
      expect(store.current.detail?.thread.runState.status).toBe("complete");
      expect(store.current.hasRunningThread).toBe(false);
    });

    it("defers first-ready repair until bootstrap and repairs past its opening read", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      const running = thread(alpha.id, "alpha", {
        revision: 2,
        runState: { status: "running", id: "turn-1" },
      });
      let releaseBootstrap: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        releaseBootstrap = () => resolve(bootstrap(
          [agent("alpha", { label: "Alpha" })],
          [alpha, beta],
        ));
      }));
      let releaseOpeningRead: () => void = () => undefined;
      vi.mocked(api.thread)
        .mockImplementationOnce(() => new Promise((resolve) => {
          releaseOpeningRead = () => resolve({ thread: alpha, messages: [], etag: 'W/"alpha-1"' });
        }))
        .mockResolvedValue({ thread: running, messages: [], etag: 'W/"alpha-2"' });

      let current: Store | undefined;
      const onChange = (store: Store) => { current = store; };
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={onChange} />
        </ConsoleStoreProvider>,
      );
      await waitFor(() => expect(api.thread).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(FakeEventSource.latest).toBeDefined());
      emit("ready", { payload: { version: 1 } });
      // Hydration starts the opening read immediately, but first-ready repair
      // still waits until bootstrap establishes the server-owned selection.
      expect(api.thread).toHaveBeenCalledTimes(1);

      act(() => { releaseBootstrap(); });
      await waitFor(() => expect(vi.mocked(api.thread).mock.calls.length).toBe(2));
      await waitFor(() => expect(current?.selectedThread?.runState.status).toBe("running"));

      act(() => { releaseOpeningRead(); });
      await quiet();
      expect(current?.selectedThread?.runState.status).toBe("running");
      expect(current?.detail?.thread.runState.status).toBe("running");
    });

    it("coalesces a reconnect during first-ready repair into one trailing read", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      seedTwo([]);
      await openedOnAlpha();
      let releaseRepair: () => void = () => undefined;
      vi.mocked(api.threadIfChanged)
        .mockImplementationOnce(() => new Promise((resolve) => {
          releaseRepair = () => resolve(NOT_MODIFIED);
        }))
        .mockResolvedValue(NOT_MODIFIED);

      emit("ready", { payload: { version: 1 } });
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(1));
      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      expect(api.threadIfChanged).toHaveBeenCalledTimes(1);

      act(() => { releaseRepair(); });
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(2));
      await quiet();
      expect(api.threadIfChanged).toHaveBeenCalledTimes(2);
    });

    it("does not let first-ready repair undo a terminal turn event", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      seedTwo([]);
      const store = await openedOnAlpha();
      const lateRunning = thread(alpha.id, "alpha", {
        revision: alpha.revision,
        runState: { status: "running", id: "turn-1" },
      });
      let releaseRepair: () => void = () => undefined;
      vi.mocked(api.threadIfChanged)
        .mockImplementationOnce(() => new Promise((resolve) => {
          releaseRepair = () => resolve({
            thread: lateRunning,
            messages: [],
            etag: 'W/"alpha-race"',
          });
        }))
        .mockResolvedValue(NOT_MODIFIED);

      emit("ready", { payload: { version: 1 } });
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(1));
      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { status: "complete", id: "turn-1" } },
      });
      act(() => { releaseRepair(); });

      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(2));
      await quiet();
      expect(store.current.selectedThread?.runState)
        .toEqual({ status: "complete", id: "turn-1" });
      expect(store.current.detail?.thread.runState)
        .toEqual({ status: "complete", id: "turn-1" });
      expect(store.current.hasRunningThread).toBe(false);
    });

    it("does not resurrect a conversation removed during first-ready repair", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      seedTwo([]);
      const store = await openedOnAlpha();
      let releaseRepair: () => void = () => undefined;
      vi.mocked(api.threadIfChanged).mockImplementationOnce(() => new Promise((resolve) => {
        releaseRepair = () => resolve({
          thread: { ...alpha, revision: 2 },
          messages: [],
          etag: 'W/"alpha-2"',
        });
      }));

      emit("ready", { payload: { version: 1 } });
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(1));
      emit("thread.changed", { threadId: alpha.id, payload: { removed: true } });
      await waitFor(() => expect(store.current.selectedThreadId).toBe(beta.id));
      act(() => { releaseRepair(); });
      await quiet();

      expect(store.current.threads.some((item) => item.id === alpha.id)).toBe(false);
      expect(store.current.detail?.thread.id).toBe(beta.id);
    });

    it("spends first ready without a detail request when no conversation is selected", async () => {
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [],
      ));
      const store = await renderStore();

      emit("ready", { payload: { version: 1 } });
      await quiet();

      expect(store.current.selectedThreadId).toBeNull();
      expect(api.thread).not.toHaveBeenCalled();
      expect(api.threadIfChanged).not.toHaveBeenCalled();
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("retains first-ready repair through a failed mount bootstrap", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: alpha.id }));
      const running = thread(alpha.id, "alpha", {
        revision: 2,
        runState: { status: "running", id: "turn-1" },
      });
      vi.mocked(api.bootstrap)
        .mockRejectedValueOnce(new Error("snapshot unavailable"))
        .mockResolvedValue(bootstrap([agent("alpha", { label: "Alpha" })], [alpha, beta]));
      vi.mocked(api.thread).mockResolvedValue({
        thread: running,
        messages: [],
        etag: 'W/"alpha-2"',
      });
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const store = await renderStore();
      expect(store.current.hasServerSnapshot).toBe(false);

      emit("ready", { payload: { version: 1 } });

      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.selectedThread?.runState.status).toBe("running"));
      expect(store.current.hasServerSnapshot).toBe(true);
      expect(store.current.connection).toBe("live");
    });

    it("names the conversation on screen on the stream itself", async () => {
      seedTwo();
      const store = await openedOnAlpha();

      // Nothing was selected when the console opened its first stream, and an
      // empty `?thread=` is a 400 -- so the parameter is absent, not blank.
      expect(FakeEventSource.instances[0]?.url).toBe("/api/v1/events");
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);

      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      await quiet();

      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(beta.id)}`);
      // The stream it re-pointed is closed; a console holding both would count
      // twice against the server's client cap.
      expect(FakeEventSource.instances.at(-2)?.closed).toBe(true);
    });

    it("costs one reconnect for a switch, and none for one the operator took back", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      const opened = streamCount();

      // Away and back inside the debounce: the subscription never moved, so
      // there was never anything to re-point.
      act(() => { store.current.selectThread(beta.id); });
      act(() => { store.current.selectThread(alpha.id); });
      await quiet();
      expect(streamCount()).toBe(opened);
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);

      // A switch that settles costs exactly one.
      act(() => { store.current.selectThread(beta.id); });
      await quiet();
      expect(streamCount()).toBe(opened + 1);
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(beta.id)}`);
    });

    it("answers a reconnect with one conditional read instead of the whole projection", async () => {
      seedTwo();
      vi.mocked(api.agentSkills).mockResolvedValue({ status: "ready", items: [], total: 0 });
      const store = await openedOnAlpha();
      await waitFor(() => expect(store.current.skillRegistry.status).toBe("ready"));
      const reads = vi.mocked(api.thread).mock.calls.length;
      const transcript = store.current.detail?.messages;
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();

      // The validator the opening read was served with, quoted back.
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[alpha.id, 'W/"alpha-1"']]);
      // A reconnect used to buy the whole snapshot and the whole conversation.
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      // Nothing was replaced, so assistant-ui keeps every conversion it made.
      expect(store.current.detail?.messages).toBe(transcript);
      expect(store.current.connection).toBe("live");
    });

    it("keeps a failed gap repair stale and retries once before surfacing the error", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      // Settle the mount's first-ready obligation so the calls below belong
      // only to the reconnect gap.
      emit("ready", { payload: { version: 1 } });
      await quiet();
      vi.mocked(api.threadIfChanged).mockReset();
      vi.mocked(api.threadIfChanged)
        .mockRejectedValueOnce(new Error("gap repair unavailable"))
        .mockRejectedValueOnce(new Error("gap retry unavailable"));

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });

      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(1));
      expect(store.current.actionError).toBeNull();
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.actionError).toBe("gap retry unavailable"));
      await quiet();
      expect(api.threadIfChanged).toHaveBeenCalledTimes(2);
    });

    it("takes the transcript when the conditional read says it moved", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue({
        thread: { ...alpha, revision: 2 },
        messages: [
          held("m1", "Hello", { seq: 2, updatedAt: "2026-08-14T09:00:00.000Z" }),
          held("m2", "and more"),
        ],
        etag: 'W/"alpha-2"',
      });

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();

      expect(store.current.detail?.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
      expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hello");

      // And the validator it answered with is the one the NEXT reconnect quotes.
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.at(-1)?.[1]).toBe('W/"alpha-2"');
    });

    it("rebuilds a stream an app switch left closed, still naming the open conversation", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();

      // iOS suspends the tab and the socket dies with it; nothing tells the
      // page until it comes back.
      const killed = FakeEventSource.latest;
      if (killed !== undefined) killed.readyState = 2;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });

      expect(streamCount()).toBe(opened + 1);
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);
      expect(store.current.connection).toBe("reconnecting");

      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[alpha.id, 'W/"alpha-1"']]);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("rebuilds a stream that went silent while the tab was in the background", async () => {
      seedTwo();
      await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();
      // The socket still reads OPEN, which is exactly the iOS case: the system
      // suspended it and a read-only stream never writes, so the browser has no
      // way to find out.
      expect(FakeEventSource.latest?.readyState).toBe(1);

      const realNow = Date.now.bind(Date);
      let offset = 0;
      const dateNow = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
      let visibility = "hidden";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      try {
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        // Backgrounded, and left alone: a briefly-hidden tab still receives
        // what its stream sends.
        expect(streamCount()).toBe(opened);

        offset = STREAM_SILENCE_LIMIT_MS + 1_000;
        visibility = "visible";
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });

        expect(streamCount()).toBe(opened + 1);
        expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);
      } finally {
        dateNow.mockRestore();
        // Own property, shadowing jsdom's prototype getter: removing it puts
        // the real one back.
        Reflect.deleteProperty(document, "visibilityState");
      }
    });

    it("refreshes the listing a reconnect missed with one page, not a snapshot", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const pages = vi.mocked(api.threads).mock.calls.length;

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      // The listing revalidation has its own, slower debounce -- it is the
      // least specific thing an invalidation can ask for.
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 400);

      expect(vi.mocked(api.threads).mock.calls.length).toBe(pages + 1);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
      // A merge, so the page cannot truncate the sidebar the operator is
      // looking at.
      expect(store.current.visibleThreads.map((item) => item.id)).toEqual([alpha.id, beta.id]);

      // And only once: a second `ready` with nothing behind it buys nothing.
      emit("ready", { payload: { version: 1 } });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 400);
      expect(vi.mocked(api.threads).mock.calls.length).toBe(pages + 1);
      // Two waits on the listing's own 2 s debounce.
    }, 15_000);

    it("leaves a healthy stream alone when the tab merely comes back to the front", async () => {
      seedTwo();
      await openedOnAlpha();
      const opened = streamCount();

      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await quiet();

      expect(streamCount()).toBe(opened);
      expect(api.threadIfChanged).not.toHaveBeenCalled();
    });

    it("rebuilds the stream a back-forward restore froze", async () => {
      seedTwo();
      await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();

      // A page restored from the back-forward cache reports `persisted`, and
      // its stream did not come back with it -- whatever `readyState` says.
      act(() => {
        const restored = new Event("pageshow");
        Object.defineProperty(restored, "persisted", { value: true });
        window.dispatchEvent(restored);
      });

      expect(streamCount()).toBe(opened + 1);
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);
    });

    it("revalidates the skill registry rather than re-reading it", async () => {
      // Every transition back to "live" buys a registry read, and an app switch
      // on a phone is one of those. The registry changes when the agent's
      // advertisement does, which is rare -- so the read quotes what it was
      // served with, and a 304 simply lifts the "stale" the disconnect marked.
      seedTwo();
      vi.mocked(api.agentSkills).mockResolvedValue({
        status: "ready", items: [], total: 0, etag: 'W/"skills-1"',
      });
      const store = await openedOnAlpha();
      await waitFor(() => expect(store.current.skillRegistry.status).toBe("ready"));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.agentSkills).mockResolvedValue(NOT_MODIFIED);

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();

      expect(vi.mocked(api.agentSkills).mock.calls.at(-1)?.[2]).toBe('W/"skills-1"');
      // The registry the 304 spoke for is on screen, ready, not stale.
      expect(store.current.skillRegistry.status).toBe("ready");
    });

    it("never quotes a validator for a registry it could not hold as ready", async () => {
      // The server answers 200 with `unsupported` and `offline` payloads too,
      // and Express mints an ETag for those. Stored, that validator later
      // answered 304 for a registry `retainAsStale` cannot lift back to
      // "ready" -- the console sat at "Loading skills…" for the rest of the
      // session and re-quoted the poisoned validator on every reconnect.
      seedTwo();
      vi.mocked(api.agentSkills).mockResolvedValue({
        status: "unsupported", items: [], etag: 'W/"unsupported-1"',
      });
      const store = await openedOnAlpha();
      await waitFor(() => expect(store.current.skillRegistry.status).toBe("unsupported"));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.agentSkills).mockClear();

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();

      // Unconditional: there is no READY answer this tab is holding for that
      // validator to describe.
      expect(vi.mocked(api.agentSkills).mock.calls.map((call) => call[2])).toEqual([undefined]);
      expect(store.current.skillRegistry.status).toBe("unsupported");
    });

    it("re-reads unconditionally when a 304 answers a registry it cannot lift", async () => {
      // A bug guard, not a path the store can reach on its own: a 304 is only
      // ever the answer to a validator a READY registry left behind, so one
      // arriving when there is no stale copy to lift means the two have come
      // apart. Answered by dropping the validator and reading once more, never
      // by leaving the operator at "Loading skills…" for the session.
      seedTwo();
      let answers = 0;
      vi.mocked(api.agentSkills).mockImplementation(async () => {
        answers += 1;
        return answers === 1 ? NOT_MODIFIED : { status: "unsupported", items: [] };
      });
      const store = await openedOnAlpha();

      await waitFor(() => expect(store.current.skillRegistry.status).toBe("unsupported"));
      expect(vi.mocked(api.agentSkills).mock.calls.map((call) => call[2]))
        .toEqual([undefined, undefined]);
      // And exactly once: a guard that kept reading would be its own outage.
      await quiet();
      expect(vi.mocked(api.agentSkills).mock.calls.length).toBe(2);
    });

    it("comes back online without re-reading the skill registry twice", async () => {
      seedTwo();
      vi.mocked(api.agentSkills).mockResolvedValue({ status: "ready", items: [], total: 0 });
      const store = await openedOnAlpha();
      await waitFor(() => expect(store.current.skillRegistry.status).toBe("ready"));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const skillReads = vi.mocked(api.agentSkills).mock.calls.length;

      act(() => { window.dispatchEvent(new Event("offline")); });
      await waitFor(() => expect(store.current.connection).toBe("offline"));
      const killed = FakeEventSource.latest;
      if (killed !== undefined) killed.readyState = 2;
      act(() => { window.dispatchEvent(new Event("online")); });
      emit("ready", { payload: { version: 1 } });
      await quiet();

      // Exactly one, from the connection transition alone. The explicit bump
      // this handler used to make put a second one on the wire and aborted the
      // first mid-flight.
      expect(vi.mocked(api.agentSkills).mock.calls.length).toBe(skillReads + 1);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("learns when a turn finished from the delta that finished it", async () => {
      seedTwo([held("m1", "Hel", { status: "running" })]);
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;

      emit("message.delta", {
        threadId: alpha.id,
        payload: {
          messageId: "m1",
          baseSeq: 1,
          seq: 2,
          status: "complete",
          updatedAt: "2026-08-14T09:00:00.000Z",
          finishedAt: "2026-08-14T09:00:00.000Z",
          ops: [{ op: "append", index: 0, delta: "lo" }],
        },
      });
      await quiet();

      // The Activity header draws the turn's window from these two stamps, and
      // the second one used to cost a whole-conversation read per turn.
      expect(store.current.detail?.messages[0]).toMatchObject({
        status: "complete",
        finishedAt: "2026-08-14T09:00:00.000Z",
      });
      expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hello");
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(api.message).not.toHaveBeenCalled();
    });

    it("re-reads every conversation it kept across a gap, conditionally", async () => {
      // The events that would have said what changed are exactly the ones a gap
      // loses, and no listing summary can stand in for them: `writeMessageParts`
      // moves a transcript without touching the conversation row at all -- a
      // Every mid-turn flush -- so a page reporting an unchanged
      // summary is silent about writes this console actually missed. Everything
      // held is suspect, and each conversation pays a CONDITIONAL read when it
      // is opened.
      seedTwo();
      const store = await openedOnAlpha();
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();
      const reads = vi.mocked(api.thread).mock.calls.length;
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();

      // The one on screen is revalidated at once.
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => call[0])).toEqual([alpha.id]);

      // The one in the background pays when it is opened -- and quotes the
      // validator it holds, so nothing that did not move costs a transcript.
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(2));
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[alpha.id, 'W/"alpha-1"'], [beta.id, 'W/"beta-1"']]);
      // Not one whole-conversation read between them.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(store.current.detail?.thread.id).toBe(beta.id);
    });

    it("re-reads what it kept when the gap was a suspension the socket never reported", async () => {
      // The case this task exists for: the tab was hidden, iOS suspended the
      // socket, `readyState` still reads OPEN and `onerror` never fired. It
      // loses exactly the same events a socket that errored does.
      seedTwo();
      const store = await openedOnAlpha();
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();
      const reads = vi.mocked(api.thread).mock.calls.length;
      const pages = vi.mocked(api.threads).mock.calls.length;
      // Conversation beta moved while the tab was away.
      vi.mocked(api.threadIfChanged).mockImplementation(async (threadId) => (threadId === beta.id
        ? {
            thread: { ...beta, revision: beta.revision + 1 },
            messages: [held("b1", "beta moved on", { threadId: beta.id, seq: 2 })],
            etag: 'W/"beta-2"',
          }
        : NOT_MODIFIED));

      const realNow = Date.now.bind(Date);
      let offset = 0;
      const dateNow = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
      let visibility = "hidden";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      try {
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        offset = STREAM_SILENCE_LIMIT_MS + 1_000;
        visibility = "visible";
        // Never errored, and still OPEN.
        expect(FakeEventSource.latest?.readyState).toBe(1);
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      } finally {
        dateNow.mockRestore();
        Reflect.deleteProperty(document, "visibilityState");
      }
      emit("ready", { payload: { version: 1 } });
      await quiet(THREAD_LIST_REVALIDATE_DEBOUNCE_MS + 400);

      // The sidebar is refreshed too: a silence-detected gap missed the same
      // listing events a proven drop did.
      expect(vi.mocked(api.threads).mock.calls.length).toBe(pages + 1);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);

      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      await waitFor(async () =>
        expect(await screen.findByTestId("message-b1")).toHaveTextContent("beta moved on"));
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[alpha.id, 'W/"alpha-1"'], [beta.id, 'W/"beta-1"']]);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
    }, 15_000);

    it("owes a resume asked for while the tab was in the background", async () => {
      // `online` fires while the app is backgrounded: nothing may be rebuilt
      // there, and the evidence for rebuilding it -- that very event -- is gone
      // by the time the tab comes back. Without recording it, the console sat
      // "offline" behind a banner it could not clear.
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();
      let visibility = "hidden";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      try {
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        act(() => { window.dispatchEvent(new Event("offline")); });
        await waitFor(() => expect(store.current.connection).toBe("offline"));
        // The link is back, but the tab is not.
        act(() => { window.dispatchEvent(new Event("online")); });
        expect(streamCount()).toBe(opened);
        expect(store.current.connection).toBe("offline");

        visibility = "visible";
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      } finally {
        Reflect.deleteProperty(document, "visibilityState");
      }

      expect(streamCount()).toBe(opened + 1);
      expect(store.current.connection).toBe("reconnecting");
      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => call[0])).toEqual([alpha.id]);
      await waitFor(() => expect(store.current.connection).toBe("live"));
    });

    it("comes back from a suspension that never errored, even after an offline resume", async () => {
      // The worst iOS case: the system suspended the socket, no `onerror` ever
      // fired, and `readyState` still reads OPEN -- so every signal available
      // says "healthy". Declaring the console live on that left the banner
      // hidden and the composer enabled over a dead stream.
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();

      act(() => { window.dispatchEvent(new Event("offline")); });
      await waitFor(() => expect(store.current.connection).toBe("offline"));
      // A resume while the link is down cannot rebuild anything, and must not
      // spend the evidence the next one is judged on either.
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(streamCount()).toBe(opened);
      expect(store.current.connection).toBe("offline");

      act(() => { window.dispatchEvent(new Event("online")); });

      expect(FakeEventSource.instances[opened - 1]?.readyState).toBe(2);
      expect(streamCount()).toBe(opened + 1);
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(alpha.id)}`);
      expect(store.current.connection).toBe("reconnecting");
      emit("ready", { payload: { version: 1 } });
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => call[0])).toEqual([alpha.id]);
    });

    it("does not tear down the socket a resume just built", async () => {
      // `online` can land between the rebuild and the new socket's first byte,
      // when `readyState` and `errored` still describe the socket that was
      // closed. Forcing a second resume there closed the replacement before it
      // had a chance to open.
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();

      const killed = FakeEventSource.latest;
      if (killed !== undefined) killed.readyState = 2;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(streamCount()).toBe(opened + 1);
      const rebuilt = FakeEventSource.latest;

      // Still CONNECTING: nothing has opened, nothing has failed.
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(streamCount()).toBe(opened + 1);
      expect(rebuilt?.closed).toBe(false);

      // Once it has answered, a later `online` is judged on it rather than on
      // the socket it replaced.
      act(() => { rebuilt?.onopen?.(new Event("open")); });
      await waitFor(() => expect(store.current.connection).toBe("live"));
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(streamCount()).toBe(opened + 1);
    });

    it("never rebuilds the stream while the tab is in the background", async () => {
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const opened = streamCount();
      let visibility = "hidden";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
      try {
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        const killed = FakeEventSource.latest;
        if (killed !== undefined) killed.readyState = 2;

        // A socket rebuilt in the background is one more thing the system is
        // about to suspend again.
        act(() => { window.dispatchEvent(new Event("online")); });
        expect(streamCount()).toBe(opened);

        visibility = "visible";
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        expect(streamCount()).toBe(opened + 1);
        expect(store.current.connection).toBe("reconnecting");
      } finally {
        Reflect.deleteProperty(document, "visibilityState");
      }
    });

    it("reads once more when the conditional read that answered 304 was overtaken", async () => {
      // `confirmFresh` deliberately refuses to clear the suspicion when
      // something was observed while the read was on the wire, and NOTHING
      // else answers that: the resync's own `ready` has already been spent.
      // Staged as the sequence that actually produces it -- the app is
      // suspended AGAIN while the resync is in flight, so the second resume
      // marks the open conversation stale before the first one's 304 lands.
      seedTwo();
      const store = await openedOnAlpha();
      let answer304!: () => void;
      vi.mocked(api.threadIfChanged).mockImplementation(async () =>
        new Promise((resolve) => { answer304 = () => resolve(NOT_MODIFIED); }));
      const reads = vi.mocked(api.thread).mock.calls.length;

      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(1));

      // Suspended again. No `ready` follows, so the stream this rebuilds is
      // not what settles the conversation either.
      const killed = FakeEventSource.latest;
      if (killed !== undefined) killed.readyState = 2;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      await act(async () => { answer304(); await Promise.resolve(); });

      // The 304 answered the state at the moment it was ISSUED, so it cannot
      // speak for an observation made after that: one more read settles it --
      // and exactly one, CONDITIONAL like every other conversation read. The
      // follow-up used to go out through the debounced refresh with no
      // validator at all, putting a whole transcript back on the wire for a
      // conversation that had usually not moved.
      await waitFor(
        () => expect(api.threadIfChanged).toHaveBeenCalledTimes(2),
        { timeout: 3_000 },
      );
      await quiet();
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[alpha.id, 'W/"alpha-1"'], [alpha.id, 'W/"alpha-1"']]);
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(store.current.detail?.thread.id).toBe(alpha.id);
    });

    it("keeps an ordinary switch conditional when the re-point overtakes its read", async () => {
      // The overlap a switch produces after a gap: the selection issues a
      // conditional read of the conversation being opened, and ~250 ms later
      // the subscription re-points, whose `ready` stales everything held --
      // including the read still on the wire. That read then lands overtaken
      // and buys another. Every one of them has to quote a validator; the
      // follow-up used to go out through the debounced refresh with none.
      seedTwo();
      const store = await openedOnAlpha();
      // Beta was opened once, so it is held with a validator.
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      act(() => { store.current.selectThread(alpha.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();
      const reads = vi.mocked(api.thread).mock.calls.length;

      // A gap: everything held is suspect.
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      dropAndReopen();
      emit("ready", { payload: { version: 1 } });
      await quiet();
      vi.mocked(api.threadIfChanged).mockClear();

      // Open beta and hold its read open, so the re-point's `ready` lands
      // while it is still on the wire.
      const pending: ((answer: typeof NOT_MODIFIED) => void)[] = [];
      vi.mocked(api.threadIfChanged).mockImplementation(async () =>
        new Promise((resolve) => { pending.push(() => resolve(NOT_MODIFIED)); }));
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(pending.length).toBe(1));
      await quiet();
      emit("ready", { payload: { version: 1 } });
      await act(async () => { for (const answer of pending) answer(NOT_MODIFIED); await Promise.resolve(); });
      await quiet();

      // Not one unconditional conversation read between them.
      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(vi.mocked(api.threadIfChanged).mock.calls.every((call) => call[1] === 'W/"beta-1"'))
        .toBe(true);
      expect(store.current.detail?.thread.id).toBe(beta.id);
    }, 15_000);

    it("treats a switch to another conversation as the gap it is", async () => {
      // Re-pointing the subscription closes one socket and opens another, and
      // `thread.changed` is broadcast to every connection -- so a write that
      // lands in that round trip reaches neither.
      seedTwo();
      const store = await openedOnAlpha();
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      await quiet();
      expect(liveUrl()).toBe(`/api/v1/events?thread=${encodeURIComponent(beta.id)}`);

      emit("ready", { payload: { version: 1 } });
      await quiet();

      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[beta.id, 'W/"beta-1"']]);
      expect(api.bootstrap).toHaveBeenCalledTimes(1);
    });

    it("finishes a turn without reading the conversation", async () => {
      // The real finish sequence a subscribed console receives, in order. It
      // used to cost one whole-conversation read every single turn, because
      // `thread.changed` was the only thing that said the transcript had moved.
      seedTwo([held("m1", "Hel", { status: "running" })]);
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;

      emit("message.delta", {
        threadId: alpha.id,
        payload: {
          messageId: "m1", baseSeq: 1, seq: 2, status: "complete",
          updatedAt: "2026-08-14T09:00:00.000Z",
          finishedAt: "2026-08-14T09:00:00.000Z",
          ops: [{ op: "append", index: 0, delta: "lo" }],
        },
      });
      emit("turn.changed", { threadId: alpha.id, payload: { turn: { status: "complete" } } });
      emit("thread.changed", {
        threadId: alpha.id,
        payload: { thread: { ...alpha, revision: alpha.revision + 1, messageCount: 2 } },
      });
      emit("threads.changed", {
        threadId: alpha.id,
        payload: { thread: { ...alpha, revision: alpha.revision + 1, messageCount: 2 } },
      });
      await quiet();

      expect(vi.mocked(api.thread).mock.calls.length).toBe(reads);
      expect(api.message).not.toHaveBeenCalled();
      expect(store.current.detail?.messages[0]).toMatchObject({
        status: "complete",
        finishedAt: "2026-08-14T09:00:00.000Z",
      });
      expect(await screen.findByTestId("message-m1")).toHaveTextContent("Hello");
      expect(store.current.selectedThread?.revision).toBe(alpha.revision + 1);
    });

    it("opens a conversation the sidebar does not list with one read", async () => {
      seedTwo();
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === gamma.id
        ? { thread: gamma, messages: [held("g1", "gamma", { threadId: gamma.id })], etag: 'W/"gamma-1"' }
        : { thread: alpha, messages: [held("m1", "Hel")], etag: 'W/"alpha-1"' });
      const store = await openedOnAlpha();
      const reads = vi.mocked(api.thread).mock.calls.length;

      // A push deep link or a search hit: `selectThread` reads it itself, and
      // the selection effect used to read the very same conversation again.
      act(() => { store.current.selectThread(gamma.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(gamma.id));
      await quiet();

      expect(vi.mocked(api.thread).mock.calls.slice(reads).map((call) => call[0]))
        .toEqual([gamma.id]);
      expect(store.current.detailLoading).toBe(false);
    });
  });

  describe("a console that opens on what this browser kept", () => {
    const alpha = thread("alpha-thread", "alpha");
    const beta = thread("beta-thread", "alpha", { updatedAt: "2026-07-17T09:00:00.000Z" });
    const agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })];
    let eventSequence = 0;

    const kept = (id: string, text: string, threadId = alpha.id): WebMessage => ({
      id,
      threadId,
      role: "assistant",
      parts: [{ type: "text", text }],
      attachments: [],
      createdAt: "2026-08-14T08:00:00.000Z",
      updatedAt: "2026-08-14T08:00:00.000Z",
      status: "complete",
      seq: 1,
    });

    const entry = (
      summary: ThreadSummary,
      messages: readonly WebMessage[],
      etag?: string,
    ): ThreadCacheEntry => ({
      thread: summary,
      messages,
      stale: false,
      syncedAt: 0,
      repairedToolCallIds: new Set<string>(),
      pagedInIds: new Set<string>(),
      ...(etag === undefined ? {} : { etag }),
    });

    /** A previous visit: what that visit left on this device, and where it was. */
    const previousVisit = async (options: {
      readonly entries: readonly ThreadCacheEntry[];
      readonly listing: readonly ThreadSummary[];
      readonly openedOn?: string;
      readonly hostName?: string;
    }) => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      if (options.openedOn !== undefined) {
        localStorage.setItem(
          SELECTED_THREADS_STORAGE_KEY,
          JSON.stringify({ alpha: options.openedOn }),
        );
      }
      await deviceStore.save({
        entries: options.entries,
        snapshot: {
          agents,
          console: {
            hostName: options.hostName ?? "test-host",
            displayName: options.hostName ?? "test-host",
            theme: "evergreen",
          },
          limits: uploadLimits,
          push: {
            applicationServerKey: "B".repeat(87),
            keyFingerprint: "test-fingerprint",
            serviceWorkerVersion: 2,
          },
        },
        bucket: {
          key: threadBucketKey("alpha", false),
          threads: options.listing,
          nextCursor: null,
        },
      });
    };

    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `device-event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-08-14T09:00:00.000Z",
        ...extra,
      }));
    };

    const quiet = async (ms = 400) => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
    };

    /** Long enough for one debounced write-through to have landed. */
    const written = async () => { await quiet(PERSIST_DEBOUNCE_MS + 400); };

    function Transcript() {
      const store = useConsoleStore();
      return (
        <ol>
          {(store.detail?.messages ?? []).map((message) => (
            <li key={message.id} data-testid={`kept-${message.id}`}>
              {message.parts.map((part) => (part.type === "text" ? part.text : "")).join("")}
            </li>
          ))}
        </ol>
      );
    }

    /** Rendered WITHOUT waiting for a snapshot: what the cold start draws is the point. */
    const openConsole = () => {
      let current: Store | undefined;
      const onChange = (store: Store) => { current = store; };
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={onChange} />
          <Transcript />
        </ConsoleStoreProvider>,
      );
      return {
        get current() {
          if (!current) throw new Error("Store did not initialize.");
          return current;
        },
      };
    };

    it("owns an uncached persisted selection in the first hydrated shell commit", async () => {
      await previousVisit({ entries: [], listing: [alpha], openedOn: alpha.id });
      let releaseBootstrap!: () => void;
      let releaseThread!: () => void;
      vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
        releaseBootstrap = () => resolve(bootstrap(
          agents,
          [alpha],
          undefined,
          { threadsSourceId: "alpha" },
        ));
      }));
      vi.mocked(api.thread).mockImplementation(() => new Promise((resolve) => {
        releaseThread = () => resolve({
          thread: alpha,
          messages: [kept("restored", "restored transcript")],
        });
      }));

      const store = openConsole();

      await waitFor(() => expect(store.current.selectionLoading).toBe(true));
      expect(store.current.selectedThreadId).toBe(alpha.id);
      expect(store.current.detail).toBeNull();
      expect(api.thread).toHaveBeenCalledWith(alpha.id, expect.any(AbortSignal));

      await act(async () => {
        releaseBootstrap();
        releaseThread();
      });
      await waitFor(() => expect(store.current.detail?.messages[0]?.parts)
        .toEqual([{ type: "text", text: "restored transcript" }]));
    });

    it("replaces device-restored background activity with the current server outcome", async () => {
      const running = { ...beta, revision: 2, jobActivity: { queued: 0, starting: 0, running: 1 } };
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")])],
        listing: [alpha, running], openedOn: alpha.id,
      });
      let release!: () => void;
      const complete = { ...running, revision: 3, jobActivity: {
        queued: 0, starting: 0, running: 0,
        latestTerminal: { state: "succeeded" as const, completedAt: "2026-08-14T09:00:00.000Z",
          replyPreview: "Finished while away" },
      } };
      vi.mocked(api.bootstrap).mockImplementation(() => new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [alpha, complete], undefined, { threadsSourceId: "alpha" }));
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue({ thread: alpha, messages: [kept("m1", "kept transcript")] });
      const store = openConsole();
      await waitFor(() => expect(store.current.threads.find((item) => item.id === beta.id)?.jobActivity?.running).toBe(1));
      act(() => release());
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await waitFor(() => expect(store.current.threads.find((item) => item.id === beta.id)?.revision).toBe(3));
      expect(threadPresentation(store.current.threads.find((item) => item.id === beta.id)!))
        .toEqual({ text: "", active: false });
    });

    it("repairs a device-restored idle row after the first stream subscribes", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      const running = thread(alpha.id, "alpha", {
        revision: 2,
        runState: { status: "running", id: "turn-1" },
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged)
        .mockResolvedValueOnce(NOT_MODIFIED)
        .mockResolvedValue({
          thread: running,
          messages: [kept("m1", "kept transcript")],
          etag: 'W/"alpha-2"',
        });
      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(1));

      emit("ready", { payload: { version: 1 } });

      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(store.current.selectedThread?.runState.status).toBe("running"));
      expect(store.current.detail?.thread.runState.status).toBe("running");
      expect(store.current.hasRunningThread).toBe(true);
    });

    it("takes the listing as the server speaking for every conversation it holds", async () => {
      // A conversation this tab is NOT subscribed to gets no `message.delta`,
      // and `turn.changed` fires only at the start and the finish of a turn --
      // so a background conversation restored from the device stayed
      // unconfirmed for the whole of a turn that had started before the reopen.
      // The flag read false while the sidebar drew the row as running, and a
      // staged build could reload over exactly what the guard exists to
      // protect. The listing is a server summary for every row in it.
      const runningBeta = { ...beta, runState: { status: "running" as const, id: "turn-b" } };
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningBeta, [kept("b1", "beta", beta.id)], 'W/"beta-1"'),
        ],
        listing: [alpha, runningBeta],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha, runningBeta], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));

      // Beta is not the conversation on screen, nothing read it, and no
      // `turn.changed` was emitted -- the listing alone is what says so.
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));
      expect(store.current.selectedThreadId).toBe(alpha.id);
      expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).not.toContain(beta.id);
    });

    it("takes the listing's word for a turn that finished while the tab was shut", async () => {
      // Confirmed as running FIRST, by a listing that says so -- otherwise
      // "false" is what an unconfirmed restore reads as anyway and the listing
      // has proved nothing. Then a listing at a NEWER revision says the turn
      // is over, and is adopted: the one way a listing may replace what is
      // held.
      const runningBeta = { ...beta, runState: { status: "running" as const, id: "turn-b" } };
      const finishedBeta = {
        ...beta,
        revision: beta.revision + 1,
        runState: { status: "complete" as const, id: "turn-b" },
      };
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningBeta, [kept("b1", "beta", beta.id)], 'W/"beta-1"'),
        ],
        listing: [alpha, runningBeta],
        openedOn: alpha.id,
      });
      let listing: readonly ThreadSummary[] = [alpha, runningBeta];
      vi.mocked(api.bootstrap).mockImplementation(async () =>
        bootstrap(agents, listing, undefined, { threadsSourceId: "alpha" }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));

      listing = [alpha, finishedBeta];
      emit("agents.changed");
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));

      await waitFor(() => expect(store.current.hasRunningThread).toBe(false));
    });

    it("never lets the listing roll a cached summary backwards", async () => {
      // The listing reaches the cache through `confirmListed`, which takes a
      // row only when it is STRICTLY newer than what is held: a bootstrap that
      // lost its race with an event must not undo the event, at an older
      // revision or an equal one.
      const heldBeta = {
        ...beta,
        revision: beta.revision + 5,
        runState: { status: "running" as const, id: "turn-b" },
      };
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(heldBeta, [kept("b1", "beta", beta.id)], 'W/"beta-1"'),
        ],
        listing: [alpha, heldBeta],
        openedOn: alpha.id,
      });
      // An OLDER revision of the same row, saying the turn is over.
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        agents,
        [alpha, { ...beta, revision: beta.revision + 4, runState: { status: "complete" as const } }],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await quiet();

      // Confirmed by the listing, but with the summary it already had.
      expect(store.current.hasRunningThread).toBe(true);
    });

    it("writes nothing to the device for a listing that says what the device already holds", async () => {
      // A listing row is a fresh object per response. Adopting one at an EQUAL
      // revision replaced the held summary's identity with a copy of itself,
      // which the device store reads as "this transcript moved" -- so every
      // bootstrap (the mount, a payload-less `agents.changed`, a reconnect)
      // rewrote every held, listed transcript, up to eight of them, to say
      // what was already there.
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(beta, [kept("b1", "beta", beta.id)], 'W/"beta-1"'),
        ],
        listing: [alpha, beta],
        openedOn: alpha.id,
      });
      const savedAtOf = async () => Object.fromEntries(
        ((await deviceStore.hydrate())?.threads ?? []).map((row) => [row.id, row.savedAt]),
      );
      const seeded = await savedAtOf();
      expect(Object.keys(seeded).sort()).toEqual([alpha.id, beta.id]);
      // Identical rows, exactly as the wire delivers them: parsed afresh, so
      // nothing about their identity says "the same row as last time".
      vi.mocked(api.bootstrap).mockImplementation(async () =>
        structuredClone(bootstrap(agents, [alpha, beta], undefined, { threadsSourceId: "alpha" })));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await written();
      expect(await savedAtOf()).toEqual(seeded);

      emit("agents.changed");
      await waitFor(() => expect(api.bootstrap).toHaveBeenCalledTimes(2));
      await written();

      expect(await savedAtOf()).toEqual(seeded);
    });

    it("keeps a turn that began while the snapshot was on the wire, whatever the snapshot's row says", async () => {
      // `patchRunState` moves `runState` without moving `revision`, so the
      // cached summary is NEWER than a listing row at the same revision that
      // the server made before the turn began. Replayed as a patch, that row
      // won: `hasRunningThread` went true, then false, for a turn still
      // running.
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }));
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await waitFor(() => expect(FakeEventSource.latest).toBeDefined());

      // The turn starts while the snapshot is still out.
      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { id: "turn-1", status: "running", startedAt: "2026-08-14T09:00:00.000Z" } },
      });
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));

      // The snapshot lands carrying the row the server made BEFORE the turn:
      // the same revision, idle.
      act(() => { release(); });
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await quiet();

      expect(store.current.hasRunningThread).toBe(true);
      expect(store.current.detail?.thread.runState).toMatchObject({ id: "turn-1", status: "running" });
    });

    it("does not re-latch a turn that finished while the snapshot was on the wire", async () => {
      // The mirror. The device says running, the finish lands during the
      // round trip, and the snapshot's row -- same revision, still running --
      // must not put the turn back.
      const runningAlpha = { ...alpha, runState: { status: "running" as const, id: "turn-1" } };
      await previousVisit({
        entries: [entry(runningAlpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [runningAlpha],
        openedOn: alpha.id,
      });
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [runningAlpha], undefined, { threadsSourceId: "alpha" }));
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await waitFor(() => expect(FakeEventSource.latest).toBeDefined());

      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { id: "turn-1", status: "complete", finishedAt: "2026-08-14T09:00:00.000Z" } },
      });
      await quiet();
      expect(store.current.hasRunningThread).toBe(false);

      act(() => { release(); });
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await quiet();

      expect(store.current.hasRunningThread).toBe(false);
    });

    it("confirms a held conversation of another agent from that agent's page", async () => {
      // A bootstrap carries ONE bucket. A conversation this device holds for
      // an agent the operator is not looking at is in no listing the bootstrap
      // confirms, and the page that fills that agent's bucket used to write
      // only the projection -- so a running turn there was confirmed by
      // nothing until it finished, and switching to the agent did not fix it.
      const runningGamma = thread("gamma-thread", "beta", {
        runState: { status: "running" as const, id: "turn-g" },
      });
      const betaThread = thread("beta-thread", "beta", { updatedAt: "2026-07-17T11:00:00.000Z" });
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningGamma, [kept("g1", "gamma", runningGamma.id)], 'W/"gamma-1"'),
        ],
        listing: [alpha],
        openedOn: alpha.id,
      });
      // The operator's last conversation with beta is NOT the running one, so
      // opening beta reads nothing about gamma: only the page speaks for it.
      localStorage.setItem(
        SELECTED_THREADS_STORAGE_KEY,
        JSON.stringify({ alpha: alpha.id, beta: betaThread.id }),
      );
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.threads).mockResolvedValue({ threads: [betaThread, runningGamma] });
      vi.mocked(api.thread).mockResolvedValue({ thread: betaThread, messages: [] });

      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await quiet();
      // Held, running, and confirmed by nothing: the snapshot's bucket is alpha's.
      expect(store.current.hasRunningThread).toBe(false);

      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedThreadId).toBe(betaThread.id));
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));

      // No `turn.changed`, and nothing read gamma: the page alone said so.
      expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).not.toContain(runningGamma.id);
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => call[0]))
        .not.toContain(runningGamma.id);
    });

    it("does not believe a turn is running because the device kept one that was", async () => {
      // `runState` is stored verbatim. A tab killed mid-turn restores `running`
      // for a turn that finished while the browser was shut, and nothing on the
      // device can say otherwise -- so the flag latched true for the whole
      // session and the staged service-worker build was never applied.
      const runningAlpha = { ...alpha, runState: { status: "running" as const, id: "turn-1" } };
      await previousVisit({
        entries: [entry(runningAlpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [runningAlpha],
        openedOn: alpha.id,
      });
      // Held open, so the console is observed in the state that used to latch:
      // the transcript is on screen and nothing has confirmed a word of it.
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [runningAlpha], undefined, { threadsSourceId: "alpha" }));
      }));
      vi.mocked(api.threadIfChanged).mockImplementation(async () => new Promise(() => undefined));

      const store = openConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await waitFor(() => expect(api.threadIfChanged).toHaveBeenCalled());
      // Drawn from the device, and NOT counted: nothing has confirmed it.
      expect(store.current.hasRunningThread).toBe(false);

      // The listing says the same thing the device did -- but the server is
      // saying it, which is the whole difference.
      act(() => { release(); });
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));
      expect(store.current.detail?.thread.id).toBe(alpha.id);
    });

    it("draws what it kept before anything answers, and confirms it with one conditional read", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }));
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();

      // The whole point: the transcript, the rail and the sidebar are on screen
      // while the snapshot is still on the wire.
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      expect(store.current.loading).toBe(true);
      expect(vi.mocked(api.bootstrap)).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("kept-m1")).toHaveTextContent("kept transcript");
      expect(store.current.agents.map((item) => item.sourceId)).toEqual(["alpha", "beta"]);
      expect(store.current.visibleThreads.map((item) => item.id)).toEqual([alpha.id]);
      // Nothing live stands behind any of it yet, and the console says so.
      expect(store.current.connection).toBe("reconnecting");
      expect(store.current.detailLoading).toBe(false);

      // ONE read, and it quotes what the transcript was served with.
      await waitFor(() => expect(vi.mocked(api.threadIfChanged)).toHaveBeenCalledTimes(1));
      expect(vi.mocked(api.threadIfChanged).mock.calls.map((call) => [call[0], call[1]]))
        .toEqual([[alpha.id, 'W/"alpha-1"']]);
      expect(vi.mocked(api.thread)).not.toHaveBeenCalled();
      const held = store.current.detail?.messages;

      act(() => { release(); });
      await waitFor(() => expect(store.current.loading).toBe(false));
      await quiet();

      // A 304 replaced nothing, and the snapshot bought no second read.
      expect(vi.mocked(api.threadIfChanged)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.thread)).not.toHaveBeenCalled();
      expect(store.current.detail?.messages).toBe(held);
      expect(store.current.selectedThreadId).toBe(alpha.id);
    });

    it("keeps the transcript a turn streamed, with the validator it was served with", async () => {
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.thread).mockResolvedValue({
        thread: alpha,
        messages: [{ ...kept("m1", "Hel"), status: "running" }],
        etag: 'W/"alpha-1"',
      });
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      const store = openConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));

      emit("message.delta", {
        threadId: alpha.id,
        payload: {
          messageId: "m1",
          baseSeq: 1,
          seq: 2,
          status: "running",
          updatedAt: "2026-08-14T09:00:01.000Z",
          ops: [{ op: "append", index: 0, delta: "lo" }],
        },
      });
      await waitFor(() => expect(screen.getByTestId("kept-m1")).toHaveTextContent("Hello"));
      await written();

      const stored = await deviceStore.hydrate();
      const alphaRow = stored?.threads.find((item) => item.id === alpha.id);
      expect(alphaRow?.messages[0]?.parts).toEqual([{ type: "text", text: "Hello" }]);
      // The validator the entry was served with, carried with that entry and no
      // other. It describes an older version than the delta produced, which is
      // exactly why the read that quotes it is answered with a transcript.
      expect(alphaRow?.etag).toBe('W/"alpha-1"');
      expect(stored?.host).toBe("test-host");
      expect(stored?.buckets.map((item) => item.key)).toEqual([threadBucketKey("alpha", false)]);
    });

    it("forgets a kept conversation the server no longer has, on the device too", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [beta], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockRejectedValue(
        new ApiError("Conversation not found.", 404, "thread_not_found"),
      );
      vi.mocked(api.thread).mockResolvedValue({
        thread: beta,
        messages: [kept("b1", "beta", beta.id)],
        etag: 'W/"beta-1"',
      });

      const store = openConsole();
      await waitFor(() => expect(store.current.actionError).toBe("This conversation was deleted."));
      await written();

      expect(store.current.selectedThreadId).not.toBe(alpha.id);
      const stored = await deviceStore.hydrate();
      expect(stored?.threads.map((item) => item.id)).not.toContain(alpha.id);
      expect(JSON.parse(localStorage.getItem(SELECTED_THREADS_STORAGE_KEY) ?? "{}").alpha)
        .not.toBe(alpha.id);
    });

    it("empties the device when the operator asks, and keeps what is on screen", async () => {
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(beta, [kept("b1", "beta transcript", beta.id)], 'W/"beta-1"'),
        ],
        listing: [alpha, beta],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha, beta], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.thread).mockResolvedValue({
        thread: beta,
        messages: [kept("b1", "beta transcript", beta.id)],
        etag: 'W/"beta-2"',
      });
      const store = openConsole();
      await waitFor(() => expect(store.current.loading).toBe(false));
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      const held = store.current.detail?.messages;

      await act(async () => { await store.current.clearCachedData(); });

      expect(await deviceStore.hydrate())
        .toEqual({ host: null, snapshot: null, buckets: [], threads: [], seen: [] });
      // The conversation in front of the operator is not what they asked to
      // lose: it is still on screen, as the very transcript it was.
      expect(store.current.detail?.messages).toBe(held);
      expect(screen.getByTestId("kept-m1")).toHaveTextContent("kept transcript");

      // Everything else is gone from memory as well, so opening one costs a read.
      const reads = vi.mocked(api.thread).mock.calls.length;
      act(() => { store.current.selectThread(beta.id); });
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(beta.id));
      expect(vi.mocked(api.thread).mock.calls.slice(reads).map((call) => call[0]))
        .toEqual([beta.id]);
    });


    it("reports an aborted cache clear with seeded rows and allows retry", async () => {
      await previousVisit({ entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')], listing: [alpha], openedOn: alpha.id });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const store = openConsole();
      await waitFor(() => expect(store.current.loading).toBe(false));
      expect((await deviceStore.hydrate())?.threads.map(row => row.id)).toContain(alpha.id);
      const clear = IDBObjectStore.prototype.clear;
      const abort = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementationOnce(function (this: IDBObjectStore) {
        const request = clear.call(this);
        queueMicrotask(() => this.transaction.abort());
        return request;
      });
      try {
        await act(async () => { expect(await store.current.clearCachedData()).toEqual({ status: "failed", retryable: true }); });
        expect(abort).toHaveBeenCalled();
        expect((await deviceStore.hydrate())?.threads.map(row => row.id)).toContain(alpha.id);
      } finally { abort.mockRestore(); }
      await act(async () => { expect(await store.current.clearCachedData()).toEqual({ status: "cleared" }); });
      expect((await deviceStore.hydrate())?.threads).toEqual([]);
    });

    it("reports an inaccessible persistent cache rather than claiming that seeded rows were cleared", async () => {
      await previousVisit({ entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')], listing: [alpha], openedOn: alpha.id });
      const refuse = vi.spyOn(globalThis.indexedDB, "open").mockImplementation(() => { throw new DOMException("Example access refused", "SecurityError"); });
      try {
        const store = openConsole();
        await waitFor(() => expect(refuse).toHaveBeenCalled());
        await act(async () => { expect(await store.current.clearCachedData()).toEqual({ status: "failed", retryable: false }); });
      } finally { refuse.mockRestore(); }
      expect((await deviceStore.hydrate())?.threads.map(row => row.id)).toContain(alpha.id);
    });

    it("gives back the pictures it is keeping for nobody, and none of the one on screen", async () => {
      const revokeObjectURL = vi.fn();
      const originalCreate = URL.createObjectURL;
      const originalRevoke = URL.revokeObjectURL;
      let issued = 0;
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: () => `blob:cleared-${String(++issued)}`,
      });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
      try {
        const store = openConsole();
        await waitFor(() => expect(store.current.loading).toBe(false));

        const onScreen = replyImageKey("sha256:on-screen", 4);
        const kept = replyImageKey("sha256:kept", 4);
        const shown = publishReplyImageBlob(onScreen, new Blob(["abcd"]));
        publishReplyImageBlob(kept, new Blob(["abcd"]));
        releaseReplyImageBlob(kept);

        await act(async () => { await store.current.clearCachedData(); });

        // Pictures the retention window is holding for nobody are cached data
        // like any other, and were the one thing this action did not take off
        // the device. The picture still on screen is not: revoking the URL an
        // <img> is pointing at would blank it in front of the operator.
        expect(revokeObjectURL).toHaveBeenCalledTimes(1);
        expect(retainedReplyImageBytes()).toBe(0);
        expect(acquireReplyImageBlob(onScreen)).toBe(shown);
      } finally {
        clearReplyImageBlobs();
        Object.defineProperty(URL, "createObjectURL", { configurable: true, value: originalCreate });
        Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: originalRevoke });
      }
    });

    it("asks the server anyway when the device never answers", async () => {
      // An `indexedDB.open` that fires nothing at all -- no success, no error,
      // no blocked. Awaiting that unbounded is a console stuck on its spinner
      // with a "Try again" that awaits the same dead promise.
      vi.stubGlobal("indexedDB", deafIndexedDb());
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.thread).mockResolvedValue({
        thread: alpha,
        messages: [kept("m1", "from the server")],
        etag: 'W/"alpha-1"',
      });

      const store = openConsole();

      await waitFor(
        () => expect(store.current.loading).toBe(false),
        { timeout: HYDRATION_DEADLINE_MS + 3_000 },
      );
      expect(vi.mocked(api.bootstrap)).toHaveBeenCalledTimes(1);
      expect(store.current.agents.map((item) => item.sourceId)).toEqual(["alpha", "beta"]);
    });

    it("gives the device its one wait, and does not pay it again on retry", async () => {
      vi.stubGlobal("indexedDB", deafIndexedDb());
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      vi.mocked(api.bootstrap).mockRejectedValue(new Error("The web console request failed."));

      const store = openConsole();
      await waitFor(
        () => expect(vi.mocked(api.bootstrap)).toHaveBeenCalledTimes(1),
        { timeout: HYDRATION_DEADLINE_MS + 3_000 },
      );

      // The device has already failed to answer once. Charging the operator
      // another {@link HYDRATION_DEADLINE_MS} for every "Try again" would make
      // the retry feel like the outage.
      const askedAt = Date.now();
      act(() => { store.current.retry(); });
      await waitFor(() => expect(vi.mocked(api.bootstrap)).toHaveBeenCalledTimes(2));
      expect(Date.now() - askedAt).toBeLessThan(HYDRATION_DEADLINE_MS);
    });

    it("ignores what the device says once the server has answered", async () => {
      // The device's listing carries a conversation the server's does not, so
      // the two are told apart by what is on screen and not only by the
      // transcript.
      const ghost = thread("ghost-thread", "alpha", { updatedAt: "2026-07-17T08:00:00.000Z" });
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "last visit")], 'W/"alpha-1"')],
        listing: [alpha, ghost],
        openedOn: alpha.id,
      });
      // Late, but not never: the boot goes without it and this lands afterwards.
      vi.stubGlobal("indexedDB", slowIndexedDb(HYDRATION_DEADLINE_MS + 700));
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.thread).mockResolvedValue({
        thread: alpha,
        messages: [kept("m2", "from the server")],
        etag: 'W/"alpha-2"',
      });

      const store = openConsole();
      await waitFor(
        () => expect(screen.queryByTestId("kept-m2")).not.toBeNull(),
        { timeout: HYDRATION_DEADLINE_MS + 3_000 },
      );
      await quiet(HYDRATION_DEADLINE_MS + 1_200);

      // `restore` replaces the entry it names and always lands stale, so a late
      // hydration would put a last-visit transcript over the one the server
      // just gave. Nothing republishes on its own, so the damage is in the
      // CACHE and in the listing: the next event that draws from either is what
      // shows it.
      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { id: "turn-1", status: "running" } },
      });
      await quiet();

      expect(screen.queryByTestId("kept-m1")).toBeNull();
      expect(store.current.detail?.messages.map((item) => item.id)).toEqual(["m2"]);
      expect(store.current.visibleThreads.map((item) => item.id)).toEqual([alpha.id]);
      expect(vi.mocked(api.threadIfChanged)).not.toHaveBeenCalled();
    });

    it("persists an adopted read watermark after discarding late hydration and keeps it on offline reopen", async () => {
      const oldEntry = entry(alpha, [kept("old", "last visit")]);
      await previousVisit({ entries: [oldEntry], listing: [alpha, beta], openedOn: alpha.id });
      await deviceStore.save({ entries: [oldEntry], seen: [{ id: beta.id, revision: 1 }] });
      let releaseHydration!: () => void;
      const hydrationGate = new Promise<void>((resolve) => { releaseHydration = resolve; });
      vi.stubGlobal("indexedDB", slowIndexedDb(hydrationGate));
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(agents, [alpha, beta], alpha.id));
      vi.mocked(api.thread).mockResolvedValue({ thread: alpha, messages: [kept("new", "from the server")] });
      // No later fleet response may accidentally pay the deferred persistence debt.
      vi.mocked(api.activeThreads).mockImplementation(() => new Promise(() => undefined));
      try {
        const store = openConsole();
        await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true), {
          timeout: HYDRATION_DEADLINE_MS + 3_000,
        });
        const updated = { ...beta, revision: 2 };
        emit("thread.changed", { threadId: beta.id, payload: { thread: updated } });
        await waitFor(() => expect(store.current.unreadThreadIds.has(beta.id)).toBe(true));
        emit("thread.changed", { threadId: beta.id, payload: { thread: { ...updated, readRevision: 2 } } });
        await waitFor(() => expect(store.current.unreadThreadIds.has(beta.id)).toBe(false));
        // The signal arrived before persistence was enabled. The late hydration
        // must flush current memory, not restore the old transcript or seen map.
        expect((await deviceStore.hydrate())?.seen).toContainEqual({ id: beta.id, revision: 1 });
        await act(async () => { releaseHydration(); });
        await waitFor(async () => {
          expect((await deviceStore.hydrate())?.seen).toContainEqual({ id: beta.id, revision: 2 });
        }, { timeout: PERSIST_DEBOUNCE_MS + 2_000 });
        expect(store.current.detail?.messages.map((message) => message.id)).toEqual(["new"]);
        cleanupDom();

        vi.stubGlobal("indexedDB", realIndexedDb);
        vi.mocked(api.bootstrap).mockRejectedValue(new Error("Offline"));
        vi.mocked(api.thread).mockRejectedValue(new Error("Offline"));
        vi.mocked(api.threadIfChanged).mockRejectedValue(new Error("Offline"));
        const reopened = openConsole();
        await waitFor(() => expect(reopened.current.error).not.toBeNull());
        expect(reopened.current.hasServerSnapshot).toBe(false);
        expect(reopened.current.detail?.messages.map((message) => message.id)).toEqual(["new"]);
        expect(reopened.current.visibleThreads.find((item) => item.id === beta.id)?.revision).toBe(2);
        expect(reopened.current.unreadThreadIds.has(beta.id)).toBe(false);
        expect((await deviceStore.hydrate())?.seen).toContainEqual({ id: beta.id, revision: 2 });
      } finally { releaseHydration(); }
    });

    it("keeps the device's copy on screen when the snapshot fails and the device is slow", async () => {
      // The case the deadline exists for, with no network behind it: a resumed
      // WebKit page whose `indexedDB.open` is slow AND a server that is not
      // there. The boot goes without the device, the fetch fails at once, and
      // the hydration that lands afterwards is the ONLY thing this operator can
      // be given -- so it must not be thrown away for having arrived late.
      const ghost = thread("ghost-thread", "alpha", { updatedAt: "2026-07-17T08:00:00.000Z" });
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "last visit")], 'W/"alpha-1"')],
        listing: [alpha, ghost],
        openedOn: alpha.id,
      });
      vi.stubGlobal("indexedDB", slowIndexedDb(HYDRATION_DEADLINE_MS + 700));
      vi.mocked(api.bootstrap).mockRejectedValue(new Error("The web console request failed."));
      vi.mocked(api.thread).mockRejectedValue(new Error("The web console request failed."));
      vi.mocked(api.threadIfChanged).mockRejectedValue(new Error("The web console request failed."));

      const store = openConsole();
      // The snapshot is not even requested until the deadline expires.
      await waitFor(
        () => expect(store.current.error).not.toBeNull(),
        { timeout: HYDRATION_DEADLINE_MS + 3_000 },
      );
      await waitFor(
        () => {
          expect(screen.queryByTestId("kept-m1")).not.toBeNull();
          // The transcript commits before StoreProbe's passive effect publishes
          // the matching context value to this closure. Wait for both views of
          // the same restored projection before making synchronous assertions.
          expect(store.current.bootstrap).not.toBeNull();
        },
        { timeout: HYDRATION_DEADLINE_MS + 3_000 },
      );

      // `error` with no projection is the fatal screen, which is what this
      // operator would otherwise have been given: a dead end, with everything
      // this browser was holding sitting unread on the device.
      expect(store.current.bootstrap).not.toBeNull();
      expect(store.current.hasServerSnapshot).toBe(false);
      expect(store.current.detail?.thread.id).toBe(alpha.id);
      expect(store.current.visibleThreads.map((item) => item.id))
        .toEqual([alpha.id, ghost.id]);
    });

    it("says so, and stays disconnected, when the snapshot fails behind what it restored", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "last visit")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockRejectedValue(new Error("The web console request failed."));
      vi.mocked(api.threadIfChanged).mockRejectedValue(new Error("The web console request failed."));

      const store = openConsole();
      await waitFor(() => expect(store.current.error).not.toBeNull());
      // The stream comes up anyway -- it is a different socket to a different
      // route, and it says nothing whatever about the listing.
      act(() => FakeEventSource.latest?.emit("ready", {
        id: "device-ready", version: 1, type: "ready", at: "2026-08-14T09:00:00.000Z",
      }));
      await quiet();

      expect(store.current.hasServerSnapshot).toBe(false);
      expect(store.current.connection).not.toBe("live");
      // Which is what keeps the composer shut: sending into a listing no server
      // stands behind targets a conversation this tab cannot vouch for.
      expect(canSendInConsole(
        store.current.connection,
        store.current.selectedAgent,
        store.current.selectedThread,
      )).toBe(false);
      // And what it restored is still readable, which is the point of keeping it.
      expect(screen.queryByTestId("kept-m1")).not.toBeNull();
    });

    it("promotes itself the moment a snapshot finally lands", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "last visit")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockRejectedValueOnce(new Error("The web console request failed."));
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.error).not.toBeNull());
      // The stream reports itself live BEFORE the retry answers, and will not
      // say so again on a quiet fleet.
      act(() => FakeEventSource.latest?.emit("ready", {
        id: "device-ready-2", version: 1, type: "ready", at: "2026-08-14T09:00:00.000Z",
      }));

      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await waitFor(() => expect(store.current.connection).toBe("live"));
      expect(store.current.error).toBeNull();
    });

    it("does not write back what the operator just cleared", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const store = openConsole();
      await waitFor(() => expect(store.current.loading).toBe(false));

      // A commit half a second before the action, so a flush is armed and
      // carries the snapshot, the listing and the entry on screen.
      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { id: "turn-1", status: "running" } },
      });
      await quiet(PERSIST_DEBOUNCE_MS / 2);

      await act(async () => { await store.current.clearCachedData(); });
      await written();

      expect(await deviceStore.hydrate())
        .toEqual({ host: null, snapshot: null, buckets: [], threads: [], seen: [] });
    });

    it("keeps the listing it stored while an agent switch is still in flight", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      const store = openConsole();
      await waitFor(() => expect(store.current.loading).toBe(false));
      await written();
      const before = (await deviceStore.hydrate())?.buckets;
      expect(before?.map((item) => item.key)).toEqual([threadBucketKey("alpha", false)]);

      // Beta's page never answers, so for that whole window the listing on
      // screen is filtered from rows that belong to ANOTHER bucket -- which is
      // to say, from nothing.
      vi.mocked(api.threads).mockReturnValue(new Promise(() => undefined));
      act(() => { store.current.selectAgent("beta"); });
      await written();

      expect((await deviceStore.hydrate())?.buckets).toEqual(before);
    });

    it("forgets a running turn it was holding when the operator clears the cache", async () => {
      // "Clear cached data" keeps the conversation on screen and empties the
      // rest, so what the flag says has to be recomputed against what survived
      // -- `clear` announces no commit, because nothing it changes is stored.
      const runningBeta = { ...beta, runState: { status: "running" as const, id: "turn-b" } };
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningBeta, [kept("b1", "beta", beta.id)], 'W/"beta-1"'),
        ],
        listing: [alpha, runningBeta],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha, runningBeta], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));
      expect(store.current.selectedThreadId).toBe(alpha.id);

      await act(async () => { await store.current.clearCachedData(); });

      // Only alpha survives, and alpha is not running.
      expect(store.current.hasRunningThread).toBe(false);
      expect(store.current.detail?.thread.id).toBe(alpha.id);
    });

    it("keeps counting the running turn it was asked to keep when the operator clears the cache", async () => {
      // The mirror: "Clear cached data" keeps the conversation on screen, so a
      // running answer it is holding is kept with it, and the recompute must
      // read what survived rather than assume nothing did.
      const runningAlpha = { ...alpha, runState: { status: "running" as const, id: "turn-a" } };
      await previousVisit({
        entries: [
          entry(runningAlpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(beta, [kept("b1", "beta", beta.id)], 'W/"beta-1"'),
        ],
        listing: [runningAlpha, beta],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [runningAlpha, beta], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));
      expect(store.current.selectedThreadId).toBe(alpha.id);

      await act(async () => { await store.current.clearCachedData(); });

      expect(store.current.hasRunningThread).toBe(true);
      expect(store.current.detail?.thread.id).toBe(alpha.id);
    });

    it("forgets a running turn belonging to a console this device is no longer", async () => {
      // A snapshot from a different host empties everything the other console
      // left, and an answer derived from it has to go with it.
      const runningAlpha = { ...alpha, runState: { status: "running" as const, id: "turn-a" } };
      await previousVisit({
        entries: [entry(runningAlpha, [kept("m1", "another console")], 'W/"other-1"')],
        listing: [runningAlpha],
        openedOn: alpha.id,
        hostName: "kitchen",
      });
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }));
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.thread).mockResolvedValue({
        thread: alpha,
        messages: [kept("m2", "this console")],
        etag: 'W/"alpha-1"',
      });

      const store = openConsole();
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));

      // A different console wrote what is on this device; all of it goes.
      act(() => { release(); });
      await waitFor(() => expect(store.current.loading).toBe(false));

      expect(store.current.hasRunningThread).toBe(false);
    });

    it("does not carry a running answer across into what the device restores", async () => {
      // Hydration writes the cache through `restore`, which announces no commit
      // either -- so a console that had already answered "a turn is running"
      // for something it has just thrown away would have gone on saying so.
      const runningAlpha = { ...alpha, runState: { status: "running" as const, id: "turn-a" } };
      await previousVisit({
        entries: [entry(runningAlpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [runningAlpha],
        openedOn: alpha.id,
      });
      // Held open, so hydration lands while nothing has confirmed anything.
      const answers: (() => void)[] = [];
      vi.mocked(api.bootstrap).mockReturnValue(new Promise(() => undefined));
      vi.mocked(api.threadIfChanged).mockImplementation(async () =>
        new Promise((resolve) => { answers.push(() => resolve(NOT_MODIFIED)); }));

      const store = openConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await waitFor(() => expect(answers.length).toBeGreaterThan(0));

      // The restore put a `running` row in the cache and the flag was
      // recomputed over it: unconfirmed, so it counts for nothing.
      expect(store.current.hasRunningThread).toBe(false);

      // And the read that confirms it is what makes it count.
      await act(async () => { for (const answer of answers) answer(); await Promise.resolve(); });
      await waitFor(() => expect(store.current.hasRunningThread).toBe(true));
    });

    it("throws away what a different console left on this device", async () => {
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "another console")], 'W/"other-1"')],
        listing: [alpha],
        openedOn: alpha.id,
        hostName: "kitchen",
      });
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }));
      }));
      // The read the restored copy provokes quotes the OTHER console's
      // validator, and it is on the wire before the snapshot that exposes the
      // host. A 304 to it is the pathological answer -- today's validator comes
      // from the body, but one derived from a revision could collide -- and the
      // console still owes the operator THIS console's conversation.
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.thread).mockResolvedValue({
        thread: alpha,
        messages: [kept("m2", "this console")],
        etag: 'W/"alpha-1"',
      });

      const store = openConsole();
      await waitFor(() => expect(screen.queryByTestId("kept-m1")).not.toBeNull());
      await waitFor(() => expect(vi.mocked(api.threadIfChanged)).toHaveBeenCalledTimes(1));

      act(() => { release(); });
      await waitFor(() => expect(store.current.loading).toBe(false));
      await waitFor(() => expect(screen.queryByTestId("kept-m2")).not.toBeNull());
      await written();

      // Not one byte of the other console's copy survived, in memory or on the
      // device, and what replaced it was read without a validator.
      expect(screen.queryByTestId("kept-m1")).toBeNull();
      expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).toEqual([alpha.id]);
      const stored = await deviceStore.hydrate();
      expect(stored?.host).toBe("test-host");
      expect(stored?.threads.flatMap((item) => item.messages.map((message) => message.id)))
        .toEqual(["m2"]);
    });

    it("keeps another agent's confirmed activity in the dashboard projection, and the device's out of it", async () => {
      // The Running section is the CACHE's set, not the listing's: a turn on an
      // agent whose rows are nowhere on screen is still one this tab is
      // watching. And a restored entry says nothing about it -- `runState` is
      // stored verbatim, so the device's word alone must not put a card up.
      const runningGamma = thread("gamma-thread", "beta", {
        title: "Gamma work",
        runState: { status: "running", id: "turn-g" },
        updatedAt: "2026-08-14T09:00:00.000Z",
      });
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningGamma, [kept("g1", "gamma", runningGamma.id)], 'W/"gamma-1"'),
        ],
        listing: [alpha],
        openedOn: alpha.id,
      });
      let release: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        release = () => resolve(bootstrap(
          agents,
          [alpha, runningGamma],
          undefined,
          { threadsSourceId: "alpha" },
        ));
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.detail?.thread.id).toBe(alpha.id));
      await quiet();
      // Drawn from the device and confirmed by nothing.
      expect(store.current.cachedRunningThreads).toEqual([]);

      act(() => { release(); });
      await waitFor(() =>
        expect(store.current.cachedRunningThreads.map((item) => item.id)).toEqual([runningGamma.id]));
      // The listing on screen is alpha's, and the projection is not the listing.
      expect(store.current.selectedAgentId).toBe("alpha");
      expect(store.current.visibleThreads.map((item) => item.id)).not.toContain(runningGamma.id);
      expect(store.current.cachedRunningThreads[0]?.sourceId).toBe("beta");
    });

    it("opens another agent's archived running conversation from its card, and the selection holds", async () => {
      // The riskiest path a card can take: the conversation belongs to another
      // agent, sits in that agent's ARCHIVED bucket, and is nowhere in the
      // listing on screen. The card points the console at all three in one
      // handler -- agent, bucket, conversation -- and none of the reads that
      // follow may quietly move the selection back.
      const runningGamma = thread("gamma-thread", "beta", {
        title: "Gamma work",
        runState: { status: "running", id: "turn-g" },
        archivedAt: "2026-08-14T08:30:00.000Z",
        updatedAt: "2026-08-14T09:00:00.000Z",
      });
      const betaLive = thread("beta-live", "beta", { title: "Beta live", updatedAt: "2026-08-14T08:00:00.000Z" });
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningGamma, [kept("g1", "gamma", runningGamma.id)], 'W/"gamma-1"'),
        ],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockImplementation(async (_signal, scope) => bootstrap(
        agents,
        scope?.sourceId === "beta"
          ? (scope.archived ? [runningGamma] : [betaLive])
          : [alpha, runningGamma],
        undefined,
        { threadsSourceId: scope?.sourceId ?? "alpha" },
      ));
      vi.mocked(api.threads).mockImplementation(async (sourceId, archived) => ({
        threads: sourceId === "beta" ? (archived ? [runningGamma] : [betaLive]) : [alpha],
      }));
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);
      vi.mocked(api.thread).mockImplementation(async (threadId) => threadId === runningGamma.id
        ? { thread: runningGamma, messages: [kept("g1", "gamma", runningGamma.id)], etag: 'W/"gamma-1"' }
        : { thread: alpha, messages: [kept("m1", "kept transcript")], etag: 'W/"alpha-1"' });

      vi.stubGlobal("Notification", { permission: "default", requestPermission: vi.fn() });
      let current: Store | undefined;
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={(store) => { current = store; }} />
          <NotificationsProvider>
            <WebRuntimeProvider>
              <Dashboard />
            </WebRuntimeProvider>
          </NotificationsProvider>
        </ConsoleStoreProvider>,
      );
      const store = { get current() { if (!current) throw new Error("Store did not initialize."); return current; } };
      await waitFor(() =>
        expect(store.current.cachedRunningThreads.map((item) => item.id)).toEqual([runningGamma.id]));
      expect(store.current.selectedAgentId).toBe("alpha");
      expect(store.current.showArchived).toBe(false);

      fireEvent.click(await screen.findByRole("button", { name: /^Open Gamma work/u }));

      await waitFor(() => expect(store.current.detail?.thread.id).toBe(runningGamma.id));
      await quiet();
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.showArchived).toBe(true);
      expect(store.current.selectedThreadId).toBe(runningGamma.id);
      expect(store.current.detail?.thread.id).toBe(runningGamma.id);
      expect(store.current.navigationDestination).toBe("chats");
    });

    it("drops a conversation from the projection when its work finishes", async () => {
      const runningGamma = thread("gamma-thread", "beta", {
        title: "Gamma work",
        runState: { status: "running", id: "turn-g" },
        updatedAt: "2026-08-14T09:00:00.000Z",
      });
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningGamma, [kept("g1", "gamma", runningGamma.id)], 'W/"gamma-1"'),
        ],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha, runningGamma], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() =>
        expect(store.current.cachedRunningThreads.map((item) => item.id)).toEqual([runningGamma.id]));

      emit("turn.changed", {
        threadId: runningGamma.id,
        payload: { turn: { id: "turn-g", status: "complete", finishedAt: "2026-08-14T09:30:00.000Z" } },
      });

      await waitFor(() => expect(store.current.cachedRunningThreads).toEqual([]));
      // The reload guard and the projection answer different questions, and
      // both of them agree that nothing is in flight now.
      expect(store.current.hasRunningThread).toBe(false);
    });

    it("counts a background job the foreground turn has already left behind", async () => {
      // `hasRunningThread` guards a reload and asks about foreground turns
      // only. The dashboard asks what has WORK in flight, which a queued or
      // running background job is.
      const working = thread("job-thread", "beta", {
        title: "Worker",
        runState: { status: "complete" },
        jobActivity: { queued: 0, starting: 0, running: 2 },
        updatedAt: "2026-08-14T09:00:00.000Z",
      });
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(working, [kept("j1", "job", working.id)], 'W/"job-1"'),
        ],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha, working], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();

      await waitFor(() =>
        expect(store.current.cachedRunningThreads.map((item) => item.id)).toEqual([working.id]));
      expect(store.current.hasRunningThread).toBe(false);
    });

    it("empties the projection when the operator clears what this browser kept", async () => {
      const runningGamma = thread("gamma-thread", "beta", {
        title: "Gamma work",
        runState: { status: "running", id: "turn-g" },
        updatedAt: "2026-08-14T09:00:00.000Z",
      });
      await previousVisit({
        entries: [
          entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"'),
          entry(runningGamma, [kept("g1", "gamma", runningGamma.id)], 'W/"gamma-1"'),
        ],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha, runningGamma], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() =>
        expect(store.current.cachedRunningThreads.map((item) => item.id)).toEqual([runningGamma.id]));

      // `clear` announces no commit of its own -- the caller recomputes what it
      // derives from the held set, and this projection is one of those things.
      await act(async () => { await store.current.clearCachedData(); });

      expect(store.current.cachedRunningThreads).toEqual([]);
    });

    it("does not republish the projection for a message this tab streamed in", async () => {
      // A running turn commits several times a second. What the section draws
      // is a title, a status line and a time, and a message body moving is none
      // of them -- so a delta must not re-render every consumer of the store.
      await previousVisit({
        entries: [entry(alpha, [kept("m1", "kept transcript")], 'W/"alpha-1"')],
        listing: [alpha],
        openedOn: alpha.id,
      });
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.threadIfChanged).mockResolvedValue(NOT_MODIFIED);

      const store = openConsole();
      await waitFor(() => expect(store.current.hasServerSnapshot).toBe(true));
      await waitFor(() => expect(FakeEventSource.latest).toBeDefined());
      emit("turn.changed", {
        threadId: alpha.id,
        payload: { turn: { id: "turn-1", status: "running", startedAt: "2026-08-14T09:00:00.000Z" } },
      });
      await waitFor(() =>
        expect(store.current.cachedRunningThreads.map((item) => item.id)).toEqual([alpha.id]));

      const published = store.current.cachedRunningThreads;
      for (const seq of [2, 3, 4]) {
        emit("message.delta", {
          threadId: alpha.id,
          payload: {
            messageId: "m1",
            baseSeq: seq - 1,
            seq,
            status: "running",
            updatedAt: "2026-08-14T09:00:00.000Z",
            ops: [{ op: "append", path: "0", text: "." }],
          },
        });
      }
      await quiet();

      // Same array, by reference: nothing the section draws moved.
      expect(store.current.cachedRunningThreads).toBe(published);
    });
  });

  describe("a console told what the WHOLE fleet is running", () => {
    const agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })];
    const alpha = thread("alpha-thread", "alpha");
    /** Beta's, archived, and in no page this console will ever load. */
    const betaRun = thread("beta-run", "beta", {
      title: "Beta work",
      archivedAt: "2026-08-14T08:30:00.000Z",
      updatedAt: "2026-08-14T09:00:00.000Z",
      runState: {
        status: "running",
        id: "turn-b",
        activity: { toolCallCount: 3, phase: "working", cumulativeUsd: 2.44 },
      },
    });
    const listing = (
      threads: readonly ThreadSummary[],
      overrides: { readonly total?: number; readonly truncated?: boolean;
        readonly runningCounts?: Readonly<Record<string, number>> } = {},
    ) => ({
      threads,
      total: overrides.total ?? threads.length,
      truncated: overrides.truncated ?? false,
      runningCounts: overrides.runningCounts
        ?? { alpha: 0, beta: threads.filter((item) => item.sourceId === "beta").length },
    });

    let eventSequence = 0;
    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `fleet-event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-08-14T09:00:00.000Z",
        ...extra,
      }));
    };
    const quiet = async (ms = 400) => {
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
    };
    /** Past the coalescing window, so an invalidation that armed a timer has fired. */
    const coalesced = async () => { await quiet(ACTIVE_THREADS_REFRESH_INTERVAL_MS + 400); };

    beforeEach(() => {
      vi.mocked(api.bootstrap).mockResolvedValue({
        ...bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
        activeThreads: listing([betaRun]),
      });
    });

    it("draws another agent's running conversation without reading it, or evicting anything", async () => {
      const store = await renderStore();

      await waitFor(() => expect(store.current.activeThreads?.threads.map((item) => item.id))
        .toEqual([betaRun.id]));
      // A server answer stands behind it, so the section may speak for the
      // fleet rather than for this tab.
      expect(store.current.activeThreads?.authoritative).toBe(true);
      expect(store.current.activeThreads?.runningCounts).toEqual({ alpha: 0, beta: 1 });
      // The listing is NOT a page and NOT a transcript: beta's conversation is
      // in neither, and nothing was read to put its card up.
      expect(store.current.visibleThreads.map((item) => item.id)).toEqual([alpha.id]);
      expect(store.current.cachedRunningThreads).toEqual([]);
      expect(vi.mocked(api.thread).mock.calls.map((call) => call[0])).not.toContain(betaRun.id);
    });

    it("re-reads the listing for an agent whose pages are not loaded, once per burst", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      vi.mocked(api.activeThreads).mockResolvedValue(listing([]));

      // Every one of these names a conversation on an agent this tab has never
      // opened, and each of them could have changed what is running.
      emit("turn.changed", {
        threadId: betaRun.id,
        payload: { turn: { id: "turn-b", status: "complete" } },
      });
      emit("threads.changed", { threadId: "beta-other" });
      emit("thread.changed", { threadId: "beta-other" });
      await coalesced();

      // One leading read for the burst and at most one trailing one -- never a
      // request per event.
      expect(vi.mocked(api.activeThreads).mock.calls.length).toBeLessThanOrEqual(2);
      expect(store.current.activeThreads?.threads).toEqual([]);
      expect(store.current.activeThreads?.total).toBe(0);
      // An AUTHORITATIVE empty listing is an answer: the section says the fleet
      // is idle because the server said so.
      expect(store.current.activeThreads?.authoritative).toBe(true);
    });

    it("abandons the read in flight when the tree goes, and asks for nothing more", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        // A read that has not answered yet, and a second event behind it that
        // marks the listing dirty while it is out.
        let settle: (value: ReturnType<typeof listing>) => void = () => undefined;
        const signals: AbortSignal[] = [];
        vi.mocked(api.activeThreads).mockImplementation(async (signal?: AbortSignal) => {
          if (signal !== undefined) signals.push(signal);
          return new Promise<ReturnType<typeof listing>>((resolve) => { settle = resolve; });
        });
        emit("threads.changed", { threadId: "beta-other" });
        emit("threads.changed", { threadId: "beta-another" });
        expect(signals).toHaveLength(1);
        const issued = vi.mocked(api.activeThreads).mock.calls.length;

        cleanupDom();

        // The request goes with the tree rather than being left to answer into
        // one that is gone.
        expect(signals[0]?.aborted).toBe(true);

        // It answers anyway, which is what a transport does. Its `finally`
        // consumed the dirty bit and invalidated, and that is what used to arm
        // the interval again and put one more request on the wire.
        await act(async () => {
          settle(listing([]));
          await vi.advanceTimersByTimeAsync(ACTIVE_THREADS_REFRESH_INTERVAL_MS + 400);
        });

        expect(vi.mocked(api.activeThreads).mock.calls).toHaveLength(issued);
      } finally {
        vi.useRealTimers();
      }
    });

    it("moves the card's activity from the event, while the listing is still on the wire", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      // Never answers: what the card shows may not wait for it.
      vi.mocked(api.activeThreads).mockReturnValue(new Promise(() => undefined));

      emit("turn.changed", {
        threadId: betaRun.id,
        payload: {
          turn: {
            id: "turn-b",
            status: "running",
            activity: { toolCallCount: 9, phase: "asking", cumulativeUsd: 3.5 },
          },
        },
      });

      await waitFor(() => expect(store.current.activeThreads?.threads[0]?.runState.activity)
        .toEqual({ toolCallCount: 9, phase: "asking", cumulativeUsd: 3.5 }));
      // An unknown snapshot replaces that older numeric cumulative value.
      emit("turn.changed", { threadId: betaRun.id, payload: { turn: { id: "turn-b", status: "running",
        activity: { toolCallCount: 10, phase: "working", costUnknown: true, knownCostUsd: 2 },
      } } });
      await waitFor(() => expect(store.current.activeThreads?.threads[0]?.runState.activity)
        .toMatchObject({ cumulativeUsd: null, knownCostUsd: 2 }));
      // And it is still the listing's membership: the event patched a card, it
      // did not add or remove one.
      expect(store.current.activeThreads?.total).toBe(1);
    });

    it("never inserts a conversation the listing does not carry", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      vi.mocked(api.activeThreads).mockReturnValue(new Promise(() => undefined));

      emit("turn.changed", {
        threadId: "gamma-unknown",
        payload: { turn: { id: "turn-x", status: "running", activity: { toolCallCount: 1, phase: "working" } } },
      });
      await quiet();

      // A card with no agent, no count and no place in the order is not a card.
      expect(store.current.activeThreads?.threads.map((item) => item.id)).toEqual([betaRun.id]);
    });

    it("keeps a newer listing when an older bootstrap lands after it", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      // A bootstrap that goes out FIRST and answers LAST. What it carries
      // describes the fleet as of the moment it was issued, which is before the
      // listing read below -- so landing later must not make it the newer word.
      let releaseBootstrap: () => void = () => undefined;
      vi.mocked(api.bootstrap).mockReturnValue(new Promise((resolve) => {
        releaseBootstrap = () => resolve({
          ...bootstrap(agents, [alpha], undefined, { threadsSourceId: "alpha" }),
          activeThreads: listing([betaRun]),
        });
      }));
      vi.mocked(api.activeThreads).mockResolvedValue(listing([]));
      // `agents.changed` buys the bootstrap; it is on the wire once this
      // answers, and it stays there.
      emit("agents.changed");
      await waitFor(() => expect(vi.mocked(api.bootstrap).mock.calls.length).toBe(2));

      // Issued after it, and answered before it.
      emit("thread.changed", { threadId: "beta-other" });
      await coalesced();
      expect(store.current.activeThreads?.total).toBe(0);

      act(() => { releaseBootstrap(); });
      await quiet();

      // The older snapshot did not walk the card -- or the counts -- back.
      expect(store.current.activeThreads?.threads).toEqual([]);
      expect(store.current.activeThreads?.runningCounts).toEqual({ alpha: 0, beta: 0 });
    });

    it("keeps the last listing and stops calling it current when the read fails", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      vi.mocked(api.activeThreads).mockRejectedValue(new Error("offline"));

      emit("thread.changed", { threadId: "beta-other" });
      await waitFor(() => expect(store.current.activeThreads?.authoritative).toBe(false));

      // Never a silent zero: the cards stay, labelled last known.
      expect(store.current.activeThreads?.threads.map((item) => item.id)).toEqual([betaRun.id]);
      expect(store.current.activeThreads?.total).toBe(1);
    });

    it("stops calling the listing current the moment the stream drops", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.authoritative).toBe(true));

      act(() => { FakeEventSource.latest?.onerror?.(new Event("error")); });

      // Without a stream this console misses the very events that would
      // invalidate the listing, so what it holds is last known by definition.
      await waitFor(() => expect(store.current.activeThreads?.authoritative).toBe(false));
      expect(store.current.activeThreads?.threads.map((item) => item.id)).toEqual([betaRun.id]);
    });

    it("opens a card for a conversation in no page and no cache, and the selection holds", async () => {
      // The card the cache could never have drawn: another agent's, ARCHIVED,
      // absent from every listing this console has loaded and from every
      // transcript it holds. One handler points the console at all three.
      vi.mocked(api.bootstrap).mockImplementation(async (_signal, scope) => ({
        ...bootstrap(
          agents,
          scope?.sourceId === "beta" ? (scope.archived ? [betaRun] : []) : [alpha],
          undefined,
          { threadsSourceId: scope?.sourceId ?? "alpha" },
        ),
        activeThreads: listing([betaRun]),
      }));
      vi.mocked(api.threads).mockImplementation(async (sourceId, archived) => ({
        threads: sourceId === "beta" && archived === true ? [betaRun] : [],
      }));
      vi.mocked(api.thread).mockResolvedValue({
        thread: betaRun,
        messages: [],
        etag: 'W/"beta-1"',
      });
      vi.stubGlobal("Notification", { permission: "default", requestPermission: vi.fn() });
      let current: Store | undefined;
      render(
        <ConsoleStoreProvider>
          <StoreProbe onChange={(store) => { current = store; }} />
          <NotificationsProvider>
            <WebRuntimeProvider>
              <Dashboard />
            </WebRuntimeProvider>
          </NotificationsProvider>
        </ConsoleStoreProvider>,
      );
      const store = {
        get current() {
          if (!current) throw new Error("Store did not initialize.");
          return current;
        },
      };
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      expect(store.current.cachedRunningThreads).toEqual([]);
      // What the server said this turn is doing, on the card itself.
      const card = await screen.findByRole("button", { name: /^Open Beta work/u });
      expect(card).toHaveTextContent("Working · 3 tool calls · $2.44");

      fireEvent.click(card);

      await waitFor(() => expect(store.current.selectedThreadId).toBe(betaRun.id));
      await quiet();
      expect(store.current.selectedAgentId).toBe("beta");
      expect(store.current.showArchived).toBe(true);
      expect(store.current.detail?.thread.id).toBe(betaRun.id);
    });

    it("publishes nothing when a re-read draws the same section", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.activeThreads?.total).toBe(1));
      const published = store.current.activeThreads;
      // The same answer, as a NEW object -- which is what every response is.
      vi.mocked(api.activeThreads).mockImplementation(async () => listing([{ ...betaRun }]));

      emit("thread.changed", { threadId: "beta-other" });
      await coalesced();

      expect(vi.mocked(api.activeThreads)).toHaveBeenCalled();
      expect(store.current.activeThreads).toBe(published);
    });
  });

  describe("an unread marker this device owns", () => {
    const agents = [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })];
    const one = thread("alpha-one", "alpha", { revision: 1 });
    const two = thread("alpha-two", "alpha", { revision: 1 });

    let eventSequence = 0;
    const emit = (
      type: WebEvent["type"],
      extra: { readonly threadId?: string; readonly payload?: unknown } = {},
    ) => {
      eventSequence += 1;
      act(() => FakeEventSource.latest?.emit(type, {
        id: `unread-event-${String(eventSequence)}`,
        version: 1,
        type,
        at: "2026-09-10T09:00:00.000Z",
        ...extra,
      }));
    };
    const moved = (summary: ThreadSummary) =>
      ({ ...summary, revision: summary.revision + 1, updatedAt: "2026-09-10T09:00:00.000Z" });

    beforeEach(() => {
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [one, two], one.id, { threadsSourceId: "alpha" }),
      );
      vi.mocked(api.thread).mockResolvedValue({ thread: one, messages: [] });
    });

    it("opens with nothing unread, and marks only what moves afterwards", async () => {
      const store = await renderStore();
      // First sight seeds. A console where the whole fleet is unread on the
      // first visit has told the operator nothing.
      expect([...store.current.unreadThreadIds]).toEqual([]);

      emit("thread.changed", { threadId: two.id, payload: { thread: moved(two) } });

      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([two.id]));
      expect([...store.current.unreadCountByAgent]).toEqual([["alpha", 1]]);
    });

    it("adopts an equal-revision server read event without opening the conversation", async () => {
      const store = await renderStore();
      const updated = moved(two);
      emit("thread.changed", { threadId: two.id, payload: { thread: updated } });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([two.id]));
      emit("thread.changed", { threadId: two.id, payload: { thread: { ...updated, readRevision: updated.revision } } });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([]));
      expect(store.current.selectedThreadId).toBe(one.id);
      // A delayed pre-mark summary cannot undo the explicit signal.
      emit("thread.changed", { threadId: two.id, payload: { thread: updated } });
      await act(async () => { await Promise.resolve(); });
      expect([...store.current.unreadThreadIds]).toEqual([]);
      emit("thread.changed", { threadId: two.id, payload: { thread: { ...moved(updated), readRevision: updated.revision } } });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([two.id]));
    });

    it("keeps a listing read watermark when equal-revision detail has not heard it", async () => {
      const store = await renderStore();
      const updated = moved(one);
      emit("thread.changed", { threadId: one.id, payload: { thread: updated } });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([one.id]));
      vi.mocked(api.activeThreads).mockResolvedValue({
        threads: [{ ...updated, readRevision: updated.revision }],
        total: 1, truncated: false, runningCounts: { alpha: 1 },
      });
      emit("thread.changed", { threadId: one.id, payload: { thread: updated } });
      await waitFor(() => expect(store.current.activeThreads?.threads[0]?.readRevision).toBe(updated.revision));
      expect(store.current.detail?.thread.readRevision).toBeUndefined();
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([]));
    });

    it("clears the marker only while the conversation is actually on screen", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(one.id));
      emit("thread.changed", { threadId: one.id, payload: { thread: moved(one) } });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([one.id]));

      // SELECTED is not looked at: on a phone this conversation is mounted
      // behind the dashboard, inert, showing nobody anything.
      await act(async () => { await Promise.resolve(); });
      expect([...store.current.unreadThreadIds]).toEqual([one.id]);

      act(() => { store.current.setConversationVisible(true); });

      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([]));
      expect([...store.current.unreadCountByAgent]).toEqual([]);

      // And the next turn on it makes it unread again, because the marker is a
      // revision rather than a flag.
      emit("thread.changed", {
        threadId: one.id,
        payload: { thread: { ...moved(one), revision: 5 } },
      });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([]));
      act(() => { store.current.setConversationVisible(false); });
      emit("thread.changed", {
        threadId: one.id,
        payload: { thread: { ...moved(one), revision: 6 } },
      });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([one.id]));
    });

    it("adopts what another tab on this device has seen, without a reload", async () => {
      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(one.id));
      emit("thread.changed", { threadId: two.id, payload: { thread: moved(two) } });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([two.id]));

      // A SECOND tab on the same device reads that conversation and stores what
      // it has seen. Two tabs are two readings of one device's memory, and they
      // used to disagree for as long as both stayed open.
      await act(async () => {
        await deviceStore.save({
          entries: [],
          seen: [{ id: two.id, revision: moved(two).revision }],
        });
      });

      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([]));
      expect([...store.current.unreadCountByAgent]).toEqual([]);

      // Adopted UPWARD only: the next turn on it is unread again, so what was
      // adopted is a revision rather than a conversation being dismissed.
      emit("thread.changed", {
        threadId: two.id,
        payload: { thread: { ...moved(two), revision: 9 } },
      });
      await waitFor(() => expect([...store.current.unreadThreadIds]).toEqual([two.id]));
    });

    it("keeps what it has seen on the device, across a restart", async () => {
      const first = await renderStore();
      await waitFor(() => expect(first.current.selectedThreadId).toBe(one.id));
      emit("thread.changed", { threadId: two.id, payload: { thread: moved(two) } });
      await waitFor(() => expect([...first.current.unreadThreadIds]).toEqual([two.id]));
      // Long enough for the debounced write-through to have landed.
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, PERSIST_DEBOUNCE_MS + 400); }); });
      cleanupDom();

      // A second visit, told the same thing: what this device had seen is what
      // decides, not what this visit happens to be shown first.
      vi.mocked(api.bootstrap).mockResolvedValue(
        bootstrap(agents, [one, moved(two)], one.id, { threadsSourceId: "alpha" }),
      );
      const second = await renderStore();

      await waitFor(() => expect([...second.current.unreadThreadIds]).toEqual([two.id]));
    });
  });

  describe("cron Reply navigation and recovery", () => {
    const operationId = "44444444-4444-4444-8444-444444444444";
    const imported = thread("reply-thread", "alpha", {
      title: "Reply to daily:report · Run 1",
      messageCount: 2,
      lastMessagePreview: "Captured result",
    });
    const importedMessages: readonly WebMessage[] = [{
      id: "reply-result",
      threadId: imported.id,
      role: "assistant",
      parts: [{ type: "text", text: "Captured result" }],
      attachments: [],
      createdAt: "2026-09-08T10:00:00.000Z",
      updatedAt: "2026-09-08T10:00:00.000Z",
      status: "complete",
    }];
    const source = {
      sourceId: "alpha",
      jobId: "daily:report",
      runId: "cron:daily:report:one",
      snapshotKind: "summary" as const,
    };
    const receipt = {
      operationId,
      ...source,
      duplicate: false,
      thread: imported,
      messages: importedMessages,
    };

    it("persists before network, coalesces double activation, and selects the captured source after navigation", async () => {
      let answer: ((value: typeof receipt) => void) | undefined;
      vi.mocked(api.cronReply).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const store = await renderStore();
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      await waitFor(() => expect(store.current.connection).toBe("live"));
      act(() => store.current.setNavigationDestination("automations"));
      expect(store.current.navigationDestination).toBe("automations");

      const first = store.current.replyToCronRun(source);
      const second = store.current.replyToCronRun(source);
      expect(second).toBe(first);
      expect(api.cronReply).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem("mono-agent:web:cron-reply-recovery:v1")).toContain(source.runId);
      act(() => { store.current.selectAgent("beta"); });
      await waitFor(() => expect(store.current.selectedAgentId).toBe("beta"));

      await act(async () => {
        const issuedOperationId = vi.mocked(api.cronReply).mock.calls[0]?.[3].operationId;
        answer?.({ ...receipt, operationId: issuedOperationId ?? operationId });
        await first;
      });
      expect(store.current.selectedAgentId).toBe("alpha");
      expect(store.current.selectedThreadId).toBe(imported.id);
      expect(store.current.navigationDestination).toBe("chats");
      expect(store.current.visibleThreads.some((candidate) => candidate.id === imported.id)).toBe(true);
      expect(store.current.detail).toEqual({ thread: imported, messages: importedMessages });
      expect(window.location.pathname).toBe("/");
      expect(readComposerDraft("alpha", imported.id)).toBe("");
      expect(store.current.composerFocusThreadId).toBe(imported.id);
      expect(sessionStorage.getItem("mono-agent:web:cron-reply-recovery:v1")).toBeNull();
    });

    it("keeps an unknown outcome for explicit retry and reuses its operation after remount", async () => {
      vi.mocked(api.cronReply).mockRejectedValueOnce(new TypeError("synthetic connection lost"));
      vi.spyOn(crypto, "randomUUID").mockReturnValue(operationId);
      const firstVisit = await renderStore();
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      await waitFor(() => expect(firstVisit.current.connection).toBe("live"));
      await act(async () => {
        await expect(firstVisit.current.replyToCronRun(source)).rejects.toThrow("connection lost");
      });
      expect(firstVisit.current.cronReplyState(source.sourceId, source.jobId, source.runId).status).toBe("retry");
      cleanupDom();

      vi.mocked(api.cronReply).mockResolvedValue(receipt);
      const secondVisit = await renderStore();
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      await waitFor(() => expect(secondVisit.current.connection).toBe("live"));
      expect(secondVisit.current.cronReplyState(source.sourceId, source.jobId, source.runId).status).toBe("retry");
      await act(async () => { await secondVisit.current.replyToCronRun(source); });
      expect(api.cronReply).toHaveBeenLastCalledWith(
        source.sourceId,
        source.jobId,
        source.runId,
        { operationId, snapshotKind: source.snapshotKind },
        expect.any(AbortSignal),
      );
    });

    it("shows friendly copy on a pending collision and retries with the server-owned operation", async () => {
      const freshOperationId = "55555555-5555-4555-8555-555555555555";
      const pendingOperationId = "66666666-6666-4666-8666-666666666666";
      vi.spyOn(crypto, "randomUUID").mockReturnValue(freshOperationId);
      vi.mocked(api.cronReply)
        .mockRejectedValueOnce(new ApiError(
          "A Reply for this cron result is already pending. Retry it explicitly.",
          409,
          "cron_reply_pending",
          { operationId: pendingOperationId, pendingSince: "2026-09-10T18:03:36.024Z" },
        ))
        .mockResolvedValueOnce({ ...receipt, operationId: pendingOperationId });
      const store = await renderStore();
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      await waitFor(() => expect(store.current.connection).toBe("live"));

      await act(async () => {
        await expect(store.current.replyToCronRun(source)).rejects.toMatchObject({
          code: "cron_reply_pending",
        });
      });
      const collided = store.current.cronReplyState(source.sourceId, source.jobId, source.runId);
      expect(collided.status).toBe("retry");
      const message = collided.status === "retry" ? collided.message : "";
      expect(message).toContain("still being delivered");
      expect(message).toContain("Retry Reply");
      expect(message).toContain("no duplicate");
      expect(message).toContain("since");
      expect(message).not.toContain("already pending. Retry it explicitly");

      await act(async () => { await store.current.replyToCronRun(source); });
      expect(vi.mocked(api.cronReply).mock.calls.map((call) => call[3].operationId))
        .toEqual([freshOperationId, pendingOperationId]);
      expect(store.current.selectedThreadId).toBe(imported.id);
    });

    it("keeps one completed-server identity through refused storage and an offline retry", async () => {
      let loseFirstResponse: ((error: unknown) => void) | undefined;
      vi.spyOn(crypto, "randomUUID").mockReturnValue(operationId);
      const setItem = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        if (this === sessionStorage && key === "mono-agent:web:cron-reply-recovery:v1") {
          throw new DOMException("Synthetic quota exhausted.", "QuotaExceededError");
        }
        return setItem.call(this, key, value);
      });
      vi.mocked(api.cronReply)
        .mockImplementationOnce(() => new Promise((_resolve, reject) => { loseFirstResponse = reject; }))
        .mockRejectedValueOnce(new ApiError(
          "This agent is offline; Reply was not started.",
          503,
          "cron_reply_agent_offline",
        ))
        .mockResolvedValueOnce({ ...receipt, duplicate: true });
      const store = await renderStore();
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      await waitFor(() => expect(store.current.connection).toBe("live"));

      const first = store.current.replyToCronRun(source);
      expect(api.cronReply).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem("mono-agent:web:cron-reply-recovery:v1")).toBeNull();
      await act(async () => {
        loseFirstResponse?.(new TypeError("Synthetic response was lost after server completion."));
        await expect(first).rejects.toThrow("response was lost");
      });
      expect(store.current.cronReplyState(source.sourceId, source.jobId, source.runId).status).toBe("retry");

      await act(async () => {
        await expect(store.current.replyToCronRun(source)).rejects.toMatchObject({
          code: "cron_reply_agent_offline",
        });
      });
      expect(store.current.cronReplyState(source.sourceId, source.jobId, source.runId).status).toBe("retry");

      await act(async () => { await store.current.replyToCronRun(source); });
      expect(vi.mocked(api.cronReply).mock.calls.map((call) => call[3].operationId))
        .toEqual([operationId, operationId, operationId]);
      expect(store.current.threads.filter((candidate) => candidate.id === imported.id)).toHaveLength(1);
      expect(store.current.selectedThreadId).toBe(imported.id);
    });

    it("does not resurrect a reply conversation deleted while its POST response is late", async () => {
      localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
      localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: imported.id }));
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [imported],
        undefined,
        { threadsSourceId: "alpha" },
      ));
      vi.mocked(api.thread).mockResolvedValue({ thread: imported, messages: importedMessages });
      let answer: ((value: typeof receipt) => void) | undefined;
      vi.mocked(api.cronReply).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const archived = { ...imported, archivedAt: "2026-09-08T10:01:00.000Z", revision: imported.revision + 1 };
      vi.mocked(api.patchThread).mockResolvedValue(archived);
      vi.mocked(api.deleteThread).mockResolvedValue(undefined);

      const store = await renderStore();
      await waitFor(() => expect(store.current.selectedThreadId).toBe(imported.id));
      act(() => FakeEventSource.latest?.onopen?.(new Event("open")));
      await waitFor(() => expect(store.current.connection).toBe("live"));
      const replying = store.current.replyToCronRun(source);
      await act(async () => { await store.current.archiveThread(imported.id); });
      await act(async () => { await store.current.deleteThread(imported.id); });

      await act(async () => {
        answer?.(receipt);
        await expect(replying).rejects.toThrow("deleted");
      });
      expect(store.current.threads.some((candidate) => candidate.id === imported.id)).toBe(false);
      expect(store.current.selectedThreadId).not.toBe(imported.id);
      expect(store.current.detail?.thread.id).not.toBe(imported.id);
    });
  });

  describe("conversation tags", () => {
    const tag = { id: "tag", sourceId: "alpha", name: "planning", color: "green" as const, revision: 1, createdAt: "2026-09-12", updatedAt: "2026-09-12" };
    it("seeds bootstrap tags, guards stale listings and removals, and writes memberships through the queue", async () => {
      const member = thread("member", "alpha");
      vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([agent("alpha")], [member], member.id), tags: [tag] });
      vi.mocked(api.thread).mockResolvedValue(detail(member));
      const store = await renderStore();
      await waitFor(() => expect(store.current.tagsByAgent.alpha).toEqual([tag]));
      const updated = { ...tag, name: "reviewing", revision: 2 };
      act(() => FakeEventSource.latest?.emit("tags.changed", { version: 1, type: "tags.changed", at: "2026-09-12", payload: { tag: updated } }));
      await waitFor(() => expect(store.current.tagsByAgent.alpha).toEqual([updated]));
      vi.mocked(api.listTags).mockResolvedValue([tag]);
      await act(async () => { await store.current.loadTags("alpha"); });
      expect(store.current.tagsByAgent.alpha).toEqual([updated]);
      vi.mocked(api.patchThread).mockResolvedValue({ ...member, tagIds: [tag.id], revision: 2 });
      await act(async () => { await store.current.setThreadTag(member.id, tag.id, true); });
      expect(api.patchThread).toHaveBeenCalledWith(member.id, { tagIds: [tag.id] }, expect.any(AbortSignal));
      expect(store.current.threads.find((item) => item.id === member.id)?.tagIds).toEqual([tag.id]);
      act(() => FakeEventSource.latest?.emit("tags.changed", { version: 1, type: "tags.changed", at: "2026-09-12", payload: { tagId: tag.id, removed: true } }));
      await waitFor(() => expect(store.current.tagsByAgent.alpha).toEqual([]));
      await act(async () => { await store.current.loadTags("alpha"); });
      expect(store.current.tagsByAgent.alpha).toEqual([]);
    });

    it("adds then removes in one open menu while the first save is pending", async () => {
      const old = { ...tag, id: "old", name: "draft" };
      const member = thread("member", "alpha", { tagIds: [old.id, "other"] });
      const tags = [old, tag];
      vi.mocked(api.bootstrap).mockResolvedValue({ ...bootstrap([agent("alpha")], [member], member.id), tags });
      vi.mocked(api.thread).mockResolvedValue(detail(member));
      vi.mocked(api.listTags).mockResolvedValue(tags);
      let finish!: (thread: ThreadSummary) => void;
      vi.mocked(api.patchThread)
        .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
        .mockResolvedValueOnce({ ...member, tagIds: ["other", tag.id], revision: 3 });
      render(<ConsoleStoreProvider><ConversationTags /></ConsoleStoreProvider>);
      fireEvent.click(await screen.findByRole("button", { name: "Conversation tags" }));
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: tag.name, checked: false }));
      await waitFor(() => expect(api.patchThread).toHaveBeenCalledWith(member.id, { tagIds: [old.id, "other", tag.id] }, expect.any(AbortSignal)));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name: old.name, checked: true }));
      expect(api.patchThread).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("menuitemcheckbox", { name: tag.name, checked: true })).toBeVisible();
      expect(screen.getByRole("menuitemcheckbox", { name: old.name, checked: false })).toBeVisible();
      await act(async () => { finish({ ...member, tagIds: [old.id, "other", tag.id], revision: 2 }); });
      expect(api.patchThread).toHaveBeenLastCalledWith(member.id, { tagIds: ["other", tag.id] }, expect.any(AbortSignal));
      expect(screen.getByRole("menuitemcheckbox", { name: tag.name, checked: true })).toBeVisible();
      expect(screen.getByRole("menuitemcheckbox", { name: old.name, checked: false })).toBeVisible();
    });

    it("drops a failed add from the next write and keeps pending choices local to their conversation", async () => {
      const member = thread("member", "alpha", { tagIds: ["old"] });
      const other = thread("other", "alpha", { tagIds: ["separate"] });
      vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([agent("alpha")], [member, other], member.id));
      vi.mocked(api.thread).mockImplementation(async (id) => detail(id === member.id ? member : other));
      let fail!: (error: Error) => void;
      vi.mocked(api.patchThread)
        .mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
        .mockResolvedValueOnce({ ...member, tagIds: [], revision: 2 });
      const store = await renderStore();
      let add!: Promise<void>;
      let remove!: Promise<void>;
      act(() => {
        add = store.current.setThreadTag(member.id, tag.id, true);
        remove = store.current.setThreadTag(member.id, "old", false);
      });
      expect(store.current.selectedThread?.tagIds).toEqual([tag.id]);
      act(() => store.current.selectThread(other.id));
      await waitFor(() => expect(store.current.selectedThread?.tagIds).toEqual(["separate"]));
      await act(async () => {
        fail(new Error("Tag limit reached"));
        await expect(add).rejects.toThrow("Tag limit reached");
        await remove;
      });
      expect(api.patchThread).toHaveBeenLastCalledWith(member.id, { tagIds: [] }, expect.any(AbortSignal));
      expect(store.current.actionError).toBe("Tag limit reached");
      expect(store.current.selectedThread?.tagIds).toEqual(["separate"]);
      act(() => store.current.selectThread(member.id));
      await waitFor(() => expect(store.current.selectedThread?.tagIds).toEqual([]));
    });

    it("retains an event-created tag across an older in-flight listing", async () => {
      const store = await renderStore();
      let resolve: ((tags: typeof tag[]) => void) | undefined;
      vi.mocked(api.listTags).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
      let pending: Promise<readonly typeof tag[]> | undefined;
      act(() => { pending = store.current.loadTags("alpha") as Promise<readonly typeof tag[]>; });
      act(() => FakeEventSource.latest?.emit("tags.changed", { version: 1, type: "tags.changed", at: "2026-09-12", payload: { tag } }));
      await waitFor(() => expect(store.current.tagsByAgent.alpha).toEqual([tag]));
      await act(async () => { resolve?.([]); await pending; });
      expect(store.current.tagsByAgent.alpha).toEqual([tag]);
    });
  });

  describe("projects", () => {
  const webProject = project("project-web", "alpha", { name: "Web console", conversationCount: 1 });
  const member = thread("member-one", "alpha", { title: "Member", projectId: webProject.id });

  async function renderProjectStore() {
    vi.mocked(api.bootstrap).mockResolvedValue(
      bootstrap(
        [agent("alpha", { label: "Alpha" }), agent("beta", { label: "Beta" })],
        [member],
        member.id,
        { threadsSourceId: "alpha", projects: [webProject], projectsSourceId: "alpha" },
      ),
    );
    return renderStore();
  }

  it("repairs new marker rows from message hints independently of held user messages", async () => {
    const initial = detail(member);
    vi.mocked(api.thread).mockResolvedValue(initial);
    const store = await renderProjectStore();
    await waitFor(() => expect(store.current.detail?.thread.id).toBe(member.id));
    const marker = { ...initial.messages[0]!, id: "project-marker", role: "system" as const,
      parts: [{ type: "conversation-marker" as const, kind: "project" as const,
        before: { id: webProject.id, name: webProject.name, color: "default" as const }, after: null, at: "2026-09-12T00:00:01Z" }] };
    vi.mocked(api.thread).mockResolvedValue({ ...initial, messages: [...initial.messages, marker] });
    act(() => FakeEventSource.latest?.emit("message.changed", { version: 1, type: "message.changed", threadId: member.id,
      at: "2026-09-12T00:00:01Z", payload: { messageId: marker.id, updatedAt: marker.updatedAt } }));
    await waitFor(() => expect(store.current.detail?.messages.some((m) => m.id === marker.id)).toBe(true));
  });

  it("seeds one agent's projects from bootstrap and lists the next agent on switch", async () => {
    const store = await renderProjectStore();
    expect(store.current.projectsByAgent.alpha).toEqual([webProject]);
    expect(store.current.openProjectId).toBeNull();

    // Seeded by the bootstrap: no listing read for the resolved agent.
    expect(api.projects).not.toHaveBeenCalledWith("alpha", expect.any(AbortSignal));
    act(() => store.current.selectAgent("beta"));
    await waitFor(() => expect(api.projects).toHaveBeenCalledWith("beta", expect.any(AbortSignal)));
  });

  it("opens a project page and merges its members into the listing", async () => {
    const store = await renderProjectStore();
    vi.mocked(api.projectThreads).mockResolvedValue({ threads: [member] });

    act(() => store.current.openProjectById(webProject.id));
    await waitFor(() => expect(store.current.openProjectId).toBe(webProject.id));
    expect(store.current.openProject).toMatchObject({ id: webProject.id });
    await waitFor(() => expect(store.current.projectMembers.map((row) => row.id)).toEqual([member.id]));
    expect(store.current.threads.some((row) => row.id === member.id)).toBe(true);
    expect(api.projectThreads).toHaveBeenCalledWith(
      "alpha",
      webProject.id,
      undefined,
      expect.any(AbortSignal),
      expect.any(Number),
    );

    act(() => store.current.closeProject());
    expect(store.current.openProjectId).toBeNull();
    expect(store.current.projectMembers).toEqual([]);
  });

  it("applies project summaries and removals from events", async () => {
    const store = await renderProjectStore();
    const updated = { ...webProject, revision: webProject.revision + 1, conversationCount: 2 };
    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:00:00.000Z",
      payload: { project: updated },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([updated]));

    // A stale revision loses to the held summary.
    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:01:00.000Z",
      payload: { project: webProject },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([updated]));

    act(() => store.current.openProjectById(webProject.id));
    await waitFor(() => expect(store.current.openProjectId).toBe(webProject.id));
    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:02:00.000Z",
      payload: { projectId: webProject.id, removed: true },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([]));
    expect(store.current.openProjectId).toBeNull();
  });

  it("moves a conversation through setThreadProject and closes the page on agent switch", async () => {
    const store = await renderProjectStore();
    const moved = { ...member, projectId: null as string | null, revision: member.revision + 1 };
    vi.mocked(api.patchThread).mockResolvedValue(moved);

    await act(async () => { await store.current.setThreadProject(member.id, null); });
    expect(api.patchThread).toHaveBeenCalledWith(member.id, { projectId: null }, expect.any(AbortSignal));
    await waitFor(() => expect(
      store.current.threads.find((row) => row.id === member.id)?.projectId,
    ).toBeNull());

    vi.mocked(api.projectThreads).mockResolvedValue({ threads: [member] });
    act(() => store.current.openProjectById(webProject.id));
    await waitFor(() => expect(store.current.openProjectId).toBe(webProject.id));
    act(() => store.current.selectAgent("beta"));
    expect(store.current.openProjectId).toBeNull();
    expect(store.current.projectMembers).toEqual([]);
  });

  it("ignores a late member page for the previously open project", async () => {
    const projectA = project("project-a", "alpha", { name: "A" });
    const projectB = project("project-b", "alpha", { name: "B" });
    const memberA = thread("member-a", "alpha", { title: "A member", projectId: projectA.id });
    const memberB = thread("member-b", "alpha", { title: "B member", projectId: projectB.id });
    vi.mocked(api.bootstrap).mockResolvedValue(
      bootstrap(
        [agent("alpha", { label: "Alpha" })],
        [],
        undefined,
        { threadsSourceId: "alpha", projects: [projectA, projectB], projectsSourceId: "alpha" },
      ),
    );
    const store = await renderStore();
    let resolveA!: (page: ThreadPage) => void;
    let resolveB!: (page: ThreadPage) => void;
    vi.mocked(api.projectThreads).mockImplementation(async (_sourceId, projectId) => {
      if (projectId === projectA.id) return new Promise<ThreadPage>((resolve) => { resolveA = resolve; });
      return new Promise<ThreadPage>((resolve) => { resolveB = resolve; });
    });

    act(() => store.current.openProjectById(projectA.id));
    act(() => store.current.openProjectById(projectB.id));
    await act(async () => { resolveB({ threads: [memberB] }); });
    await waitFor(() => expect(store.current.projectMembers.map((row) => row.id)).toEqual([memberB.id]));
    await act(async () => { resolveA({ threads: [memberA], nextCursor: "cursor-a" }); });

    // A's slow page lands nowhere: not the ids, not the cursor, not loading.
    expect(store.current.projectMembers.map((row) => row.id)).toEqual([memberB.id]);
    expect(store.current.hasMoreProjectMembers).toBe(false);
    expect(store.current.projectMembersLoading).toBe(false);
  });

  it("keeps newer event summaries and tombstoned removals across late listings", async () => {
    const store = await renderProjectStore();
    const updated = { ...webProject, revision: webProject.revision + 1, conversationCount: 2 };
    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:00:00.000Z",
      payload: { project: updated },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([updated]));

    // A stale list response must not revert the newer event summary.
    vi.mocked(api.projects).mockResolvedValueOnce([webProject]);
    await act(async () => { await store.current.loadProjects("alpha"); });
    expect(store.current.projectsByAgent.alpha).toEqual([updated]);

    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:01:00.000Z",
      payload: { projectId: webProject.id, removed: true },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([]));

    // A resurrecting list response must not undo the tombstoned removal.
    vi.mocked(api.projects).mockResolvedValueOnce([webProject]);
    await act(async () => { await store.current.loadProjects("alpha"); });
    expect(store.current.projectsByAgent.alpha).toEqual([]);
  });

  it("keeps newer event summaries and tombstoned removals across a late bootstrap", async () => {
    const store = await renderProjectStore();
    const updated = { ...webProject, revision: webProject.revision + 1, conversationCount: 2 };
    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:00:00.000Z",
      payload: { project: updated },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([updated]));

    // A payload-less agents change re-reads the bootstrap, whose snapshot
    // predates the event: it must not revert the summary.
    const bootstrapsBefore = () => vi.mocked(api.bootstrap).mock.calls.length;
    const revalidate = async (id: string) => {
      const before = bootstrapsBefore();
      act(() => FakeEventSource.latest?.emit("agents.changed", {
        id, version: 1, type: "agents.changed", at: "2026-09-08T10:00:01.000Z",
      }));
      await waitFor(() => expect(bootstrapsBefore()).toBeGreaterThan(before));
      await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 50); }); });
    };
    await revalidate("stale-bootstrap-1");
    expect(store.current.projectsByAgent.alpha).toEqual([updated]);

    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:01:00.000Z",
      payload: { projectId: webProject.id, removed: true },
    }));
    await waitFor(() => expect(store.current.projectsByAgent.alpha).toEqual([]));

    // Nor may it resurrect a project this tab saw deleted.
    await revalidate("stale-bootstrap-2");
    expect(store.current.projectsByAgent.alpha).toEqual([]);
  });

  for (const read of ["listing", "bootstrap"] as const) {
    it(`keeps a project created during a pending ${read}, but admits later authoritative removal`, async () => {
      const store = await renderProjectStore();
      const created = project("new-project", "alpha", { name: "New project" });
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      let listing: ReturnType<typeof store.current.loadProjects> | undefined;
      if (read === "listing") {
        vi.mocked(api.projects).mockImplementationOnce(async () => {
          await pending;
          return [webProject];
        });
        act(() => { listing = store.current.loadProjects("alpha"); });
      } else {
        const before = vi.mocked(api.bootstrap).mock.calls.length;
        vi.mocked(api.bootstrap).mockImplementationOnce(async () => {
          await pending;
          return bootstrap([agent("alpha")], [member], member.id, {
            threadsSourceId: "alpha", projects: [webProject], projectsSourceId: "alpha",
          });
        });
        act(() => FakeEventSource.latest?.emit("agents.changed", {
          id: "pending-project-bootstrap", version: 1, type: "agents.changed",
          at: "2026-09-08T10:00:00.000Z",
        }));
        await waitFor(() => expect(vi.mocked(api.bootstrap).mock.calls.length).toBeGreaterThan(before));
      }
      act(() => FakeEventSource.latest?.emit("projects.changed", {
        version: 1, type: "projects.changed", at: "2026-09-08T10:00:01.000Z",
        payload: { project: created },
      }));
      await waitFor(() => expect(store.current.projectsByAgent.alpha).toContainEqual(created));
      await act(async () => { release(); await pending; await listing; });
      expect(store.current.projectsByAgent.alpha).toContainEqual(created);

      // A subsequent snapshot really can remove a project deleted while offline.
      vi.mocked(api.projects).mockResolvedValueOnce([webProject]);
      await act(async () => { await store.current.loadProjects("alpha"); });
      expect(store.current.projectsByAgent.alpha).toEqual([webProject]);
    });
  }

  it("closes the open page when a remote archive lands", async () => {
    const store = await renderProjectStore();
    vi.mocked(api.projectThreads).mockResolvedValue({ threads: [member] });
    act(() => store.current.openProjectById(webProject.id));
    await waitFor(() => expect(store.current.openProjectId).toBe(webProject.id));

    const archived = {
      ...webProject,
      archivedAt: "2026-09-08T10:00:00.000Z",
      revision: webProject.revision + 1,
    };
    act(() => FakeEventSource.latest?.emit("projects.changed", {
      version: 1,
      type: "projects.changed",
      at: "2026-09-08T10:00:00.000Z",
      payload: { project: archived },
    }));
    await waitFor(() => expect(store.current.openProjectId).toBeNull());
    expect(store.current.projectMembers).toEqual([]);
  });

  it("derives membership from the reconciled projection, not the stale event", async () => {
    const store = await renderProjectStore();
    const held = { ...member, revision: 3, projectId: webProject.id };
    vi.mocked(api.projectThreads).mockResolvedValue({ threads: [held] });
    act(() => store.current.openProjectById(webProject.id));
    await waitFor(() => expect(store.current.projectMembers.map((row) => row.id)).toEqual([member.id]));

    // A stale detach event (rev 2) races a held attach (rev 3): the member stays.
    const stale = { ...member, revision: 2, projectId: null as string | null };
    act(() => FakeEventSource.latest?.emit("thread.changed", {
      version: 1,
      type: "thread.changed",
      threadId: member.id,
      at: "2026-09-08T10:00:00.000Z",
      payload: { thread: stale },
    }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(store.current.projectMembers.map((row) => row.id)).toEqual([member.id]);
    expect(store.current.threads.find((row) => row.id === member.id)?.projectId).toBe(webProject.id);
  });
  });
});
