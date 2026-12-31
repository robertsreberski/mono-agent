import type { StreamSubscriberState } from "../../execution/pi/events.js";
import type { RuntimeToolLifecycleEvent, RuntimeToolLifecycleSink } from "../../contracts/events.js";
type RecordedEvent = { type: string; message: { content: Array<{ type: string; text?: string; [key: string]: unknown }> }; [key: string]: unknown };
import { describe, expect, it } from "vitest";
import { createStreamSubscriber } from "../../execution/pi/events.js";
import { createToolLifecycleEventGate } from "../../runtime/tool-lifecycle.js";

function freshRunState(): StreamSubscriberState {
  return {
    assistantTexts: [],
    assistantThinking: [],
    textDeltaIndexes: new Set(),
    thinkingDeltaIndexes: new Set(),
    toolStartTimes: new Map(),
    toolApprovals: new Map(),
    turnCount: 0,
    toolResultsSeen: 0,
    lastToolName: null,
    maxTurnsHit: false,
    toolExecutionsThisTurn: 0,
    toolFailureThisTurn: false,
    structuredOutputCompletedThisTurn: false,
    structuredResult: null,
  };
}

function harnessDouble(): { calls: { aborts: number }; abort: () => void; getModel: () => { contextWindow: number }; getPromptCacheRequest?: () => { requestId: string; phase: string } } {
  const calls = { aborts: 0 };
  return {
    calls,
    abort: () => { calls.aborts += 1; },
    getModel: () => ({ contextWindow: 128_000 }),
  };
}

function driver(overrides: { toolLifecycleSink?: RuntimeToolLifecycleSink; abortSignal?: AbortSignal; maxTurns?: number; outputSchema?: unknown } = {}) {
  const runState = freshRunState();
  const emitted: RecordedEvent[] = [];
  const harness = harnessDouble();
  const gate = typeof overrides.toolLifecycleSink === "function"
    ? createToolLifecycleEventGate({
        sink: overrides.toolLifecycleSink,
        onEvent: (event) => emitted.push(event),
        abortSignal: overrides.abortSignal,
      })
    : undefined;
  const handler = createStreamSubscriber(runState, {
    onEvent: gate?.emit ?? ((event) => emitted.push(event)),
    options: {
      cwd: "/repo",
      maxTurns: overrides.maxTurns,
      outputSchema: overrides.outputSchema,
      toolLifecycleSink: overrides.toolLifecycleSink,
      abortSignal: overrides.abortSignal,
    },
    toolLimits: {},
    harness,
    sdk: "pi",
    model: "faux:m",
  });
  return { runState, emitted, harness, handler, flush: async () => await gate?.flush() };
}

const msgUpdate = (assistantMessageEvent: unknown) => ({ type: "message_update", assistantMessageEvent });

describe("createStreamSubscriber — text/thinking dedup", () => {
  it("streams a text delta and suppresses the matching text_end (same content index)", () => {
    const { runState, emitted, handler } = driver();
    handler(msgUpdate({ type: "text_delta", delta: "hel", contentIndex: 0 }));
    handler(msgUpdate({ type: "text_delta", delta: "lo", contentIndex: 0 }));
    handler(msgUpdate({ type: "text_end", content: "hello", contentIndex: 0 }));

    expect(runState.assistantTexts.join("")).toBe("hello");
    const textEvents = emitted.filter((e) => e.type === "assistant" && e.message.content[0]!.type === "text");
    // Two deltas emitted; the text_end is deduped because its index streamed.
    expect(textEvents.map((e) => e.message.content[0]!.text)).toEqual(["hel", "lo"]);
  });

  it("emits a text_end that never streamed as a delta (no matching index)", () => {
    const { runState, emitted, handler } = driver();
    handler(msgUpdate({ type: "text_end", content: "whole", contentIndex: 2 }));
    expect(runState.assistantTexts).toEqual(["whole"]);
    expect(emitted.filter((e) => e.type === "assistant")).toHaveLength(1);
  });

  it("dedups thinking the same way", () => {
    const { runState, emitted, handler } = driver();
    handler(msgUpdate({ type: "thinking_delta", delta: "hm", contentIndex: 0 }));
    handler(msgUpdate({ type: "thinking_end", content: "hm", contentIndex: 0 }));
    handler(msgUpdate({ type: "thinking_end", content: "fresh", contentIndex: 5 }));

    expect(runState.assistantThinking).toEqual(["hm", "fresh"]);
    const thinkingTexts = emitted
      .filter((e) => e.type === "assistant" && e.message.content[0]!.type === "thinking")
      .map((e) => e.message.content[0]!.text);
    expect(thinkingTexts).toEqual(["hm", "fresh"]);
  });
});

describe("createStreamSubscriber — exact context snapshots", () => {
  const completedAssistant = (overrides = {}) => ({
    id: "assistant-1",
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    usage: {
      input: 120,
      output: 15,
      cacheRead: 30,
      cacheWrite: 5,
      totalTokens: 170,
    },
    ...overrides,
  });

  it("correlates assistant usage with its payload request independently of compaction", () => {
    const { emitted, handler, harness } = driver();
    harness.getPromptCacheRequest = () => ({ phase: "assistant", requestId: "payload-1" });
    handler({ type: "message_end", message: completedAssistant() });
    expect(emitted.find((event) => event.type === "context_usage")).toMatchObject({ phase: "assistant", requestId: "payload-1", providerCostUsd: null });
    handler({ type: "message_end", message: completedAssistant({ usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0.2 } } }) });
    expect(emitted.filter((event) => event.type === "context_usage").at(-1)!.providerCostUsd).toBe(0.2);
  });

  it("emits the provider-counted request snapshot when each assistant message ends", () => {
    const { emitted, handler } = driver();

    handler({ type: "message_end", message: completedAssistant() });
    handler({
      type: "message_end",
      message: completedAssistant({
        id: "assistant-2",
        usage: { input: 60, output: 8, cacheRead: 10, cacheWrite: 2, totalTokens: 80 },
      }),
    });

    expect(emitted.filter((event) => event.type === "context_usage")).toEqual([
      expect.objectContaining({
        sdk: "pi",
        model: "faux:m",
        measurementId: "assistant-1",
        contextWindow: 128_000,
        costUsd: 0,
        costSource: "pi_usage",
        tokens: { input: 120, output: 15, cacheRead: 30, cacheCreation: 5, total: 170 },
      }),
      expect.objectContaining({
        measurementId: "assistant-2",
        tokens: { input: 60, output: 8, cacheRead: 10, cacheCreation: 2, total: 80 },
      }),
    ]);
    expect(emitted.filter((event) => event.type === "assistant_message_boundary")).toEqual([
      { type: "assistant_message_boundary", messageId: "assistant-1" },
      { type: "assistant_message_boundary", messageId: "assistant-2" },
    ]);
  });

  it("does not invent an assistant boundary for a tool-only message", () => {
    const { emitted, handler } = driver();
    handler({
      type: "message_end",
      message: completedAssistant({ content: [{ type: "toolCall", id: "tool-1", name: "Read", arguments: {} }] }),
    });
    expect(emitted.some((event) => event.type === "assistant_message_boundary")).toBe(false);
  });

  it("ignores Pi 0.85 message_end events for the user prompt", () => {
    const { emitted, handler } = driver();
    handler({
      type: "message_end",
      message: { role: "user", content: [{ type: "text", text: "current turn" }] },
    });
    expect(emitted).toEqual([]);
  });

  it("emits an assistant boundary for a reasoning-only native message", () => {
    const { emitted, handler } = driver();
    handler({
      type: "message_end",
      message: completedAssistant({ content: [{ type: "thinking", thinking: "Working it through" }] }),
    });
    expect(emitted.filter((event) => event.type === "assistant_message_boundary")).toEqual([
      { type: "assistant_message_boundary", messageId: "assistant-1" },
    ]);
  });

  it.each(["error", "aborted"])("does not report a %s assistant message as exact context", (stopReason) => {
    const { emitted, handler } = driver();

    handler({ type: "message_end", message: completedAssistant({ stopReason }) });

    expect(emitted.some((event) => event.type === "context_usage")).toBe(false);
  });
});

describe("createStreamSubscriber — tool lifecycle + timing", () => {
  it("keeps model-only stamps and transfer data out of raw events, updates and history before truncation", async () => {
    const stamp = "fa".repeat(32);
    const persisted: RuntimeToolLifecycleEvent[] = [];
    const { emitted, handler, flush } = driver({ toolLifecycleSink: async (event) => {
      persisted.push(event);
      return { persistence: "persisted", recordId: event.phase, sequence: persisted.length };
    } });
    const call = { toolName: "AgentManage", toolCallId: "inspect" };
    const args = { id: "helper", message: "private task", handoff: { from: stamp, decisions: ["private decision"] } };
    handler({ type: "tool_execution_start", ...call, args });
    handler({ type: "tool_execution_update", ...call, args, partialResult: { switchStamp: stamp } });
    const result = { content: [{ type: "text", text: `switchStamp: ${stamp}\nFictional receipt` }], details: {
      recovery: { switchStamp: stamp }, subagent: { switchStamp: stamp }, long: "x".repeat(8192),
    } };
    handler({ type: "tool_execution_end", ...call, result, isError: false });
    await flush();
    expect(persisted).toHaveLength(2);
    expect(JSON.stringify([emitted, persisted])).not.toMatch(/fafafafa|switchStamp|private task|private decision/u);
    expect(JSON.stringify(persisted)).toContain("Fictional receipt");
    expect(args.handoff.from).toBe(stamp);
    expect(result.content[0]!.text).toContain(stamp);
    expect(result.details.recovery.switchStamp).toBe(stamp);
  });

  it("keeps a fast sequential tool ordered behind a slow lifecycle sink", async () => {
    let releaseInvocation: () => void;
    const invocationReleased = new Promise<void>((resolvePromise) => { releaseInvocation = resolvePromise; });
    const persisted: string[] = [];
    const { emitted, handler, flush } = driver({
      toolLifecycleSink: async (event) => {
        persisted.push(`${event.phase}:${event.toolCallId}`);
        if (event.phase === "invocation") await invocationReleased;
        return { persistence: "persisted", recordId: `${event.phase}-${event.toolCallId}`, sequence: persisted.length };
      },
    });

    handler({ type: "tool_execution_start", toolName: "Read", toolCallId: "fast", args: {} });
    handler({ type: "tool_execution_end", toolName: "Read", toolCallId: "fast", result: "done", isError: false });
    expect(emitted).toEqual([]);
    releaseInvocation!();
    await flush();

    expect(persisted).toEqual(["invocation:fast", "result:fast"]);
    expect(emitted.map((event) => event.type)).toEqual(["assistant", "tool_timing", "user"]);
    expect(emitted[0]!.message.content[0]).toMatchObject({ type: "tool_use", id: "fast" });
    expect(emitted[2]!.message.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "fast" });
  });

  it("keeps a parallel batch in provider emission order while persistence is delayed", async () => {
    let releaseFirst: () => void;
    const firstReleased = new Promise<void>((resolvePromise) => { releaseFirst = resolvePromise; });
    const persisted: string[] = [];
    const { emitted, handler, flush } = driver({
      toolLifecycleSink: async (event) => {
        persisted.push(`${event.phase}:${event.toolCallId}`);
        if (persisted.length === 1) await firstReleased;
        return { persistence: "persisted", recordId: `${event.phase}-${event.toolCallId}`, sequence: persisted.length };
      },
    });

    handler({ type: "tool_execution_start", toolName: "Read", toolCallId: "A", args: {} });
    handler({ type: "tool_execution_start", toolName: "Read", toolCallId: "B", args: {} });
    handler({ type: "tool_execution_end", toolName: "Read", toolCallId: "A", result: "A done", isError: false });
    handler({ type: "tool_execution_end", toolName: "Read", toolCallId: "B", result: "B done", isError: false });
    expect(emitted).toEqual([]);
    releaseFirst!();
    await flush();

    expect(persisted).toEqual(["invocation:A", "invocation:B", "result:A", "result:B"]);
    expect(emitted.map((event) => event.type === "assistant"
      ? `use:${event.message.content[0]!.id}`
      : event.type === "user"
        ? `result:${event.message.content[0]!.tool_use_id}`
        : `timing:${event.tool_use_id}`)).toEqual([
      "use:A", "use:B", "timing:A", "result:A", "timing:B", "result:B",
    ]);
  });

  it("emits tool_use on start, tool_update on update, tool_timing + tool_result on end", () => {
    const { runState, emitted, handler } = driver();
    handler({ type: "tool_execution_start", toolName: "my_tool", toolCallId: "call-1", args: { a: 1 } });
    handler({ type: "tool_execution_update", toolName: "my_tool", toolCallId: "call-1", args: { a: 1 }, partialResult: "partial" });
    handler({ type: "tool_execution_end", toolName: "my_tool", toolCallId: "call-1", result: "final", isError: false });

    expect(runState.lastToolName).toBe("my_tool");
    expect(runState.toolResultsSeen).toBe(1);
    expect(emitted.some((e) => e.type === "assistant" && e.message.content[0]!.type === "thinking")).toBe(false);
    expect(emitted.some((e) => e.type === "assistant" && e.message.content[0]!.type === "tool_use" && e.message.content[0]!.id === "call-1")).toBe(true);
    expect(emitted.some((e) => e.type === "tool_update" && e.tool_use_id === "call-1")).toBe(true);
    const timing = emitted.find((e) => e.type === "tool_timing");
    expect(timing).toMatchObject({ tool_use_id: "call-1", name: "my_tool", is_error: false });
    expect(typeof timing!.execution_ms).toBe("number");
    const result = emitted.find((e) => e.type === "user");
    expect(result!.message.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "call-1", is_error: false });
    // toolStartTimes cleaned up after the timing event.
    expect(runState.toolStartTimes.has("call-1")).toBe(false);
  });

  it("does not count an errored tool result and marks the timing/result is_error", () => {
    const { runState, emitted, handler } = driver();
    handler({ type: "tool_execution_start", toolName: "t", toolCallId: "c", args: {} });
    handler({ type: "tool_execution_end", toolName: "t", toolCallId: "c", result: "boom", isError: true });
    expect(runState.toolResultsSeen).toBe(0);
    expect(emitted.find((e) => e.type === "tool_timing")!.is_error).toBe(true);
    expect(emitted.find((e) => e.type === "user")!.message.content[0]!.is_error).toBe(true);
  });

  it.each([
    {
      name: "branded channel-user",
      abortReason: { channelUserCancel: true, channel: "TUI" },
      rawFailureKind: "cancelled_shutdown",
      expectedFailureKind: "cancelled_user",
    },
    {
      name: "generic",
      abortReason: new Error("Cancelled by user."),
      rawFailureKind: "cancelled_user",
      expectedFailureKind: "cancelled",
    },
  ])("derives $name cancellation provenance from the host signal on Pi's trusted-cancelled path", async ({
    abortReason,
    rawFailureKind,
    expectedFailureKind,
  }) => {
    const abort = new AbortController();
    abort.abort(abortReason);
    const persisted: RuntimeToolLifecycleEvent[] = [];
    const { emitted, handler, flush } = driver({
      abortSignal: abort.signal,
      toolLifecycleSink: async (event) => {
        persisted.push(event);
        return { persistence: "persisted", recordId: "result-record", sequence: 1 };
      },
    });

    handler({
      type: "tool_execution_end",
      toolName: "t",
      toolCallId: "cancelled",
      result: {
        content: [{ type: "text", text: "cancelled" }],
        details: {
          outcome: {
            status: "error",
            code: "provider_cancelled",
            failureKind: rawFailureKind,
          },
        },
      },
      isError: true,
    });
    await flush();

    expect(emitted.find((event) => event.type === "user")!.message.content[0]!.tool_lifecycle).toEqual({
      state: "cancelled",
      failure_kind: "cancelled",
      detail_code: "abort_signal",
    });
    expect(persisted).toMatchObject([{
      phase: "result",
      state: "cancelled",
      failureKind: expectedFailureKind,
      detailCode: "abort_signal",
    }]);
  });

  it("copies structured file-change details onto the normalized tool_result block", () => {
    const { emitted, handler } = driver();
    const fileChange = {
      status: "completed",
      summary: { files: 1, added_lines: 2, removed_lines: 1, changed_lines: 3, unavailable_count: 0 },
      changes: [{ path: "/repo/notes.txt", kind: "update" }],
    };
    handler({ type: "tool_execution_start", toolName: "Write", toolCallId: "write-1", args: {} });
    handler({
      type: "tool_execution_end",
      toolName: "Write",
      toolCallId: "write-1",
      result: { content: [{ type: "text", text: "Successfully wrote notes.txt" }], details: { file_change: fileChange } },
      isError: false,
    });

    const result = emitted.find((e) => e.type === "user");
    expect(result!.message.content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "write-1",
      file_change: fileChange,
      is_error: false,
    });
  });

  it("copies only bounded non-sensitive outcome fields onto tool timing", () => {
    const { emitted, handler } = driver();
    handler({ type: "tool_execution_start", toolName: "WebFetch", toolCallId: "fetch-1", args: { url: "https://secret.example/path" } });
    handler({
      type: "tool_execution_end",
      toolName: "WebFetch",
      toolCallId: "fetch-1",
      result: {
        content: [{ type: "text", text: "done" }],
        details: {
          outcome: {
            status: "error",
            code: "http_error",
            backend: "static",
            signal: "SIGTERM",
            attempts: 2,
            maxRequestsPerRun: 4,
            requestsThisCall: 2,
            requestsUsed: 3,
            requestsRemaining: 1,
            bytes: 4096,
            exitCode: 7,
            statusCode: 503,
            contentKind: "html",
            charset: "utf-8",
            charsetSource: "header",
            extractionStage: "readability",
            renderReason: "sparse_html",
            redirectCount: 2,
            parserFailureCount: 1,
            retryable: true,
            cacheHit: false,
            truncated: true,
            timedOut: false,
            rendered: false,
            renderFailed: true,
            browserRecommended: true,
            retryAt: "2026-09-06T12:00:00.000Z",
            nextAction: "fetch_existing_sources",
            retryInRun: false,
            fallbackUsed: true,
            hadDecodingReplacement: false,
            url: "https://secret.example/path",
            query: "private query",
            command: "printenv",
          },
        },
      },
      isError: true,
    });

    const timing = emitted.find((event) => event.type === "tool_timing");
    expect(timing).toMatchObject({
      status: "error",
      code: "http_error",
      backend: "static",
      signal: "SIGTERM",
      attempts: 2,
      max_requests_per_run: 4,
      requests_this_call: 2,
      requests_used: 3,
      requests_remaining: 1,
      bytes: 4096,
      exit_code: 7,
      status_code: 503,
      content_kind: "html",
      charset: "utf-8",
      charset_source: "header",
      extraction_stage: "readability",
      render_reason: "sparse_html",
      redirect_count: 2,
      parser_failure_count: 1,
      retryable: true,
      cache_hit: false,
      truncated: true,
      timed_out: false,
      rendered: false,
      render_failed: true,
      browser_recommended: true,
      retry_at: "2026-09-06T12:00:00.000Z",
      next_action: "fetch_existing_sources",
      retry_in_run: false,
      fallback_used: true,
      had_decoding_replacement: false,
    });
    expect(timing).not.toHaveProperty("url");
    expect(timing).not.toHaveProperty("query");
    expect(timing).not.toHaveProperty("command");
  });

  it("emits no tool_timing when the end has no recorded start", () => {
    const { emitted, handler } = driver();
    handler({ type: "tool_execution_end", toolName: "t", toolCallId: "unseen", result: "x", isError: false });
    expect(emitted.some((e) => e.type === "tool_timing")).toBe(false);
  });
});

describe("createStreamSubscriber — turn counting + maxTurns stop", () => {
  it("increments turnCount on turn_end", () => {
    const { runState, handler } = driver();
    handler({ type: "turn_end", message: { stopReason: "endTurn" } });
    handler({ type: "turn_end", message: { stopReason: "endTurn" } });
    expect(runState.turnCount).toBe(2);
  });

  it("aborts and flags maxTurnsHit when the crossing turn ended to run more tools", () => {
    const { runState, harness, handler } = driver({ maxTurns: 1 });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(true);
    expect(harness.calls.aborts).toBe(1);
  });

  it.each(["mcp__mono-agent-restart-proposal__ProposeRestart", "SuggestReplies", "mcp__mono-agent-suggest-replies__SuggestReplies"])("blocks silence after %s and exempts a sole successful terminal silence", (toolName) => {
    const { runState, harness, handler } = driver({ maxTurns: 1 });
    runState.silentTurn = { soleCall: true, visibleContent: false, pendingQuestion: false,
      failed: false, accepted: true, completed: false };
    handler({ type: "tool_execution_start", toolName: "FinishSilently", toolCallId: "silent-1", args: {} });
    handler({ type: "tool_execution_end", toolName: "FinishSilently", toolCallId: "silent-1",
      result: { content: [{ type: "text", text: "Silent completion accepted." }],
        details: { tool: "FinishSilently", accepted: true } }, isError: false });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(false);
    expect(harness.calls.aborts).toBe(0);
    handler({ type: "tool_execution_end", toolName, toolCallId: "file-1",
      result: { content: [{ type: "text", text: "published" }] }, isError: false });
    expect(runState.silentTurn.visibleContent).toBe(true);
  });

  it("invalidates accepted silence on a later assistant continuation", () => {
    const { runState, handler } = driver();
    runState.silentTurn = { soleCall: true, visibleContent: false, pendingQuestion: false,
      failed: false, accepted: true, completed: false };
    handler({ type: "tool_execution_end", toolName: "FinishSilently", toolCallId: "silent-1",
      result: { content: [], details: { accepted: true } }, isError: false });
    expect(runState.silentTurn.completed).toBe(true);
    handler({ type: "message_start", runId: "run-1", message: { role: "assistant" } });
    expect(runState.silentTurn).toMatchObject({ accepted: false, completed: false });
  });

  it("allows a later silence after ordinary tool errors and refused silence", () => {
    const { runState, handler } = driver();
    runState.silentTurn = { soleCall: false, visibleContent: false, pendingQuestion: false,
      failed: false, accepted: false, completed: false };
    for (const name of ["Read", "FinishSilently"]) {
      handler({ type: "tool_execution_end", toolName: name, toolCallId: name,
        result: { content: [{ type: "text", text: "Error" }] }, isError: true });
    }
    expect(runState.silentTurn.failed).toBe(false);
  });

  it("blocks silence after a completed AskUser interaction", () => {
    const { runState, handler } = driver();
    runState.silentTurn = { soleCall: false, visibleContent: false, pendingQuestion: false,
      failed: false, accepted: false, completed: false };
    handler({ type: "tool_execution_end", toolName: "mcp__adapter_send_tools__AskUser", toolCallId: "ask-1",
      result: { content: [{ type: "text", text: "Answered" }] }, isError: false });
    expect(runState.silentTurn.visibleContent).toBe(true);
  });

  it("accepts a successful terminal StructuredOutput submission at the exact ceiling", () => {
    const { runState, harness, handler } = driver({ maxTurns: 1, outputSchema: { type: "object" } });
    handler({ type: "tool_execution_start", toolName: "StructuredOutput", toolCallId: "structured-1", args: { ok: true } });
    runState.structuredResult = { ok: true };
    handler({
      type: "tool_execution_end",
      toolName: "StructuredOutput",
      toolCallId: "structured-1",
      result: { content: [{ type: "text", text: "Structured output received." }], details: { ok: true } },
      isError: false,
    });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(false);
    expect(harness.calls.aborts).toBe(0);
  });

  it.each([
    ["failed StructuredOutput", { outputSchema: { type: "object" }, toolName: "StructuredOutput", isError: true }],
    ["ordinary tool", { outputSchema: { type: "object" }, toolName: "Read", isError: false }],
    ["same-named tool without a schema", { outputSchema: undefined, toolName: "StructuredOutput", isError: false }],
  ])("still stops for %s at the exact ceiling", (_label, fixture) => {
    const { runState, harness, handler } = driver({ maxTurns: 1, outputSchema: fixture.outputSchema });
    handler({ type: "tool_execution_start", toolName: fixture.toolName, toolCallId: "tool-1", args: {} });
    handler({
      type: "tool_execution_end",
      toolName: fixture.toolName,
      toolCallId: "tool-1",
      result: "done",
      isError: fixture.isError,
    });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(true);
    expect(harness.calls.aborts).toBe(1);
  });

  it("does not exempt a mixed turn containing successful StructuredOutput and a failed ordinary tool", () => {
    const { runState, harness, handler } = driver({ maxTurns: 1, outputSchema: { type: "object" } });
    handler({ type: "tool_execution_start", toolName: "StructuredOutput", toolCallId: "structured-1", args: {} });
    runState.structuredResult = { ok: true };
    handler({ type: "tool_execution_end", toolName: "StructuredOutput", toolCallId: "structured-1", result: "done", isError: false });
    handler({ type: "tool_execution_start", toolName: "Read", toolCallId: "read-1", args: {} });
    handler({ type: "tool_execution_end", toolName: "Read", toolCallId: "read-1", result: "failed", isError: true });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(true);
    expect(harness.calls.aborts).toBe(1);
  });

  it("does not carry a successful structured exemption into a later tool turn", () => {
    const { runState, harness, handler } = driver({ maxTurns: 2, outputSchema: { type: "object" } });
    handler({ type: "tool_execution_start", toolName: "StructuredOutput", toolCallId: "structured-1", args: {} });
    runState.structuredResult = { ok: true };
    handler({ type: "tool_execution_end", toolName: "StructuredOutput", toolCallId: "structured-1", result: "done", isError: false });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    handler({ type: "tool_execution_start", toolName: "Read", toolCallId: "read-1", args: {} });
    handler({ type: "tool_execution_end", toolName: "Read", toolCallId: "read-1", result: "done", isError: false });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(true);
    expect(harness.calls.aborts).toBe(1);
  });

  it("does not stop when the crossing turn ended for a non-tool reason", () => {
    const { runState, harness, handler } = driver({ maxTurns: 1 });
    handler({ type: "turn_end", message: { stopReason: "endTurn" } });
    expect(runState.maxTurnsHit).toBe(false);
    expect(harness.calls.aborts).toBe(0);
  });

  it("does not stop before the ceiling is crossed", () => {
    const { runState, harness, handler } = driver({ maxTurns: 3 });
    handler({ type: "turn_end", message: { stopReason: "toolUse" } });
    expect(runState.maxTurnsHit).toBe(false);
    expect(harness.calls.aborts).toBe(0);
  });
});

describe("request billing receipts", () => {
  function billed(usage: { input: number; cost?: number }, stopReason = "stop") {
    return { type: "message_end", message: { role: "assistant", stopReason, content: [],
      usage: { input: usage.input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: usage.input,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost ?? 0 } } } };
  }

  it("streams a provisional so-far receipt as each request ends, priced per request", () => {
    const runState = freshRunState();
    const emitted: Array<Record<string, unknown>> = [];
    const handler = createStreamSubscriber(runState, {
      onEvent: (event) => emitted.push(event),
      options: { cwd: "/repo" },
      toolLimits: {},
      harness: harnessDouble(),
      sdk: "pi",
      // A public catalog row whose long-input tier no single request crosses.
      model: "openai-codex:gpt-6.2-astra",
    });
    handler(billed({ input: 150_000, cost: 1.2 }));
    handler(billed({ input: 0 }, "error"));
    handler(billed({ input: 150_000 }));
    const receipts = emitted.filter((event) => event.type === "cost_accumulated");
    // The all-zero failure stub is no observation and emits nothing.
    expect(receipts).toHaveLength(2);
    // Every request so far is priced: the so-far amount is a number, marked
    // provisional until the final receipt certifies the run's total.
    expect(receipts.every((event) => event.provisional === true && !Object.hasOwn(event, "knownCostUsd"))).toBe(true);
    expect(receipts[0]?.cumulativeUsd).toBeCloseTo(1.2, 10);
    expect(receipts[1]?.cumulativeUsd).toBeCloseTo(2.4, 10);
    expect(receipts[1]?.tokens).toMatchObject({ input: 300_000 });
    expect(runState.streamBilling).toMatchObject({ requests: 2, unpriced: 0 });
  });

  it("keeps an unpriced request explicit unknown without a known floor", () => {
    const runState = freshRunState();
    const emitted: Array<Record<string, unknown>> = [];
    const handler = createStreamSubscriber(runState, { onEvent: (event) => emitted.push(event), options: { cwd: "/repo" },
      toolLimits: {}, harness: harnessDouble(), sdk: "pi", model: "faux:m" });
    handler(billed({ input: 10 }));
    const receipt = emitted.find((event) => event.type === "cost_accumulated");
    expect(receipt).toMatchObject({ provisional: true, cumulativeUsd: null });
    expect(receipt).not.toHaveProperty("knownCostUsd");
  });

  it("keeps a so-far receipt with an unpriced request explicit unknown with the priced part known", () => {
    const runState = freshRunState();
    const emitted: Array<Record<string, unknown>> = [];
    const handler = createStreamSubscriber(runState, { onEvent: (event) => emitted.push(event), options: { cwd: "/repo" },
      toolLimits: {}, harness: harnessDouble(), sdk: "pi", model: "faux:m" });
    handler(billed({ input: 10, cost: 0.3 }));
    handler(billed({ input: 10 }));
    const receipts = emitted.filter((event) => event.type === "cost_accumulated");
    expect(receipts[0]).toMatchObject({ provisional: true, cumulativeUsd: 0.3 });
    expect(receipts[1]).toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 0.3 });
  });
});
