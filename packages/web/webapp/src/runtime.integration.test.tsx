import { changeComposer, composerEditor, composerValue } from "./test/composer-input";
import type { AssistantRuntime } from "@assistant-ui/react";
import { useAssistantRuntime } from "@assistant-ui/react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StartTurnInput, WebMessage } from "./types";
import { agent, attachment, processJob, thread, uploadLimits } from "./test/fixtures";

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));

vi.mock("./console-store", () => ({
  useConsoleStore: () => storeMock.current,
  useUploadLimits: () => uploadLimits,
}));
vi.mock("./api", async (original) => ({
  ...await original<typeof import("./api")>(),
  api: {
    createUpload: vi.fn(),
    deleteUpload: vi.fn(),
  },
  uploadContent: vi.fn(),
}));

import { api, uploadContent } from "./api";
import {
  composerDraftKey,
  hasUnsentComposerDraft,
  readComposerDraft,
  resetComposerDraft,
} from "./composer-draft";
import { Composer } from "./components/Composer";
import { useProcessJobPresentation } from "./process-job-presentation";
import { WebRuntimeProvider } from "./runtime";

const onlineAgent = agent("agent");
const idleThread = thread("thread", "agent");

type SendTurn = (
  input: StartTurnInput,
  onThreadResolved?: (threadId: string) => void,
) => Promise<void>;

const createStore = (
  sendTurn: SendTurn,
  overrides: Readonly<Record<string, unknown>> = {},
) => ({
  bootstrap: null,
  agents: [onlineAgent],
  threads: [idleThread],
  visibleThreads: [idleThread],
  selectedAgent: onlineAgent,
  selectedThread: idleThread,
  detail: null,
  selectedAgentId: onlineAgent.sourceId,
  selectedThreadId: idleThread.id,
  loading: false,
  detailLoading: false,
  selectionLoading: false,
  selectionError: null,
  error: null,
  actionError: null,
  connection: "live",
  showArchived: false,
  model: "",
  effort: "",
  modelOptions: [],
  effortOptions: [],
  skillRegistry: { status: "ready", items: [], total: 0 },
  selectAgent: vi.fn(),
  selectThread: vi.fn(),
  createThread: vi.fn(),
  renameThread: vi.fn(),
  archiveThread: vi.fn(),
  unarchiveThread: vi.fn(),
  sendTurn,
  sendSubmission: sendTurn,
  sendLiveInput: vi.fn().mockResolvedValue(undefined),
  cancelTurn: vi.fn(),
  setShowArchived: vi.fn(),
  setModel: vi.fn(),
  setEffort: vi.fn(),
  retry: vi.fn(),
  retrySelection: vi.fn(),
  clearActionError: vi.fn(),
  ...overrides,
});

function RuntimeCapture({ onReady }: { readonly onReady: (runtime: AssistantRuntime) => void }) {
  const runtime = useAssistantRuntime();
  useEffect(() => onReady(runtime), [onReady, runtime]);
  return null;
}

const runtimeTree = (onReady: (runtime: AssistantRuntime) => void) => (
  <WebRuntimeProvider>
    <RuntimeCapture onReady={onReady} />
  </WebRuntimeProvider>
);

const renderRuntime = async () => {
  let runtime: AssistantRuntime | undefined;
  const onReady = (value: AssistantRuntime) => { runtime = value; };
  const view = render(runtimeTree(onReady));
  await waitFor(() => expect(runtime).toBeDefined());
  return {
    get runtime() {
      if (!runtime) throw new Error("Runtime is not ready.");
      return runtime;
    },
    rerender: () => view.rerender(runtimeTree(onReady)),
  };
};

const renderComposerRuntime = async () => {
  let runtime: AssistantRuntime | undefined;
  const onReady = (value: AssistantRuntime) => { runtime = value; };
  const tree = () => (
    <WebRuntimeProvider>
      <RuntimeCapture onReady={onReady} />
      <Composer key={composerDraftKey(
        storeMock.current?.selectedAgentId as string | null,
        storeMock.current?.selectedThreadId as string | null,
      ) ?? "no-agent"} />
    </WebRuntimeProvider>
  );
  const view = render(tree());
  await waitFor(() => expect(runtime).toBeDefined());
  return {
    get runtime() {
      if (!runtime) throw new Error("Runtime is not ready.");
      return runtime;
    },
    rerender: () => view.rerender(tree()),
  };
};

describe("WebRuntimeProvider assistant-ui submission integration", () => {
  beforeEach(() => {
    storeMock.current = null;
    resetComposerDraft();
    vi.clearAllMocks();
    vi.mocked(api.createUpload).mockImplementation(async (file) =>
      attachment("upload-1", {
        name: file.name,
        contentType: file.type,
        sizeBytes: file.size,
      }),
    );
    vi.mocked(api.deleteUpload).mockResolvedValue(undefined);
    vi.mocked(uploadContent).mockImplementation(async (upload) => ({
      ...upload,
      uploaded: true,
    }));
  });

  it("keeps an implicit submission blocked while the current selection has failed", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, { selectionError: "detail unavailable" });
    const { runtime } = await renderRuntime();
    const composer = runtime.thread.composer;

    expect(composer.getState().canSend).toBe(false);
    act(() => {
      composer.setText("must stay local");
      composer.send();
    });
    await act(async () => { await Promise.resolve(); });

    expect(sendTurn).not.toHaveBeenCalled();
    expect(composer.getState().text).toBe("must stay local");
  });

  it("hides legacy silent cron rows while keeping activity and rich cron content", async () => {
    const wake = (id: string): WebMessage => ({
      id, threadId: idleThread.id, turnId: `turn-${id}`, role: "assistant", status: "complete",
      createdAt: "2026-07-17T10:00:00.000Z", updatedAt: "2026-07-17T10:00:00.000Z", attachments: [],
      parts: [{ type: "reasoning", text: "Checking" }],
    });
    const silent: WebMessage = { ...wake("silent"), parts: [
      { type: "text", text: "Completed silently (no message was reported)." },
      { type: "telemetry", event: "cron_run", data: { runId: "run", status: "succeeded", silent: true } },
    ] };
    const rich: WebMessage = { ...silent, id: "rich", parts: [...silent.parts, { type: "text", text: "Delivered content" }] };
    storeMock.current = createStore(vi.fn(), {
      detail: { thread: idleThread, messages: [wake("first"), wake("second"), silent, rich] },
    });
    const view = await renderRuntime();
    expect(view.runtime.thread.getState().messages.map((message) => message.id)).toEqual(["first", "second", "rich"]);
    expect(view.runtime.thread.getState().messages[2]?.content).toContainEqual({ type: "text", text: "Delivered content" });
  });

  it("omits an empty settled wake row while retaining activity and running turns", async () => {
    const empty: WebMessage = {
      id: "empty", threadId: idleThread.id, turnId: "turn-empty", role: "assistant", status: "complete",
      createdAt: "2026-07-17T10:00:00.000Z", updatedAt: "2026-07-17T10:00:00.000Z", attachments: [], parts: [],
    };
    storeMock.current = createStore(vi.fn(), { detail: { thread: idleThread, messages: [
      empty, { ...empty, id: "activity", parts: [{ type: "reasoning", text: "Checked the job" }] },
      { ...empty, id: "running", status: "running" },
    ] } });
    const view = await renderRuntime();
    expect(view.runtime.thread.getState().messages.map((message) => message.id)).toEqual(["activity", "running"]);
  });

  it("gives assistant-ui and the conversation stack one separated provider snapshot", async () => {
    const ordinary: WebMessage = {
      id: "ordinary", threadId: idleThread.id, role: "assistant", status: "complete",
      createdAt: "2026-07-17T10:00:00.000Z", updatedAt: "2026-07-17T10:00:00.000Z", attachments: [],
      parts: [{ type: "text", text: "Visible reply" }],
    };
    const jobOnly: WebMessage = {
      ...ordinary,
      id: "job-only",
      parts: [{ type: "process-job", job: processJob() }],
    };
    storeMock.current = createStore(vi.fn(), {
      detail: { thread: idleThread, messages: [ordinary, jobOnly] },
      hasOlderMessages: true,
    });
    let runtime: AssistantRuntime | undefined;
    let presentation: ReturnType<typeof useProcessJobPresentation> | undefined;
    function PresentationCapture() {
      presentation = useProcessJobPresentation();
      return null;
    }
    render(
      <WebRuntimeProvider>
        <RuntimeCapture onReady={(value) => { runtime = value; }} />
        <PresentationCapture />
      </WebRuntimeProvider>,
    );

    await waitFor(() => expect(runtime).toBeDefined());
    expect(runtime?.thread.getState().messages.map(({ id }) => id)).toEqual(["ordinary"]);
    expect(presentation?.jobs.map(({ part }) => part.job.jobId)).toEqual([processJob().jobId]);
    expect(presentation?.historyIsBounded).toBe(true);
  });

  it("updates lifecycle events on the exact launch response while retaining one stack entry", async () => {
    const runningJob = processJob({
      state: "running",
      timestamps: { ...processJob().timestamps, completedAt: null },
      durationMs: null,
      exitCode: null,
      wake: { ...processJob().wake, state: "pending", attempts: 0, lastAttemptAt: null },
    });
    const receipt = {
      schema: "mono-agent.process-job-start-receipt.v1",
      jobId: runningJob.jobId,
      tool: runningJob.tool,
      state: "running",
      startedAt: runningJob.timestamps.startedAt,
    } as const;
    const origin: WebMessage = {
      id: "origin", threadId: idleThread.id, role: "assistant", status: "complete",
      createdAt: "2026-07-17T10:00:00.000Z", updatedAt: "2026-07-17T10:00:00.000Z", attachments: [],
      parts: [{ type: "tool-call", toolCallId: "launch", toolName: "Exec", status: "complete", structuredResult: receipt }],
    };
    const carrier = (job: ReturnType<typeof processJob>): WebMessage => ({
      ...origin,
      id: "job-card",
      parts: [{ type: "process-job", job }],
    });
    storeMock.current = createStore(vi.fn(), {
      detail: { thread: idleThread, messages: [origin, carrier(runningJob)] },
    });
    let presentation: ReturnType<typeof useProcessJobPresentation> | undefined;
    function PresentationCapture() {
      presentation = useProcessJobPresentation();
      return null;
    }
    let runtime: AssistantRuntime | undefined;
    const tree = () => (
      <WebRuntimeProvider>
        <RuntimeCapture onReady={(value) => { runtime = value; }} />
        <PresentationCapture />
      </WebRuntimeProvider>
    );
    const view = render(tree());
    await waitFor(() => expect(runtime?.thread.getState().messages[0]?.content?.map((part) => part.type))
      .toEqual(["data"]));
    expect(presentation?.jobs).toHaveLength(1);

    storeMock.current = createStore(vi.fn(), {
      detail: { thread: idleThread, messages: [origin, carrier(processJob())] },
    });
    view.rerender(tree());
    await waitFor(() => expect(runtime?.thread.getState().messages[0]?.content?.map((part) => part.type))
      .toEqual(["data", "data"]));
    expect(runtime?.thread.getState().messages[0]?.id).toBe("origin");
    expect(presentation?.jobs).toHaveLength(1);
  });

  it("restores a rejected turn as a retryable composer draft without an unhandled rejection", async () => {
    let rejectTurn!: (reason: Error) => void;
    const sendTurn = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () => new Promise<void>((_resolve, reject) => { rejectTurn = reject; }),
      )
      .mockResolvedValueOnce(undefined);
    storeMock.current = createStore(sendTurn);
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });
    const composer = runtime.thread.composer;
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);

    act(() => {
      composer.setText("keep this draft");
      composer.setQuote({ text: "quoted context", messageId: "source-message" });
      composer.send();
    });
    await waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(1));
    expect(composer.getState().text).toBe("");
    expect(composerValue(input)).toBe("");
    changeComposer(input, "newer work");

    await act(async () => {
      rejectTurn(new Error("start failed"));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(composer.getState().text).toBe("keep this draft\n\nnewer work"),
    );
    await waitFor(() => expect(composerValue(input)).toBe("keep this draft\n\nnewer work"));
    expect(composer.getState().quote).toEqual({
      text: "quoted context",
      messageId: "source-message",
    });
    await waitFor(() => expect(composer.getState().canSend).toBe(true));
    act(() => composer.send());
    await waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(unhandled).not.toHaveBeenCalled();
    window.removeEventListener("unhandledrejection", unhandled);
  });

  it("submits one quote with the authored text and clears it on a thread switch", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn);
    const view = await renderRuntime();
    const composer = view.runtime.thread.composer;

    act(() => {
      composer.setQuote({ text: "selected response", messageId: "source-message" });
      composer.setText("Follow up");
      composer.send();
    });
    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Follow up",
        quote: { text: "selected response", messageId: "source-message" },
      }),
      expect.any(Function),
    ));

    const otherThread = thread("other", "agent");
    act(() => composer.setQuote({ text: "do not carry", messageId: "source-message" }));
    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
      selectedThread: otherThread,
      selectedThreadId: otherThread.id,
    });
    view.rerender();
    await waitFor(() => expect(view.runtime.thread.composer.getState().quote).toBeUndefined());
  });

  it("admits only one rapid turn start and preserves the second submission as a draft", async () => {
    let resolveTurn!: () => void;
    const sendTurn = vi.fn(
      () => new Promise<void>((resolve) => { resolveTurn = resolve; }),
    );
    storeMock.current = createStore(sendTurn);
    const { runtime } = await renderRuntime();
    const composer = runtime.thread.composer;

    act(() => {
      composer.setText("first");
      composer.send();
      composer.setText("second");
      composer.send();
    });

    await waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(1));
    expect(composer.getState().text).toBe("");

    await act(async () => {
      resolveTurn();
      await Promise.resolve();
    });
    expect(sendTurn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(composer.getState().text).toBe("second"));
  });

  it("routes text submitted during a running turn through the unified server-authoritative action", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const sendLiveInput = vi.fn().mockResolvedValue(undefined);
    const runningThread = thread("thread", "agent", {
      runState: { id: "turn-running", status: "running" },
    });
    storeMock.current = createStore(sendTurn, {
      threads: [runningThread],
      visibleThreads: [runningThread],
      selectedThread: runningThread,
      sendLiveInput,
    });
    const { runtime } = await renderRuntime();
    const composer = runtime.thread.composer;

    act(() => {
      composer.setText("Use the smaller scope");
      composer.send();
    });

    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Use the smaller scope" }),
      expect.any(Function),
    ));
    expect(sendLiveInput).not.toHaveBeenCalled();
    expect(composer.getState().text).toBe("");
  });

  it("shows one Send action on a running conversation and no Steer action", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const sendLiveInput = vi.fn().mockResolvedValue(undefined);
    const runningThread = thread("thread", "agent", {
      runState: { id: "turn-running", status: "running" },
    });
    storeMock.current = createStore(sendTurn, {
      threads: [runningThread],
      visibleThreads: [runningThread],
      selectedThread: runningThread,
      sendLiveInput,
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });
    expect(screen.queryByRole("button", { name: "Steer this message" })).not.toBeInTheDocument();
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toBeDisabled();
    changeComposer(input, "Treat the browser state as stale");
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);

    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Treat the browser state as stale" }),
      expect.any(Function),
    ));
    expect(sendLiveInput).not.toHaveBeenCalled();
    expect(runtime.thread.composer.getState().text).toBe("");
  });

  it("aliases Ctrl+Shift+Enter to the same Send action while the conversation appears idle", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const sendLiveInput = vi.fn().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, { sendLiveInput });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    changeComposer(input, "Use the forced shortcut");
    fireEvent.keyDown(input, {
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      shiftKey: true,
    });

    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Use the forced shortcut" }),
      expect.any(Function),
    ));
    expect(sendLiveInput).not.toHaveBeenCalled();
    expect(runtime.thread.composer.getState().text).toBe("");
  });

  it("restores text, quote, and upload when an active attachment submission is rejected", async () => {
    const sendTurn = vi.fn<SendTurn>().mockRejectedValue(new Error(
      "Files can be sent when this response finishes. Your draft and files are kept.",
    ));
    const sendLiveInput = vi.fn().mockResolvedValue(undefined);
    const runningThread = thread("thread", "agent", {
      runState: { id: "turn-running", status: "running" },
    });
    storeMock.current = createStore(sendTurn, {
      threads: [runningThread],
      visibleThreads: [runningThread],
      selectedThread: runningThread,
      sendLiveInput,
    });
    const { runtime } = await renderComposerRuntime();
    const composer = runtime.thread.composer;
    const input = screen.getByRole("combobox", { name: "Message" });

    await act(async () => {
      await composer.addAttachment(new File(["keep"], "keep.md", { type: "text/markdown" }));
    });
    act(() => composer.setQuote({ text: "quoted context", messageId: "source-message" }));
    changeComposer(input, "Do not drop this");
    expect(screen.queryByRole("button", { name: "Steer this message" })).not.toBeInTheDocument();

    fireEvent.keyDown(input, {
      key: "Enter",
      code: "Enter",
      metaKey: true,
      shiftKey: true,
    });

    await waitFor(() => expect(composer.getState().text).toBe("Do not drop this"));
    expect(composer.getState().quote).toEqual({
      text: "quoted context",
      messageId: "source-message",
    });
    expect(composer.getState().attachments).toMatchObject([{ name: "keep.md" }]);
    expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Do not drop this",
        quote: { text: "quoted context", messageId: "source-message" },
        attachmentIds: ["upload-1"],
      }),
      expect.any(Function),
    );
    expect(sendLiveInput).not.toHaveBeenCalled();
  });

  it("does not offer explicit Steer for an idle conversation, a new conversation, or cron channel", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn);
    const view = await renderComposerRuntime();
    expect(screen.queryByRole("button", { name: "Steer this message" })).not.toBeInTheDocument();

    storeMock.current = createStore(sendTurn, {
      threads: [],
      visibleThreads: [],
      selectedThread: null,
      selectedThreadId: null,
    });
    view.rerender();
    expect(screen.queryByRole("button", { name: "Steer this message" })).not.toBeInTheDocument();

    const cronThread = thread("cron-thread", "agent", {
      trigger: { kind: "cron", jobId: "daily", configured: true },
      canSend: false,
      canUpload: false,
    });
    storeMock.current = createStore(sendTurn, {
      threads: [cronThread],
      visibleThreads: [cronThread],
      selectedThread: cronThread,
      selectedThreadId: cronThread.id,
    });
    view.rerender();

    expect(screen.queryByRole("button", { name: "Steer this message" })).not.toBeInTheDocument();
  });

  it("keeps the rendered send button active for a live follow-up", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const sendLiveInput = vi.fn().mockResolvedValue(undefined);
    const runningThread = thread("thread", "agent", {
      runState: { id: "turn-running", status: "running" },
    });
    storeMock.current = createStore(sendTurn, {
      threads: [runningThread],
      visibleThreads: [runningThread],
      selectedThread: runningThread,
      sendLiveInput,
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });
    const send = screen.getByRole("button", { name: "Send message" });

    expect(send).toBeDisabled();
    changeComposer(input, "Use the actual button");
    await waitFor(() => expect(send).toBeEnabled());
    fireEvent.click(send);

    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Use the actual button" }),
      expect.any(Function),
    ));
    expect(sendLiveInput).not.toHaveBeenCalled();
    expect(runtime.thread.composer.getState().text).toBe("");
  });

  it("submits a live follow-up from Ctrl+Enter while preserving plain and Shift+Enter", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const sendLiveInput = vi.fn().mockResolvedValue(undefined);
    const runningThread = thread("thread", "agent", {
      runState: { id: "turn-running", status: "running" },
    });
    storeMock.current = createStore(sendTurn, {
      threads: [runningThread],
      visibleThreads: [runningThread],
      selectedThread: runningThread,
      sendLiveInput,
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    changeComposer(input, "Use Enter");
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", shiftKey: true });
    expect(sendLiveInput).not.toHaveBeenCalled();
    // jsdom dispatches neither the native insertion nor beforeinput.
    if (!(input instanceof HTMLTextAreaElement)) fireEvent(input, new InputEvent("beforeinput", {
      inputType: "insertLineBreak", bubbles: true, cancelable: true,
    }));
    const newline = import.meta.env.VITE_COMPOSER_INPUT === "textarea" ? "" : "\n";
    expect(runtime.thread.composer.getState().text).toBe(`Use Enter${newline}`);

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(sendTurn).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", ctrlKey: true });
    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Use Enter" }),
      expect.any(Function),
    ));
    expect(sendLiveInput).not.toHaveBeenCalled();
    expect(runtime.thread.composer.getState().text).toBe("");
  });

  it("replaces a backward selection using plain UTF-16 offsets", async () => {
    const send = vi.fn<SendTurn>();
    storeMock.current = createStore(send);
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });
    changeComposer(input, "🌱 north bed");
    const editor = composerEditor(input);
    expect(editor.editable).toBe(true);
    editor.setSelection({ start: 3, end: 8, direction: "backward" });
    expect(editor.getSelection()).toEqual({ start: 3, end: 8, direction: "backward" });
    act(() => { editor.replaceRange(editor.getSelection(), "south"); });
    await waitFor(() => expect(composerValue(input)).toBe("🌱 south bed"));
    expect(runtime.thread.composer.getState().text).toBe("🌱 south bed");
    expect(send).not.toHaveBeenCalled();
  });

  it("inserts a keyboard-selected $ skill without sending and restores the caret", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, {
      skillRegistry: {
        status: "ready",
        items: [
          {
            name: "research",
            description: "Find primary sources",
            availability: "on-demand",
            reference: "$research",
          },
          {
            name: "review",
            description: "Review the final patch",
            availability: "inlined",
            reference: "$review",
          },
        ],
        total: 2,
      },
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    input.focus();
    changeComposer(input, "Use $re");
    const firstOption = await screen.findByRole("option", { name: /\$review/u });
    const option = screen.getByRole("option", { name: /\$research/u });
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(firstOption).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
    expect(option).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    if (!(input instanceof HTMLTextAreaElement)) fireEvent(input, new InputEvent("beforeinput", {
      inputType: "insertParagraph", bubbles: true, cancelable: true,
    }));

    await waitFor(() => expect(runtime.thread.composer.getState().text).toBe("Use $research "));
    expect(sendTurn).not.toHaveBeenCalled();
    await waitFor(() => expect(composerEditor(input).getSelection().start).toBe("Use $research ".length));
    await waitFor(() => expect(document.activeElement).toBe(input));
  });

  it("dismisses $ skill autocomplete without changing or sending the draft", async () => {
    const animationFrames = new Map<number, FrameRequestCallback>();
    let nextAnimationFrame = 0;
    const requestAnimationFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      nextAnimationFrame += 1;
      animationFrames.set(nextAnimationFrame, callback);
      return nextAnimationFrame;
    });
    const cancelAnimationFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => {
      animationFrames.delete(frame);
    });
    const flushAnimationFrames = async (): Promise<void> => {
      for (let pass = 0; pass < 10 && animationFrames.size > 0; pass += 1) {
        const callbacks = [...animationFrames.values()];
        animationFrames.clear();
        await act(async () => {
          for (const callback of callbacks) callback(performance.now());
        });
      }
    };
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, {
      skillRegistry: {
        status: "ready",
        items: [{
          name: "research",
          description: "Find primary sources",
          availability: "on-demand",
          reference: "$research",
        }],
        total: 1,
      },
    });
    try {
      const { runtime } = await renderComposerRuntime();
      const input = screen.getByRole("combobox", { name: "Message" });
      await flushAnimationFrames();
      expect(animationFrames.size).toBe(0);

      changeComposer(input, "$res");
      expect(await screen.findByRole("option", { name: /\$research/u })).toBeInTheDocument();
      const announcement = screen.getByText("1 skill suggestion available.");
      expect(announcement).toHaveAttribute("aria-live", "polite");
      expect(fireEvent.keyDown(input, { key: "Escape", code: "Escape" })).toBe(false);
      await flushAnimationFrames();
      await waitFor(() => expect(screen.queryByRole("listbox", { name: "Skills" })).not.toBeInTheDocument());

      expect(screen.queryByRole("listbox", { name: "Skills" })).not.toBeInTheDocument();
      expect(announcement).not.toBeInTheDocument();
      expect(runtime.thread.composer.getState().text).toBe("$res");
      expect(sendTurn).not.toHaveBeenCalled();
    } finally {
      requestAnimationFrame.mockRestore();
      cancelAnimationFrame.mockRestore();
    }
  });

  it("inserts a pointer-selected $ skill without sending", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, {
      skillRegistry: {
        status: "ready",
        items: [{
          name: "research",
          description: "Find primary sources",
          availability: "on-demand",
          reference: "$research",
        }],
        total: 1,
      },
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    changeComposer(input, "$res");
    fireEvent.click(await screen.findByRole("option", { name: /\$research/u }));

    await waitFor(() => expect(runtime.thread.composer.getState().text).toBe("$research "));
    expect(sendTurn).not.toHaveBeenCalled();
  });

  it("opens autocomplete for a $ skill pasted in the middle of a draft", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, {
      skillRegistry: {
        status: "ready",
        items: [{
          name: "research",
          description: "Find primary sources",
          availability: "on-demand",
          reference: "$research",
        }],
        total: 1,
      },
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    input.focus();
    changeComposer(input, "Use $res later", 8);

    const option = await screen.findByRole("option", { name: /\$research/u });
    expect(input).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(option);
    await waitFor(() => expect(runtime.thread.composer.getState().text).toBe("Use $research later"));
    expect(sendTurn).not.toHaveBeenCalled();
  });

  it("does not mount a zero-result $ picker that would capture Ctrl+Enter submission", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, {
      skillRegistry: {
        status: "ready",
        items: [{
          name: "research",
          description: "Find primary sources",
          availability: "on-demand",
          reference: "$research",
        }],
        total: 1,
      },
    });
    await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    changeComposer(input, "$20");
    expect(screen.queryByRole("listbox", { name: "Skills" })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", ctrlKey: true });

    await waitFor(() => expect(sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: "$20" }),
      expect.any(Function),
    ));
  });

  it("browses by description, shows unavailable skills disabled, and inserts without sending", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn, {
      skillRegistry: {
        status: "ready",
        items: [
          {
            name: "research",
            description: "Find primary sources",
            availability: "on-demand",
            reference: "$research",
          },
          {
            name: "private",
            description: "Internal notes",
            availability: "unavailable",
            unavailableReason: "not-selected",
          },
        ],
        total: 2,
      },
    });
    const { runtime } = await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });
    changeComposer(input, "Draft");
    composerEditor(input).setSelection({ start: 5, end: 5 });
    fireEvent.select(input);

    const browse = screen.getByRole("button", { name: "Browse skills" });
    fireEvent.pointerDown(browse);
    fireEvent.click(browse);
    expect(await screen.findByRole("dialog", { name: "Skills" })).toBeInTheDocument();
    const unavailable = screen.getByRole("option", { name: /private, Not selected/u });
    expect(unavailable).toHaveAttribute("data-disabled", "true");

    fireEvent.change(screen.getByRole("combobox", { name: "Search skills" }), {
      target: { value: "primary sources" },
    });
    const available = await screen.findByRole("option", { name: /\$research, On demand/u });
    expect(screen.queryByRole("option", { name: /private/u })).not.toBeInTheDocument();
    const focus = vi.spyOn(input, "focus");
    fireEvent.click(available);
    expect(focus).toHaveBeenCalledWith();

    await waitFor(() => expect(runtime.thread.composer.getState().text).toBe("Draft $research "));
    expect(sendTurn).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(composerEditor(input).getSelection().start).toBe("Draft $research ".length);
  });

  it.each([
    [{ status: "loading", items: [] }, "Loading skills…"],
    [{ status: "ready", items: [], total: 0 }, "No skills are installed for this agent."],
    [{ status: "error", items: [] }, "The agent could not load its skill registry."],
    [{ status: "unsupported", items: [] }, "This agent version does not expose skill discovery."],
    [{ status: "offline", items: [] }, "This agent is offline."],
  ] as const)("keeps composition usable for the %s registry state", async (skillRegistry, message) => {
    storeMock.current = createStore(vi.fn<SendTurn>().mockResolvedValue(undefined), { skillRegistry });
    await renderComposerRuntime();
    fireEvent.click(screen.getByRole("button", { name: "Browse skills" }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close skills" }));
    expect(screen.getByRole("combobox", { name: "Message" })).toBeEnabled();
  });

  it("restores an attachment-only rejected turn into its exact created thread without re-uploading", async () => {
    let rejectTurn!: (reason: Error) => void;
    const createdThread = thread("created", "agent");
    const sendTurn = vi
      .fn<SendTurn>()
      .mockImplementationOnce(
        (_input, onThreadResolved) => {
          onThreadResolved?.(createdThread.id);
          return new Promise<void>((_resolve, reject) => { rejectTurn = reject; });
        },
      )
      .mockResolvedValueOnce(undefined);
    storeMock.current = createStore(sendTurn, {
      threads: [],
      visibleThreads: [],
      selectedThread: null,
      selectedThreadId: null,
    });
    const view = await renderRuntime();
    const composer = view.runtime.thread.composer;

    await act(async () => {
      await composer.addAttachment(new File(["retry"], "retry.md", { type: "text/markdown" }));
    });
    expect(composer.getState().attachments).toHaveLength(1);
    act(() => composer.send());
    await waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(1));
    expect(sendTurn.mock.calls[0]?.[0]).toMatchObject({ attachmentIds: ["upload-1"] });

    storeMock.current = createStore(sendTurn, {
      threads: [createdThread],
      visibleThreads: [createdThread],
      selectedThread: createdThread,
      selectedThreadId: createdThread.id,
      connection: "reconnecting",
    });
    view.rerender();
    await act(async () => {
      rejectTurn(new Error("start failed"));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.runtime.thread.composer.getState().canSend).toBe(false));
    expect(view.runtime.thread.composer.getState().attachments).toHaveLength(0);
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(api.deleteUpload).not.toHaveBeenCalled();

    storeMock.current = createStore(sendTurn, {
      threads: [createdThread],
      visibleThreads: [createdThread],
      selectedThread: createdThread,
      selectedThreadId: createdThread.id,
      connection: "live",
    });
    view.rerender();

    await waitFor(() =>
      expect(view.runtime.thread.composer.getState().attachments).toMatchObject([
        { id: "upload-1", name: "retry.md" },
      ]),
    );
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(api.deleteUpload).not.toHaveBeenCalled();

    act(() => view.runtime.thread.composer.send());
    await waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(2));
    expect(sendTurn.mock.calls[1]?.[0]).toMatchObject({ attachmentIds: ["upload-1"] });
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(api.deleteUpload).not.toHaveBeenCalled();
  });

  it("does not restore a new-thread submission into another same-agent thread", async () => {
    let rejectTurn!: (reason: Error) => void;
    const createdThread = thread("created", "agent");
    const otherThread = thread("other", "agent");
    const sendTurn = vi.fn<SendTurn>(
      (_input, onThreadResolved) => {
        onThreadResolved?.(createdThread.id);
        return new Promise<void>((_resolve, reject) => { rejectTurn = reject; });
      },
    );
    storeMock.current = createStore(sendTurn, {
      threads: [],
      visibleThreads: [],
      selectedThread: null,
      selectedThreadId: null,
    });
    const view = await renderRuntime();

    act(() => {
      view.runtime.thread.composer.setText("belongs to created");
      view.runtime.thread.composer.send();
    });
    await waitFor(() => expect(sendTurn).toHaveBeenCalledTimes(1));

    storeMock.current = createStore(sendTurn, {
      threads: [createdThread, otherThread],
      visibleThreads: [createdThread, otherThread],
      selectedThread: otherThread,
      selectedThreadId: otherThread.id,
    });
    view.rerender();
    await act(async () => {
      rejectTurn(new Error("start failed"));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.runtime.thread.composer.getState().canSend).toBe(false));
    expect(view.runtime.thread.composer.getState().text).toBe("");
  });
});

describe("what the composer is holding, for anything that would destroy it", () => {
  beforeEach(() => {
    storeMock.current = null;
    resetComposerDraft();
    vi.clearAllMocks();
  });
  afterEach(() => { resetComposerDraft(); });

  it("says what is typed and unsent, and stops saying it once it is sent", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn);
    await renderComposerRuntime();
    const input = screen.getByRole("combobox", { name: "Message" });

    expect(hasUnsentComposerDraft()).toBe(false);
    changeComposer(input, "half a thought");
    await waitFor(() => expect(hasUnsentComposerDraft()).toBe(true));

    // Whitespace is not a draft.
    changeComposer(input, "   ");
    await waitFor(() => expect(hasUnsentComposerDraft()).toBe(false));

    changeComposer(input, "half a thought");
    await waitFor(() => expect(hasUnsentComposerDraft()).toBe(true));
    fireEvent.keyDown(input, { key: "Enter", code: "Enter", ctrlKey: true });

    await waitFor(() => expect(sendTurn).toHaveBeenCalled());
    await waitFor(() => expect(hasUnsentComposerDraft()).toBe(false));
  });

  it("restores independent text drafts across rapid conversation switches", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const otherThread = thread("other", "agent");
    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
    });
    const view = await renderComposerRuntime();

    const firstInput = screen.getByRole("combobox", { name: "Message" });
    let draftAtSelectionCapture = "not captured";
    const editor = composerEditor(firstInput);
    const getSelection = editor.getSelection;
    vi.spyOn(editor, "getSelection").mockImplementationOnce(() => {
      draftAtSelectionCapture = readComposerDraft("agent", "thread");
      return getSelection();
    });
    changeComposer(firstInput, "draft for A");
    expect(draftAtSelectionCapture).toBe("draft for A");

    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
      selectedThread: otherThread,
      selectedThreadId: otherThread.id,
    });
    view.rerender();
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe(""));
    changeComposer(screen.getByRole("combobox", { name: "Message" }), "draft for B");

    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
    });
    view.rerender();
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("draft for A"));

    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
      selectedThread: otherThread,
      selectedThreadId: otherThread.id,
    });
    view.rerender();
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("draft for B"));
  });

  it("restores switched text but disposes the old context's attachment", async () => {
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    const otherThread = thread("other", "agent");
    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
    });
    const view = await renderComposerRuntime();
    changeComposer(screen.getByRole("combobox", { name: "Message" }), "text survives");
    await act(async () => {
      await view.runtime.thread.composer.addAttachment(
        new File(["discard"], "discard.md", { type: "text/markdown" }),
      );
    });
    expect(view.runtime.thread.composer.getState().attachments).toHaveLength(1);

    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
      selectedThread: otherThread,
      selectedThreadId: otherThread.id,
    });
    view.rerender();
    await waitFor(() => expect(api.deleteUpload).toHaveBeenCalledWith("upload-1"));
    await waitFor(() => expect(view.runtime.thread.composer.getState().attachments).toHaveLength(0));

    storeMock.current = createStore(sendTurn, {
      threads: [idleThread, otherThread],
      visibleThreads: [idleThread, otherThread],
    });
    view.rerender();
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("text survives"));
    expect(view.runtime.thread.composer.getState().attachments).toHaveLength(0);
  });

  it("keeps saying so when the composer is taken off screen with a draft in it", async () => {
    // `Chat` swaps the composer for the archived and cron read-only footers,
    // and the assistant-ui runtime that holds the text outlives it. Reporting
    // "nothing is held" there let the next visibility flip reload over a draft
    // that was still there.
    const sendTurn = vi.fn<SendTurn>().mockResolvedValue(undefined);
    storeMock.current = createStore(sendTurn);
    let runtime: AssistantRuntime | undefined;
    const onReady = (value: AssistantRuntime) => { runtime = value; };
    const tree = (composer: boolean) => (
      <WebRuntimeProvider>
        <RuntimeCapture onReady={onReady} />
        {composer && <Composer />}
      </WebRuntimeProvider>
    );
    const view = render(tree(true));
    await waitFor(() => expect(runtime).toBeDefined());
    changeComposer(screen.getByRole("combobox", { name: "Message" }), "half a thought");
    await waitFor(() => expect(hasUnsentComposerDraft()).toBe(true));

    // The operator opens an archived conversation: the composer goes, the text
    // does not.
    view.rerender(tree(false));
    expect(screen.queryByRole("combobox", { name: "Message" })).toBeNull();
    expect(hasUnsentComposerDraft()).toBe(true);

    // The same context comes back with the text the bridge retained.
    view.rerender(tree(true));
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("half a thought"));
    expect(hasUnsentComposerDraft()).toBe(true);
  });
});
