import { api } from "../api";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, processJob, thread } from "../test/fixtures";
import { WebRuntimeProvider } from "../runtime";
import type { ThreadDetail, ThreadSummary, WebMessage } from "../types";

const MODEL = "pi:openai-codex:gpt-5.5";
const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const messageRenderMock = vi.hoisted(() => ({ throwAssistant: false }));

vi.mock("../console-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../console-store")>();
  return {
    ...actual,
    useConsoleStore: () => storeMock.current,
    useUploadLimits: () => ({
      maxFileBytes: 20,
      maxFilesPerTurn: 10,
      maxTurnBytes: 100,
      accept: ["image/png"],
    }),
  };
});

vi.mock("../notifications", () => ({
  NotificationBell: () => null,
}));
vi.mock("./CronChannelHeader", () => ({
  CronChannelHeader: () => null,
}));
vi.mock("./assistant-ui/Quote", () => ({
  SelectionToolbar: () => null,
}));
vi.mock("./Composer", () => ({
  Composer: () => null,
}));
vi.mock("./Messages", () => ({
  AskReconciliationProvider: ({ children }: { readonly children: ReactNode }) => <>{children}</>,
  AssistantMessage: () => {
    if (messageRenderMock.throwAssistant) throw new Error("deliberate assistant row failure");
    return <div data-testid="thread-message" />;
  },
  SystemMessage: () => <div data-testid="thread-message" />,
  UserMessage: () => <div data-testid="thread-message" />,
}));

import { CONNECTION_NOTICE_DELAY_MS, Chat, ConnectionBanner, ModelChangeNotice, ModelControls } from "./Chat";

const resizeObserverCallbacks = new Set<ResizeObserverCallback>();
class ResizeObserverStub implements ResizeObserver {
  private readonly callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    resizeObserverCallbacks.add(callback);
  }

  observe() {}
  unobserve() {}
  disconnect() {
    resizeObserverCallbacks.delete(this.callback);
  }
}

const notifyResizeObservers = () => {
  for (const callback of resizeObserverCallbacks) callback([], {} as ResizeObserver);
};

const scrollDescriptors = {
  scrollTop: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTop"),
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  scrollTo: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo"),
};
const scrollTopByElement = new WeakMap<HTMLElement, number>();
let messageRowHeight = 100;

const isThreadViewport = (element: HTMLElement) => element.classList.contains("thread-viewport");
const maxScrollTop = (element: HTMLElement) => Math.max(0, element.scrollHeight - element.clientHeight);

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(performance.now()), 0),
  );
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  Element.prototype.scrollIntoView = vi.fn();

  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get() {
      return scrollTopByElement.get(this) ?? 0;
    },
    set(value: number) {
      scrollTopByElement.set(this, Math.min(Number(value), maxScrollTop(this)));
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return isThreadViewport(this) ? 100 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get() {
      return isThreadViewport(this)
        ? this.querySelectorAll("[data-testid='thread-message']").length * messageRowHeight
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", {
    configurable: true,
    value({ top = 0 }: ScrollToOptions) {
      this.scrollTop = Math.min(Number(top), maxScrollTop(this));
      this.dispatchEvent(new Event("scroll"));
    },
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  for (const [key, descriptor] of Object.entries(scrollDescriptors)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, key);
  }
});

beforeEach(() => {
  messageRowHeight = 100;
  messageRenderMock.throwAssistant = false;
  resizeObserverCallbacks.clear();
});


/** The jobs shelf is closed by default; its toggle's name starts with its visible title. */
const openJobShelf = (): void => {
  const toggle = screen.getByRole("button", { name: /^Background jobs/u });
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
};

describe("ConnectionBanner", () => {
  it("suppresses brief reconnects, clears on recovery, and shows offline immediately", () => {
    vi.useFakeTimers();
    const { rerender } = render(<ConnectionBanner connection="live" />);
    rerender(<ConnectionBanner connection="reconnecting" />);

    expect(screen.queryByText(/Live updates are reconnecting/u)).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(CONNECTION_NOTICE_DELAY_MS - 1));
    expect(screen.queryByText(/Live updates are reconnecting/u)).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByText(/Live updates are reconnecting/u)).toBeVisible();

    rerender(<ConnectionBanner connection="live" />);
    expect(screen.queryByText(/Live updates are reconnecting/u)).not.toBeInTheDocument();
    rerender(<ConnectionBanner connection="offline" />);
    expect(screen.getByText(/You’re offline/u)).toBeVisible();
    vi.useRealTimers();
  });
});

const chatMessage = (id: string, threadId: string): WebMessage => ({
  id,
  threadId,
  role: "assistant",
  parts: [{ type: "text", text: id }],
  attachments: [],
  createdAt: "2026-07-17T10:00:00.000Z",
  updatedAt: "2026-07-17T10:00:00.000Z",
  finishedAt: "2026-07-17T10:00:00.000Z",
  status: "complete",
});

const chatDetail = (selectedThread: ThreadSummary, count: number): ThreadDetail => ({
  thread: selectedThread,
  messages: Array.from(
    { length: count },
    (_, index) => chatMessage(`${selectedThread.id}-message-${index}`, selectedThread.id),
  ),
});

const chatStore = (
  selectedThread: ThreadSummary,
  detail: ThreadDetail | null,
  detailLoading = false,
  selectedThreadId = selectedThread.id,
) => {
  const selectedAgent = agent("agent", { supportsAttachments: false });
  return {
    bootstrap: null,
    agents: [selectedAgent],
    threads: [selectedThread],
    visibleThreads: [selectedThread],
    selectedAgent,
    selectedThread,
    detail,
    selectedAgentId: selectedAgent.sourceId,
    selectedThreadId,
    loading: false,
    detailLoading,
    selectionLoading: detailLoading,
    creatingThread: false,
    selectionError: null,
    connection: "live" as const,
    model: "",
    effort: "",
    createThread: vi.fn(),
    retrySelection: vi.fn(),
    selectThread: vi.fn(),
    renameThread: vi.fn(),
    archiveThread: vi.fn().mockResolvedValue(undefined),
    unarchiveThread: vi.fn().mockResolvedValue(undefined),
    deleteThread: vi.fn().mockResolvedValue(undefined),
    projectsByAgent: {},
    loadProjects: vi.fn().mockResolvedValue([]),
    setThreadProject: vi.fn().mockResolvedValue(undefined),
    hasOlderMessages: false,
    loadOlderMessages: vi.fn().mockResolvedValue(undefined),
    sendTurn: vi.fn().mockResolvedValue(undefined),
    sendLiveInput: vi.fn().mockResolvedValue(undefined),
    cancelTurn: vi.fn(),
    loadFullToolCall: vi.fn().mockResolvedValue(false),
  };
};

const chatTree = () => (
  <WebRuntimeProvider>
    <Chat onBack={() => undefined} />
  </WebRuntimeProvider>
);

it("copies the selected conversation from the header and actions without changing title editing", async () => {
  const selected = thread("b767ba48-049c-4107-8a11-22058763d286", "agent", { title: "Planting plan" });
  const store = chatStore(selected, chatDetail(selected, 1));
  store.renameThread.mockResolvedValue(undefined);
  storeMock.current = store;
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Denied"));
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    render(chatTree());
    const copy = screen.getByRole("button", { name: "Copy conversation reference" });
    expect(copy.tabIndex).toBe(0);
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith(`web:${selected.id}`);
    expect(await screen.findByText("Copied")).toHaveAttribute("aria-live", "polite");
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy reference" }));
    expect(writeText).toHaveBeenNthCalledWith(2, `web:${selected.id}`);
    expect(await screen.findByText("Copy failed")).toHaveAttribute("aria-live", "polite");
    expect(store.renameThread).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: selected.title }));
    const input = screen.getByRole("textbox", { name: "Conversation title" });
    fireEvent.change(input, { target: { value: "Updated planting plan" } });
    fireEvent.blur(input);
    expect(store.renameThread).toHaveBeenCalledWith(selected.id, "Updated planting plan");
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("shows an owned loading surface instead of a false new-conversation state", () => {
  const prior = thread("thread-a", "agent");
  storeMock.current = {
    ...chatStore(prior, null),
    selectedThread: null,
    selectedThreadId: null,
    detail: null,
    selectionLoading: true,
  };

  render(chatTree());

  expect(screen.getByRole("button", { name: "Loading conversation…" })).toBeDisabled();
  expect(screen.queryByRole("heading", { name: "Start a new conversation" })).toBeNull();
  expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();
  expect(screen.getAllByRole("status").some((item) => item.textContent?.includes("Loading"))).toBe(true);
});

it("shows conversation creation as pending while retaining the previous transcript", () => {
  const prior = thread("thread-a", "agent", { title: "Prior conversation" });
  storeMock.current = {
    ...chatStore(prior, chatDetail(prior, 1)),
    selectionLoading: true,
    creatingThread: true,
  };

  render(chatTree());

  expect(screen.getByRole("button", { name: "Creating conversation…" })).toBeDisabled();
  expect(screen.getByRole("status", { name: "Creating conversation" })).toBeInTheDocument();
  expect(screen.getAllByRole("status").some(
    (item) => item.textContent?.includes("Creating conversation"),
  )).toBe(true);
  expect(screen.queryByRole("heading", { name: "Start a new conversation" })).toBeNull();
});

it("keeps a failed selection explicit after its transient notice is gone", () => {
  const prior = thread("thread-a", "agent");
  const retrySelection = vi.fn();
  storeMock.current = {
    ...chatStore(prior, null),
    selectedThread: null,
    selectedThreadId: null,
    detail: null,
    selectionError: "bucket unavailable",
    retrySelection,
    actionError: null,
  };

  render(chatTree());

  expect(screen.getByRole("alert")).toHaveTextContent("Conversation could not be loaded");
  expect(screen.getByRole("alert")).toHaveTextContent("bucket unavailable");
  expect(screen.queryByRole("heading", { name: "Start a new conversation" })).toBeNull();
  expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();
  expect(screen.queryByRole("status", { name: "Loading conversation" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry conversation" }));
  expect(retrySelection).toHaveBeenCalledTimes(1);
});

describe("Chat conversation viewport", () => {
  it("places one loaded job stack in the footer above the composer", () => {
    const selected = thread("thread-a", "agent");
    const ordinary = chatMessage("ordinary", selected.id);
    const jobOnly: WebMessage = {
      ...chatMessage("job-only", selected.id),
      parts: [{
        type: "process-job",
        job: processJob({
          origin: {
            ...processJob().origin,
            conversationId: `web:${selected.id}`,
            historyBoundary: `web:${selected.id}`,
          },
        }),
      }],
    };
    storeMock.current = {
      ...chatStore(selected, { thread: selected, messages: [ordinary, jobOnly] }),
      hasOlderMessages: true,
      selectionError: null,
    };

    const view = render(chatTree());

    expect(screen.getAllByTestId("thread-message")).toHaveLength(1);
    const column = view.container.querySelector<HTMLElement>(".message-column")!;
    const stack = view.container.querySelector<HTMLElement>(".process-job-stack")!;
    const footer = view.container.querySelector<HTMLElement>(".thread-footer")!;
    expect(column).not.toContainElement(stack);
    expect(stack.parentElement).toBe(footer);
    expect(stack.querySelector(".message-actions")).toBeNull();
    expect(screen.getByText("Background jobs: 1 done.")).toBeInTheDocument();
    // Older messages exist: the counts say nothing about it; History's note does.
    expect(screen.getByText("Older jobs are in earlier messages.")).not.toBeVisible();
    openJobShelf();
    expect(screen.getByRole("button", { name: "Background job history" }))
      .toHaveAttribute("aria-pressed", "false");
  });

  it("isolates same-id job state while retaining history preference through the keyed viewport", async () => {
    const first = thread("thread-a", "agent");
    const second = thread("thread-b", "agent");
    const terminal = processJob({ jobId: "same-job" });
    const running = processJob({
      ...terminal,
      state: "running",
      origin: {
        ...terminal.origin,
        conversationId: `web:${first.id}`,
        historyBoundary: `web:${first.id}`,
      },
      timestamps: { ...terminal.timestamps, completedAt: null },
      output: { ...terminal.output, stdoutBytes: 0, preview: "", stdoutRef: null, stderrRef: null },
      wake: { ...terminal.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    const old = processJob({ jobId: "thread-a-history" });
    const messageWith = (selected: ThreadSummary, jobs: readonly typeof terminal[]): WebMessage => ({
      ...chatMessage(`${selected.id}-jobs`, selected.id),
      parts: jobs.map((job) => ({ type: "process-job" as const, job })),
    });
    storeMock.current = chatStore(first, {
      thread: first,
      messages: [messageWith(first, [running, old])],
    });

    const view = render(chatTree());
    openJobShelf();
    fireEvent.click(screen.getByRole("button", { name: "Background job history" }));
    expect(screen.getByRole("button", { name: "Background job history" }))
      .toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("group", { name: "Exec background job running" })).toHaveClass("is-running");

    storeMock.current = chatStore(second, {
      thread: second,
      messages: [messageWith(second, [{
        ...terminal,
        origin: {
          ...terminal.origin,
          conversationId: `web:${second.id}`,
          historyBoundary: `web:${second.id}`,
        },
      }])],
    });
    view.rerender(chatTree());
    // Thread B keeps its own (closed) shelf and history preferences.
    await waitFor(() => expect(screen.getByRole("button", { name: /^Background jobs/u }))
      .toHaveAttribute("aria-expanded", "false"));
    openJobShelf();
    expect(screen.getByRole("button", { name: "Background job history" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("group", { name: "Exec background job succeeded" })).toBeNull();

    storeMock.current = chatStore(first, {
      thread: first,
      messages: [messageWith(first, [running, old])],
    });
    view.rerender(chatTree());
    await waitFor(() => expect(screen.getByRole("button", { name: "Background job history" }))
      .toHaveAttribute("aria-pressed", "true"));
    expect(screen.getByRole("group", { name: "Exec background job running" })).toHaveClass("is-running");
    expect(screen.getByRole("group", { name: "Exec background job succeeded" })).toHaveClass("is-complete");
  });

  it("contains one StrictMode message-row failure and reloads only the conversation pane", () => {
    const selected = thread("thread-a", "agent");
    storeMock.current = chatStore(selected, chatDetail(selected, 2));
    messageRenderMock.throwAssistant = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(<StrictMode>{chatTree()}</StrictMode>);

    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Back to dashboard" })).toBeVisible();
    expect(consoleError.mock.calls.filter(
      ([first]) => first === "[mono-agent] conversation render failed",
    )).toHaveLength(1);

    const report = consoleError.mock.calls.find(([label]) => label === "[mono-agent] conversation render failed")?.[1];
    expect(report).toMatchObject({
      context: { selectedThreadId: selected.id, detailThreadId: selected.id, runtimeThreadId: selected.id,
        runtimeRemoteId: selected.id, detail: { messageCount: 2 }, runtime: { messageCount: 2 } },
    });
    expect(report.contextError).toBeUndefined();
    messageRenderMock.throwAssistant = false;
    fireEvent.click(screen.getByRole("button", { name: "Reload conversation" }));
    expect(screen.getAllByTestId("thread-message")).toHaveLength(2);
    consoleError.mockRestore();
  });

  it("clears the StrictMode conversation error when navigation changes its null-safe reset key", () => {
    const first = thread("thread-a", "agent");
    const second = thread("thread-b", "agent");
    storeMock.current = chatStore(first, chatDetail(first, 2));
    messageRenderMock.throwAssistant = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const view = render(<StrictMode>{chatTree()}</StrictMode>);
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeVisible();
    expect(consoleError.mock.calls.filter(
      ([firstCall]) => firstCall === "[mono-agent] conversation render failed",
    )).toHaveLength(1);

    messageRenderMock.throwAssistant = false;
    storeMock.current = chatStore(second, chatDetail(second, 2));
    view.rerender(<StrictMode>{chatTree()}</StrictMode>);

    expect(screen.getAllByTestId("thread-message")).toHaveLength(2);
    expect(screen.queryByRole("heading", { name: "Something went wrong" })).toBeNull();
    expect(consoleError.mock.calls.filter(
      ([firstCall]) => firstCall === "[mono-agent] conversation render failed",
    )).toHaveLength(1);
    consoleError.mockRestore();
  });

  it("keeps all run attribution out of the conversation header", () => {
    const fallbackThread = thread("thread-a", "agent", {
      trigger: { kind: "cron" },
      runState: {
        id: "turn-1",
        status: "running",
        attribution: {
          requested: { model: "provider:primary", effort: "high" },
          attempted: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "max" },
          disposition: "fallback",
          transitions: [{ from: "provider:primary", to: "provider:fallback", reason: "overloaded" }],
          retries: [],
        },
      },
    });
    storeMock.current = chatStore(fallbackThread, chatDetail(fallbackThread, 1));

    const view = render(chatTree());
    const header = view.container.querySelector(".chat-header");
    expect(header).not.toBeNull();
    expect(header).not.toHaveTextContent("provider:primary");
    expect(header).not.toHaveTextContent("provider:fallback");
    expect(header?.querySelector("[data-run-attribution]")).toBeNull();

    const completedThread = thread("thread-b", "agent", {
      runState: {
        id: "turn-2",
        status: "complete",
        attribution: {
          requested: { model: "provider:primary", effort: "high" },
          executed: { model: "provider:primary", effort: "high", effectiveEffort: "high" },
          disposition: "requested",
          transitions: [],
          retries: [],
        },
      },
    });
    storeMock.current = chatStore(completedThread, chatDetail(completedThread, 1));
    view.rerender(chatTree());
    expect(header).not.toHaveTextContent("Last run");
    expect(header).not.toHaveTextContent("provider:primary");
    expect(header?.querySelector("[data-run-attribution]")).toBeNull();
  });

  it("recreates the viewport for an async conversation switch without interrupting a current conversation", async () => {
    const firstThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    const secondThread = thread("thread-b", "agent", { trigger: { kind: "cron" } });
    storeMock.current = chatStore(firstThread, chatDetail(firstThread, 4));

    const { container, rerender } = render(chatTree());
    const firstViewport = container.querySelector<HTMLElement>(".thread-viewport");
    expect(firstViewport).not.toBeNull();
    await waitFor(() => expect(firstViewport!.scrollTop).toBe(maxScrollTop(firstViewport!)));
    expect(screen.getByRole("button", { name: "Scroll to latest message" })).toBeDisabled();

    firstViewport!.scrollTop = 120;
    fireEvent.scroll(firstViewport!);

    storeMock.current = chatStore(firstThread, null, true, secondThread.id);
    rerender(chatTree());

    // The viewport now changes with the adapter commit, not the earlier
    // console selection. Wait for that subscription to publish its snapshot.
    await waitFor(() => expect(container.querySelector(".thread-viewport")).not.toBe(firstViewport));
    const secondViewport = container.querySelector<HTMLElement>(".thread-viewport");
    expect(secondViewport).not.toBeNull();
    expect(secondViewport!.scrollTop).toBe(0);

    storeMock.current = chatStore(secondThread, chatDetail(secondThread, 4));
    rerender(chatTree());
    await waitFor(() => expect(secondViewport!.scrollTop).toBe(maxScrollTop(secondViewport!)));

    messageRowHeight = 180;
    await act(async () => {
      notifyResizeObservers();
      await Promise.resolve();
    });
    await waitFor(() => expect(secondViewport!.scrollTop).toBe(maxScrollTop(secondViewport!)));

    fireEvent.pointerDown(secondViewport!);
    secondViewport!.scrollTop = 0;
    fireEvent.scroll(secondViewport!);
    await waitFor(() => expect(screen.getByRole("button", { name: "Scroll to latest message" })).toBeEnabled());
    const scrollTo = vi.spyOn(HTMLElement.prototype, "scrollTo");

    storeMock.current = chatStore(secondThread, chatDetail(secondThread, 5));
    rerender(chatTree());
    await act(async () => {
      notifyResizeObservers();
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(container.querySelector<HTMLElement>(".thread-viewport")).toBe(secondViewport);
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTo.mockRestore();
  });
});

describe("Chat conversation actions", () => {
  it("exports an archived chat with progress, error retry and an iOS download fallback", async () => {
    const selected = thread("pdf-thread", "agent", { archivedAt: "2025-04-12T10:00:00Z" });
    storeMock.current = chatStore(selected, chatDetail(selected, 0));
    Object.defineProperty(URL, "createObjectURL", { value: vi.fn().mockReturnValue("blob:fictional-pdf"), configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true });
    const revoke = vi.mocked(URL.revokeObjectURL);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => { throw new Error("Automatic download blocked"); });
    let resolve!: (value: { blob: Blob; filename: string }) => void;
    const request = vi.spyOn(api, "exportPdf").mockRejectedValueOnce(new Error("PDF unavailable. Try again."))
      .mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const view = render(chatTree());
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Export as PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("PDF unavailable. Try again.");
    expect(screen.getByRole("alert")).toHaveAttribute("aria-live", "assertive");
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Export as PDF" }));
    expect(await screen.findByText("Exporting PDF…")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    expect(await screen.findByRole("menuitem", { name: "Exporting PDF…" })).toHaveAttribute("aria-disabled", "true");
    await act(async () => resolve({ blob: new Blob(["%PDF-sample"]), filename: "garden.pdf" }));
    const fallback = await screen.findByRole("link", { name: "Download PDF" });
    expect(fallback).toHaveAttribute("download", "garden.pdf");
    expect(fallback).toHaveAttribute("href", "blob:fictional-pdf");
    // Exercise the rendered fresh-gesture link; only suppress jsdom navigation.
    const activate = vi.fn((event: Event) => event.preventDefault());
    fallback.addEventListener("click", activate);
    fireEvent.click(fallback);
    expect(activate).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("pdf-thread", expect.any(AbortSignal)); expect(click).toHaveBeenCalledOnce();
    view.unmount(); expect(revoke).toHaveBeenCalledWith("blob:fictional-pdf");
    delete (URL as { createObjectURL?: unknown }).createObjectURL; delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL; click.mockRestore(); request.mockRestore();
  });

  it("keeps archive in the actions menu and confirms its empty-conversation behavior", async () => {
    const selected = thread("thread-a", "agent");
    const store = chatStore(selected, chatDetail(selected, 0));
    storeMock.current = store;
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    render(chatTree());
    expect(screen.queryByRole("button", { name: "Archive conversation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive conversation" }));

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Empty conversations will be permanently removed"));
    expect(store.archiveThread).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("offers adding a loose conversation to a project", async () => {
    const { project } = await import("../test/fixtures");
    const selected = thread("thread-a", "agent");
    const store = {
      ...chatStore(selected, chatDetail(selected, 0)),
      projectsByAgent: {
        agent: [
          project("p-one", "agent", { name: "First" }),
          project("p-two", "agent", { name: "Second", archivedAt: "2026-09-01T00:00:00.000Z" }),
        ],
      },
    };
    storeMock.current = store;

    render(chatTree());
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to project" }));
    expect(store.loadProjects).toHaveBeenCalledWith("agent");

    fireEvent.click(await screen.findByRole("menuitem", { name: "First" }));
    expect(store.setThreadProject).toHaveBeenCalledWith("thread-a", "p-one");
    // Archived projects stay out of the picker.
    expect(screen.queryByRole("menuitem", { name: "Second" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Remove from project" })).toBeNull();
  });

  it("keeps an archived member's project in the menu", async () => {
    const { project } = await import("../test/fixtures");
    const selected = thread("thread-a", "agent", { projectId: "p-one", archivedAt: "2026-09-01T00:00:00.000Z" });
    storeMock.current = {
      ...chatStore(selected, chatDetail(selected, 0)),
      projectsByAgent: { agent: [project("p-one", "agent", { name: "First" })] },
    };

    render(chatTree());
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    expect(await screen.findByRole("menuitem", { name: "Move to project First" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Remove from project" })).toBeVisible();
  });

  it("makes a new project from this chat", async () => {
    const selected = thread("thread-a", "agent");
    storeMock.current = { ...chatStore(selected, chatDetail(selected, 0)), projectsByAgent: {} };
    const listener = vi.fn();
    window.addEventListener("mono-agent:project-settings", listener);

    render(chatTree());
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New project from this chat" }));
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0]![0] as CustomEvent).detail)
      .toEqual({ mode: "create", sourceId: "agent", threadId: "thread-a" });
    window.removeEventListener("mono-agent:project-settings", listener);
  });

  it("offers moving and removing a project member", async () => {
    const { project } = await import("../test/fixtures");
    const selected = thread("thread-a", "agent", { projectId: "p-one" });
    const store = {
      ...chatStore(selected, chatDetail(selected, 0)),
      projectsByAgent: { agent: [project("p-one", "agent", { name: "First" })] },
    };
    storeMock.current = store;

    render(chatTree());
    fireEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    // The row carries where the chat is now.
    expect(await screen.findByRole("menuitem", { name: "Move to project First" })).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove from project" }));
    expect(store.setThreadProject).toHaveBeenCalledWith("thread-a", null);
  });
});

describe("ModelControls", () => {
  beforeEach(() => {
    storeMock.current = {
      model: "",
      effort: "",
      modelOptions: [MODEL],
      effortOptions: ["high"],
      setModel: vi.fn(),
      setEffort: vi.fn(),
      effectiveModel: MODEL,
      effectiveEffort: "high",
      hasRunOverride: false,
      resetRunOverride: vi.fn(),
      selectedThread: null,
      catalogByProvider: {},
      ensureProviderCatalog: vi.fn(),
      selectedAgent: agent("agent", {
        models: [MODEL],
        defaultModel: MODEL,
        defaultEffort: "high",
        modelOptions: {
          [MODEL]: {
            label: "GPT-5.5 Codex",
            reasoning: true,
            effortLevels: ["low", "high"],
            contextWindow: 2_000,
          },
        },
      }),
      detail: null,
    };
  });

  it("shows a reversible cold-turn status for model changes, but not effort changes", async () => {
    const otherModel = "pi:anthropic:claude-sonnet-4.5";
    const selectedThread = thread("thread", "agent", { runModel: MODEL });
    const attributedAssistant = {
      ...chatMessage("assistant", selectedThread.id),
      attribution: {
        requested: { model: MODEL, effort: "high" },
        executed: { model: MODEL, effort: "high" },
        disposition: "requested" as const,
        transitions: [],
        retries: [],
      },
    };
    const setModel = vi.fn((next: string) => {
      storeMock.current = {
        ...storeMock.current,
        model: next,
        effectiveModel: next,
      };
    });
    const setEffort = vi.fn((next: string) => {
      storeMock.current = { ...storeMock.current, effort: next, effectiveEffort: next };
    });
    storeMock.current = {
      ...storeMock.current,
      model: MODEL,
      modelOptions: [MODEL, otherModel],
      selectedThread,
      detail: { thread: selectedThread, messages: [attributedAssistant] },
      setModel,
      setEffort,
      selectedAgent: agent("agent", {
        models: [MODEL, otherModel],
        defaultModel: MODEL,
        defaultEffort: "high",
        modelOptions: {
          [MODEL]: { label: "GPT-5.5 Codex", reasoning: true, effortLevels: ["low", "high"] },
          [otherModel]: { label: "Claude Sonnet 4.5", reasoning: true, effortLevels: ["low", "high"] },
        },
      }),
    };

    const view = render(<><ModelControls /><ModelChangeNotice /></>);
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const effortGroup = await screen.findByRole("radiogroup", { name: "Reasoning effort" });
    fireEvent.click(within(effortGroup).getByRole("radio", { name: "Low" }));
    view.rerender(<><ModelControls /><ModelChangeNotice /></>);
    expect(setEffort).toHaveBeenCalledWith("low");
    expect(screen.queryByText(/Model changed —/u)).toBeNull();

    fireEvent.click(screen.getByRole("option", { name: /Claude Sonnet 4\.5/u }));
    view.rerender(<><ModelControls /><ModelChangeNotice /></>);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(
      "Model changed — the next reply rebuilds this conversation's context from its text history.",
    );
    expect(notice).toHaveAttribute("aria-live", "polite");
    // The banner no longer lives inside the action-row controls.
    expect(notice.closest(".model-controls")).toBeNull();

    fireEvent.click(screen.getByRole("option", { name: /^GPT-5\.5 Codex/u }));
    view.rerender(<><ModelControls /><ModelChangeNotice /></>);
    expect(screen.queryByText(/Model changed —/u)).toBeNull();
  });

  it("shows the advertised label while submitting the canonical model reference", async () => {
    render(<ModelControls />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    const store = storeMock.current as { setModel: ReturnType<typeof vi.fn> };

    // The compact composer trigger names only the resolved model and effort.
    expect(trigger).toHaveTextContent("GPT-5.5 Codex");
    expect(trigger).toHaveTextContent("High");
    expect(trigger).not.toHaveTextContent("Default");
    expect((storeMock.current as { ensureProviderCatalog: ReturnType<typeof vi.fn> }).ensureProviderCatalog)
      .not.toHaveBeenCalled();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    const option = within(dialog).getByRole("option", { name: /^GPT-5\.5 Codex/u });
    expect(option).toHaveTextContent(MODEL);

    fireEvent.click(option);
    expect(store.setModel).toHaveBeenCalledWith(MODEL);
  });

  it("labels a blank draft with the web default that creation will snapshot", () => {
    const webModel = "provider:web-default";
    storeMock.current = {
      ...storeMock.current,
      effectiveModel: webModel,
      effectiveEffort: "high",
      selectedAgent: agent("agent", {
        models: [MODEL, webModel],
        defaultModel: MODEL,
        defaultEffort: "medium",
        modelOptions: {
          [MODEL]: { label: "Config model", reasoning: true, effortLevels: ["medium", "high"] },
          [webModel]: { label: "Web default", reasoning: true, effortLevels: ["medium", "high"] },
        },
        runSettings: {
          config: { model: MODEL, effort: "medium" },
          override: { model: webModel, effort: "high" },
          effective: {
            model: webModel,
            modelSource: "override",
            effort: "high",
            effortSource: "override",
          },
        },
      }),
    };

    render(<ModelControls />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    expect(trigger).toHaveTextContent("Web default");
    expect(trigger).toHaveTextContent("High");
  });

  it("resolves a catalog-only override after first render without opening the picker", async () => {
    const selectedModel = "anthropic:claude-fable-5";
    storeMock.current = {
      ...storeMock.current,
      model: selectedModel,
      effectiveModel: selectedModel,
      effort: "high",
      hasRunOverride: true,
      selectedAgent: agent("agent", {
        models: [MODEL],
        defaultModel: MODEL,
        defaultEffort: "high",
        providers: [{ id: "anthropic", label: "Anthropic" }],
        modelOptions: {
          [MODEL]: { label: "GPT-5.5 Codex", reasoning: true, effortLevels: ["low", "high"] },
        },
      }),
    };
    const { rerender } = render(<ModelControls />);
    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    expect(trigger).toHaveTextContent(selectedModel);
    expect(trigger).toHaveTextContent("High");
    expect(trigger).not.toHaveTextContent("Default · GPT-5.5 Codex");
    const ensureProviderCatalog = (storeMock.current as {
      ensureProviderCatalog: ReturnType<typeof vi.fn>;
    }).ensureProviderCatalog;
    await waitFor(() => expect(ensureProviderCatalog).toHaveBeenCalledExactlyOnceWith("anthropic"));

    storeMock.current = {
      ...storeMock.current,
      catalogByProvider: {
        anthropic: {
          status: "loaded",
          models: [{
            id: "claude-fable-5",
            name: "Claude Fable 5",
            provider: "anthropic",
            providerLabel: "Anthropic",
            reasoning: true,
            effortLevels: ["low", "high"],
          }],
        },
      },
    };
    rerender(<ModelControls />);
    expect(trigger).toHaveTextContent("Claude Fable 5");
    expect(trigger).toHaveTextContent("High");
    expect(trigger).not.toHaveTextContent("Default · GPT-5.5 Codex");
    rerender(<ModelControls />);
    expect(ensureProviderCatalog).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    const effortGroup = within(dialog).getByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(effortGroup).getByRole("radio", { name: "Default · High" })).toBeVisible();
    expect(within(effortGroup).getByRole("radio", { name: "Low" })).toBeVisible();
    expect(within(effortGroup).queryByRole("radio", { name: "Ultra" })).toBeNull();
    fireEvent.click(within(effortGroup).getByRole("radio", { name: "Low" }));
    expect((storeMock.current as { setEffort: ReturnType<typeof vi.fn> }).setEffort)
      .toHaveBeenCalledWith("low");
  });

  it("requests fresh current-model metadata after an agent generation change", async () => {
    const currentModel = "anthropic:claude-fable-5";
    const ensureProviderCatalog = vi.fn();
    const currentAgent = (generation: string) => agent("agent", {
      generation,
      models: [MODEL],
      defaultModel: MODEL,
      providers: [{ id: "anthropic", label: "Anthropic" }],
      modelOptions: { [MODEL]: { label: "GPT-5.5 Codex" } },
    });
    storeMock.current = {
      ...storeMock.current,
      model: currentModel,
      effectiveModel: currentModel,
      ensureProviderCatalog,
      selectedAgent: currentAgent("generation-one"),
    };
    const view = render(<ModelControls />);
    await waitFor(() => expect(ensureProviderCatalog).toHaveBeenCalledExactlyOnceWith("anthropic"));

    storeMock.current = {
      ...storeMock.current,
      selectedAgent: currentAgent("generation-two"),
    };
    view.rerender(<ModelControls />);

    await waitFor(() => expect(ensureProviderCatalog).toHaveBeenCalledTimes(2));
    expect(ensureProviderCatalog).toHaveBeenLastCalledWith("anthropic");
  });

  it("marks a conversation override and offers to clear it", async () => {
    storeMock.current = { ...storeMock.current, model: MODEL, hasRunOverride: true };
    render(<ModelControls />);
    const store = storeMock.current as { resetRunOverride: ReturnType<typeof vi.fn> };

    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    expect(trigger).toHaveTextContent("GPT-5.5 Codex");
    expect(trigger).not.toHaveTextContent("custom");

    // Reset lives in the picker, not the header: it only exists while there is
    // an override to clear, so it must not take permanent room in the bar.
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    fireEvent.click(within(dialog).getByRole("button", { name: /Reset to agent default/u }));
    expect(store.resetRunOverride).toHaveBeenCalledOnce();
  });

  it("does not offer a reset when the conversation runs on the agent default", () => {
    render(<ModelControls />);

    const trigger = screen.getByRole("button", { name: "Model and reasoning effort" });
    expect(trigger).not.toHaveTextContent("default");
    fireEvent.click(trigger);
    expect(screen.queryByRole("button", { name: /Reset to agent default/u })).toBeNull();
  });

  it("shows only the selected model's exact efforts and hides unspecified cloud grades", async () => {
    const cloud = "claude:claude-fable-5";
    storeMock.current = {
      ...storeMock.current,
      model: MODEL,
      modelOptions: [MODEL, cloud],
      selectedAgent: agent("agent", {
        models: [MODEL, cloud],
        defaultModel: MODEL,
        modelOptions: {
          [MODEL]: { reasoning: true, effortLevels: ["low", "high"] },
          [cloud]: { reasoning: true },
        },
      }),
    };
    const { rerender } = render(<ModelControls />);
    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const first = await screen.findByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(first).getByRole("radio", { name: "High" })).toBeVisible();
    expect(within(first).queryByRole("radio", { name: "Ultra" })).not.toBeInTheDocument();

    storeMock.current = { ...storeMock.current, model: cloud };
    rerender(<ModelControls />);
    expect(screen.queryByRole("radiogroup", { name: "Reasoning effort" })).not.toBeInTheDocument();
  });

  it("shows the configured default effort while keeping the explicit choices distinct", async () => {
    render(<ModelControls />);

    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const effortGroup = await screen.findByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(effortGroup).getByRole("radio", { name: "Default · High" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(effortGroup).getByRole("radio", { name: "High" }));

    const store = storeMock.current as { setEffort: ReturnType<typeof vi.fn> };
    expect(store.setEffort).toHaveBeenCalledWith("high");
  });

  it("names a provider-selected default without guessing its effort", async () => {
    storeMock.current = {
      ...storeMock.current,
      effectiveEffort: "",
      selectedAgent: agent("agent", {
        models: [MODEL],
        defaultModel: MODEL,
        modelOptions: {
          [MODEL]: {
            reasoning: true,
            effortLevels: ["low", "high"],
          },
        },
      }),
    };
    render(<ModelControls />);

    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const effortGroup = await screen.findByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(effortGroup).getByRole("radio", { name: "Default · Provider" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("renders the configured default through a toggle model's on/off vocabulary", async () => {
    storeMock.current = {
      ...storeMock.current,
      effectiveEffort: "none",
      selectedAgent: agent("agent", {
        models: [MODEL],
        defaultModel: MODEL,
        defaultEffort: "none",
        modelOptions: {
          [MODEL]: {
            reasoning: true,
            reasoningMode: "toggle",
            effortLevels: ["high", "none"],
          },
        },
      }),
    };
    render(<ModelControls />);

    fireEvent.click(screen.getByRole("button", { name: "Model and reasoning effort" }));
    const effortGroup = await screen.findByRole("radiogroup", { name: "Reasoning effort" });
    expect(within(effortGroup).getByRole("radio", { name: "Default · Off" })).toBeVisible();
    expect(within(effortGroup).getByRole("radio", { name: "On" })).toBeVisible();
    expect(within(effortGroup).getByRole("radio", { name: "Off" })).toBeVisible();
  });

  it("opens the same portaled mobile-safe picker from the slash settings action", async () => {
    const { container } = render(<ModelControls />);

    fireEvent(window, new Event("mono-agent:run-settings"));
    const dialog = await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    expect(container).not.toContainElement(dialog);
    expect(within(dialog).getByRole("option", { name: /^GPT-5\.5 Codex/u })).toBeVisible();
    await waitFor(() => expect(dialog).toHaveFocus());
  });

  it("preloads the provider catalog when the slash action opens the picker", async () => {
    // Opening by setting state directly bypasses `onOpenChange`, which is
    // where the header's preload lives. With a single provider the chip row is
    // hidden too, so nothing else would ever fetch a page and the operator was
    // stuck on the shortlist until they reopened the picker from the header.
    const store = storeMock.current as { ensureProviderCatalog: ReturnType<typeof vi.fn> };
    render(<ModelControls />);
    expect(store.ensureProviderCatalog).not.toHaveBeenCalled();

    fireEvent(window, new Event("mono-agent:run-settings"));
    await screen.findByRole("dialog", { name: "Model and reasoning effort" });
    expect(store.ensureProviderCatalog).toHaveBeenCalledWith("pi");
  });

  it("renders exact current context separately from cumulative conversation cost", async () => {
    storeMock.current = {
      ...storeMock.current,
      detail: {
        thread: thread("thread", "agent"),
        messages: [
          {
            id: "message-one",
            threadId: "thread",
            role: "assistant",
            parts: [{
              type: "telemetry",
              event: "usage_update",
              data: {
                model: MODEL,
                tokens: { input: 400, output: 100, cacheRead: 300, cacheCreation: 20 },
                cumulativeUsd: 0.01,
              },
            }, {
              type: "telemetry",
              event: "runtime_telemetry",
              data: {
                kind: "context_usage",
                data: {
                  model: MODEL,
                  contextWindow: 2_000,
                  tokens: { input: 600, cacheRead: 300, cacheCreation: 20, output: 80, total: 1_000 },
                },
              },
            }],
            attachments: [],
            createdAt: "2026-07-17T10:00:00.000Z",
            updatedAt: "2026-07-17T10:00:00.000Z",
            status: "complete",
          },
          {
            id: "message-two",
            threadId: "thread",
            role: "assistant",
            parts: [{
              type: "telemetry",
              event: "usage_update",
              data: {
                model: MODEL,
                tokens: { input: 300, output: 200, cacheRead: 200, cacheCreation: 10 },
                cumulativeUsd: 0.02,
              },
            }],
            attachments: [],
            createdAt: "2026-07-17T10:01:00.000Z",
            updatedAt: "2026-07-17T10:01:00.000Z",
            status: "complete",
          },
        ],
      },
    };
    render(<ModelControls />);

    fireEvent.click(screen.getByRole("button", {
      name: "Context usage: 1,000 of 2,000 tokens (50%).",
    }));
    expect(await screen.findByRole("progressbar", { name: "Context window used" })).toHaveAttribute(
      "aria-valuenow",
      "50",
    );
  });

  it("does not borrow selected-model capacity for legacy aggregate telemetry", async () => {
    storeMock.current = {
      ...storeMock.current,
      detail: {
        thread: thread("thread", "agent"),
        messages: [{
          id: "message",
          threadId: "thread",
          role: "assistant",
          parts: [{
            type: "telemetry",
            event: "usage_update",
            data: {
              model: "pi:unknown-provider:failover-model",
              tokens: { input: 900, output: 100 },
            },
          }],
          attachments: [],
          createdAt: "2026-07-17T10:00:00.000Z",
          updatedAt: "2026-07-17T10:00:00.000Z",
          status: "complete",
        }],
      },
    };
    render(<ModelControls />);

    const trigger = screen.getByRole("button", { name: "Context usage: context size not reported." });
    expect(trigger).toHaveTextContent("—");
    fireEvent.click(trigger);
    const popover = await screen.findByRole("dialog", { name: "Context usage" });
    expect(within(popover).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(within(popover).getByText("No reply in this conversation has reported its context size.")).toBeVisible();
  });
});
