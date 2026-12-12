import { ThreadPrimitive } from "@assistant-ui/react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { ConsoleStoreProvider, SELECTED_AGENT_STORAGE_KEY, SELECTED_THREADS_STORAGE_KEY, useConsoleStore } from "../console-store";
import { WebRuntimeProvider } from "../runtime";
import { agent, bootstrap, thread } from "../test/fixtures";
import { createThreadPersistence } from "../thread-persistence";
import type { MessagePart, ThreadDetail, WebMessage } from "../types";
import { ManualCompactionMarker } from "./ManualCompactionMarker";
import { AssistantMessage, SystemMessage, UserMessage } from "./Messages";
import "../styles.css";

vi.mock("../api", async original => ({ ...await original<typeof import("../api")>(), api: {
  bootstrap: vi.fn(), thread: vi.fn(), threadIfChanged: vi.fn(), activeThreads: vi.fn(), threads: vi.fn(), messages: vi.fn(),
  agentSkills: vi.fn(), message: vi.fn(), compactionPreview: vi.fn(),
} }));

class Events extends EventTarget {
  static current: Events | undefined;
  readonly readyState = 1;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly url: string;
  constructor(url: string) { super(); this.url = url; Events.current = this; }
  close() { if (Events.current === this) Events.current = undefined; }
  static emit(type: string, payload: unknown) {
    this.current?.dispatchEvent(new MessageEvent(type, { data: JSON.stringify({ version: 1, type, threadId: selected.id, at, payload }) }));
  }
}
const at = "2030-01-02T03:04:05.000Z";
const source = agent("alpha", { supportsCompactionPreview: true });
const selected = thread("preview-fixture-thread", source.sourceId, { runState: { status: "running", id: "turn-synthetic" } });
const operationId = "abcdef01-2345-4678-89ab-cdef01234567";
const stage = { operationId, sequence: 3, stage: "summarize", part: "prefix", attempt: 1 };
const telemetry = (data: object): MessagePart => ({ type: "telemetry", event: "runtime_telemetry",
  data: { kind: "context_compaction", data: { operationId, trigger: "overflow", ...data } } });
const terminal = telemetry({ status: "succeeded", tokensBefore: 11000, tokensAfter: 5000, previewSupported: true, recordId: "not-authority" });
const inline: WebMessage = {
  id: "answer", threadId: selected.id, role: "assistant", status: "running", createdAt: at, updatedAt: at, seq: 1,
  attachments: [], parts: [{ type: "text", text: "A synthetic greenhouse plan." }, telemetry({ status: "running", progress: stage })],
};
const marker: WebMessage = { ...inline, id: "durable-preview-marker", role: "system", status: "complete", parts: [
  { type: "conversation-marker", kind: "compaction", at, operationId, trigger: "automatic", status: "succeeded", previewSupported: true },
] };
const persistence = createThreadPersistence();
function Transcript() {
  const { loadOlderMessages, hasOlderMessages, selectedThread, detail } = useConsoleStore();
  return <ThreadPrimitive.Root className="thread-root"><ThreadPrimitive.Viewport className="thread-viewport">
    <div className="message-column">
      {hasOlderMessages && <button type="button" onClick={() => void loadOlderMessages()}>Load earlier messages</button>}
      <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
      <ManualCompactionMarker thread={selectedThread} detail={detail} />
    </div>
  </ThreadPrimitive.Viewport></ThreadPrimitive.Root>;
}
const open = () => render(<ConsoleStoreProvider><WebRuntimeProvider><Transcript /></WebRuntimeProvider></ConsoleStoreProvider>);

beforeEach(async () => {
  await persistence.clearAll();
  vi.resetAllMocks();
  window.history.replaceState(null, "", "/");
  localStorage.setItem(SELECTED_AGENT_STORAGE_KEY, "alpha");
  localStorage.setItem(SELECTED_THREADS_STORAGE_KEY, JSON.stringify({ alpha: selected.id }));
  vi.stubGlobal("EventSource", Events);
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([source], [selected], selected.id));
  vi.mocked(api.activeThreads).mockResolvedValue({ threads: [], total: 0, truncated: false, runningCounts: {} });
  vi.mocked(api.threads).mockResolvedValue({ threads: [selected] });
  vi.mocked(api.agentSkills).mockResolvedValue({ status: "unsupported", items: [] });
  vi.mocked(api.compactionPreview).mockResolvedValue({ text: "Retained fictional greenhouse notes.", redacted: false });
});
afterEach(async () => { cleanup(); await persistence.clearAll(); localStorage.clear(); vi.unstubAllGlobals(); });

it("exposes the exact inline action when the live message.changed marker append lands, without a reload", async () => {
  let detail: ThreadDetail = { thread: selected, messages: [inline] };
  vi.mocked(api.thread).mockImplementation(async () => detail);
  vi.mocked(api.threadIfChanged).mockImplementation(async () => detail);
  open();
  expect(await screen.findByText("Summarizing the start of this turn")).toBeVisible();
  await waitFor(() => expect(Events.current?.url).toContain(encodeURIComponent(selected.id)));
  await act(async () => Events.emit("message.delta", { messageId: inline.id, baseSeq: 1, seq: 2, status: "running", updatedAt: at,
    ops: [{ op: "set", index: 1, part: terminal }] }));
  expect(await screen.findByText("Context compacted")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Context compacted — view saved summary" })).not.toBeInTheDocument();
  const readCount = vi.mocked(api.thread).mock.calls.length + vi.mocked(api.threadIfChanged).mock.calls.length;
  detail = { thread: selected, messages: [{ ...inline, seq: 2, parts: [inline.parts[0]!, terminal] }, marker] };
  await act(async () => Events.emit("message.changed", { messageId: marker.id, updatedAt: at }));
  const action = await screen.findByRole("button", { name: "Context compacted — view saved summary" });
  expect(vi.mocked(api.thread).mock.calls.length + vi.mocked(api.threadIfChanged).mock.calls.length).toBeGreaterThan(readCount);
  expect(screen.getAllByRole("note", { name: /Context compacted/u })).toHaveLength(1);
  expect(api.compactionPreview).not.toHaveBeenCalled();
  fireEvent.click(action);
  expect(await screen.findByText("Retained fictional greenhouse notes.")).toBeVisible();
  expect(api.compactionPreview).toHaveBeenCalledExactlyOnceWith(selected.id, marker.id, expect.any(AbortSignal));
});

it("makes a paged-in standalone marker actionable without needing the original telemetry", async () => {
  vi.mocked(api.thread).mockResolvedValue({ thread: selected, messages: [{ ...inline, parts: [inline.parts[0]!] }], messagesNextCursor: "older" });
  vi.mocked(api.threadIfChanged).mockImplementation(async id => api.thread(id));
  vi.mocked(api.messages).mockResolvedValue({ messages: [marker] });
  open();
  expect(await screen.findByText("A synthetic greenhouse plan.")).toBeVisible();
  await act(async () => Events.emit("ready", {}));
  expect(screen.queryByRole("button", { name: "Context compacted — view saved summary" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
  fireEvent.click(await screen.findByRole("button", { name: "Context compacted — view saved summary" }));
  expect(await screen.findByText("Retained fictional greenhouse notes.")).toBeVisible();
  expect(api.compactionPreview).toHaveBeenCalledExactlyOnceWith(selected.id, marker.id, expect.any(AbortSignal));
});


it.each(["open", "late"] as const)("retires a %s preview on same-process owner rotation", async state => {
  const original = { ...source, generation: "fixture-process", compactionPreviewGeneration: "fixture-web-projection-a" };
  const replacement = { ...original, compactionPreviewGeneration: "fixture-web-projection-b" };
  const detail = { thread: selected, messages: [marker] };
  vi.mocked(api.thread).mockResolvedValue(detail);
  vi.mocked(api.threadIfChanged).mockResolvedValue(detail);
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([original], [selected], selected.id));
  let finish!: (value: { text: string; redacted: boolean }) => void;
  let usedSignal: AbortSignal | undefined;
  vi.mocked(api.compactionPreview).mockImplementationOnce(async (_thread, _marker, signal) => {
    usedSignal = signal;
    return state === "open" ? { text: "Previously authorized fictional text.", redacted: false }
      : await new Promise(resolve => { finish = resolve; });
  });
  open();
  await waitFor(() => expect(Events.current?.url).toContain(encodeURIComponent(selected.id)));
  await act(async () => Events.emit("ready", {}));
  fireEvent.click(await screen.findByRole("button", { name: "Context compacted — view saved summary" }));
  expect(await screen.findByText(state === "open" ? "Previously authorized fictional text." : "Loading saved summary…")).toBeVisible();
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([replacement], [selected], selected.id));
  await act(async () => Events.emit("agents.changed", {}));
  await waitFor(() => expect(usedSignal?.aborted).toBe(true));
  if (state === "late") await act(async () => finish({ text: "Previously authorized fictional text.", redacted: false }));
  expect(screen.queryByRole("dialog", { name: "Saved compaction summary" })).not.toBeInTheDocument();
  expect(screen.queryByText("Previously authorized fictional text.")).not.toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: "Context compacted — view saved summary" }));
  expect(await screen.findByText("Retained fictional greenhouse notes.")).toBeVisible();
});


it("does not mistake an idle bootstrap issued before SSE for a same-revision manual settlement", async () => {
  const idle = { ...selected, runState: { status: "idle" as const } };
  const snapshot = bootstrap([source], [idle], idle.id);
  vi.mocked(api.bootstrap).mockResolvedValue(snapshot);
  vi.mocked(api.thread).mockResolvedValue({ thread: idle, messages: [{ ...inline, status: "complete", parts: [inline.parts[0]!] }] });
  vi.mocked(api.threadIfChanged).mockImplementation(async id => api.thread(id));
  open();
  expect(await screen.findByText("A synthetic greenhouse plan.")).toBeVisible();
  await waitFor(() => expect(Events.current?.url).toContain(encodeURIComponent(idle.id)));
  await act(async () => Events.emit("ready", {}));
  let release!: (value: typeof snapshot) => void;
  let pending = false;
  vi.mocked(api.bootstrap).mockImplementationOnce(async () => {
    pending = true;
    return await new Promise(resolve => { release = resolve; });
  });
  await act(async () => Events.emit("agents.changed", {}));
  await waitFor(() => expect(pending).toBe(true));
  const hint = (progress?: NonNullable<typeof selected.compaction>["progress"]) => ({ ...idle,
    compaction: { status: "running" as const, trigger: "manual" as const, startedAt: at, progress } });
  await act(async () => Events.emit("thread.changed", { thread: hint() }));
  await act(async () => Events.emit("thread.changed", { thread: hint({ operationId, sequence: 1, stage: "prepare" }) }));
  expect(await screen.findByText("Preparing context")).toBeVisible();
  await act(async () => release(snapshot));
  expect(screen.getByText("Preparing context")).toBeVisible();
  await act(async () => Events.emit("thread.changed", { thread: hint({ operationId, sequence: 4, stage: "save" }) }));
  expect(await screen.findByText("Saving summary")).toBeVisible();
  await act(async () => Events.emit("thread.changed", { thread: idle }));
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  await act(async () => Events.emit("thread.changed", { thread: hint({ operationId, sequence: 4, stage: "save" }) }));
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
});


it("folds a manual footer into the saved system marker on actual message repair", async () => {
  const idle = { ...selected, runState: { status: "idle" as const } };
  const answer = { ...inline, status: "complete" as const, parts: [inline.parts[0]!] };
  let detail: ThreadDetail = { thread: idle, messages: [answer] };
  vi.mocked(api.bootstrap).mockResolvedValue(bootstrap([source], [idle], idle.id));
  vi.mocked(api.thread).mockImplementation(async () => detail);
  vi.mocked(api.threadIfChanged).mockImplementation(async () => detail);
  const animate = vi.spyOn(Element.prototype, "animate");
  try {
    open();
    await screen.findByText("A synthetic greenhouse plan.");
    await waitFor(() => expect(Events.current?.url).toContain(encodeURIComponent(idle.id)));
    await act(async () => Events.emit("ready", {}));
    const running: ThreadDetail["thread"] = { ...idle, compaction: { status: "running", trigger: "manual", startedAt: at,
      progress: { stage: "save", operationId, sequence: 4 } } };
    detail = { thread: running, messages: [answer] };
    await act(async () => Events.emit("thread.changed", { thread: running }));
    const liveNote = await screen.findByRole("note", { name: /Compacting context.*manual/u });
    detail = { thread: idle, messages: [answer] };
    await act(async () => Events.emit("thread.changed", { thread: idle }));
    expect(await screen.findByText("Checking compaction outcome…")).toBeVisible();
    detail = { thread: idle, messages: [answer, { ...marker, parts: [{ type: "conversation-marker", kind: "compaction", at,
      operationId, trigger: "manual", status: "succeeded", previewSupported: true }] }] };
    await act(async () => Events.emit("message.changed", { messageId: marker.id, updatedAt: at }));
    const saved = await screen.findByRole("note", { name: "Context compacted · manual" });
    expect(saved).not.toBe(liveNote);
    expect(screen.getAllByRole("note")).toEqual([saved]);
    expect(animate.mock.instances).toContain(saved);
    expect(screen.getByRole("button", { name: "Context compacted — view saved summary" })).toBeVisible();
  } finally { animate.mockRestore(); }
});
