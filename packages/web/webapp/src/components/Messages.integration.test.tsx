import { changeComposer, composerValue } from "../test/composer-input";
import {
  AssistantRuntimeProvider,
  type AssistantRuntime,
  ThreadPrimitive,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useCallback, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../api";
import { COMPOSER_DRAFTS_STORAGE_KEY, flushComposerDrafts, readComposerDraft, resetComposerDraft } from "../composer-draft";
import { resetDataUsage } from "../data-usage";
import { writeDataModeSetting } from "../data-mode";
import {
  ProcessJobPresentationProvider,
  projectProcessJobPresentation,
} from "../process-job-presentation";
import { compactionMarkerIdsForMessages, convertWebMessage, visibleCompactionMessages } from "../runtime";
import type { WebMessage } from "../types";
import { processJob } from "../test/fixtures";
import { AssistantMessage, SystemMessage, UserMessage, copyableMessageText } from "./Messages";
import { Composer } from "./Composer";
import { ProcessJobStack } from "./ProcessJobStack";
import { ToolCallRepairProvider } from "./tool-call-repair";

const consoleStoreMock = vi.hoisted(() => ({
  current: {
    resolveThreadReference: (id: string) => id === "b767ba48-049c-4107-8a11-22058763d286"
      ? { id, title: "Planting plan", sourceId: "another-agent" } : undefined,
    selectThread: vi.fn(),
    connection: "live",
    effectiveModel: "provider:primary",
    loadCronRunActivity: vi.fn(),
    selectedAgent: null,
    selectedAgentId: "fixture-agent",
    selectedThread: null,
    selectedThreadId: undefined as string | undefined,
    selectionError: null,
    skillRegistry: { status: "idle", items: [] },
    modelOptions: [],
    effortOptions: [],
    transcriptMovedAt: 0,
  },
}));

vi.mock("../console-store", () => ({
  useConsoleStore: () => consoleStoreMock.current,
}));

afterEach(() => {
  cleanup();
  // Fetch mocks still meter response bodies: dispose their module timers before
  // restoring clocks or tearing down window (hosted CI caught a late settle).
  resetDataUsage();
  vi.useRealTimers();
  vi.restoreAllMocks();
  // A case that stubs this and then fails would otherwise leave every later
  // test in this file rendering into a tab the console believes is hidden.
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  consoleStoreMock.current.effectiveModel = "provider:primary";
  consoleStoreMock.current.selectedThreadId = undefined;
  resetComposerDraft();
});

function MessagesHarness({
  messages,
  onRuntime,
  onNew = async () => undefined,
  isRunning = false,
  withComposer = false,
}: {
  readonly messages: readonly WebMessage[];
  readonly onRuntime?: (runtime: AssistantRuntime) => void;
  readonly onNew?: (message: unknown) => Promise<void>;
  readonly isRunning?: boolean;
  readonly withComposer?: boolean;
}) {
  const presentation = projectProcessJobPresentation(
    visibleCompactionMessages(messages),
    { threadId: messages[0]?.threadId ?? null },
  );
  const convertMessage = useCallback(
    (message: WebMessage) => convertWebMessage(message, {
      compactionMarkerIds: compactionMarkerIdsForMessages(messages),
      processJobEvents: presentation.eventsByMessageId.get(message.id),
      processJobs: presentation.jobsById,
    }),
    [presentation.eventsByMessageId, presentation.jobsById, messages],
  );
  const runtime = useExternalStoreRuntime<WebMessage>({
    messages: presentation.messages,
    convertMessage,
    onNew,
    isRunning,
    adapters: {
      threadList: {
        threadId: "thread",
        isLoading: false,
        threads: [{ id: "thread", remoteId: "thread", status: "regular" }],
        archivedThreads: [],
        onSwitchToNewThread: async () => undefined,
        onSwitchToThread: () => undefined,
        onRename: async () => undefined,
        onArchive: async () => undefined,
        onUnarchive: async () => undefined,
      },
    },
  });
  useEffect(() => onRuntime?.(runtime), [onRuntime, runtime]);
  return (
    <ProcessJobPresentationProvider
      threadId={messages[0]?.threadId ?? "thread"}
      messages={presentation.messages}
      jobs={presentation.jobs}
      historyIsBounded={false}
    >
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root className="thread-root">
          <ThreadPrimitive.Messages components={{ AssistantMessage, SystemMessage, UserMessage }} />
          <ProcessJobStack />
          {withComposer && <Composer />}
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    </ProcessJobPresentationProvider>
  );
}

function MessageHarness({ message }: { readonly message: WebMessage }) {
  return <MessagesHarness messages={[message]} />;
}

const assistantMessage = (
  status: WebMessage["status"],
): WebMessage => ({
  id: "assistant-message",
  threadId: "thread",
  role: "assistant",
  createdAt: "2026-07-17T10:00:00.000Z",
  updatedAt: "2026-07-17T10:00:12.000Z",
  ...(status === "running" ? {} : { finishedAt: "2026-07-17T10:00:12.000Z" }),
  status,
  attachments: [],
  parts: [
    { type: "reasoning", text: "Inspect the real state." },
    {
      type: "tool-call",
      toolCallId: "tool-1",
      toolName: "inspect_workspace",
      args: { depth: 2 },
      result: { ok: true },
      status: "complete",
    },
    {
      type: "telemetry",
      event: "runtime_telemetry",
      data: {
        type: "runtime_telemetry",
        kind: "context_compaction",
        data: {
          operationId: "compact-1",
          status: "succeeded",
          sdk: "pi",
          trigger: "proactive",
          tokensBefore: 80_000,
          tokensAfter: 20_000,
          tokenCountsExact: false,
        },
      },
    },
    {
      type: "telemetry",
      event: "usage_update",
      data: { tokens: { input: 120, output: 30 }, cumulativeUsd: 0.002 },
    },
    { type: "text", text: "The workspace is ready." },
  ],
});



const userMessage: WebMessage = {
  id: "user-message",
  threadId: "thread",
  role: "user",
  createdAt: "2026-07-17T09:59:00.000Z",
  updatedAt: "2026-07-17T09:59:00.000Z",
  status: "complete",
  attachments: [],
  parts: [{ type: "text", text: "Inspect this workspace." }],
};

describe("compaction marker row and inline divider", () => {
  const automatic = { type: "conversation-marker" as const, kind: "compaction" as const,
    operationId: "compact-1", at: "2026-07-17T10:00:13.000Z", trigger: "automatic" as const,
    status: "succeeded" as const, tokensBefore: 80_000, tokensAfter: 20_000 };
  const marker = (part: Extract<WebMessage["parts"][number], { type: "conversation-marker" }> = automatic): WebMessage => ({ ...assistantMessage("complete"), id: "compaction-marker", role: "system", parts: [part] });
  const tool = (id: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "Read", status: "complete" as const });
  const compaction = assistantMessage("complete").parts.find((part) => part.type === "telemetry" && part.event === "runtime_telemetry")!;

  it("renders Activity, divider, Activity, answer without a duplicate marker row", () => {
    const assistant = { ...assistantMessage("complete"), parts: [tool("before"), compaction, tool("after"),
      { type: "text" as const, text: "The fictional answer is ready." }] };
    const { container } = render(<MessagesHarness messages={[assistant, marker()]} />);
    const activities = container.querySelectorAll(".activity-root");
    expect(activities).toHaveLength(2);
    expect(activities[0]?.querySelector(".activity-meta")).toHaveTextContent("1 step");
    expect(activities[1]?.querySelector(".activity-meta")).toHaveTextContent("1 step");
    const divider = screen.getByRole("note", { name: /Context compacted.*automatic/u });
    expect(screen.getAllByRole("note", { name: /Context compacted/u })).toHaveLength(1);
    expect(divider.closest(".activity-root")).toBeNull();
    expect(activities[0]!.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.compareDocumentPosition(activities[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(activities[1]!.compareDocumentPosition(screen.getByText("The fictional answer is ready.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps manual markers and falls back to an automatic row without loaded telemetry", () => {
    const assistant = assistantMessage("complete");
    const manual = marker({ ...automatic, trigger: "manual" });
    const { rerender } = render(<MessagesHarness messages={[assistant, manual]} />);
    expect(screen.getAllByRole("note", { name: /Context compacted/u })).toHaveLength(1);
    expect(screen.getByRole("note", { name: /Context compacted.*manual/u })).toBeVisible();
    rerender(<MessagesHarness key="paged-fallback" messages={[{ ...assistant, id: "fallback-assistant", parts: [{ type: "text", text: "Older page without telemetry." }] }, { ...marker(), id: "fallback-marker" }]} />);
    expect(screen.getByRole("note", { name: /Context compacted.*automatic/u })).toBeVisible();
  });
});

/** The jobs shelf is closed by default; its toggle's name starts with its visible title. */
const openJobShelf = (): void => {
  const toggle = screen.getByRole("button", { name: /^Background jobs/u });
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
};

describe("AssistantMessage grouped parts", () => {
  it("mounts restart proposals immediately after answer text, not inside the Activity band", () => {
    const { container } = render(<MessageHarness message={{ ...assistantMessage("complete"), parts: [
      { type: "tool-call", toolCallId: "t1", toolName: "Read", status: "complete" },
      { type: "text", text: "Answer completed." },
      { type: "failure", id: "other", code: "unsupported_destination", message: "Other part unavailable." },
      { type: "restart_proposal", id: "proposal", reason: "Refresh context", restartable: { state: "stale", reason: "Agent already changed." } },
    ] }} />);
    const answer = screen.getByText("Answer completed.");
    const card = container.querySelector(".restart-agent-card");
    expect(card).not.toBeNull();
    expect(card?.closest(".activity-root")).toBeNull();
    expect((answer.compareDocumentPosition(card!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(true);
    expect(card).toHaveTextContent("Refresh context");
    expect(screen.getByRole("button", { name: "Restart agent" })).toBeDisabled();
  });

  const upload = (id: string, name: string, kind: "image" | "document", contentType: string) => ({
    id,
    name,
    contentType,
    sizeBytes: 2_048,
    kind,
    status: "committed" as const,
    uploaded: true,
    createdAt: "2026-07-17T10:00:00.000Z",
    contentUrl: `/api/v1/uploads/${id}/content`,
  });

  /**
   * A conversation read is served a preview of a large tool result, so a row
   * has to say so and be able to fetch the rest -- and the fetched message must
   * arrive as a NEW object, because assistant-ui caches its part conversions by
   * object identity.
   */
  function RepairableHarness({
    preview,
    whole,
    onRepair,
  }: {
    readonly preview: WebMessage;
    readonly whole: WebMessage;
    readonly onRepair: (toolCallId: string) => void;
  }) {
    const [message, setMessage] = useState(preview);
    return (
      <ToolCallRepairProvider
        repair={async (toolCallId) => {
          onRepair(toolCallId);
          setMessage(whole);
          return true;
        }}
      >
        <MessageHarness message={message} />
      </ToolCallRepairProvider>
    );
  }

  const truncatedToolMessage = (): WebMessage => ({
    ...assistantMessage("complete"),
    parts: [
      {
        type: "tool-call",
        toolCallId: "tool-big",
        toolName: "Exec",
        args: { command: "run" },
        result: "HEAD-".repeat(4),
        resultTruncated: true,
        resultBytes: 20 * 1_024,
        status: "complete",
      },
      { type: "text", text: "Done." },
    ],
  });

  it("keeps completed fallback attribution visible with its whole routing history", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      attribution: {
        requested: { model: "provider:primary", effort: "high" },
        attempted: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "max" },
        executed: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "max" },
        disposition: "fallback",
        transitions: [{ from: "provider:primary", to: "provider:fallback", reason: "overloaded" }],
        retries: [{ model: "provider:primary", retryIndex: 1, reason: "overloaded" }],
        truncated: true,
      },
    }} />);

    const summary = screen.getByText("Fallback: provider:primary → provider:fallback · overloaded");
    expect(summary).toBeVisible();
    expect(summary.closest("details")).toBeNull();
    expect(screen.getByText("Requested High → effective Max")).toBeVisible();
    expect(screen.getByText("Older routing entries were omitted.")).toBeInTheDocument();
  });

  it("leaves a settled run that did what it was asked without any attribution footer", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      attribution: {
        requested: { model: "provider:other", effort: "high" },
        attempted: { model: "provider:other", effort: "high", effectiveEffort: "high" },
        executed: { model: "provider:other", effort: "high", effectiveEffort: "high" },
        disposition: "requested",
        transitions: [],
        retries: [],
      },
    }} />);

    // The conversation is on provider:primary now; the transcript's route rule
    // already said so, so this older turn says nothing about its own model.
    expect(screen.queryByText("Ran with provider:other · High")).toBeNull();
    expect(screen.queryByText("Routing details")).toBeNull();
  });

  it("keeps attribution on a run whose effort the provider did not honour", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      attribution: {
        requested: { model: "provider:other", effort: "high" },
        attempted: { model: "provider:other", effort: "high", effectiveEffort: "max" },
        executed: { model: "provider:other", effort: "high", effectiveEffort: "max" },
        disposition: "requested",
        transitions: [],
        retries: [],
      },
    }} />);

    expect(screen.getByText("Ran with provider:other · High")).toBeVisible();
    expect(screen.getByText("Requested High → effective Max")).toBeVisible();
    expect(screen.getByText("Routing details")).toBeVisible();
  });

  it("keeps attribution on a retried run that stayed on the requested route", () => {
    const rendered = render(<MessageHarness message={{
      ...assistantMessage("complete"),
      attribution: {
        requested: { model: "provider:primary", effort: "high" },
        attempted: { model: "provider:primary", effort: "high", effectiveEffort: "high" },
        executed: { model: "provider:primary", effort: "high", effectiveEffort: "high" },
        disposition: "requested",
        transitions: [],
        retries: [{ model: "provider:primary", retryIndex: 1, reason: "overloaded" }],
      },
    }} />);

    expect(screen.getByText("Ran with provider:primary · High")).toBeVisible();
    expect(screen.getByText("Routing details")).toBeVisible();
    expect(rendered.container.querySelector("ol[aria-label='Provider retries']")?.textContent)
      .toContain("Retried provider:primary");
  });

  it("never claims an exhausted fallback run answered", () => {
    render(<MessageHarness message={{
      ...assistantMessage("failed"),
      attribution: {
        requested: { model: "provider:primary", effort: "high" },
        attempted: { model: "provider:fallback", effort: "xhigh", effectiveEffort: "xhigh" },
        disposition: "fallback",
        transitions: [{ from: "provider:primary", to: "provider:fallback" }],
        retries: [],
      },
    }} />);

    expect(screen.getByText("Fallback: provider:primary → provider:fallback · reason not reported")).toBeVisible();
    expect(screen.queryByText(/Ran with/u)).toBeNull();
  });

  it("says a tool result is a preview and loads the whole body on request", async () => {
    const repaired = vi.fn();
    const preview = truncatedToolMessage();
    const whole: WebMessage = {
      ...preview,
      parts: [
        {
          type: "tool-call",
          toolCallId: "tool-big",
          toolName: "Exec",
          args: { command: "run" },
          result: "WHOLE-BODY",
          status: "complete",
        },
        { type: "text", text: "Done." },
      ],
    };
    render(<RepairableHarness preview={preview} whole={whole} onRepair={repaired} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    fireEvent.click(screen.getByText("Exec").closest("summary")!);
    expect(screen.getByText("Preview only, 20,480 chars.")).toBeVisible();
    expect(screen.queryByText('"WHOLE-BODY"')).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Load full output" }));
    expect(repaired).toHaveBeenCalledWith("tool-big");
    await screen.findByText('"WHOLE-BODY"');
    expect(screen.queryByText("Preview only, 20,480 chars.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load full output" })).toBeNull();
  });

  it("gives one control to a tool call whose input and output were both cut", () => {
    // The route returns the WHOLE part, so one round trip repairs both sides.
    // Two buttons for it read as two different fetches.
    const preview: WebMessage = {
      ...assistantMessage("complete"),
      parts: [
        {
          type: "tool-call",
          toolCallId: "tool-big",
          toolName: "Exec",
          args: { command: "run " },
          argsTruncated: true,
          argsBytes: 8_192,
          result: "HEAD-",
          resultTruncated: true,
          resultBytes: 20 * 1_024,
          status: "complete",
        },
        { type: "text", text: "Done." },
      ],
    };
    render(
      <ToolCallRepairProvider repair={async () => true}>
        <MessageHarness message={preview} />
      </ToolCallRepairProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    fireEvent.click(screen.getByText("Exec").closest("summary")!);
    expect(screen.getByText("Preview only, 8,192 chars.")).toBeVisible();
    expect(screen.getByText("Preview only, 20,480 chars.")).toBeVisible();
    expect(screen.getAllByRole("button", { name: "Load full output" })).toHaveLength(1);
  });

  it("states the preview without offering a load where there is no way to fetch one", () => {
    render(<MessageHarness message={truncatedToolMessage()} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    fireEvent.click(screen.getByText("Exec").closest("summary")!);
    expect(screen.getByText("Preview only, 20,480 chars.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Load full output" })).toBeNull();
  });

  it("ties canonical transcripts to audio without changing runtime/model or copied text", () => {
    const text = 'Keep the herbs.\n\nAudio transcript 1 ("recording.webm"):\nAdd basil.';
    const message: WebMessage = { ...userMessage, parts: [{ type: "text", text }], attachments: [upload("voice", "recording.webm", "document", "audio/webm")] };
    render(<MessageHarness message={message} />);
    expect(screen.getByText("Add basil.").closest(".voice-note")).not.toBeNull();
    expect(screen.getByText("Keep the herbs.")).toBeVisible();
    expect(document.body.textContent).not.toContain("Audio transcript 1");
    const content = convertWebMessage(message).content;
    expect(typeof content === "string" ? content : copyableMessageText(content)).toBe(text);
    expect(message.parts).toEqual([{ type: "text", text }]);
  });

  it("leaves transcript-like authored text unchanged without a matching audio attachment", () => {
    const text = 'Audio transcript 1 ("unmatched.ogg"):\nKeep this exact text.';
    render(<MessageHarness message={{ ...userMessage, parts: [{ type: "text", text }] }} />);
    expect(screen.getByText(/Audio transcript 1/)).toBeVisible();
    expect(document.querySelector(".voice-caption")).toBeNull();
  });

  it("shows sent images as a gallery and a sent document as a file row", () => {
    render(<MessageHarness message={{
      ...userMessage,
      attachments: [
        upload("one", "first.png", "image", "image/png"),
        upload("two", "brief.md", "document", "text/markdown"),
      ],
    }} />);

    const image = screen.getByRole("img", { name: "first.png" });
    expect(image).toHaveAttribute("src", "/api/v1/uploads/one/content");
    // An image is the content, so it must not also appear as a filed row.
    const rows = document.querySelectorAll(".message-attachments > .file-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAccessibleName("File attachment: brief.md");
    expect(document.querySelectorAll(".message-attachments .attachment-chip")).toHaveLength(0);
    expect(rows[0]!.querySelector(".file-title")).toHaveTextContent("brief.md");
    expect(rows[0]!.querySelector(".file-meta")).toHaveTextContent("Markdown · 2 KB");
    const download = screen.getByRole("link", { name: "Download brief.md" });
    expect(download).toHaveAttribute("href", "/api/v1/uploads/two/content");
    expect(download).toHaveAttribute("download", "brief.md");
    expect(rows[0]!.querySelector("img")).toBeNull();
  });

  it("opens a sent image full size and pages across the others", () => {
    render(<MessageHarness message={{
      ...userMessage,
      attachments: [
        upload("one", "first.png", "image", "image/png"),
        upload("two", "second.png", "image", "image/png"),
        upload("three", "third.png", "image", "image/png"),
      ],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "View second.png" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("2 / 3")).toBeVisible();

    fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(screen.getByRole("dialog")).getByText("3 / 3")).toBeVisible();
    // Paging wraps, so the set can be walked without hunting for the end.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Next image" }));
    expect(within(screen.getByRole("dialog")).getByText("1 / 3")).toBeVisible();

    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(within(screen.getByRole("dialog")).getByText("3 / 3")).toBeVisible();

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close image" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers no paging for a single image", () => {
    render(<MessageHarness message={{
      ...userMessage,
      attachments: [upload("one", "only.png", "image", "image/png")],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "View only.png" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).queryByRole("button", { name: "Next image" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Previous image" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Close image" })).toBeVisible();
  });

  it("shows the delivery state for live follow-up user messages", () => {
    render(<MessageHarness message={{ ...userMessage, liveInputStatus: "applied" }} />);

    expect(screen.getByText("Consumed by current run")).toBeVisible();

    render(<MessageHarness message={{ ...userMessage, id: "uncertain", liveInputStatus: "uncertain" }} />);
    expect(screen.getByText("Delivery uncertain — not retried")).toBeVisible();
  });

  it("renders a legacy Steered tool row without an inline marker as activity", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        {
          type: "tool-call",
          toolCallId: "live-input:follow-up-1",
          toolName: "↪️ Steered: “Use the API instead”",
          result: "Applied to current run",
          status: "complete",
        },
        { type: "text", text: "Done." },
      ],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    const toolName = screen.getByText("↪️ Steered: “Use the API instead”");
    expect(toolName).toBeVisible();
    // A settled call says nothing about being settled; a row stays quiet until
    // it fails.
    expect(screen.queryByText("done")).toBeNull();
    fireEvent.click(toolName.closest("summary")!);
    expect(screen.getByText('"Applied to current run"')).toBeVisible();
  });

  it("renders an applied steer inline with full text, splitting Activity and dropping the duplicate", () => {
    const steer = {
      type: "steer" as const,
      inputId: "input-1",
      messageId: "steered-user",
      text: "Use the API instead, with the full operator prose intact rather than a forty-character preview",
      quote: { text: "the sync approach", messageId: "assistant-source" },
    };
    const applied: WebMessage = {
      ...userMessage,
      id: "steered-user",
      liveInputStatus: "applied",
      parts: [{ type: "text", text: steer.text }],
    };
    render(<MessagesHarness messages={[
      applied,
      {
        ...assistantMessage("complete"),
        id: "assistant-steered",
        parts: [
          { type: "tool-call", toolCallId: "t1", toolName: "Read", args: {}, status: "complete" },
          steer,
          { type: "tool-call", toolCallId: "t2", toolName: "Write", args: {}, status: "complete" },
          { type: "text", text: "Done." },
        ],
      },
    ]} />);

    // The standalone bubble is gone; the inline one carries the full text.
    expect(screen.queryByText("Steering current run…")).toBeNull();
    expect(screen.queryByText("Consumed by current run")).toBeNull();
    const inline = screen.getByRole("group", { name: "Steered follow-up" });
    expect(within(inline).getByText(steer.text)).toBeVisible();
    expect(within(inline).getByText("the sync approach")).toBeVisible();
    // Nothing decorates the operator's own prose: no glyph, no status line.
    expect(within(inline).queryByText(/↪️/u)).toBeNull();
    expect(screen.queryByText(/Steered:/u)).toBeNull();
    // One tool call per band: the steer split Activity in two.
    const bands = screen.getAllByRole("button", { name: "Activity" });
    expect(bands).toHaveLength(2);
    expect(bands[0]).toHaveTextContent("1 step");
    expect(bands[1]).toHaveTextContent("1 step");
    for (const band of bands) fireEvent.click(band);
    expect(screen.getByText("Read")).toBeVisible();
    expect(screen.getByText("Write")).toBeVisible();
    expect(screen.getByText("Done.")).toBeVisible();
  });

  it("renders two steers in one turn as two ordered bubbles splitting Activity into three bands", () => {
    const steers = [
      { type: "steer" as const, inputId: "input-1", messageId: "steered-user-1", text: "Use the API instead" },
      { type: "steer" as const, inputId: "input-2", messageId: "steered-user-2", text: "And keep the retry budget" },
    ];
    const applied = steers.map((steer): WebMessage => ({
      ...userMessage,
      id: steer.messageId,
      liveInputStatus: "applied",
      parts: [{ type: "text", text: steer.text }],
    }));
    render(<MessagesHarness messages={[
      ...applied,
      {
        ...assistantMessage("complete"),
        id: "assistant-steered-twice",
        parts: [
          { type: "tool-call", toolCallId: "t1", toolName: "Read", args: {}, status: "complete" },
          steers[0]!,
          { type: "tool-call", toolCallId: "t2", toolName: "Write", args: {}, status: "complete" },
          steers[1]!,
          { type: "tool-call", toolCallId: "t3", toolName: "Bash", args: {}, status: "complete" },
          { type: "text", text: "Done." },
        ],
      },
    ]} />);

    expect(screen.queryByText("Steering current run…")).toBeNull();
    expect(screen.queryByText(/Steered:/u)).toBeNull();
    const inline = screen.getAllByRole("group", { name: "Steered follow-up" });
    expect(inline.map((bubble) => bubble.textContent)).toEqual(steers.map((steer) => steer.text));
    // Each steer's text appears exactly once: inline, never as a standalone bubble too.
    for (const steer of steers) expect(screen.getAllByText(steer.text)).toHaveLength(1);
    const bands = screen.getAllByRole("button", { name: "Activity" });
    expect(bands).toHaveLength(3);
    for (const band of bands) expect(band).toHaveTextContent("1 step");
    // Document order: band, bubble, band, bubble, band, answer.
    const order = [bands[0], inline[0], bands[1], inline[1], bands[2], screen.getByText("Done.")] as HTMLElement[];
    for (let index = 1; index < order.length; index += 1) {
      expect(order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("presents jobs once after transcript messages", () => {
    const jobMessage: WebMessage = {
      ...assistantMessage("complete"),
      id: "process-job-message",
      turnId: "turn-process-job",
      parts: [{ type: "process-job", job: processJob() }],
    };
    const rendered = render(<MessagesHarness messages={[
      { ...assistantMessage("complete"), id: "before-job", parts: [{ type: "reasoning", text: "Before job" }, { type: "text", text: "Started" }] },
      jobMessage,
      { ...assistantMessage("complete"), id: "after-job", parts: [{ type: "reasoning", text: "After job" }, { type: "text", text: "Done" }] },
    ]} />);

    expect(rendered.container.querySelectorAll(".message-assistant")).toHaveLength(2);
    expect(rendered.container.querySelectorAll(".activity-root")).toHaveLength(2);
    expect(rendered.container.querySelectorAll(".process-job-card")).toHaveLength(1);
    expect(rendered.container.querySelectorAll(".message-actions")).toHaveLength(2);
    const stack = rendered.container.querySelector(".process-job-stack")!;
    const lastMessage = rendered.container.querySelectorAll(".message-assistant").item(1);
    expect(lastMessage.compareDocumentPosition(stack) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stack.querySelector(".message-actions")).toBeNull();
  });

  it("uses the canonical terminal state but keeps deferred persistence bookkeeping out of the transcript", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        {
          type: "tool-call",
          toolCallId: "tool-history",
          toolName: "Bash",
          args: { command: "slow-command" },
          result: "bounded output",
          status: "failed",
          history: {
            persistence: "deferred",
            terminalState: "timeout",
            truncated: true,
            originalBytes: 30_000,
            retainedBytes: 16_000,
            artifactReferences: [{ id: "stha1_output", available: false }],
            untrusted: true,
          },
        },
        { type: "text", text: "The command timed out." },
      ],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    // The canonical terminal state names the failure tag, in place of a generic
    // "failed" the durable record can improve on.
    expect(screen.getByText("timeout")).toBeVisible();
    fireEvent.click(screen.getByText("Bash").closest("summary")!);
    expect(screen.queryByText("History")).toBeNull();
    expect(screen.queryByText(/sth1_result/u)).toBeNull();
    expect(screen.queryByText(/untrusted historical data/iu)).toBeNull();
  });

  it("surfaces a lost history record, because the tool's output is gone for good", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        {
          type: "tool-call",
          toolCallId: "tool-history-failed",
          toolName: "Bash",
          args: { command: "slow-command" },
          result: "bounded output",
          status: "complete",
          history: {
            recordId: "sth1_result",
            sequence: 2,
            persistence: "failed",
            errorCode: "history_writer_closed",
            untrusted: true,
          },
        },
        { type: "text", text: "The command finished." },
      ],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    fireEvent.click(screen.getByText("Bash").closest("summary")!);
    expect(
      screen.getByText("Tool history for this call was not saved (history_writer_closed)."),
    ).toBeVisible();
    expect(screen.queryByText(/sth1_result/u)).toBeNull();
  });

  it("preserves reasoning, tools, and answer order while keeping telemetry internal", () => {
    render(<MessageHarness message={assistantMessage("complete")} />);

    expect(screen.getByRole("button", { name: "Activity" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("note", { name: /Context compacted · ≈80k → ≈20k tokens · automatic/u })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    // A thought is a row like any other: its own preview, with no label
    // competing with the text that says what the model was working out.
    expect(screen.getByText("Inspect the real state.", {
      selector: ".activity-row-summary",
    })).toBeVisible();
    expect(screen.getByText("Inspect workspace")).toBeVisible();
    expect(screen.getByRole("note", { name: /Context compacted · ≈80k → ≈20k tokens · automatic/u })).toBeVisible();
    expect(screen.queryByText("Telemetry")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Token usage and cost")).not.toBeInTheDocument();
    expect(screen.getByText("The workspace is ready.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy response" }).parentElement).toHaveClass(
      "is-persistent",
    );
  });

  it("clusters repeated tools with step counts, previews, and failures under the turn window", () => {
    const calls: WebMessage["parts"] = ["one.md", "two.md", "three.md", "four.md"].map(
      (path, index) => ({
        type: "tool-call" as const,
        toolCallId: `read-${String(index)}`,
        toolName: "read_file",
        args: { path },
        result: index === 2 ? { error: "unreadable" } : { text: path },
        status: index === 2 ? "failed" as const : "complete" as const,
        executionMs: 100,
      }),
    );
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [...calls, { type: "text", text: "Finished." }],
    }} />);

    const header = screen.getByRole("button", { name: "Activity" });
    fireEvent.click(header);
    // The header is the turn's window, never the 400ms sum of the calls.
    expect(header).toHaveTextContent("4 steps \u00b7 12s");
    const clusterRow = screen.getByText("Read \u00d74").closest("summary")!;
    // The row keeps its own summed duration.
    expect(within(clusterRow).getByText("400ms")).toBeVisible();
    expect(screen.getByText("one.md, two.md +2")).toBeVisible();
    expect(screen.getByText("1 failed")).toBeVisible();

    fireEvent.click(clusterRow);
    expect(screen.getAllByText("read_file")).toHaveLength(4);
    fireEvent.click(screen.getAllByText("read_file")[2]!.closest("summary")!);
    expect(screen.getByText(/unreadable/u)).toBeVisible();
  });

  it("times the turn as one window, so thinking counts and parallel calls are not summed twice", () => {
    const slow = (id: string) => ({
      type: "tool-call" as const,
      toolCallId: id,
      toolName: "read_file",
      args: { path: `${id}.md` },
      result: { text: id },
      status: "complete" as const,
      executionMs: 5_000,
    });
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      createdAt: "2026-07-17T10:00:00.000Z",
      finishedAt: "2026-07-17T10:00:06.000Z",
      parts: [
        { type: "reasoning", text: "Read both." },
        slow("one"),
        slow("two"),
        { type: "text", text: "Done." },
      ],
    }} />);

    expect(screen.getByRole("button", { name: "Activity" })).toHaveTextContent("3 steps \u00b7 6s");
  });

  it("ticks while the turn runs and freezes at the recorded finish", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-17T10:00:03.000Z"));
    const running = {
      ...assistantMessage("running"),
      parts: assistantMessage("running").parts.slice(0, 2),
    };
    const { rerender } = render(<MessageHarness message={running} />);
    const open = () => screen.getByRole("button", { name: "Activity in progress" });
    expect(open()).toHaveTextContent("2 steps \u00b7 3s");
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(open()).toHaveTextContent("2 steps \u00b7 5s");

    // The runtime settles a message asynchronously, so the settled state is
    // awaited on real timers. The frozen figure comes from the two server
    // stamps, not from the clock; the settled fixture folds to one band of
    // reasoning + tool; the compaction divider is outside Activity.
    vi.useRealTimers();
    rerender(<MessageHarness message={{
      ...assistantMessage("complete"),
      finishedAt: "2026-07-17T10:00:05.400Z",
    }} />);
    const settled = await screen.findByRole("button", { name: "Activity" });
    expect(settled).toHaveTextContent("2 steps \u00b7 5s");
  });

  it("gives the clock to the band still open and counts steps on the rest", () => {
    const read = (id: string) => ({
      type: "tool-call" as const,
      toolCallId: id,
      toolName: "read_file",
      args: { path: `${id}.md` },
      result: { text: id },
      status: "complete" as const,
    });
    // Prose between two runs of work splits the turn into two Activity bands.
    render(<MessageHarness message={{
      ...assistantMessage("cancelled"),
      parts: [
        read("one"),
        { type: "text", text: "Checked the first half." },
        read("two"),
        read("three"),
      ],
    }} />);

    const triggers = screen.getAllByRole("button", { name: "Activity" });
    expect(triggers).toHaveLength(2);
    expect(triggers[0]).toHaveTextContent("1 step");
    expect(triggers[0]?.textContent).not.toContain("\u00b7");
    expect(triggers[1]).toHaveTextContent("2 steps \u00b7 12s");
  });

  it("shows steps only for a historical record with no finish stamp", () => {
    // A cancelled turn keeps arrival order: reasoning + tool form
    // the band (2 steps); compaction appears as a divider, then text follows.
    const { finishedAt: _omitted, ...legacy } = assistantMessage("cancelled");
    render(<MessageHarness message={legacy} />);

    const trigger = screen.getByRole("button", { name: "Activity" });
    expect(trigger).toHaveTextContent("2 steps");
    expect(trigger.textContent).not.toContain("\u00b7");
  });

  it("colours a cluster's dot by its own outcome, not by a member's", () => {
    const clusterOf = (failing: boolean): WebMessage["parts"] =>
      ["one.md", "two.md"].map((path, index) => ({
        type: "tool-call" as const,
        toolCallId: `${failing ? "bad" : "ok"}-${String(index)}`,
        toolName: "read_file",
        args: { path },
        result: failing && index === 1 ? { error: "unreadable" } : { text: path },
        status: failing && index === 1 ? "failed" as const : "complete" as const,
      }));
    const show = (failing: boolean) => render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [...clusterOf(failing), { type: "text", text: "Done." }],
    }} />);

    const settled = show(false);
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(settled.container.querySelector(".activity-row.is-complete")).toBeInTheDocument();
    expect(settled.container.querySelector(".activity-row.is-failed")).toBeNull();
    settled.unmount();

    // The failure class the cluster sets has to be the one the red rule matches;
    // when they disagreed a failed cluster kept a green dot.
    const broken = show(true);
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    const failed = broken.container.querySelector(".activity-row.is-failed");
    expect(failed).toBeInTheDocument();
    expect(failed?.querySelector(".activity-dot")).toBeInTheDocument();
    expect(within(failed as HTMLElement).getByText("1 failed")).toBeVisible();
  });

  it("shows no duration at all when the runtime reported none", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        {
          type: "tool-call",
          toolCallId: "solo",
          toolName: "inspect_workspace",
          args: { depth: 1 },
          result: { ok: true },
          status: "complete",
        },
        { type: "text", text: "Done." },
      ],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(screen.getByText("1 step")).toBeVisible();
    expect(screen.queryByText(/ms$/u)).toBeNull();
    expect(screen.queryByText(/0\.0s/u)).toBeNull();
  });

  it("keeps a settled turn's response prose between separate Activity blocks", () => {
    const { container } = render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        { type: "text", text: "Let me look at the inbox." },
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "read_inbox",
          args: {},
          result: { ok: true },
          status: "complete",
        },
        { type: "text", text: "Now the calendar." },
        {
          type: "tool-call",
          toolCallId: "tool-2",
          toolName: "read_calendar",
          args: {},
          result: { ok: true },
          status: "complete",
        },
        { type: "text", text: "Here is the summary." },
      ],
    }} />);

    expect(container.querySelectorAll(".activity-root")).toHaveLength(2);
    const answer = screen.getByText("Here is the summary.");
    expect(answer).toBeVisible();
    expect(answer.closest(".activity-root")).toBeNull();

    for (const text of ["Let me look at the inbox.", "Now the calendar."]) {
      expect(screen.getByText(text)).toBeVisible();
      expect(screen.getByText(text).closest(".activity-root")).toBeNull();
    }
    for (const button of screen.getAllByRole("button", { name: "Activity" })) fireEvent.click(button);
    const activity = container.querySelectorAll<HTMLElement>(".activity-root");
    expect(within(activity[0]!).getByText("Read inbox")).toBeVisible();
    expect(within(activity[1]!).getByText("Read calendar")).toBeVisible();
  });

  it("copies all response prose, without including activity", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        { type: "text", text: "Let me look at the inbox." },
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "read_inbox",
          args: {},
          result: { ok: true },
          status: "complete",
        },
        { type: "text", text: "Here is the summary." },
      ],
    }} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(writeText).toHaveBeenCalledWith("Let me look at the inbox.\n\nHere is the summary.");
    vi.unstubAllGlobals();
  });

  it("updates a live compaction row in place and marks a dangling row interrupted", async () => {
    const compaction = (status: "running" | "succeeded") => ({
      type: "telemetry" as const,
      event: "runtime_telemetry",
      data: {
        type: "runtime_telemetry",
        kind: "context_compaction",
        data: { operationId: "compact-live", status, sdk: "codex", trigger: "automatic" },
      },
    });
    const runningMessage: WebMessage = {
      ...assistantMessage("running"),
      parts: [{ type: "text", text: "Before compaction." }, compaction("running"),
        { type: "text", text: "After compaction." }],
    };
    const { rerender } = render(<MessageHarness message={runningMessage} />);

    const runningRow = screen.getByRole("note", { name: "Compacting context… · automatic" });
    expect(runningRow).toBeVisible();
    expect(screen.getByText("Before compaction.").compareDocumentPosition(runningRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    rerender(<MessageHarness message={{
      ...runningMessage,
      updatedAt: "2026-07-17T10:00:01.000Z",
      parts: [compaction("succeeded")],
    }} />);
    expect(await screen.findByRole("note", { name: "Context compacted · automatic" })).toBeVisible();
    expect(screen.queryByRole("note", { name: "Compacting context… · automatic" })).not.toBeInTheDocument();

    rerender(<MessageHarness message={{
      ...runningMessage,
      status: "interrupted",
      updatedAt: "2026-07-17T10:00:02.000Z",
    }} />);
    expect(await screen.findByRole("note", { name: "Context compaction interrupted · automatic" })).toBeVisible();
  });

  it("renders manual results after the answer and automatic results at their original positions outside Activity", () => {
    const telemetry = (status: string, trigger: string, reason?: string) => ({
      type: "telemetry" as const, event: "runtime_telemetry",
      data: { kind: "context_compaction", data: {
        status, trigger, reason, tokensBefore: 183_400, tokensAfter: 41_300,
      } },
    });
    render(<MessagesHarness messages={[
      { ...assistantMessage("complete"), parts: [
        { type: "text", text: "The answer is ready." }, telemetry("succeeded", "manual"),
      ] },
      { ...assistantMessage("complete"), id: "auto-skipped", parts: [
        { type: "text", text: "Before." }, telemetry("skipped", "automatic"), { type: "text", text: "After." },
      ] },
      { ...assistantMessage("complete"), id: "auto-failed", parts: [telemetry("failed", "overflow", "synthetic-provider-detail")] },
      { ...assistantMessage("complete"), id: "model-changed", parts: [telemetry("skipped", "manual", "model_changed")] },
    ]} />);
    const rows = screen.getAllByRole("note");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveAccessibleName("Context compacted · ≈183.4k → ≈41.3k tokens · manual");
    expect(within(rows[0]!).getByText("Context compacted")).toHaveAttribute("title", expect.stringContaining("≈183.4k → ≈41.3k tokens"));
    expect(rows[0]).toHaveTextContent(/^Context compacted$/);
    expect(screen.getByText("The answer is ready.").compareDocumentPosition(rows[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rows[1]).toHaveAccessibleName("Context compaction skipped · automatic");
    expect(rows[1]!.compareDocumentPosition(screen.getByText("After.")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Automatic compaction before the final answer stays in place; manual stays after.
    expect(rows[2]).toHaveAccessibleName("Context compaction failed · automatic");
    expect(rows[2]).not.toHaveTextContent("tokens");
    expect(rows[2]).not.toHaveTextContent("synthetic-provider-detail");
    expect(rows[3]).toHaveAccessibleName("Context compaction skipped · Model changed. · manual");
    expect(within(rows[3]!).getByText("Model changed.")).toBeVisible();
    expect(rows[3]).not.toHaveTextContent("tokens");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps manually collapsed Activity closed as tools arrive and lets it reopen while running", async () => {
    const runningMessage: WebMessage = {
      ...assistantMessage("running"),
      parts: [
        { type: "reasoning", text: "Still reasoning" },
        {
          type: "tool-call",
          toolCallId: "tool-1",
          toolName: "first_completed_tool",
          args: {},
          result: { ok: true },
          status: "complete",
        },
      ],
    };
    const { rerender } = render(<MessageHarness message={runningMessage} />);

    const trigger = screen.getByRole("button", { name: "Activity in progress" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    rerender(
      <MessageHarness
        message={{
          ...runningMessage,
          updatedAt: "2026-07-17T10:00:01.000Z",
          parts: [
            ...runningMessage.parts,
            {
              type: "tool-call",
              toolCallId: "tool-2",
              toolName: "second_completed_tool",
              args: {},
              result: { ok: true },
              status: "complete",
            },
          ],
        }}
      />,
    );

    // Wait for the new tool to be counted before checking the disclosure state.
    const updatedTrigger = await waitFor(() => {
      const button = screen.getByRole("button", { name: "Activity in progress" });
      expect(button).toHaveTextContent("3 steps");
      expect(button).toHaveAttribute("aria-expanded", "false");
      return button;
    });
    fireEvent.click(updatedTrigger);
    expect(updatedTrigger).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Second completed tool")).toBeVisible();
  });

  it("renders a live sentence a thought interrupts as one block with no activity card", async () => {
    // The reported defect: "The" in one text block, a "." activity step, then
    // the rest of the sentence in a second block.
    render(
      <MessageHarness
        message={{
          ...assistantMessage("running"),
          parts: [
            { type: "text", text: "The" },
            { type: "reasoning", text: "." },
            { type: "text", text: " targeted search only surfaced invoice threads." },
          ],
        }}
      />,
    );

    expect(await screen.findByText("The targeted search only surfaced invoice threads.")).toBeVisible();
    // The content-free thought is not a step, and with nothing else to group
    // the band — and its "1 step" header — never renders.
    expect(screen.queryByRole("button", { name: /Activity/ })).not.toBeInTheDocument();
  });

  it("still groups a thought with real content into activity beside the joined sentence", async () => {
    render(
      <MessageHarness
        message={{
          ...assistantMessage("running"),
          parts: [
            { type: "text", text: "The" },
            { type: "reasoning", text: "Checking the inbox first" },
            { type: "text", text: " targeted search continues." },
          ],
        }}
      />,
    );

    expect(await screen.findByText("The targeted search continues.")).toBeVisible();
    expect(await screen.findByRole("button", { name: "Activity in progress" })).toBeVisible();
  });

  it.each(["complete", "failed", "cancelled", "interrupted"] as const)(
    "collapses activity when the parent message becomes %s and allows reopening",
    async (status) => {
      const runningMessage: WebMessage = {
        ...assistantMessage("running"),
        parts: [
          { type: "reasoning", text: "Still reasoning" },
          {
            type: "tool-call",
            toolCallId: "tool-1",
            toolName: "completed_tool",
            args: {},
            result: { ok: true },
            status: "complete",
          },
        ],
      };
      const { rerender } = render(<MessageHarness message={runningMessage} />);

      expect(screen.getByRole("button", { name: "Activity in progress" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );

      rerender(
        <MessageHarness
          message={{
            ...runningMessage,
            status,
            updatedAt: "2026-07-17T10:00:01.000Z",
          }}
        />,
      );

      const settledTrigger = await screen.findByRole("button", { name: "Activity" });
      expect(settledTrigger).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(settledTrigger);
      expect(settledTrigger).toHaveAttribute("aria-expanded", "true");
    },
  );
});

describe("message actions", () => {
  const replyImage = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    type: "attachment" as const,
    id,
    artifactId: `${id}-artifact`,
    name,
    mediaType: "image/png",
    sizeBytes: 2_048,
    integrityId: `sha256:${"a".repeat(64)}`,
    storedUrl: `/api/v1/uploads/${id}/content`,
    ...extra,
  });

  it("gathers a settled turn's generated images into one row below the answer", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        { type: "text", text: "Here are the covers." },
        replyImage("one", "first.png"),
        replyImage("two", "second.png"),
        { type: "text", text: "And a later one." },
        replyImage("three", "third.png"),
      ],
    }} />);

    // A settled turn is reordered before it is grouped: its last prose is the
    // answer and reply parts follow it, so images are contiguous however the
    // agent interleaved them, and there is exactly one row.
    const rows = document.querySelectorAll(".image-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.querySelectorAll(".image-tile")).toHaveLength(3);
    // Tiles are direct children, which is what the row's own styling relies on.
    expect(Array.from(rows[0]!.children).every((child) => child.classList.contains("image-tile"))).toBe(true);

    // None of them wears a file card.
    expect(screen.queryByRole("region", { name: "File attachment: first.png" })).toBeNull();
    expect(document.querySelectorAll(".file-row")).toHaveLength(0);
  });

  it("splits a running turn's images where prose still separates them", () => {
    render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [
        replyImage("one", "first.png"),
        replyImage("two", "second.png"),
        { type: "text", text: "And a later one." },
        replyImage("three", "third.png"),
      ],
    }} />);

    // A turn in flight keeps arrival order, so adjacency decides the layout the
    // same way it decides Activity bands: prose between two runs is a break.
    const rows = document.querySelectorAll(".image-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.querySelectorAll(".image-tile")).toHaveLength(2);
    expect(rows[1]!.querySelectorAll(".image-tile")).toHaveLength(1);
  });

  it("keeps the file card for an image in the row whose bytes never resolve", () => {
    vi.spyOn(api, "replyAttachmentContent").mockRejectedValue(new Error("offline"));
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        replyImage("one", "first.png"),
        // No durable copy and no capability: nothing can be displayed, so the
        // operator must still be offered the file.
        replyImage("two", "second.png", { storedUrl: undefined }),
      ],
    }} />);

    const row = document.querySelector(".image-row")!;
    expect(row.querySelectorAll(".image-tile")).toHaveLength(1);
    expect(screen.getByRole("region", { name: "File attachment: second.png" })).toBeVisible();
    expect(screen.getByText("Image · 2 KB")).toBeVisible();
  });

  it("renders one stacked process job while its rich reply siblings stay message-owned", () => {
    render(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [
        { type: "process-job", job: processJob(), responseText: "Completed normally." },
        { type: "text", text: "The background report is ready." },
        {
          type: "attachment",
          id: "job-attachment",
          artifactId: "job-artifact",
          name: "report.txt",
          mediaType: "text/plain",
          sizeBytes: 12,
          integrityId: `sha256:${"a".repeat(64)}`,
        },
        {
          type: "mcp_app",
          id: "11111111-1111-4111-8111-111111111111",
          invocationId: "11111111-1111-4111-8111-111111111111",
          connectionId: "job-connection",
          serverName: "widgets",
          toolName: "show_chart",
          resourceUri: "ui://widgets/chart",
          mediaType: "text/html;profile=mcp-app",
          protocolVersion: "2026-01-26",
          title: "Job chart",
        },
        { type: "failure", id: "job-failure", code: "artifact_missing", message: "File expired." },
      ],
    }} />);

    // Terminal history starts collapsed; rich siblings and their one copy
    // action remain in the message while the card lives outside that wrapper.
    expect(screen.queryByRole("button", { name: "Activity" })).toBeNull();
    expect(document.querySelectorAll(".message-assistant")).toHaveLength(1);
    expect(document.querySelectorAll(".message-actions")).toHaveLength(1);
    expect(screen.getByText("The background report is ready.")).toBeVisible();
    expect(screen.getByText("Background jobs: 1 done.")).toBeInTheDocument();
    openJobShelf();
    const stackToggle = screen.getByRole("button", { name: "Background job history" });
    expect(stackToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(stackToggle);
    const row = screen.getByRole("group", { name: "Exec background job succeeded" });
    expect(row).toHaveClass("process-job-card", "is-complete");
    expect(within(row).getByText("node worker.js --safe-summary")).toBeVisible();
    expect(within(row).getByText("Exec")).toBeVisible();
    expect(row.querySelector(".process-job-state")).toHaveTextContent("Done");
    expect(row.querySelector(".process-job-time")).toHaveTextContent("2s");
    expect(row).not.toHaveAttribute("open");
    expect(screen.getByText("Completed normally.")).not.toBeVisible();

    fireEvent.click(row.querySelector("summary")!);
    expect(screen.getByText("Completed normally.")).toBeVisible();
    expect(row.querySelector(".process-job-output")).toHaveTextContent("done");
    // Host-local spool paths are not part of the preview.
    expect(screen.queryByText(/stdout\.log/u)).toBeNull();

    expect(screen.getByRole("region", { name: "File attachment: report.txt" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Interactive app: Job chart" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("artifact_missing");
    expect(screen.getByRole("alert")).toHaveTextContent("File expired.");
  });

  it("renders causally attributed lifecycle rows in response Activity without duplicating the stack card", () => {
    const job = processJob();
    const origin: WebMessage = {
      ...assistantMessage("complete"),
      id: "origin",
      parts: [
        { type: "reasoning", text: "Prepare the background launch." },
        {
          type: "tool-call",
          toolCallId: "launch",
          toolName: "Exec",
          status: "complete",
          args: { command: "node worker.js --launch" },
          structuredResult: {
            schema: "mono-agent.process-job-start-receipt.v1",
            jobId: job.jobId,
            tool: "Exec",
            state: "running",
            startedAt: job.timestamps.startedAt,
          },
        },
        { type: "text", text: "The report is ready." },
      ],
    };
    const carrier: WebMessage = {
      ...origin,
      id: "card",
      parts: [{ type: "process-job", job }],
    };
    render(<MessagesHarness messages={[origin, carrier]} />);

    // The launch call folds into its start row: reasoning plus the two lifecycle
    // facts, not a second tool-call row beside the start.
    expect(screen.getByRole("button", { name: "Activity" })).toHaveTextContent("3 steps");
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    const started = screen.getByRole("group", { name: "Exec job started" });
    expect(started).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Exec job succeeded" })).toBeInTheDocument();
    expect(document.querySelectorAll(".process-job-event")).toHaveLength(2);
    expect(document.querySelectorAll(".message-assistant")).toHaveLength(1);
    expect(document.querySelectorAll(".message-actions")).toHaveLength(1);
    expect(screen.getByText("The report is ready.")).toBeVisible();
    expect(screen.getByText("Background jobs: 1 done.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Exec background job succeeded" })).toBeNull();
    // The surviving start row carries the launch arguments behind its disclosure.
    fireEvent.click(started.querySelector("summary")!);
    expect(within(started).getByText("Input")).toBeVisible();
    expect(within(started).getByText(/node worker\.js --launch/u)).toBeVisible();
    expect(within(started).getByText(job.jobId)).toBeInTheDocument();
  });

  it.each(["Agent", "AgentManage"] as const)("renders causally attributed lifecycle rows in response Activity without duplicating the stack card", (tool) => {
    const baseJob = processJob();
    const job = { ...baseJob, kind: "internal" as const, tool, instanceId: "helper", childStillBusy: false };
    const origin: WebMessage = {
      ...assistantMessage("complete"),
      id: "origin",
      parts: [
        { type: "reasoning", text: "Prepare the background launch." },
        {
          type: "tool-call",
          toolCallId: "launch",
          toolName: tool,
          status: "complete",
          args: { prompt: "Review the change across the repo", description: "Review the change" },
          structuredResult: {
            schema: "mono-agent.process-job-start-receipt.v1",
            jobId: job.jobId,
            tool,
            state: "running",
            startedAt: job.timestamps.startedAt,
          },
        },
        { type: "text", text: "The report is ready." },
      ],
    };
    const carrier: WebMessage = {
      ...origin,
      id: "card",
      parts: [{ type: "process-job", job }],
    };
    render(<MessagesHarness messages={[origin, carrier]} />);

    expect(screen.getByRole("button", { name: "Activity" })).toHaveTextContent("3 steps");
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    const started = screen.getByRole("group", { name: `${tool} job started` });
    expect(started).toBeInTheDocument();
    expect(screen.getByRole("group", { name: `${tool} job succeeded` })).toBeInTheDocument();
    expect(document.querySelectorAll(".process-job-event")).toHaveLength(2);
    expect(document.querySelectorAll(".message-assistant")).toHaveLength(1);
    expect(document.querySelectorAll(".message-actions")).toHaveLength(1);
    expect(screen.getByText("The report is ready.")).toBeVisible();
    expect(screen.getByText("Background jobs: 1 done.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: `${tool} background job succeeded` })).toBeNull();
    // A wall of prompt text folds into the start row instead of doubling it.
    fireEvent.click(started.querySelector("summary")!);
    expect(within(started).getByText("Input")).toBeVisible();
    expect(within(started).getByText(/Review the change across the repo/u)).toBeVisible();
  });

  it("keeps both tool-call rows when duplicated receipts make the pairing ambiguous", () => {
    const job = processJob();
    const receipt = {
      schema: "mono-agent.process-job-start-receipt.v1",
      jobId: job.jobId,
      tool: "Exec",
      state: "running",
      startedAt: job.timestamps.startedAt,
    } as const;
    const origin: WebMessage = {
      ...assistantMessage("complete"),
      id: "origin",
      parts: [
        {
          type: "tool-call",
          toolCallId: "launch-one",
          toolName: "Exec",
          status: "complete",
          args: { command: "first" },
          structuredResult: receipt,
        },
        {
          type: "tool-call",
          toolCallId: "launch-two",
          toolName: "Exec",
          status: "complete",
          args: { command: "second" },
          structuredResult: receipt,
        },
        { type: "text", text: "The report is ready." },
      ],
    };
    const carrier: WebMessage = {
      ...origin,
      id: "card",
      parts: [{ type: "process-job", job }],
    };
    render(<MessagesHarness messages={[origin, carrier]} />);

    // No unambiguous pairing, so no lifecycle row may claim either launch.
    // The two adjacent launches cluster as ordinary tool calls do.
    expect(screen.queryByRole("group", { name: "Exec job started" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Exec job succeeded" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(screen.getByText("Exec ×2")).toBeInTheDocument();
  });

  it("keeps a failed launch as its ordinary error tool-call row", () => {
    const job = processJob();
    const origin: WebMessage = {
      ...assistantMessage("complete"),
      id: "origin",
      parts: [
        {
          type: "tool-call",
          toolCallId: "launch",
          toolName: "Agent",
          status: "failed",
          args: { prompt: "Review the change" },
          structuredResult: {
            schema: "mono-agent.process-job-start-receipt.v1",
            jobId: job.jobId,
            tool: "Agent",
            state: "running",
            startedAt: job.timestamps.startedAt,
          },
        },
        { type: "text", text: "The launch was rejected." },
      ],
    };
    const carrier: WebMessage = {
      ...origin,
      id: "card",
      parts: [{
        type: "process-job",
        job: { ...job, kind: "internal" as const, tool: "Agent" as const, instanceId: "helper", childStillBusy: false },
      }],
    };
    render(<MessagesHarness messages={[origin, carrier]} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    // The error row survives next to the lifecycle facts it would otherwise fold into.
    expect(screen.getByText("failed")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Agent job started" })).toBeInTheDocument();
  });

  it("renders a job wake terminal row in place without a synthetic Steered row", () => {    const job = processJob();
    const wake: WebMessage = {
      ...assistantMessage("complete"),
      id: "wake",
      parts: [
        { type: "process-job-wake", jobId: job.jobId, deliveryKey: job.wake.deliveryKey, disposition: "steered" },
        { type: "text", text: "The job result is ready." },
      ],
    };
    const card: WebMessage = {
      ...wake,
      id: "card",
      parts: [{ type: "process-job", job }],
    };
    render(<MessagesHarness messages={[wake, card]} />);

    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(screen.getByRole("group", { name: "Exec job succeeded" })).toBeInTheDocument();
    expect(screen.queryByText(/Steered:/u)).toBeNull();
    expect(screen.getByText("The job result is ready.")).toBeVisible();
  });

  it("does not retain job-only copy chrome for hidden attribution but keeps exceptional attribution", async () => {
    const attributed: WebMessage = {
      ...assistantMessage("complete"),
      parts: [{ type: "process-job", job: processJob() }],
      attribution: {
        requested: { model: "provider:primary" },
        attempted: { model: "provider:primary" },
        executed: { model: "provider:primary" },
        disposition: "requested",
        transitions: [],
        retries: [],
      },
    };
    const rendered = render(<MessageHarness message={attributed} />);

    expect(rendered.container.querySelectorAll(".message-assistant")).toHaveLength(0);
    expect(rendered.container.querySelectorAll(".message-actions")).toHaveLength(0);
    expect(rendered.container.querySelectorAll(".process-job-stack")).toHaveLength(1);

    rendered.rerender(<MessageHarness message={{
      ...attributed,
      attribution: {
        ...attributed.attribution!,
        attempted: { model: "provider:fallback" },
        executed: { model: "provider:fallback" },
        disposition: "fallback",
        transitions: [{ from: "provider:primary", to: "provider:fallback", reason: "overloaded" }],
      },
    }} />);
    await act(async () => { await Promise.resolve(); });

    expect(rendered.container.querySelectorAll(".message-assistant")).toHaveLength(1);
    expect(rendered.container.querySelectorAll(".message-actions")).toHaveLength(1);
    expect(screen.getByText("Fallback: provider:primary → provider:fallback · overloaded")).toBeVisible();
    expect(rendered.container.querySelectorAll(".process-job-card")).toHaveLength(1);
  });

  it("polls one running job every second and stops after the terminal projection", async () => {
    vi.useFakeTimers();
    const complete = processJob();
    const running = processJob({
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    const threadJob = vi.spyOn(api, "threadJob")
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce(running)
      .mockResolvedValue(complete);
    render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: running }],
    }} />);

    await act(async () => { await Promise.resolve(); });
    expect(threadJob).toHaveBeenCalledTimes(1);
    expect(threadJob).toHaveBeenLastCalledWith("thread", running.jobId, expect.any(AbortSignal));
    openJobShelf();
    expect(screen.getByRole("group", { name: "Exec background job running" })).toHaveClass("is-running");
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(999);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("group", { name: "Exec background job succeeded" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Background job history" }));
    // A closed <details> is "not visible" to jest-dom; its state is in the class and name.
    expect(screen.getByRole("group", { name: "Exec background job succeeded" })).toHaveClass("is-complete");

    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(3);
  });

  it("dedupes repeated running projections to one card and one poller", async () => {
    const complete = processJob();
    const running = processJob({
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    const threadJob = vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
    const first = { ...assistantMessage("running"), id: "job-first", parts: [{ type: "process-job" as const, job: running }] };
    const second = { ...assistantMessage("running"), id: "job-second", parts: [{ type: "process-job" as const, job: running }] };

    const rendered = render(<MessagesHarness messages={[first, second]} />);
    await act(async () => { await Promise.resolve(); });

    expect(rendered.container.querySelectorAll(".process-job-card")).toHaveLength(1);
    expect(rendered.container.querySelectorAll(".message-assistant")).toHaveLength(0);
    expect(threadJob).toHaveBeenCalledTimes(1);
  });

  it("takes the mode in force when each round is scheduled, not when the job started", async () => {
    // A job runs for minutes. The bounds were read once when the loop opened,
    // so a switch made while the job was running did nothing for the rest of
    // it -- the console went on polling at full-mode intervals on a link its
    // operator had just told it was expensive. They are read when each round is
    // scheduled now, and the backoff already reached is clamped into the bounds
    // now in force rather than restarted.
    vi.useFakeTimers();
    const complete = processJob();
    const running = processJob({
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    const threadJob = vi.spyOn(api, "threadJob").mockResolvedValue(running);
    render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: running }],
    }} />);

    // Switched while the loop's opening read is still in flight, so the round
    // it schedules is the first one the new mode can govern.
    writeDataModeSetting("lean");
    await act(async () => { await Promise.resolve(); });
    expect(threadJob).toHaveBeenCalledTimes(1);

    // A full-mode round would have landed here.
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(2);
  });

  const runningJob = () => {
    const complete = processJob();
    return processJob({
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
  };

  const setVisibility = (state: "hidden" | "visible"): void => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  };

  it("stops polling a background job while the tab is hidden and asks again on return", async () => {
    vi.useFakeTimers();
    const running = runningJob();
    const threadJob = vi.spyOn(api, "threadJob").mockResolvedValue(running);
    render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: running }],
    }} />);

    await act(async () => { await Promise.resolve(); });
    expect(threadJob).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    // Nothing was on screen to update, so nothing was bought.
    expect(threadJob).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    await act(async () => { await Promise.resolve(); });
    expect(threadJob).toHaveBeenCalledTimes(2);
  });

  it("skips a poll round the store has already answered", async () => {
    vi.useFakeTimers();
    const running = runningJob();
    const threadJob = vi.spyOn(api, "threadJob").mockResolvedValue(running);
    const { rerender } = render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: running }],
    }} />);

    await act(async () => { await Promise.resolve(); });
    expect(threadJob).toHaveBeenCalledTimes(1);

    // Part-way through the interval, the delta stream delivers a fresh
    // projection of the same job. The poll that was about to ask the same
    // question has just been answered for free.
    await act(async () => { vi.advanceTimersByTime(600); });
    const started = { ...running, timestamps: { ...running.timestamps, startedAt: "2026-07-17T10:00:03.000Z" } };
    rerender(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: started }],
    }} />);
    // The external store publishes to the card on the next tick, not in the
    // commit that handed it the message.
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      vi.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(1);

    // A whole interval with nothing arriving on its own, so it asks.
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(threadJob).toHaveBeenCalledTimes(2);
  });

  it("takes a newer projection from the store without waiting for its own poll", async () => {
    const complete = processJob();
    const running = processJob({
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    // The poll never settles; only the store does.
    vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
    const { rerender } = render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: running }],
    }} />);
    openJobShelf();
    expect(screen.getByRole("group", { name: "Exec background job running" })).toHaveClass("is-running");

    rerender(<MessageHarness message={{
      ...assistantMessage("complete"),
      parts: [{ type: "process-job", job: complete, responseText: "Completed normally." }],
    }} />);
    await waitFor(() => expect(screen.getByText("Background jobs: 1 done.")).toBeInTheDocument());
    expect(screen.queryByRole("group", { name: "Exec background job succeeded" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Background job history" }));
    const settled = await screen.findByRole("group", { name: "Exec background job succeeded" });
    expect(settled.querySelector(".process-job-state")).toHaveTextContent("Done");
    expect(settled.querySelector(".process-job-time")).toHaveTextContent("2s");
  });

  it("uses a running process-job row as the turn's only progress affordance", () => {
    const complete = processJob();
    const running = processJob({
      state: "running",
      timestamps: { ...complete.timestamps, completedAt: null },
      wake: { ...complete.wake, state: "pending", attempts: 0, lastAttemptAt: null },
      exitCode: null,
      durationMs: null,
    });
    vi.spyOn(api, "threadJob").mockImplementation(() => new Promise(() => undefined));
    const { container } = render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{ type: "process-job", job: running }],
    }} />);

    // The row lives in the closed shelf: mounted and polling, but not shown.
    expect(screen.getByRole("group", { name: "Exec background job running", hidden: true })).toHaveClass(
      "process-job-card",
      "is-running",
    );
    expect(container.querySelectorAll(".process-job-card .process-job-glyph")).toHaveLength(1);
    expect(container.querySelectorAll(".activity-dot")).toHaveLength(0);
    expect(container.querySelectorAll(".thinking-indicator")).toHaveLength(0);
  });

  it("keeps the streaming indicator for ordinary and non-job activity endings", () => {
    const ordinary = render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [],
    }} />);
    expect(ordinary.container.querySelectorAll(".thinking-indicator")).toHaveLength(1);
    ordinary.unmount();

    const tool = render(<MessageHarness message={{
      ...assistantMessage("running"),
      parts: [{
        type: "tool-call",
        toolCallId: "tool-1",
        toolName: "inspect_workspace",
        args: {},
        result: { ok: true },
        status: "complete",
      }],
    }} />);
    expect(tool.container.querySelectorAll(".thinking-indicator")).toHaveLength(1);
    tool.unmount();


  });

  it.each(["succeeded", "failed", "cancelled"] as const)(
    "omits the empty message wrapper for a terminal %s process job",
    (state) => {
      const { container } = render(<MessageHarness message={{
        ...assistantMessage("running"),
        parts: [{ type: "process-job", job: processJob({ state }) }],
      }} />);

      expect(container.querySelectorAll(".thinking-indicator")).toHaveLength(0);
      expect(container.querySelectorAll(".message-assistant")).toHaveLength(0);
      expect(container.querySelectorAll(".message-actions")).toHaveLength(0);
      expect(container.querySelectorAll(".process-job-stack")).toHaveLength(1);
    },
  );

  it("keeps the copy action mounted before hover so revealing it cannot shift layout", () => {
    render(<MessageHarness message={userMessage} />);

    const copy = screen.getByRole("button", { name: "Copy message" });
    expect(copy).toBeInTheDocument();
    copy.focus();
    expect(copy).toHaveFocus();
  });

  it("renders a persisted quote separately from the authored message", () => {
    render(<MessageHarness message={{
      ...userMessage,
      quote: { text: "The earlier response", messageId: "assistant-source" },
    }} />);

    expect(screen.getByText("The earlier response")).toBeVisible();
    expect(screen.getByText("Inspect this workspace.")).toBeVisible();
  });
});

const markdownMessage = (text: string): WebMessage => ({
  ...assistantMessage("complete"),
  parts: [{ type: "text", text }],
});

const ALIGNED_TABLE = "| Agent | Status |\n| --- | ---: |\n| alpha | ready |\n";

describe("conversation references", () => {
  const id = "b767ba48-049c-4107-8a11-22058763d286";
  const raw = `web:${id.toUpperCase()}#2030-04-15`;
  const other = "web:ce043c84-ba26-42a1-85db-7de46b2e68f4";

  it("keeps selectable raw prose and only opens loaded references, including inline code", () => {
    const text = `Compare ${raw} with ${other}.`;
    const { container } = render(<MessagesHarness messages={[
      { ...userMessage, parts: [{ type: "text", text }] },
      markdownMessage(`See \`${raw}\` or [${raw}](https://example.test).\n\n\`\`\`\n${raw}\n\`\`\``),
    ]} />);
    const [user, assistant] = screen.getAllByRole("button", { name: "Planting plan" });
    expect(user).toHaveAttribute("title", raw);
    expect(assistant).toHaveTextContent(raw);
    expect(container.querySelector(".message-user .markdown")?.textContent).toBe(text);
    expect(screen.getByRole("link")).toHaveTextContent(raw);
    expect(container.querySelector("pre code")).toHaveTextContent(raw);
    const fallback = screen.getByRole("note", { name: "Conversation ce043c84" });
    expect(fallback).toHaveAttribute("title", other);
    fireEvent.click(fallback);
    expect(consoleStoreMock.current.selectThread).not.toHaveBeenCalled();
    fireEvent.click(assistant!);
    expect(consoleStoreMock.current.selectThread).toHaveBeenCalledWith(id);
  });

  it("also recognizes references in an applied user follow-up without parsing its formatting", () => {
    render(<MessageHarness message={{ ...assistantMessage("complete"), parts: [
      { type: "steer", inputId: "input", messageId: "follow-up", text: `**Use** ${raw}` },
      { type: "text", text: "Done." },
    ] }} />);
    const followUp = screen.getByRole("group", { name: "Steered follow-up" });
    expect(followUp.textContent).toBe(`**Use** ${raw}`);
    expect(within(followUp).getByRole("button", { name: "Planting plan" })).toBeVisible();
  });

  it("renders chips without substituting a title in the draft or submission", async () => {
    consoleStoreMock.current.selectedThreadId = "thread";
    const onNew = vi.fn(async (_message: unknown) => undefined);
    render(<MessagesHarness messages={[userMessage]} onNew={onNew} withComposer />);
    const input = screen.getByRole("combobox", { name: "Message" });
    const text = `Compare ${raw} and ${other}.`;
    changeComposer(input, text);
    expect(within(input).getByText("Planting plan")).toBeVisible();
    expect(within(input).getByText("Conversation ce043c84")).toBeVisible();
    expect(composerValue(input)).toBe(text);
    flushComposerDrafts();
    expect(readComposerDraft("fixture-agent", "thread")).toBe(text);
    expect(localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toContain(text);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onNew).toHaveBeenCalledOnce());
    expect(onNew.mock.calls[0]?.[0]).toMatchObject({ role: "user", content: [{ type: "text", text }] });
  });
});

describe("GitHub-Flavored Markdown rendering", () => {
  it("renders a pipe table as a real table inside a focusable scroll wrapper", () => {
    render(<MessageHarness message={markdownMessage(ALIGNED_TABLE)} />);

    const table = screen.getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Agent" })).toBeVisible();
    expect(within(table).getByRole("cell", { name: "ready" })).toBeVisible();
    expect(screen.queryByText(/\| Agent \| Status \|/)).not.toBeInTheDocument();

    expect(table.parentElement).toHaveClass("markdown-table");
    expect(table.parentElement).toHaveAttribute("tabindex", "0");
  });

  // Alignment arrives as an inline style, which outranks the stylesheet's
  // default `text-align: left` on its own. Assert it so a renderer upgrade that
  // switches back to the presentational `align` attribute cannot silently drop
  // alignment behind that default.
  it("keeps GFM column alignment", () => {
    render(<MessageHarness message={markdownMessage(ALIGNED_TABLE)} />);

    expect(screen.getByRole("columnheader", { name: "Status" })).toHaveStyle({ textAlign: "right" });
    expect(screen.getByRole("cell", { name: "ready" })).toHaveStyle({ textAlign: "right" });
    expect(screen.getByRole("columnheader", { name: "Agent" })).not.toHaveStyle({ textAlign: "right" });
  });

  it("renders task lists and strikethrough", () => {
    render(<MessageHarness message={markdownMessage("- [x] shipped\n- [ ] pending\n\n~~dropped~~\n")} />);

    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toBeChecked();
    expect(boxes[0]).toBeDisabled();
    expect(screen.getByText("dropped").tagName).toBe("DEL");
  });

  // Enabling GFM must not enable raw HTML: no rehype-raw is configured, so
  // markup in a reply stays escaped text and GFM's tagfilter never has to run.
  it("escapes raw HTML in a reply instead of rendering it", () => {
    render(<MessageHarness message={markdownMessage(
      "<img src=x onerror=\"alert(1)\"> and <b>bold</b>\n",
    )} />);

    expect(document.querySelector(".markdown img")).toBeNull();
    expect(document.querySelector(".markdown b")).toBeNull();
    expect(screen.getByText(/<b>bold<\/b>/)).toBeVisible();
  });

  it("opens external autolinks outside the standalone console window", () => {
    render(<MessageHarness message={markdownMessage("See https://example.com for details.")} />);

    const link = screen.getByRole("link", { name: "https://example.com" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer noopener");
  });

  // A destination without a scheme is not thereby inside the console: the
  // browser resolves `//host` to another site.
  it("opens a protocol-relative link outside the console window, and keeps its own links in it", () => {
    render(<MessageHarness message={markdownMessage("[map](//example.com/map), [next](/?thread=next) and [top](#top).")} />);

    const away = screen.getByRole("link", { name: "map" });
    expect(new URL(away.getAttribute("href")!, document.baseURI).origin).not.toBe(window.location.origin);
    expect(away).toHaveAttribute("target", "_blank");
    expect(away).toHaveAttribute("rel", "noreferrer noopener");
    for (const name of ["next", "top"]) {
      expect(screen.getByRole("link", { name })).not.toHaveAttribute("target");
      expect(screen.getByRole("link", { name })).not.toHaveAttribute("rel");
    }
  });
});

const quickReplyMessage: WebMessage = {
  id: "choices-answer", threadId: "thread", role: "assistant", status: "complete",
  createdAt: "2026-09-23T10:00:00.000Z", updatedAt: "2026-09-23T10:00:01.000Z", attachments: [],
  parts: [{ type: "text", text: "Choose a next step." },
    { type: "reply_options", id: "choices", options: ["Review draft", "Keep going", "Try another approach"] }],
};
describe("non-blocking quick replies", () => {
  it.each(["", " \t\n"])("inserts into an empty-looking draft (%j), focuses it and saves it without sending", async (draft) => {
    consoleStoreMock.current.selectedThreadId = "thread";
    const onNew = vi.fn(async (_message: unknown) => undefined);
    const { unmount } = render(<MessagesHarness messages={[quickReplyMessage]} onNew={onNew} withComposer />);
    const input = screen.getByRole("combobox", { name: "Message" });
    changeComposer(input, draft);
    const button = screen.getByRole("button", { name: "Review draft" });
    fireEvent.click(button);
    await waitFor(() => expect(composerValue(input)).toBe("Review draft"));
    expect(input).toHaveFocus();
    expect(button).toBeEnabled();
    expect(onNew).not.toHaveBeenCalled();
    await waitFor(() => expect(readComposerDraft("fixture-agent", "thread")).toBe("Review draft"));
    flushComposerDrafts();
    expect(localStorage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)).toContain("Review draft");
    unmount();
    render(<MessagesHarness messages={[quickReplyMessage]} onNew={onNew} withComposer />);
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("Review draft"));
  });

  it("appends reusable choices to typed text and sends only the edited draft on Send", async () => {
    consoleStoreMock.current.selectedThreadId = "thread";
    const onNew = vi.fn(async (_message: unknown) => undefined);
    render(<MessagesHarness messages={[quickReplyMessage]} onNew={onNew} withComposer />);
    const input = screen.getByRole("combobox", { name: "Message" });
    changeComposer(input, "  My notes  \n ");
    const review = screen.getByRole("button", { name: "Review draft" });
    fireEvent.click(review);
    await waitFor(() => expect(composerValue(input)).toBe("  My notes\nReview draft"));
    fireEvent.click(screen.getByRole("button", { name: "Keep going" }));
    await waitFor(() => expect(composerValue(input)).toBe("  My notes\nReview draft\nKeep going"));
    fireEvent.click(review);
    await waitFor(() => expect(composerValue(input)).toBe("  My notes\nReview draft\nKeep going\nReview draft"));
    expect(onNew).not.toHaveBeenCalled();
    changeComposer(input, "My notes\nReview the draft today");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onNew).toHaveBeenCalledTimes(1));
    expect(onNew.mock.calls[0]?.[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "My notes\nReview the draft today" }] });
  });

  it("keeps settled choices usable while an assistant-only turn runs", async () => {
    consoleStoreMock.current.selectedThreadId = "thread";
    const wake = { ...assistantMessage("running"), id: "job-wake" };
    const onNew = vi.fn(async (_message: unknown) => undefined);
    render(<MessagesHarness messages={[quickReplyMessage, wake]} onNew={onNew} isRunning withComposer />);
    const button = screen.getByRole("button", { name: "Review draft" });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("Review draft"));
    expect(onNew).not.toHaveBeenCalled();
  });

  it("disables choices before settlement, after a later user message, and on thread switch", async () => {
    consoleStoreMock.current.selectedThreadId = "thread";
    const onNew = vi.fn(async (_message: unknown) => undefined);
    const { rerender } = render(<MessagesHarness messages={[{ ...quickReplyMessage, status: "running" }]} onNew={onNew} isRunning withComposer />);
    const choice = () => screen.getByRole("button", { name: "Review draft" });
    expect(choice()).toBeDisabled();
    rerender(<MessagesHarness messages={[quickReplyMessage]} onNew={onNew} withComposer />);
    await waitFor(() => expect(choice()).toBeEnabled());
    rerender(<MessagesHarness messages={[quickReplyMessage, userMessage]} onNew={onNew} withComposer />);
    await waitFor(() => expect(choice()).toBeDisabled());
    fireEvent.click(choice());
    consoleStoreMock.current.selectedThreadId = "another-thread";
    rerender(<MessagesHarness messages={[quickReplyMessage]} onNew={onNew} withComposer />);
    await waitFor(() => expect(choice()).toBeDisabled());
    fireEvent.click(choice());
    expect(composerValue(screen.getByRole("combobox", { name: "Message" }))).toBe("");
    expect(onNew).not.toHaveBeenCalled();
  });
});

describe("reply files written in place", () => {
  const PICTURE = "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a6b";
  const SECOND = "0a1b2c3d-0000-4000-8000-000000000002";
  const FILE = "0a1b2c3d-0000-4000-8000-000000000003";
  const UNPLACED = "0a1b2c3d-0000-4000-8000-000000000004";
  const reply = (id: string, name: string, mediaType: string, extra: Record<string, unknown> = {}) => ({
    type: "attachment" as const,
    id,
    artifactId: `${id}-artifact`,
    name,
    mediaType,
    sizeBytes: 6_144,
    integrityId: `sha256:${id.replaceAll("-", "").padEnd(64, "0")}`,
    storedUrl: `/api/v1/uploads/reply%3Amessage%3A${id}/content`,
    ...extra,
  });
  const files = [
    reply(PICTURE, "before.png", "image/png"),
    reply(SECOND, "after.png", "image/png"),
    reply(FILE, "latency.csv", "text/csv", { storedUrl: undefined, contentUrl: `/api/v1/threads/thread/messages/assistant-message/reply-attachments/${FILE}/content?expires=1234567890&token=${"a".repeat(43)}` }),
    reply(UNPLACED, "extra.png", "image/png"),
  ];
  const answer = (text: string, status: WebMessage["status"] = "complete", parts = files): WebMessage => ({
    ...assistantMessage(status),
    parts: [{ type: "text", text }, ...parts],
  });
  /** Block content inside phrasing content would be invalid HTML the parser rewrites. */
  const expectValidNesting = () => {
    for (const phrasing of document.querySelectorAll(".markdown p, .markdown td, .markdown th, .markdown li > span, .markdown button")) {
      expect(phrasing.querySelector("div, p, section, figure, ul, ol, table, blockquote")).toBeNull();
    }
    expect(document.querySelector(".markdown button button, .markdown a button")).toBeNull();
  };

  it("shows a reference alone on its line in place, and only unplaced files below the answer", () => {
    const { container } = render(<MessageHarness message={answer(
      `Settings, before and after:\n\n![Before](reply-part:${PICTURE}) ![After](reply-part:${SECOND})\n\nRaw samples:\n\n![Latency samples](reply-part:${FILE})\n\nDone.`,
    )} />);

    const markdown = container.querySelector(".markdown")!;
    // A real reference survives react-markdown's URL filter: the picture is the
    // durable copy, never the unknown scheme.
    const row = markdown.querySelector(".reply-block .image-row.reply-images")!;
    expect(Array.from(row.querySelectorAll("img"), (img) => [img.getAttribute("alt"), img.getAttribute("src")])).toEqual([
      ["Before", files[0]!.storedUrl],
      ["After", files[1]!.storedUrl],
    ]);
    expect(within(markdown as HTMLElement).getByRole("region", { name: "File attachment: latency.csv" })).toBeVisible();
    expect(within(markdown as HTMLElement).getByText("Latency samples")).toBeVisible();
    // Its kind and size, without the file name or the media type again.
    expect(within(markdown as HTMLElement).getByText("CSV · 6 KB")).toBeVisible();
    expect(within(markdown as HTMLElement).getByText("Latency samples")).toHaveAttribute("title", "latency.csv");
    // In order, between the prose that surrounds them.
    const text = markdown.textContent!;
    expect(text.indexOf("before and after")).toBeLessThan(text.indexOf("Raw samples"));
    expect(markdown.querySelector("img[src*='reply-part'], [src='']")).toBeNull();
    // Placed files leave the row below the answer; the unplaced one stays there.
    const below = Array.from(container.querySelectorAll(".assistant-content > .image-row img"), (img) => img.getAttribute("alt"));
    expect(below).toEqual(["extra.png"]);
    expect(container.querySelectorAll("section.file-row")).toHaveLength(1);
    expectValidNesting();
  });

  it("shows a lone picture at its own size rather than as a row", () => {
    const { container } = render(<MessageHarness message={answer(`![Before](reply-part:${PICTURE})`)} />);
    const single = container.querySelector(".reply-block > .reply-picture > .image-tile.is-single")!;
    expect(single.querySelector("img")).toHaveAttribute("src", files[0]!.storedUrl);
    expect(container.querySelector(".reply-block .image-row")).toBeNull();
  });

  it("keeps a reference in a sentence, a list, a quote and a table cell compact and valid", () => {
    const { container } = render(<MessageHarness message={answer([
      `In a sentence ![Before](reply-part:${PICTURE}) and a file ![Samples](reply-part:${FILE}) inline.`,
      "",
      `- listed ![After](reply-part:${SECOND}) here`,
      "",
      `> quoted ![Samples](reply-part:${FILE}) there`,
      "",
      "| Option | Preview |",
      "|---|---|",
      `| Cache | ![After](reply-part:${SECOND}) |`,
      "",
      `- ![Before](reply-part:${PICTURE})`,
      "",
      `> ![Samples](reply-part:${FILE})`,
    ].join("\n"))} />);

    const markdown = container.querySelector(".markdown")!;
    const sentence = markdown.querySelector("p")!;
    expect(sentence.querySelector("button.image-tile.is-thumb img")).toHaveAttribute("src", files[0]!.storedUrl);
    expect(within(sentence).getByRole("button", { name: /Samples/ })).toHaveClass("reply-chip");
    expect(markdown.querySelector("li .image-tile.is-thumb img")).toHaveAttribute("alt", "After");
    expect(markdown.querySelector("blockquote p .reply-chip")).not.toBeNull();
    expect(markdown.querySelector("td .image-tile.is-thumb img")).toHaveAttribute("alt", "After");
    // Alone on its line inside a list item and a quote, it is a block again.
    expect(markdown.querySelector("li > .reply-block .image-tile.is-single")).not.toBeNull();
    expect(markdown.querySelector("blockquote > .reply-block section.file-row")).not.toBeNull();
    expectValidNesting();
  });

  it("shows forged, missing and foreign ids as their titles, repeats a repeated one, and notes a failure quietly", () => {
    const { container } = render(<MessageHarness message={answer([
      `![Forged](reply-part:../../uploads/x) ![Missing](reply-part:${"f".repeat(8)}-0000-4000-8000-000000000009)`,
      "",
      "![Not attached](reply-part:failed-not_found)",
      "",
      `Twice: ![Before](reply-part:${PICTURE}) and ![Before again](reply-part:${PICTURE}).`,
    ].join("\n"), "complete", [files[0]!])} />);
    const markdown = container.querySelector(".markdown")!;

    expect(within(markdown as HTMLElement).getByText("Forged")).toBeVisible();
    expect(within(markdown as HTMLElement).getByText("Missing")).toBeVisible();
    expect(within(markdown as HTMLElement).getByRole("note")).toHaveTextContent("Couldn’t show “Not attached”: file not found");
    expect(markdown.querySelector(".reply-failed")).not.toBeNull();
    const repeated = Array.from(markdown.querySelectorAll("img"), (img) => img.getAttribute("src"));
    expect(repeated).toEqual([files[0]!.storedUrl, files[0]!.storedUrl]);
    // Nothing below the answer: the one file is placed, even twice.
    expect(container.querySelector(".assistant-content > .image-row")).toBeNull();
  });

  it("resolves an id only against its own message", () => {
    const other: WebMessage = { ...answer("Earlier.", "complete", [files[0]!]), id: "earlier-message" };
    const later: WebMessage = { ...answer(`Look: ![Before](reply-part:${PICTURE})`, "complete", []), id: "later-message" };
    const { container } = render(<MessagesHarness messages={[other, later]} />);
    const laterMarkdown = container.querySelectorAll(".message-assistant .markdown")[1]!;
    expect(laterMarkdown.querySelector("img")).toBeNull();
    expect(laterMarkdown).toHaveTextContent("Look: Before");
  });

  it("never requests a local-looking path; it pulses while the answer runs and is its title after", async () => {
    const request = vi.spyOn(globalThis, "fetch");
    const capability = vi.spyOn(api, "replyAttachmentContent");
    const { container, rerender } = render(<MessageHarness message={answer(
      "Drafting:\n\n![Latency chart](tmp/latency.png)\n\nand inline ![Notes](notes.md) too.", "running", [],
    )} />);
    // A running answer streams in smoothly; wait for the whole text.
    await waitFor(() => expect(container.querySelector(".reply-chip.is-pending")).toHaveTextContent("Notes"));
    expect(container.querySelector(".reply-pending")).toHaveTextContent("Latency chart");

    rerender(<MessageHarness message={answer(
      "Drafting:\n\n![Latency chart](tmp/latency.png)\n\nand inline ![Notes](notes.md) too.", "complete", [],
    )} />);
    await waitFor(() => expect(container.querySelector(".reply-pending, .is-pending")).toBeNull());
    expect(container.querySelector(".reply-block .reply-title")).toHaveTextContent("Latency chart");
    expect(container.querySelector("img")).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(capability).not.toHaveBeenCalled();
  });

  it("leaves other images to Markdown, as before", () => {
    const { container } = render(<MessageHarness message={answer("![Diagram](https://example.test/diagram.png)", "complete", [])} />);
    expect(container.querySelector(".markdown img")).toHaveAttribute("src", "https://example.test/diagram.png");
    expect(container.querySelector(".reply-block")).toBeNull();
  });

  it("hides a reference still arriving at the end of a running answer", async () => {
    const { container } = render(<MessageHarness message={answer("The chart is below ![Latency by rel", "running", [])} />);
    await waitFor(() => expect(container.querySelector(".markdown")).toHaveTextContent("The chart is below"));
    await new Promise((settle) => setTimeout(settle, 100));
    expect(container.querySelector(".markdown")!.textContent).not.toContain("Latency");
    expect(container.querySelector(".markdown")!.textContent).not.toContain("![");
  });

  it("shows durable pictures in a restored transcript that holds no capability", () => {
    // What this device stores: the durable path, never a signed URL.
    const restored = reply(PICTURE, "before.png", "image/png");
    expect("contentUrl" in restored).toBe(false);
    const { container } = render(<MessageHarness message={answer(`![Before](reply-part:${PICTURE})`, "complete", [restored])} />);
    expect(container.querySelector(".reply-block img")).toHaveAttribute("src", restored.storedUrl);
  });

  it.each([
    ["inside a link", `See [![Chart](reply-part:${PICTURE})](https://example.test/charts).`],
    ["in inline code", `Write \`![Chart](reply-part:${PICTURE})\` to place it.`],
    ["in a fenced block", `Example:\n\n\`\`\`markdown\n![Chart](reply-part:${PICTURE})\n\`\`\``],
    ["escaped", `\\![Chart](reply-part:${PICTURE})`],
  ])("keeps the file below the answer when its reference draws nothing (%s)", (_name, text) => {
    const { container } = render(<MessageHarness message={answer(text, "complete", [files[0]!])} />);
    // Drawn exactly once: below the answer, never lost and never in place.
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector(".markdown img")).toBeNull();
    expect(container.querySelector(".assistant-content > .image-row img")).toHaveAttribute("alt", "before.png");
  });

  it("keeps the title of a reference inside a link as the link's text", () => {
    const { container } = render(<MessageHarness message={answer(
      `See [![Chart](reply-part:${PICTURE})](https://example.test/charts).`, "complete", [files[0]!])} />);
    expect(container.querySelector(".markdown a")).toHaveTextContent("Chart");
  });

  it("draws a reference with a link title once, in place", () => {
    const { container } = render(<MessageHarness message={answer(
      `![Before](reply-part:${PICTURE} "tip")`, "complete", [files[0]!])} />);
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector(".reply-block img")).toHaveAttribute("src", files[0]!.storedUrl);
    expect(container.querySelector(".assistant-content > .image-row")).toBeNull();
  });

  it("copies an answer with only its reply files as titles, and a person's message exactly", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const written = [
      `See ![Before](reply-part:${PICTURE}) and ![Map](https://example.test/map.png).`,
      "",
      `Write \`![Chart](reply-part:${PICTURE})\` to place a file.`,
    ].join("\n");
    render(<MessagesHarness messages={[{ ...userMessage, parts: [{ type: "text", text: written }] }, answer(written)]} />);

    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(writeText).toHaveBeenLastCalledWith([
      "See Before and ![Map](https://example.test/map.png).",
      "",
      `Write \`![Chart](reply-part:${PICTURE})\` to place a file.`,
    ].join("\n"));

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(written));
    vi.unstubAllGlobals();
  });

  it("copies titles, not ids", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<MessageHarness message={answer(`See ![Before](reply-part:${PICTURE}) and ![Gone](reply-part:failed-limit).`)} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy response" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(writeText).toHaveBeenCalledWith("See Before and Gone.");
    vi.unstubAllGlobals();
  });
});
