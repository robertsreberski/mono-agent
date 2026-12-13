import { parseCompactionProgress } from "@mono-agent/contracts";
// Mid-run (checkpoint) compaction on the pi-native bridge.
//
// The first block drives the REAL AgentHarness through pi-ai's `fauxProvider`,
// so Pi's own checkpoint scheduling, `before_compaction` hook dispatch and
// durable commit all run: the only scripted part is the provider. That is the
// only way to prove the trigger fires BETWEEN tool/model rounds rather than once
// before the request.
//
// The second block drives the controller directly with a harness double to pin
// the cost guards (one attempt in flight, one evaluation per round, required
// fresh assistant progress and growth) without paying for four faux runs.

import type { AssistantMessage, Context, UserMessage } from "@earendil-works/pi-ai";
import type { CompactionRecordedPayload } from "../../contracts/runtime.js";
import type { PiOptions } from "../../execution/pi/types.js";
type FixtureMessage = UserMessage | ReturnType<typeof assistantMessage>;
type FixtureEntry = { type: string; id: string; parentId: string | null; timestamp: number; message: FixtureMessage };
type FixtureCompaction = { summary: string; tokensBefore: number; retainedTail: FixtureMessage[] };
type FixtureHook = (event: { reason: string; branchEntries: FixtureEntry[]; signal: AbortSignal }) => Promise<{ cancel?: boolean; compaction?: FixtureCompaction } | undefined>;
type CompactionEvent = { type: string; progress?: unknown; status: string; trigger: string; reason?: string; tokensAfter: number; tokensBefore: number; accounting: { midRun: boolean } };
type Warning = { warning_kind: string };
type CompactionSettings = { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { shouldCompact } from "../../engine/compaction-kit/compaction.js";
import { runReactiveCompaction } from "../../execution/pi/compaction/compaction-driver.js";
import { generateEngineTurnResponse } from "../../execution/pi/run.js";
import {
  createMidRunCompaction,
  midRunBaselineAdjustment,
  carriedBillingFor,
  midRunReserveTokens,
} from "../../execution/pi/compaction/mid-run-compaction.js";
import { buildHarnessSessionContext } from "../../engine/session-context.js";

// 30k characters ≈ 7.5k estimated tokens: two of these cross a 14k trigger, and
// neither one alone is large enough to make the retained tail unsummarizable.
const BULK = "lorem ipsum dolor sit amet ".repeat(1_600).slice(0, 40_000);

function fauxSetup(modelDef = {}) {
  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "faux-model", contextWindow: 30_000, maxTokens: 8_000, ...modelDef }],
    tokensPerSecond: undefined!,
  });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, model: faux.getModel() };
}

function runOptions({ model, models }: ReturnType<typeof fauxSetup>, overrides: Omit<Partial<PiOptions>, "onEvent"> & { onEvent?: (event: CompactionEvent) => unknown } = {}) {
  return {
    model: { provider: model.provider, model: model.id, reference: `${model.provider}:${model.id}` },
    piResolvedModel: model,
    piResolvedModels: models,
    effort: "none",
    allowedTools: [],
    ...overrides,
  };
}

describe("pi-native mid-run compaction (real harness)", () => {
  it("compacts between tool rounds once the growing transcript crosses the trigger", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-midrun-"));
    writeFileSync(join(root, "notes.txt"), "notes\n");
    try {
      const setup = fauxSetup();
      const summaryPrompts: Context[] = [];
      setup.faux.setResponses([
        fauxAssistantMessage([fauxText(BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]),
        fauxAssistantMessage([fauxText(BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-2" })]),
        (context) => {
          summaryPrompts.push(context);
          return fauxAssistantMessage([fauxText("## Goal\nSummarized earlier rounds.")]);
        },
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const events: CompactionEvent[] = [];
      const recorded: CompactionRecordedPayload[] = [];

      const result = await generateEngineTurnResponse("system", runOptions(setup, {
        cwd: root,
        allowedTools: ["Read"],
        messages: [{ role: "user", content: "read the notes twice" }],
        onEvent: (event: CompactionEvent) => events.push(event),
        onCompactionRecorded: (row: CompactionRecordedPayload) => recorded.push(row),
        runId: "run-midrun",
      }));

      expect(result.error).toBeNull();
      expect(result.text).toBe("done");

      // Exactly one compaction, and it is a summary request issued INSIDE the
      // prompt: two assistant rounds + one summary + the final assistant.
      const compactionEvents = events.filter((event) => event?.type === "context_compaction");
      expect(compactionEvents.map((event) => event.status)).toEqual(["running", "succeeded"]);
      expect(compactionEvents[0]!.trigger).toBe("proactive");
      const progress = events.filter(event => event.type === "context_compaction_progress");
      expect(progress.map(event => parseCompactionProgress(event.progress)?.stage)).toEqual(["prepare", "summarize", "validate", "save"]);
      expect(events.indexOf(progress.at(-1)!)).toBeLessThan(events.indexOf(compactionEvents[1]!));
      expect(compactionEvents[1]!.accounting.midRun).toBe(true);
      expect(compactionEvents[1]!.tokensAfter).toBeLessThan(compactionEvents[1]!.tokensBefore);
      expect(summaryPrompts).toHaveLength(1);
      expect(setup.faux.state.callCount).toBe(4);
      expect(recorded).toEqual([expect.objectContaining({
        trigger: "proactive",
        provider_kind: "pi",
        task_run_id: "run-midrun",
        status: "succeeded",
      })]);

      // The compaction happened mid-prompt, so it must not have been reported as
      // the pre-request proactive pass and must not have started a second run.
      expect(result.capabilitiesUsed.context_compaction_applied).toBe(true);
      expect(events.filter((event) => event?.type === "provider_request_started")).toHaveLength(1);
      expect((result.runtimeWarnings || []).map((warning: Warning) => warning.warning_kind))
        .not.toContain("live_input_correlation_invalid");

      // Accounting: the first round's assistant message was summarized out of
      // the transcript, but its tokens were still billed to this run. Both
      // bulk outputs (~7.5k estimated tokens each) must still be accounted for.
      expect(result.usage.output_tokens).toBeGreaterThan(19_000);
      expect(result.usage.cache_write_tokens).not.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps request-only budget notes out of the compaction summary", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-midrun-"));
    writeFileSync(join(root, "notes.txt"), "notes\n");
    try {
      const setup = fauxSetup();
      const summaryPrompts: Context[] = [];
      const requests: Context[] = [];
      setup.faux.setResponses([
        fauxAssistantMessage([fauxText(BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]),
        fauxAssistantMessage([fauxText(BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-2" })]),
        (context) => { summaryPrompts.push(structuredClone(context)); return fauxAssistantMessage([fauxText("## Goal\nSummarized earlier rounds.")]); },
        (context) => { requests.push(structuredClone(context)); return fauxAssistantMessage([fauxText("done")]); },
      ]);
      const result = await generateEngineTurnResponse("system", runOptions(setup, {
        cwd: root, allowedTools: ["Read"], maxTurns: 3,
        messages: [{ role: "user", content: "read the notes twice" }],
        turnBudget: { deadlineAt: Date.now() + 3_600_000, limitedBy: "turn_timeout" },
      }));
      expect(result).toMatchObject({ error: null, text: "done" });
      expect(summaryPrompts).toHaveLength(1);
      expect(JSON.stringify(summaryPrompts)).not.toMatch(/Host budget note/u);
      // The noted result now lives in the checkpoint's retained tail, which is
      // not a current journal entry: the note is dropped, never copied forward.
      expect(requests).toHaveLength(1);
      expect(JSON.stringify(requests)).not.toMatch(/Host budget note/u);
      expect(JSON.stringify(requests)).toContain("call-2");
      expect(JSON.stringify(result.events)).not.toMatch(/Host budget note/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not compact when the run stays below the trigger", async () => {
    const setup = fauxSetup();
    setup.faux.setResponses([
      fauxAssistantMessage([fauxText("short answer")]),
    ]);
    const events: CompactionEvent[] = [];

    const result = await generateEngineTurnResponse("system", runOptions(setup, {
      messages: [{ role: "user", content: "hello" }],
      onEvent: (event: CompactionEvent) => events.push(event),
    }));

    expect(result.error).toBeNull();
    expect(events.filter((event) => event?.type === "context_compaction")).toHaveLength(0);
    expect(setup.faux.state.callCount).toBe(1);
    expect(result.capabilitiesUsed.context_compaction_applied).toBe(false);
  }, 30_000);

  it("leaves the run consistent when an abort lands during a mid-run compaction", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-midrun-abort-"));
    writeFileSync(join(root, "notes.txt"), "notes\n");
    try {
      const setup = fauxSetup();
      const controller = new AbortController();
      setup.faux.setResponses([
        fauxAssistantMessage([fauxText(BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]),
        fauxAssistantMessage([fauxText(BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-2" })]),
        // The summary request is the compaction's only provider call: aborting
        // while it is in flight is the worst-case moment for a half-applied
        // transcript mutation.
        () => {
          controller.abort();
          return fauxAssistantMessage([fauxText("never used")]);
        },
        fauxAssistantMessage([fauxText("done")]),
      ]);
      const events: CompactionEvent[] = [];

      const result = await generateEngineTurnResponse("system", runOptions(setup, {
        cwd: root,
        allowedTools: ["Read"],
        messages: [{ role: "user", content: "read the notes twice" }],
        onEvent: (event: CompactionEvent) => events.push(event),
        abortSignal: controller.signal,
      }));

      expect(result.cancelled).toBe(true);
      // Nothing was committed, so the run never reports a compaction it did not
      // finish, and no summary leaked into the reported transcript.
      expect(result.capabilitiesUsed.context_compaction_applied).toBe(false);
      const compactionEvents = events.filter((event) => event?.type === "context_compaction");
      expect(compactionEvents.map((event) => event.status)).toEqual(["running", "failed"]);
      expect(compactionEvents.some((event) => event.status === "succeeded")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("pi-native mid-run compaction at the absolute ceiling (real harness, 1M window)", () => {
  // ~210k estimated tokens per round: two rounds cross the default 400k
  // ceiling, far below 95% of the 1M window.
  const LARGE_BULK = BULK.repeat(22).slice(0, 840_000);

  for (const ceiling of ["default", "disabled"] as const) {
    it(`${ceiling === "default" ? "compacts" : "does not compact"} between tool rounds with the ceiling ${ceiling}`, async () => {
      const root = mkdtempSync(join(tmpdir(), "pi-midrun-ceiling-"));
      writeFileSync(join(root, "notes.txt"), "notes\n");
      try {
        const setup = fauxSetup({ contextWindow: 1_000_000 });
        const summaryPrompts: Context[] = [];
        setup.faux.setResponses([
          fauxAssistantMessage([fauxText(LARGE_BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-1" })]),
          fauxAssistantMessage([fauxText(LARGE_BULK), fauxToolCall("Read", { file_path: "notes.txt" }, { id: "call-2" })]),
          ...(ceiling === "default"
            ? [(context: Context) => {
              summaryPrompts.push(context);
              return fauxAssistantMessage([fauxText("## Goal\nSummarized earlier rounds.")]);
            }]
            : []),
          fauxAssistantMessage([fauxText("done")]),
        ]);
        const events: CompactionEvent[] = [];
        const result = await generateEngineTurnResponse("system", runOptions(setup, {
          cwd: root,
          allowedTools: ["Read"],
          messages: [{ role: "user", content: "read the notes twice" }],
          ...(ceiling === "disabled" ? { compaction: { maxInputTokens: 0 } } : {}),
          onEvent: (event: CompactionEvent) => events.push(event),
        }));
        expect(result.error).toBeNull();
        expect(result.text).toBe("done");
        const compactionEvents = events.filter((event) => event?.type === "context_compaction");
        if (ceiling === "default") {
          expect(compactionEvents.map((event) => event.status)).toEqual(["running", "succeeded"]);
          expect(compactionEvents[1]!.accounting.midRun).toBe(true);
          expect(summaryPrompts).toHaveLength(1);
          expect(result.diagnostics).toMatchObject({
            context_compaction_trigger_tokens: 400_000,
            context_compaction_trigger_source: "max_input_tokens",
            context_compaction_midrun_applied: 1,
          });
          expect(setup.faux.state.callCount).toBe(4);
        } else {
          expect(compactionEvents).toHaveLength(0);
          expect(result.diagnostics.context_compaction_trigger_tokens).toBe(950_000);
          expect(setup.faux.state.callCount).toBe(3);
        }
        expect(result.capabilitiesUsed.context_compaction_applied).toBe(ceiling === "default");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 30_000);
  }
});

// --- Controller-level guards -------------------------------------------------

function userMessage(text: string): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistantMessage(text: string, usage?: Omit<AssistantMessage["usage"], "cost"> & { cost: Partial<AssistantMessage["usage"]["cost"]> }) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "faux",
    provider: "faux",
    model: "m",
    stopReason: "stop",
    timestamp: 1,
    usage: usage || {
      input: 100, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 300,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
    },
  };
}

function entriesFor(messages: FixtureMessage[]) {
  return messages.map((message, index) => ({
    type: "message",
    id: `e${index + 1}`,
    parentId: index === 0 ? null : `e${index}`,
    timestamp: index + 1,
    message,
  }));
}

function controllerFixture({ policy: policyOverrides = {}, summary = "## Goal\nshort summary", stopReason = "stop", previousSummary = undefined as string | undefined, recordingBarrier = undefined as (() => Promise<void>) | undefined, strictRecording = false } = {}) {
  const policy = {
    enabled: true,
    contextWindow: 100_000,
    triggerTokens: 20_000,
    keepRecentTokens: 4_000,
    summaryMaxTokens: 2_000,
    compactionMinSavingsTokens: 4_000,
    fixedOverheadEnabled: true,
    ...policyOverrides,
  };
  const model = { id: "m", provider: "faux", api: "faux", contextWindow: 100_000, maxTokens: 8_000, reasoning: false };
  const completeSimple = vi.fn(async () => ({
    role: "assistant",
    content: [{ type: "text", text: summary }],
    stopReason,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
  }));
  const subscribers: Array<(event: { type: string; lane: string; reason: string; status: string; entryId: string }) => void> = [];
  const hooks: FixtureHook[] = [];
  const settings: CompactionSettings[] = [];
  let midRunArmed = false;
  const harness = {
    models: { completeSimple, getModel: () => model },
    getModel: () => model,
    getThinkingLevel: () => "off",
    waitForIdle: vi.fn(),
    prompt: vi.fn(),
    compact: vi.fn(async () => {
      const entries = fixtureEntries();
      const result = await hooks.at(-1)?.({
        reason: "manual", branchEntries: entries, signal: new AbortController().signal,
      });
      if (!result?.compaction) throw new Error("Compaction cancelled");
      commitCompaction(entries, result.compaction);
      return result.compaction;
    }),
    setCompactionSettings: vi.fn(async (value: CompactionSettings) => { settings.push(value); }),
    setMidRunCompactionArmed: (value: boolean) => { midRunArmed = value; },
    on: (type: string, handler: FixtureHook) => {
      expect(type).toBe("session_before_compact");
      hooks.push(handler);
      return () => hooks.splice(hooks.indexOf(handler), 1);
    },
    subscribe: (listener: (typeof subscribers)[number]) => {
      subscribers.push(listener);
      return () => subscribers.splice(subscribers.indexOf(listener), 1);
    },
  };
  const runState = {
    session: { buildContext: async () => ({ messages: [...transcript] }) },
    sessionBaselineCount: 0,
    compaction: {
      applied: false,
      reactiveAttempted: false,
      compactedThisRun: false,
      policy,
      diagnostics: { context_fixed_overhead_tokens: 500, context_user_message_tokens: 100 } as Record<string, unknown>,
      carriedUsage: null,
      carriedUsageMeasured: false,
    },
  };
  const events: CompactionEvent[] = [];
  const runtimeWarnings: Warning[] = [];
  const recorded: CompactionRecordedPayload[] = [];
  const transcript: FixtureMessage[] = [];
  const fixtureEntries = () => previousSummary === undefined ? entriesFor(transcript) : [
    { type: "compaction", id: "previous", timestamp: 1, summary: previousSummary, checkpoint: { summaryMessage: { role: "compactionSummary", summary: previousSummary, timestamp: 1, tokensBefore: 10000 } }, tokensBefore: 10000, retainedTail: [], details: {} } as unknown as FixtureEntry,
    ...entriesFor(transcript),
  ];
  function commitCompaction(entries: FixtureEntry[], compaction: FixtureCompaction) {
    const timestamp = Date.now();
    const committed = {
      type: "compaction",
      id: `c${transcript.length}`,
      parentId: entries.at(-1)?.id || null,
      timestamp,
      ...compaction,
      checkpoint: { summaryMessage: { role: "compactionSummary", summary: compaction.summary, tokensBefore: compaction.tokensBefore, timestamp } },
      fromHook: true,
    };
    const rebuilt = buildHarnessSessionContext([...entries, committed], { includeFailed: true });
    transcript.splice(0, transcript.length, ...rebuilt);
  }
  const controller = createMidRunCompaction(runState, {
    harness,
    options: { ...(strictRecording ? { continuityRecording: true } : {}), onCompactionRecorded: (row: CompactionRecordedPayload) => { recorded.push(row); return recordingBarrier?.(); }, runId: "r1" },
    reference: "faux:m",
    onEvent: (event: CompactionEvent) => events.push(event),
    runtimeWarnings,
  });
  return {
    controller,
    harness,
    runState,
    events,
    runtimeWarnings,
    recorded,
    completeSimple,
    settings,
    isArmed: () => midRunArmed,
    hookCount: () => hooks.length,
    summaryRequests: () => completeSimple.mock.calls.length,
    transcript: () => [...transcript],
    append(...messages: FixtureMessage[]) {
      transcript.push(...messages);
    },
    setTranscript(messages: FixtureMessage[]) {
      transcript.splice(0, transcript.length, ...messages);
    },
    // Simulate one Pi checkpoint: dispatch the before_compaction hook and, when
    // the bridge supplied a compaction, the durable commit Pi performs next —
    // the transcript really is replaced by [summary, ...retainedTail].
    async checkpoint({ reason = "threshold", status = "completed" } = {}) {
      const entries = fixtureEntries();
      const result = await hooks[0]?.({
        reason,
        branchEntries: entries,
        signal: new AbortController().signal,
      });
      if (result?.compaction !== undefined) {
        if (status === "completed") {
          commitCompaction(entries, result.compaction);
        }
        for (const listener of subscribers) {
          listener({ type: "compaction_end", lane: "main", reason: "threshold", status, entryId: "c1" });
        }
      }
      return result;
    },
  };
}

// Three bulky earlier messages plus a small tail: the cut keeps the tail and
// summarizes the rest, which is the shape a long tool-using run reaches.
function growingTranscript(rounds: number) {
  const messages: FixtureMessage[] = [userMessage("start")];
  for (let index = 0; index < rounds; index += 1) {
    messages.push(assistantMessage(`round ${index} ${"x".repeat(40_000)}`));
    messages.push(userMessage(`follow up ${index}`));
  }
  return messages;
}

describe("mid-run compaction guards", () => {
  it("stays silent below the trigger and never pays for a summary", async () => {
    const fixture = controllerFixture();
    expect(await fixture.controller.arm()).toBe(true);
    fixture.setTranscript([userMessage("small"), assistantMessage("tiny")]);

    const result = await fixture.checkpoint();

    expect(result).toEqual({ cancel: true });
    expect(fixture.completeSimple).not.toHaveBeenCalled();
    expect(fixture.events).toHaveLength(0);
    expect(fixture.runtimeWarnings).toHaveLength(0);
    expect(fixture.runState.compaction.applied).toBe(false);
  });

  it("forwards measured checkpoint samples before commit without creating more attempts", async () => {
    const fixture = controllerFixture();
    const stream = createAssistantMessageEventStream();
    const streamSimple = vi.fn(() => stream);
    Object.assign(fixture.harness, { nativeSummaryStream: true });
    Object.assign(fixture.harness.models, { streamSimple });
    await fixture.controller.arm();
    fixture.setTranscript(growingTranscript(2));
    vi.useFakeTimers({ toFake: ["performance", "Date"] });
    try {
      const checkpoint = fixture.checkpoint();
      await vi.waitFor(() => expect(streamSimple).toHaveBeenCalledOnce());
      const delta = "Synthetic draft. ".repeat(12);
      const message = fauxAssistantMessage(delta.repeat(4));
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(6000);
        stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
        await new Promise(resolve => setImmediate(resolve));
      }
      const frame = fixture.events.at(-1)!;
      expect(frame).toMatchObject({ type: "context_compaction_progress", trigger: "proactive", progress: {
        stage: "summarize", attempt: 1, sample: { characters: expect.any(Number) },
      } });
      expect(frame.progress).not.toHaveProperty("sample.remainingSeconds"); // No visible guide for this model.
      expect(JSON.stringify(frame)).not.toContain("Synthetic draft");
      stream.push({ type: "done", message, reason: "stop" });
      stream.end(message);
      expect((await checkpoint)?.compaction).toBeDefined();
      expect(fixture.controller.stats.attempts).toBe(1);
      expect(fixture.events.at(-1)).toMatchObject({ type: "context_compaction", status: "succeeded" });
    } finally { vi.useRealTimers(); }
  });

  it("compacts once, then requires fresh assistant progress and growth before paying again", async () => {
    const fixture = controllerFixture();
    await fixture.controller.arm();
    fixture.setTranscript(growingTranscript(2));

    const first = await fixture.checkpoint();
    expect(first!.compaction).toBeDefined();
    expect(fixture.summaryRequests()).toBeGreaterThan(0);
    expect(fixture.runState.compaction.applied).toBe(true);
    expect(fixture.runState.compaction.compactedThisRun).toBe(true);
    expect(fixture.events.filter(event => event.type === "context_compaction").map((event) => event.status)).toEqual(["running", "succeeded"]);
    expect(fixture.recorded).toHaveLength(1);
    const afterFirst = fixture.summaryRequests();

    // The very next checkpoint (no new assistant message): no second summary.
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBe(afterFirst);

    // A new assistant message that adds only a little context: still no summary.
    fixture.append(assistantMessage("a bit more"));
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBe(afterFirst);
    expect(fixture.controller.stats.attempts).toBe(1);

    // Real additional growth plus a new assistant message: one more attempt.
    fixture.append(assistantMessage(`later ${"y".repeat(160_000)}`), userMessage("and next"));
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBeGreaterThan(afterFirst);
    expect(fixture.controller.stats.attempts).toBe(2);
    expect(fixture.controller.stats.applied).toBe(2);
  });

  it.each([
    ["fresh", 0, false],
    ["slightly grown", 100, false],
    ["stale", 40_000, true],
  ])("preserves one-shot overflow recovery after a %s mid-run compaction", async (_label, growth, shouldRecover) => {
    const fixture = controllerFixture();
    await fixture.controller.arm();
    fixture.setTranscript(growingTranscript(2));
    await fixture.checkpoint();
    expect(fixture.controller.stats.applied).toBe(1);
    expect(fixture.runState.compaction.compactedThisRun).toBe(true);
    await fixture.controller.disarm();

    // More rounds can accumulate before a provider with a lower real ceiling
    // rejects the next request. No new checkpoint compaction has committed.
    if (growth) fixture.append(assistantMessage("x".repeat(growth)), userMessage("continue"));
    const overflow = { stopReason: "error", lastAssistant: { errorMessage: "context length exceeded, too many tokens" } };
    const recovered = { stopReason: "endTurn" };
    const captureState = vi.fn(async () => recovered);
    const params = {
      harness: fixture.harness, runtime: {}, resolved: { reference: `faux:midrun-${growth}` },
      options: {}, promptText: "continue", promptImages: [], reference: "faux:m",
      onEvent: (event: CompactionEvent) => fixture.events.push(event), runtimeWarnings: fixture.runtimeWarnings,
      state: overflow, runError: null, captureState,
    };
    const result = await runReactiveCompaction(fixture.runState, params);
    expect(fixture.runState.compaction.reactiveAttempted).toBe(true);
    expect(fixture.harness.compact).toHaveBeenCalledTimes(shouldRecover ? 1 : 0);
    expect(fixture.harness.prompt).toHaveBeenCalledTimes(shouldRecover ? 1 : 0);
    expect(captureState).toHaveBeenCalledTimes(shouldRecover ? 1 : 0);
    expect(result.state).toBe(shouldRecover ? recovered : overflow);
    if (shouldRecover) {
      expect(fixture.runState.compaction.diagnostics.context_compaction_reduced).toBe(true);
      expect(fixture.events.at(-1)).toMatchObject({ status: "succeeded", trigger: "overflow" });
    }
    // A second overflow cannot buy another summary or re-prompt.
    await runReactiveCompaction(fixture.runState, params);
    expect(fixture.harness.compact).toHaveBeenCalledTimes(shouldRecover ? 1 : 0);
    expect(fixture.harness.prompt).toHaveBeenCalledTimes(shouldRecover ? 1 : 0);
  });

  it("drains asynchronous mid-run recording before disarming even for synchronous event buses", async () => {
    let entered!: () => void, release!: () => void, settled = false;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const fixture = controllerFixture({ recordingBarrier: async () => { entered(); await barrier; } });
    await fixture.controller.arm(); fixture.setTranscript(growingTranscript(2)); await fixture.checkpoint(); await started;
    const disarming = fixture.controller.disarm().then(() => { settled = true; });
    await Promise.resolve(); expect(settled).toBe(false); release(); await disarming; expect(settled).toBe(true);
  });

  it("pays at most one preservation refusal without assistant progress and meaningful growth", async () => {
    const previousSummary = "## Historical events and corrections\n- Permit; m1; pending; no approval.\n## Pending items\n- None";
    const fixture = controllerFixture({ strictRecording: true, previousSummary, summary: "Lossy fictional summary.", policy: { compactionMinSavingsTokens: 1000 } });
    await fixture.controller.arm();
    fixture.setTranscript(growingTranscript(2));
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await fixture.checkpoint()).toEqual({ cancel: true });
      expect(fixture.summaryRequests()).toBe(2);
      expect(fixture.events.at(-1)).toMatchObject({ type: "context_compaction", status: "skipped", reason: "protected_tuples_missing",
        accounting: { midRun: true, preservation: { revision: { status: "rejected", reason: "tuples_missing", missingTupleCount: 1 } } } });
      expect(fixture.runState.compaction.applied).toBe(false);
    }
    expect(fixture.recorded).toHaveLength(0);
    fixture.append(assistantMessage("Small progress."));
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBe(2);
    fixture.append(assistantMessage("x".repeat(8000))); // 2,000 tokens pass the local veto, not the shared growth step.
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBe(2);
    expect(fixture.events.at(-1)).toMatchObject({ reason: "preservation_growth_required" });
    fixture.append(assistantMessage("x".repeat(40000)));
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBe(4);
    await fixture.controller.disarm();
  });

  it("requires additional growth after a skipped attempt instead of re-paying each round", async () => {
    // With no protected tuples, keep the legacy savings preview and growth guard.
    const fixture = controllerFixture({ summary: "s".repeat(200_000) });
    await fixture.controller.arm();
    fixture.setTranscript(growingTranscript(2));

    await fixture.checkpoint();
    const afterFirst = fixture.summaryRequests();
    expect(afterFirst).toBeGreaterThan(0);
    expect(fixture.runState.compaction.applied).toBe(false);
    expect(fixture.runtimeWarnings.map((warning: Warning) => warning.warning_kind))
      .toEqual(["context_compaction_not_reducible"]);
    expect(fixture.events.filter(event => event.type === "context_compaction").map((event) => event.status)).toEqual(["running", "skipped"]);

    fixture.append(assistantMessage("nothing much"));
    await fixture.checkpoint();
    expect(fixture.summaryRequests()).toBe(afterFirst);
  });

  it("does not pay for a summary when the retained tail already holds the context", async () => {
    const fixture = controllerFixture();
    await fixture.controller.arm();

    // One huge trailing message: Pi's cut keeps it, so nothing worth
    // summarizing remains and no summary request may be issued.
    fixture.setTranscript([userMessage("start"), assistantMessage("bulk " + "z".repeat(200_000))]);
    await fixture.checkpoint();

    expect(fixture.summaryRequests()).toBe(0);
    expect(fixture.events).toHaveLength(0);
    expect(fixture.runtimeWarnings.map((warning: Warning) => warning.warning_kind))
      .toEqual(["context_compaction_midrun_ineffective"]);
    expect(fixture.runState.compaction.applied).toBe(false);
  });

  it("ignores compaction requests that are not Pi's in-run threshold task", async () => {
    const fixture = controllerFixture();
    await fixture.controller.arm();

    // `undefined` defers to the next registered hook (the manual tryCompact
    // path) instead of accepting or declining on its behalf.
    fixture.setTranscript(growingTranscript(2));
    expect(await fixture.checkpoint({ reason: "manual" })).toBeUndefined();
    expect(fixture.completeSimple).not.toHaveBeenCalled();
  });

  it("never applies the accounting for a compaction Pi did not commit", async () => {
    const fixture = controllerFixture();
    await fixture.controller.arm();

    fixture.setTranscript(growingTranscript(2));
    await fixture.checkpoint({ status: "declined" });

    expect(fixture.runState.compaction.applied).toBe(false);
    expect(fixture.runState.sessionBaselineCount).toBe(0);
    expect(fixture.runState.compaction.carriedUsage).toBeNull();
    expect(carriedBillingFor(fixture.runState)).toBeNull();
    expect(fixture.events.filter(event => event.type === "context_compaction").map((event) => event.status)).toEqual(["running", "failed"]);
  });

  it("disarms back to Pi's compaction-disabled default", async () => {
    const fixture = controllerFixture();
    await fixture.controller.arm();
    expect(fixture.isArmed()).toBe(true);

    await fixture.controller.disarm();

    expect(fixture.isArmed()).toBe(false);
    expect(fixture.settings.at(-1)).toEqual({ enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 });
    // The decision hook is gone, so Pi's owner hook declines every later
    // threshold task on its own.
    expect(fixture.hookCount()).toBe(0);
    expect(fixture.summaryRequests()).toBe(0);
  });

  it("does not arm when the trigger cannot be expressed inside the provider window", async () => {
    const fixture = controllerFixture({ policy: { contextWindow: 400_000, triggerTokens: 280_000 } });

    expect(await fixture.controller.arm()).toBe(false);
    expect(fixture.runtimeWarnings.map((warning: Warning) => warning.warning_kind))
      .toEqual(["context_compaction_midrun_unavailable"]);
  });
});

describe("mid-run transcript accounting", () => {
  it("maps Pi's reserve so its checkpoint fires exactly at this bridge's trigger", () => {
    // Pi fires when tokens > window - reserve (strict), the bridge when
    // tokens + overhead >= trigger.
    expect(midRunReserveTokens(272_000, 190_400, 5_000)).toBe(272_000 - 185_400 + 1);
    expect(midRunReserveTokens(100_000, 190_400, 0)).toBeNull();
    expect(midRunReserveTokens(0, 10, 0)).toBeNull();
  });

  it("accepts reserve 1 when the transcript trigger equals Pi's window", async () => {
    const reserveTokens = midRunReserveTokens(100_000, 100_400, 400)!;
    expect(reserveTokens).toBe(1);
    const settings = { enabled: true, reserveTokens, keepRecentTokens: 4_000 };
    expect(shouldCompact(99_999, 100_000, settings)).toBe(false);
    expect(shouldCompact(100_000, 100_000, settings)).toBe(true);
    const fixture = controllerFixture({ policy: { triggerTokens: 100_400 } });
    expect(await fixture.controller.arm()).toBe(true);
    expect(fixture.settings[0]!.reserveTokens).toBe(1);
    expect(fixture.runtimeWarnings).toHaveLength(0);
    await fixture.controller.disarm();
  });

  it("re-anchors the baseline and carries the usage of run-owned messages that were summarized away", () => {
    const seeded = [userMessage("older history")];
    const runOwned = [
      userMessage("this run's prompt"),
      assistantMessage("first round", {
        input: 1_000, output: 2_000, cacheRead: 3, cacheWrite: 4, totalTokens: 3_007,
        cost: { total: 0.25 },
      }),
      assistantMessage("second round", {
        input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { total: 0.01 },
      }),
    ];
    const contextBefore = [...seeded, ...runOwned];

    // Pi retained only the last message; everything before it is summarized.
    const adjustment = midRunBaselineAdjustment(contextBefore, 1, 1, { reference: "faux:fictional" });

    expect(adjustment.baselineAfter).toBe(1);
    expect(adjustment.lostMessages).toEqual(contextBefore.slice(1, 3));
    // Billed per request before the summary replaces them: one measured
    // priced request, not a run-wide token sum.
    expect(adjustment.carriedBilling).toEqual({
      input: 1_000, output: 2_000, cacheRead: 3, cacheWrite: 4, requests: 1, unpriced: 0, knownCostUsd: 0.25,
    });
    expect(adjustment.carriedUsage).toEqual({ input: 1_000, output: 2_000, cacheRead: 3, cacheWrite: 4, cost: 0.25 });

    // The rebuilt context is [summary, ...retainedTail]; slicing it at the new
    // baseline yields exactly the run-owned messages that survived.
    const rebuilt = ["<summary>", ...contextBefore.slice(contextBefore.length - 1)];
    expect(rebuilt.slice(adjustment.baselineAfter)).toEqual([runOwned.at(-1)]);
  });

  it("keeps the whole run slice when the retained tail covers it", () => {
    const contextBefore = [userMessage("seed"), userMessage("run prompt"), assistantMessage("answer")];

    const adjustment = midRunBaselineAdjustment(contextBefore, 1, 3, { reference: "faux:fictional" });

    expect(adjustment.lostMessages).toEqual([]);
    expect(adjustment.carriedBilling).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, unpriced: 0, knownCostUsd: 0 });
    expect(adjustment.carriedUsage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
    expect(adjustment.baselineAfter).toBe(2);
    expect(buildHarnessSessionContext([
      { type: "compaction", id: "c1", parentId: null, timestamp: 1, summary: "s", retainedTail: contextBefore, checkpoint: { summaryMessage: { role: "compactionSummary", summary: "s", timestamp: 1 } } },
    ], { includeFailed: true }).slice(adjustment.baselineAfter)).toEqual(contextBefore.slice(1));
  });
});

it.each([false, true])("threshold protected truncation refuses without failure caching or repeated payment, split=%s", async split => {
  const history = "## Historical events and corrections\n- Permit; m1; pending; no approval.";
  const fixture = controllerFixture({ strictRecording: true, previousSummary: history, summary: history, stopReason: "length" });
  await fixture.controller.arm();
  fixture.setTranscript([...growingTranscript(6), ...(!split ? [userMessage("x".repeat(40000))] : [])]);
  for (let checkpoint = 0; checkpoint < 3; checkpoint++) expect(await fixture.checkpoint()).toEqual({ cancel: true });
  expect(fixture.summaryRequests()).toBe(1);
  expect(fixture.events.at(-1)).toMatchObject({ status: "skipped", reason: "output_truncated", accounting: { splitTurn: split } });
  expect(fixture.runtimeWarnings).toContainEqual(expect.objectContaining({ warning_kind: "context_compaction_refused" }));
  expect(fixture.runtimeWarnings.some(warning => warning.warning_kind === "context_compaction_failed")).toBe(false);
  expect(fixture.recorded).toHaveLength(0);
  await fixture.controller.disarm();
});
