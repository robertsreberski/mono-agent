import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { page, server, userEvent } from "@vitest/browser/context";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { WebRuntimeProvider } from "../runtime";
import { agentTurn } from "../test/agent-group-fixtures";
import { agent, processJob, thread } from "../test/fixtures";
import type { ProcessJobProjection, ThreadDetail, ThreadSummary, WebMessage } from "../types";
import "../styles.css";

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const layoutMock = vi.hoisted(() => ({ messageHeight: 96, composerHeight: 90 }));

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
  Composer: () => (
    <div data-testid="thread-composer" style={{ height: layoutMock.composerHeight }} />
  ),
}));
vi.mock("./Messages", () => ({
  AskReconciliationProvider: ({ children }: { readonly children: ReactNode }) => <>{children}</>,
  AssistantMessage: () => (
    <div data-testid="thread-message" style={{ height: layoutMock.messageHeight }} />
  ),
  SystemMessage: () => (
    <div data-testid="thread-message" style={{ height: layoutMock.messageHeight }} />
  ),
  UserMessage: () => (
    <div data-testid="thread-message" style={{ height: layoutMock.messageHeight }} />
  ),
}));

import { Chat } from "./Chat";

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

const chatDetail = (selectedThread: ThreadSummary, ids: readonly string[]): ThreadDetail => ({
  thread: selectedThread,
  messages: ids.map((id) => chatMessage(`${selectedThread.id}-${id}`, selectedThread.id)),
});

const messageIds = (count: number, offset = 0): string[] =>
  Array.from({ length: count }, (_, index) => `message-${index + offset}`);

const chatStore = (
  selectedThread: ThreadSummary,
  detail: ThreadDetail | null,
  detailLoading = false,
) => {
  const selectedAgent = agent("agent", { supportsAttachments: false });
  return {
    bootstrap: null,
    agents: [selectedAgent],
    threads: [selectedThread],
    visibleThreads: [selectedThread],
    selectedAgent,
    projectsByAgent: {},
    loadProjects: vi.fn().mockResolvedValue(undefined),
    openProjectById: vi.fn(),
    selectedThread,
    detail,
    selectedAgentId: selectedAgent.sourceId,
    selectedThreadId: selectedThread.id,
    loading: false,
    detailLoading,
    selectionLoading: detailLoading,
    creatingThread: false,
    selectionError: null,
    connection: "live" as const,
    model: "",
    effort: "",
    createThread: vi.fn(),
    selectThread: vi.fn(),
    renameThread: vi.fn(),
    archiveThread: vi.fn().mockResolvedValue(undefined),
    unarchiveThread: vi.fn().mockResolvedValue(undefined),
    deleteThread: vi.fn().mockResolvedValue(undefined),
    hasOlderMessages: false,
    loadOlderMessages: vi.fn().mockResolvedValue(undefined),
    sendTurn: vi.fn().mockResolvedValue(undefined),
    sendLiveInput: vi.fn().mockResolvedValue(undefined),
    cancelTurn: vi.fn(),
    loadFullToolCall: vi.fn().mockResolvedValue(false),
  };
};

const chatTree = (width = 760) => (
  <div style={{ width, height: 520 }}>
    <WebRuntimeProvider>
      <Chat onBack={() => undefined} />
    </WebRuntimeProvider>
  </div>
);

const getViewport = (container: HTMLElement): HTMLElement => {
  const viewport = container.querySelector<HTMLElement>(".thread-viewport");
  if (!viewport) throw new Error("Expected a thread viewport");
  return viewport;
};

const getMessageColumn = (container: ParentNode): HTMLElement => {
  const column = container.querySelector<HTMLElement>(".message-column");
  if (!column) throw new Error("Expected a message column");
  return column;
};

const getFooter = (container: ParentNode): HTMLElement => {
  const footer = container.querySelector<HTMLElement>(".thread-footer");
  if (!footer) throw new Error("Expected a thread footer");
  return footer;
};

const gapFromBottom = (viewport: HTMLElement): number =>
  viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;

const waitForFrames = async (count = 2): Promise<void> => {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
};

const waitForScrollToSettle = async (viewport: HTMLElement): Promise<void> => {
  let previous = viewport.scrollTop;
  let stableFrames = 0;
  for (let index = 0; index < 30; index += 1) {
    await waitForFrames(1);
    const current = viewport.scrollTop;
    stableFrames = Math.abs(current - previous) <= 0.5 ? stableFrames + 1 : 0;
    if (stableFrames >= 3) return;
    previous = current;
  }
  throw new Error("The viewport did not settle after the operator scroll");
};

const waitForMessages = async (container: HTMLElement, count: number): Promise<void> => {
  await waitFor(() => {
    expect(container.querySelectorAll("[data-testid='thread-message']")).toHaveLength(count);
  });
};

const waitForBottom = async (viewport: HTMLElement): Promise<void> => {
  await waitFor(() => expect(Math.abs(gapFromBottom(viewport))).toBeLessThanOrEqual(1));
};

beforeEach(() => {
  layoutMock.messageHeight = 96;
  layoutMock.composerHeight = 90;
  document.documentElement.style.height = "100%";
  document.body.style.height = "100%";
  document.body.style.margin = "0";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Chat conversation viewport", () => {
  it.each([false, true])("keeps the phone shell docked while unfolding an agent timeline (reading above: %s)", async (readingAbove) => {
    await page.viewport(390, 844);
    document.documentElement.style.removeProperty("height");
    document.body.style.removeProperty("height");
    const selectedThread = thread("thread-a", "agent");
    const jobs = Array.from({ length: 8 }, (_, index) => agentTurn(
      `garden-${index}`, "garden-helper", index,
      { threadId: selectedThread.id, summary: `Review planting bed ${index + 1}`,
        ...(index < 7 ? { durationMinutes: 1 } : {}) },
    ));
    vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
    storeMock.current = chatStore(selectedThread, {
      thread: selectedThread,
      messages: [...chatDetail(selectedThread, messageIds(18)).messages, {
        ...chatMessage("job-only", selectedThread.id),
        parts: jobs.map((job) => ({ type: "process-job" as const, job })),
      }],
    });
    const { container } = render(
      <div id="root">
        <div className="app-shell">
          <div className="chat-region is-open">
            <WebRuntimeProvider><Chat onBack={() => undefined} /></WebRuntimeProvider>
          </div>
        </div>
      </div>,
    );
    await waitForMessages(container, 18);
    const viewport = getViewport(container);
    await waitForBottom(viewport);
    if (readingAbove) {
      viewport.scrollTop = 0;
      fireEvent.scroll(viewport);
      await waitForFrames(4);
    }
    const composer = screen.getByTestId("thread-composer");
    // Deterministic message/input stand-ins; the actual Chat, dock, job rows,
    // runtime viewport and mobile shell styles are all exercised here.
    composer.className = "composer-root";
    composer.textContent = "Message garden assistant…";
    composer.style.padding = "12px";
    for (const message of container.querySelectorAll<HTMLElement>("[data-testid='thread-message']")) {
      message.textContent = "The planting calendar is ready for review.";
    }
    const measure = () => ({
      extents: [...container.querySelectorAll<HTMLElement>(".thread-root, .chat-panel, .app-shell")].map((node) => [node.className, node.clientHeight, node.scrollHeight]),
      scrolls: Object.fromEntries([
        ".process-job-stack-body", ".thread-viewport", ".thread-root", ".chat-panel",
        ".chat-region", ".app-shell", "#root", "body", "html",
      ].map((selector) => [selector, document.querySelector(selector)!.scrollTop])),
      documentScroll: document.scrollingElement!.scrollTop,
      composerBottom: composer.getBoundingClientRect().bottom,
      viewportHeight: window.innerHeight,
      footerBottom: getFooter(container).getBoundingClientRect().bottom,
    });
    const docked = () => {
      const state = measure();
      if (import.meta.env.VITE_CHAT_SHELL_SHOTS) console.log("phone shell", JSON.stringify(state));
      for (const selector of [".thread-root", ".chat-panel", ".chat-region", ".app-shell", "#root", "body", "html"]) {
        expect(state.scrolls[selector], selector).toBe(0);
      }
      expect(state.documentScroll).toBe(0);
      const footerPadding = Number.parseFloat(getComputedStyle(getFooter(container)).paddingBottom);
      expect(Math.abs(state.footerBottom - window.innerHeight)).toBeLessThanOrEqual(1);
      expect(Math.abs(state.composerBottom - (window.innerHeight - footerPadding))).toBeLessThanOrEqual(1);
      if (readingAbove) expect(viewport.scrollTop).toBe(0);
      else expect(Math.abs(gapFromBottom(viewport))).toBeLessThanOrEqual(1);
    };
    docked();
    await userEvent.click(container.querySelector<HTMLButtonElement>(".process-job-stack-toggle")!);
    await waitForFrames(4);
    docked();
    await userEvent.click(container.querySelector<HTMLElement>(".process-job-group > summary")!);
    await waitForFrames(4);
    docked();
    const turn = container.querySelector<HTMLElement>(".process-job-step:not([hidden]) .process-job-card > summary")!;
    await userEvent.click(turn);
    await waitForFrames(4);
    docked();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await userEvent.click(screen.getByRole("button", { name: /Show \d+ earlier turns/u }));
    await waitForFrames(4);
    const focused = document.activeElement!;
    expect(focused.closest(".process-job-timeline")).not.toBeNull();
    const shelfBody = container.querySelector(".process-job-stack-body")!.getBoundingClientRect();
    expect(focused.getBoundingClientRect().top).toBeGreaterThanOrEqual(shelfBody.top - 1);
    expect(focused.getBoundingClientRect().bottom).toBeLessThanOrEqual(shelfBody.bottom + 1);
    const shots = import.meta.env.VITE_CHAT_SHELL_SHOTS as string | undefined;
    if (shots && !readingAbove) {
      const prefix = import.meta.env.VITE_CHAT_SHELL_SHOT_PREFIX as string | undefined;
      await page.elementLocator(container.querySelector(".app-shell")!).screenshot({ path: `${shots}/${prefix ?? "unfolded"}-${server.browser}-mobile.png` });
    }
    docked();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    // Force the overflow precondition independently of an iOS version's sticky
    // layout/focus geometry. `overflow: hidden` still permits native focus to
    // scroll this structural ancestor and lift the entire dock. It must be a
    // clipping boundary, not another scroll owner. This is a defensive mechanism
    // test, not a reproduction of the standalone iPhone's viewport behaviour.
    const overflowTarget = document.createElement("button");
    overflowTarget.textContent = "Synthetic overflow focus target";
    Object.assign(overflowTarget.style, { position: "absolute", top: "calc(100% + 400px)" });
    container.querySelector(".thread-root")!.append(overflowTarget);
    overflowTarget.focus();
    await waitForFrames(4);
    if (shots && !readingAbove) {
      const prefix = import.meta.env.VITE_CHAT_SHELL_SHOT_PREFIX as string | undefined;
      await page.elementLocator(container.querySelector(".app-shell")!).screenshot({ path: `${shots}/${prefix ?? "unfolded"}-${server.browser}-overflow-mobile.png` });
    }
    docked();
    overflowTarget.remove();
  });

  it("follows stack disclosure at bottom and preserves an operator reading above", async () => {
    const selectedThread = thread("thread-a", "agent");
    const base = chatDetail(selectedThread, messageIds(18));
    const terminal = processJob({
      jobId: "terminal-job",
      origin: {
        ...processJob().origin,
        conversationId: `web:${selectedThread.id}`,
        historyBoundary: `web:${selectedThread.id}`,
      },
    });
    const running = processJob({
      jobId: "running-job",
      state: "running",
      origin: terminal.origin,
      timestamps: { ...terminal.timestamps, completedAt: null },
      output: { ...terminal.output, stdoutBytes: 0, preview: "", stdoutRef: null, stderrRef: null },
      wake: { ...terminal.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
    const launch = (id: string, job: ProcessJobProjection): WebMessage => ({
      ...chatMessage(id, selectedThread.id),
      parts: [{
        type: "tool-call",
        toolCallId: `${id}-tool`,
        toolName: job.tool,
        status: "complete",
        structuredResult: {
          schema: "mono-agent.process-job-start-receipt.v1",
          jobId: job.jobId,
          tool: job.tool,
          state: job.timestamps.startedAt === null ? "queued" : "running",
          startedAt: job.timestamps.startedAt,
          maxRuntimeMs: job.limits.maxRuntimeMs,
        },
      }],
    });
    const detail: ThreadDetail = {
      ...base,
      messages: [...base.messages, launch("running-origin", running), launch("terminal-origin", terminal), {
        ...chatMessage("job-only", selectedThread.id),
        parts: [
          { type: "process-job", job: running },
          { type: "process-job", job: terminal },
        ],
      }],
    };
    storeMock.current = chatStore(selectedThread, detail);

    const { container } = render(chatTree());
    await waitForMessages(container, 20);
    const viewport = getViewport(container);
    await waitForBottom(viewport);
    // The shelf starts closed: every card is mounted, none is shown.
    const shelf = container.querySelector<HTMLButtonElement>(".process-job-stack-toggle")!;
    expect(shelf.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".process-job-stack-body")).toHaveAttribute("hidden");
    expect(container.querySelector(".process-job-stack-item:not([hidden]) .is-running")).not.toBeNull();
    expect(container.querySelector(".process-job-stack-item[hidden] .is-complete")).not.toBeNull();

    shelf.focus();
    await userEvent.keyboard("{Enter}");
    expect(shelf.getAttribute("aria-expanded")).toBe("true");
    await waitForFrames(3);
    expect(Math.abs(gapFromBottom(viewport))).toBeLessThanOrEqual(1);

    const toggle = container.querySelector<HTMLButtonElement>(".process-job-stack-history-toggle")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    toggle.focus();
    await userEvent.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".process-job-stack-item[hidden]")).toBeNull();
    await waitForFrames(3);
    expect(Math.abs(gapFromBottom(viewport))).toBeLessThanOrEqual(1);

    // Focus the transcript itself: the open shelf now covers the middle of
    // this short viewport, and a click there would land on a job row.
    viewport.tabIndex = 0;
    viewport.focus();
    await userEvent.keyboard("{PageUp}");
    await waitFor(() => expect(gapFromBottom(viewport)).toBeGreaterThan(1));
    await waitForScrollToSettle(viewport);
    const readingTop = viewport.scrollTop;

    // Neither disclosure moves a reader who scrolled up.
    fireEvent.click(toggle);
    await waitForFrames(3);
    expect(viewport.scrollTop).toBe(readingTop);
    fireEvent.click(toggle);
    await waitForFrames(3);
    expect(viewport.scrollTop).toBe(readingTop);
    fireEvent.click(shelf);
    await waitForFrames(3);
    expect(viewport.scrollTop).toBe(readingTop);
    fireEvent.click(shelf);
    await waitForFrames(3);
    expect(viewport.scrollTop).toBe(readingTop);
  });

  it("keeps the expanded stack inside a 360px conversation column", async () => {
    const selectedThread = thread("thread-a", "agent");
    const job = processJob({
      summary: "a deliberately long command summary that must not widen the mobile conversation",
      origin: {
        ...processJob().origin,
        conversationId: `web:${selectedThread.id}`,
        historyBoundary: `web:${selectedThread.id}`,
      },
    });
    const detail: ThreadDetail = {
      thread: selectedThread,
      messages: [{
        ...chatMessage("job-only", selectedThread.id),
        parts: [
          { type: "process-job", job },
          {
            type: "process-job",
            job: {
              ...job,
              jobId: "running-job",
              state: "running",
              timestamps: { ...job.timestamps, completedAt: null },
              output: { ...job.output, stdoutBytes: 0, preview: "", stdoutRef: null, stderrRef: null },
              wake: { ...job.wake, state: "pending", attempts: 0, lastAttemptAt: null },
              exitCode: null,
              durationMs: null,
            },
          },
        ],
      }],
    };
    vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
    storeMock.current = chatStore(selectedThread, detail);

    const { container } = render(chatTree(360));
    await waitFor(() => expect(container.querySelector(".process-job-stack")).not.toBeNull());
    const shelf = container.querySelector<HTMLButtonElement>(".process-job-stack-toggle")!;
    shelf.focus();
    await userEvent.keyboard("{Space}");
    expect(shelf.getAttribute("aria-expanded")).toBe("true");
    const toggle = container.querySelector<HTMLButtonElement>(".process-job-stack-history-toggle")!;
    toggle.focus();
    await userEvent.keyboard("{Space}");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    const column = getMessageColumn(container);
    const stack = container.querySelector<HTMLElement>(".process-job-stack")!;
    const footer = getFooter(container);
    const composer = screen.getByTestId("thread-composer");
    await waitForFrames(2);

    expect(stack.parentElement).toBe(footer);
    expect(stack.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stack.getBoundingClientRect().left).toBeGreaterThanOrEqual(column.getBoundingClientRect().left);
    expect(stack.getBoundingClientRect().right).toBeLessThanOrEqual(column.getBoundingClientRect().right);
    expect(getViewport(container).scrollWidth).toBeLessThanOrEqual(getViewport(container).clientWidth);
  });

  it("hides a newly terminal card by the first browser frame", async () => {
    const selectedThread = thread("thread-a", "agent");
    const complete = processJob({
      jobId: "live-job",
      origin: {
        ...processJob().origin,
        conversationId: `web:${selectedThread.id}`,
        historyBoundary: `web:${selectedThread.id}`,
      },
    });
    const running: ProcessJobProjection = {
      ...complete,
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      output: { ...complete.output, stdoutBytes: 0, preview: "", stdoutRef: null, stderrRef: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    };
    let finish!: (job: ProcessJobProjection) => void;
    vi.spyOn(api, "threadJob").mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    storeMock.current = chatStore(selectedThread, {
      thread: selectedThread,
      messages: [{
        ...chatMessage("job-only", selectedThread.id),
        parts: [{ type: "process-job", job: running }],
      }],
    });

    const { container } = render(chatTree());
    await waitFor(() => expect(api.threadJob).toHaveBeenCalledOnce());
    const item = container.querySelector<HTMLElement>(".process-job-stack-item")!;
    const row = item.querySelector<HTMLElement>(".process-job-card")!;
    expect(item).not.toHaveAttribute("hidden");

    await act(async () => { finish(complete); });
    await new Promise<void>((resolve, reject) => {
      requestAnimationFrame(() => {
        try {
          expect(item).toHaveAttribute("hidden");
          expect(item.querySelector(".process-job-card")).toBe(row);
          expect(row).toHaveClass("is-complete");
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  });

  it("pins a short ordinary conversation's composer footer to the viewport bottom", async () => {
    const selectedThread = thread("thread-a", "agent");
    storeMock.current = chatStore(selectedThread, chatDetail(selectedThread, messageIds(1)));

    const { container } = render(chatTree());
    await waitForMessages(container, 1);
    const viewport = getViewport(container);
    const footer = getFooter(container);

    await waitFor(() => {
      expect(Math.abs(viewport.getBoundingClientRect().bottom - footer.getBoundingClientRect().bottom))
        .toBeLessThanOrEqual(1);
    });
  });

  it("follows a staged detail commit after the replacement viewport initialized empty", async () => {
    const firstThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    const secondThread = thread("thread-b", "agent", { trigger: { kind: "cron" } });
    storeMock.current = chatStore(firstThread, chatDetail(firstThread, messageIds(18)));

    const { container, rerender } = render(chatTree());
    await waitForMessages(container, 18);
    const firstViewport = getViewport(container);
    await waitForBottom(firstViewport);

    storeMock.current = chatStore(secondThread, null, true);
    rerender(chatTree());
    // The viewport follows the runtime adapter's own transcript, which the
    // external store installs in a passive effect, so the replacement lands on
    // the commit after the selection changes rather than synchronously with it.
    await waitFor(() => expect(getViewport(container)).not.toBe(firstViewport));
    const secondViewport = getViewport(container);
    await waitForMessages(container, 0);
    await waitForFrames();

    layoutMock.messageHeight = 0;
    storeMock.current = chatStore(secondThread, chatDetail(secondThread, messageIds(24)));
    rerender(chatTree());
    await waitForMessages(container, 24);
    expect(container.querySelector<HTMLElement>("[data-testid='thread-message']")?.offsetHeight).toBe(0);
    await waitForFrames();

    layoutMock.messageHeight = 96;
    for (const message of container.querySelectorAll<HTMLElement>("[data-testid='thread-message']")) {
      message.style.height = `${layoutMock.messageHeight}px`;
    }
    await waitForFrames(3);

    expect(Math.abs(gapFromBottom(secondViewport))).toBeLessThanOrEqual(1);
  });

  it("bottoms a cached transcript in the same render that changes the selection", async () => {
    const firstThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    const secondThread = thread("thread-b", "agent", { trigger: { kind: "cron" } });
    storeMock.current = chatStore(firstThread, chatDetail(firstThread, messageIds(18)));

    const { container, rerender } = render(chatTree());
    await waitForMessages(container, 18);
    const firstViewport = getViewport(container);
    await waitForBottom(firstViewport);

    storeMock.current = chatStore(secondThread, chatDetail(secondThread, messageIds(24)));
    rerender(chatTree());
    await waitForMessages(container, 24);
    const secondViewport = getViewport(container);

    expect(secondViewport).not.toBe(firstViewport);
    await waitForBottom(secondViewport);
  });

  it("follows intrinsic growth of an already-mounted descendant while at bottom", async () => {
    const selectedThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    storeMock.current = chatStore(selectedThread, chatDetail(selectedThread, messageIds(18)));

    const { container } = render(chatTree());
    await waitForMessages(container, 18);
    const viewport = getViewport(container);
    await waitForBottom(viewport);

    const lastMessage = container.querySelectorAll<HTMLElement>("[data-testid='thread-message']").item(17);
    lastMessage.style.height = "696px";
    await waitForFrames(3);

    expect(Math.abs(gapFromBottom(viewport))).toBeLessThanOrEqual(1);
  });

  it("preserves an upward position, then resumes following after returning to bottom", async () => {
    const selectedThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    storeMock.current = chatStore(selectedThread, chatDetail(selectedThread, messageIds(18)));

    const { container } = render(chatTree());
    await waitForMessages(container, 18);
    const viewport = getViewport(container);
    await waitForBottom(viewport);

    viewport.tabIndex = 0;
    await userEvent.click(viewport);
    await userEvent.keyboard("{PageUp}");
    await waitFor(() => expect(gapFromBottom(viewport)).toBeGreaterThan(1));
    await waitForScrollToSettle(viewport);
    const scrolledUpTop = viewport.scrollTop;

    const messages = container.querySelectorAll<HTMLElement>("[data-testid='thread-message']");
    messages.item(17).style.height = "696px";
    await waitForFrames(3);

    expect(viewport.scrollTop).toBe(scrolledUpTop);
    expect(gapFromBottom(viewport)).toBeGreaterThan(1);

    viewport.scrollTop = viewport.scrollHeight;
    fireEvent.scroll(viewport);
    await waitForFrames();
    messages.item(16).style.height = "496px";
    await waitForFrames(3);

    expect(Math.abs(gapFromBottom(viewport))).toBeLessThanOrEqual(1);
  });

  it("cancels staged work when a newer conversation wins a rapid switch", async () => {
    const firstThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    const secondThread = thread("thread-b", "agent", { trigger: { kind: "cron" } });
    const thirdThread = thread("thread-c", "agent", { trigger: { kind: "cron" } });
    storeMock.current = chatStore(firstThread, chatDetail(firstThread, messageIds(18)));

    const { container, rerender } = render(chatTree());
    await waitForMessages(container, 18);
    await waitForBottom(getViewport(container));

    storeMock.current = chatStore(secondThread, null, true);
    rerender(chatTree());
    const secondViewport = getViewport(container);
    const secondColumn = getMessageColumn(container);

    storeMock.current = chatStore(thirdThread, chatDetail(thirdThread, messageIds(24)));
    rerender(chatTree());
    const thirdViewport = getViewport(container);
    secondColumn.style.height = "1200px";
    await waitForMessages(container, 24);
    await waitForFrames(3);

    expect(thirdViewport).not.toBe(secondViewport);
    expect(secondViewport.isConnected).toBe(false);
    expect(Math.abs(gapFromBottom(thirdViewport))).toBeLessThanOrEqual(1);
  });

  it("does not force an older-message prepend to bottom while the operator is up", async () => {
    const selectedThread = thread("thread-a", "agent", { trigger: { kind: "cron" } });
    const recentIds = messageIds(18, 12);
    storeMock.current = chatStore(selectedThread, chatDetail(selectedThread, recentIds));

    const { container, rerender } = render(chatTree());
    await waitForMessages(container, 18);
    const viewport = getViewport(container);
    await waitForBottom(viewport);

    viewport.tabIndex = 0;
    await userEvent.click(viewport);
    await userEvent.keyboard("{PageUp}");
    await waitFor(() => expect(gapFromBottom(viewport)).toBeGreaterThan(1));
    await waitForScrollToSettle(viewport);

    storeMock.current = chatStore(
      selectedThread,
      chatDetail(selectedThread, [...messageIds(12), ...recentIds]),
    );
    rerender(chatTree());
    await waitForMessages(container, 30);
    await waitForFrames(3);

    expect(gapFromBottom(viewport)).toBeGreaterThan(1);
  });
});

describe("wake-up schedule from the conversation actions menu", () => {
  const wakeThread = (id: string) => thread(id, "agent", {
    title: `Wake ${id}`,
    wakeSchedule: { state: "active", kind: "weekly", revision: 2, nextFireAt: "2031-05-12T12:30:00.000Z" },
  });
  const wakeStore = (selectedThread: ThreadSummary) => ({
    ...chatStore(selectedThread, chatDetail(selectedThread, messageIds(2))),
    loadProjects: vi.fn().mockResolvedValue(undefined),
    setThreadProject: vi.fn().mockResolvedValue(undefined),
  });
  const openEditor = async () => {
    await userEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Edit wake-up schedule/u }));
    const dialog = await screen.findByRole("dialog", { name: "Scheduled wake-up" });
    await waitFor(() => expect(dialog).toHaveFocus());
    return dialog;
  };

  it("opens over the whole console and returns focus to the actions trigger", async () => {
    const first = wakeThread("wake-a");
    vi.spyOn(api, "wakeSchedule").mockResolvedValue({ schedule: null });
    storeMock.current = wakeStore(first);
    render(chatTree());
    const menu = await screen.findByRole("button", { name: "Conversation actions" });
    const dialog = await openEditor();
    expect(dialog.closest(".chat-header")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("Message")).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(menu).toHaveFocus());
  });

  it("closes instead of retargeting when another conversation is selected", async () => {
    const first = wakeThread("wake-a");
    const second = wakeThread("wake-b");
    const read = vi.spyOn(api, "wakeSchedule").mockResolvedValue({ schedule: null });
    storeMock.current = wakeStore(first);
    const { rerender } = render(chatTree());
    await openEditor();
    await waitFor(() => expect(read).toHaveBeenCalledWith(first.id));
    storeMock.current = wakeStore(second);
    rerender(chatTree());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(read).not.toHaveBeenCalledWith(second.id);
  });
});


describe("Conversation PDF export", () => {
  it.each([false, true])("downloads from the menu with persistent feedback (phone: %s)", async (phone) => {
    await page.viewport(phone ? 390 : 1200, phone ? 844 : 800);
    const selected = thread("pdf-fixture", "agent", { title: "A fictional garden plan" });
    storeMock.current = chatStore(selected, chatDetail(selected, ["A planting calendar for Morgan."]));
    let resolve!: (value: { blob: Blob; filename: string }) => void;
    const exportPdf = vi.spyOn(api, "exportPdf").mockImplementationOnce(() => new Promise((done) => { resolve = done; }))
      .mockRejectedValueOnce(new Error("PDF export unavailable. Try again."));
    const view = render(<div id="root"><div className="app-shell"><div className="chat-region is-open">
      <WebRuntimeProvider><Chat onBack={() => undefined} /></WebRuntimeProvider>
    </div></div></div>);
    const shell = view.container.querySelector(".app-shell")!;
    const shot = async (state: string) => {
      const directory = import.meta.env.VITE_PDF_EXPORT_SHOTS as string | undefined;
      if (directory) await page.elementLocator(shell).screenshot({ path: `${directory}/${server.browser}-${phone ? "mobile" : "desktop"}-${state}.png` });
    };
    await userEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await screen.findByRole("menuitem", { name: "Export as PDF" }); await shot("menu");
    await userEvent.click(screen.getByRole("menuitem", { name: "Export as PDF" }));
    await screen.findByText("Exporting PDF…");
    expect(screen.getByRole("status", { busy: true })).toHaveAttribute("aria-live", "polite"); await shot("pending");
    await act(async () => resolve({ blob: new Blob(["%PDF-fixture"], { type: "application/pdf" }), filename: "garden.pdf" }));
    const fallback = await screen.findByRole("link", { name: "Download PDF" });
    expect(fallback).toHaveAttribute("download", "garden.pdf");
    expect(fallback.getAttribute("href")).toMatch(/^blob:/u);
    await userEvent.click(fallback);
    expect(exportPdf).toHaveBeenCalledWith(selected.id, expect.any(AbortSignal)); await shot("ready");
    await userEvent.click(screen.getByRole("button", { name: "Conversation actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Export as PDF" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("PDF export unavailable. Try again.");
    expect(screen.getByRole("alert")).toHaveAttribute("aria-live", "assertive"); await shot("error");
    view.unmount();
  });
});
