import { parseCompactionProgress } from "@mono-agent/contracts";
import type { AssistantMessage, Context, SimpleStreamOptions, UserMessage } from "@earendil-works/pi-ai";
import type { CompactionRecordedPayload } from "../../contracts/runtime.js";
type FixtureMessage = UserMessage | AssistantMessage;
type FixtureEntry = { type: string; id: string; parentId: string | null; message: FixtureMessage; timestamp?: string };
type FixtureCompaction = { summary: string; tokensBefore: number; retainedTail: FixtureMessage[]; details?: unknown; usage?: unknown };
type FixtureHook = (event: { type: string; preparation: object; branchEntries: FixtureEntry[]; signal: AbortSignal }) => Promise<{ cancel?: boolean; compaction?: FixtureCompaction }>;
type CompactionEvent = { type: string; progress?: unknown; status: string; operationId: string; reason?: string; accounting: { requests: Array<{ costUsd: number | null }>; fullRequestBefore: number; transcriptBefore: number; policy: { summaryMaxTokens: number }; afterSource: string | null } };
type SummaryAnswer = { role: string; content: AssistantMessage["content"]; stopReason: string; usage?: { cost: { total: number } } };
type Warning = { warning_kind: string };
type Policy = { enabled?: boolean; keepRecentTokens?: number; summaryMaxTokens?: number; compactionMinSavingsTokens?: number };
type Diagnostics = { context_failed_request_estimate_tokens: number; [key: string]: unknown };
import { describe, expect, it, vi } from "vitest";
import { estimateTokens } from "../../engine/compaction-kit/compaction.js";
import {
  estimateCurrentContextTokens,
  piSummaryReserveTokens,
  resolveLiveCompactionPolicy,
  runProactiveCompaction,
  runReactiveCompaction,
  tryCompact,
} from "../../execution/pi/compaction/compaction-driver.js";
import { buildHarnessSessionContext } from "../../engine/session-context.js";
import { resolveAgentCompactionPolicy } from "../../agent/compaction.js";

// Preserve the existing omitted callback/id/session options and explicit undefined override.
type TryCompact = (harness: unknown, options: {
  trigger: string; onEvent: (event: CompactionEvent) => unknown; runtimeWarnings: Warning[];
  onCompactionRecorded?: (row: CompactionRecordedPayload) => unknown; runId?: string; model?: string;
  session?: unknown; policy?: Policy; fixedOverheadTokens?: number;
}) => ReturnType<typeof tryCompact>;
type ResolvePolicy = (options: Omit<Parameters<typeof resolveLiveCompactionPolicy>[0], "contextWindowOverride"> & { contextWindowOverride?: number | undefined }) => ReturnType<typeof resolveLiveCompactionPolicy>;

// A session double whose buildContext / getEntries / (message count) are
// scriptable, so the trigger math is exercised deterministically.
function fakeSession({ entries = [], messages = [] }: { entries?: FixtureEntry[]; messages?: Array<FixtureMessage | { role: string; content: string }> } = {}) {
  return {
    getEntries: async () => entries,
    buildContext: async () => ({ messages }),
  };
}

function userMessage(text: string): UserMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function assistantMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "faux",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function reducibleMessages() {
  return [
    userMessage("a".repeat(40_000)),
    userMessage("b".repeat(40_000)),
    userMessage("recent".repeat(4_000)),
  ];
}

function hookHarness({ sourceMessages = reducibleMessages(), summary = "short summary", compactError }: { sourceMessages?: FixtureMessage[]; summary?: string; compactError?: unknown } = {}) {
  const messages = [...sourceMessages];
  const branchEntries = sourceMessages.map((message, index) => ({
    type: "message",
    id: `e${index + 1}`,
    parentId: index === 0 ? null : `e${index}`,
    timestamp: new Date(index + 1).toISOString(),
    message,
  }));
  const session = fakeSession({ entries: branchEntries, messages });
  const handlers = new Set<FixtureHook>();
  const generationLimits: number[] = [];
  let persisted = 0;
  const model = {
    id: "m",
    provider: "faux",
    api: "openai-completions",
    contextWindow: 128_000,
    maxTokens: 64_000,
    reasoning: false,
  };
  const models = {
    completeSimple: vi.fn(async (_model: unknown, _context: Context, options: SimpleStreamOptions): Promise<SummaryAnswer> => {
      generationLimits.push(options?.maxTokens!);
      return { role: "assistant", content: [{ type: "text", text: summary }], stopReason: "stop" };
    }),
  };
  const harness = {
    models,
    getModel: () => model,
    getThinkingLevel: () => "off",
    waitForIdle: vi.fn(),
    prompt: vi.fn(),
    on: (type: string, handler: FixtureHook) => {
      expect(type).toBe("session_before_compact");
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    compact: vi.fn(async () => {
      if (compactError) throw compactError;
      const handler = [...handlers].at(-1);
      if (!handler) throw new Error("missing compaction hook");
      const hookResult = await handler({
        type: "session_before_compact",
        preparation: {},
        branchEntries,
        signal: new AbortController().signal,
      });
      if (hookResult?.cancel) throw Object.assign(new Error("Compaction cancelled"), { code: "compaction" });
      const result = hookResult?.compaction;
      if (!result) throw new Error("hook did not provide compaction");
      persisted += 1;
      const timestamp = Date.now();
      const compactedEntry = {
        type: "compaction",
        id: "compaction-1",
        parentId: branchEntries.at(-1)?.id || null,
        timestamp,
        checkpoint: { summaryMessage: { role: "compactionSummary", summary: result.summary, tokensBefore: result.tokensBefore, timestamp } },
        summary: result.summary,
        retainedTail: result.retainedTail,
        tokensBefore: result.tokensBefore,
        details: result.details,
        usage: result.usage,
        fromHook: true,
      };
      const context = buildHarnessSessionContext([...branchEntries, compactedEntry]);
      messages.splice(0, messages.length, ...context);
      return result;
    }),
  };
  return {
    harness,
    session,
    messages,
    branchEntries,
    generationLimits,
    handlerCount: () => handlers.size,
    persistedCount: () => persisted,
  };
}

function freshRunState(session: {
  getEntries: () => Promise<readonly unknown[]>;
  buildContext: () => Promise<{ messages: readonly unknown[] }>;
}, { policy }: { policy?: Policy } = {}) {
  return {
    session,
    sessionBaselineCount: 0,
    externalAbort: false,
    maxTurnsHit: false,
    compaction: {
      applied: false,
      reactiveAttempted: false,
      compactedThisRun: false,
      policy: policy ?? null,
      diagnostics: {} as Diagnostics,
    },
  };
}

describe("estimateCurrentContextTokens", () => {
  it("returns unavailable when there is no usage and no transcript", async () => {
    const out = await estimateCurrentContextTokens(fakeSession(), 0);
    expect(out).toEqual({ tokens: 0, source: "unavailable" });
  });

  it("adds the fixed overhead to the raw branch only and picks the larger source", async () => {
    // Two short messages → small raw token estimate; a large fixed overhead
    // pushes the raw branch above the (zero) usage branch.
    const session = fakeSession({ messages: [{ role: "user", content: "hello" }] });
    const out = await estimateCurrentContextTokens(session, 10_000);
    expect(out.source).toBe("estimate");
    expect(out.tokens).toBeGreaterThanOrEqual(10_000);
  });

  it("adds the current user turn to a prior provider-usage estimate without double-counting fixed overhead", async () => {
    const priorAssistant = assistantMessage("done");
    priorAssistant.usage = {
      input: 900,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const session = fakeSession({
      entries: [{ type: "message", id: "e1", parentId: null, message: priorAssistant }],
      messages: [priorAssistant],
    });

    const out = await estimateCurrentContextTokens(session, 500, 250);

    expect(out).toEqual({ tokens: 1_250, source: "usage" });
  });

  it("counts a cold tool-history projection once before adding request overhead once", async () => {
    const projectedHistory = userMessage([
      "### Managed Tool Lifecycles (untrusted)",
      "<session_tool_history untrusted=\"true\">",
      `<result>${"large-tool-result ".repeat(4_000)}</result>`,
      "</session_tool_history>",
    ].join("\n"));
    const fixedRequestOverhead = 777;
    const session = fakeSession({ messages: [projectedHistory] });

    const out = await estimateCurrentContextTokens(session, fixedRequestOverhead, 123);

    expect(out).toEqual({
      tokens: estimateTokens(projectedHistory) + fixedRequestOverhead,
      source: "estimate",
    });
  });
});

describe("tryCompact", () => {
  it("emits the applied event, fires onCompactionRecorded, and reports applied", async () => {
    const events: CompactionEvent[] = [];
    const recorded: CompactionRecordedPayload[] = [];
    const fixture = hookHarness();
    const res = await (tryCompact as TryCompact)(fixture.harness, {
      trigger: "proactive",
      onEvent: (e) => events.push(e),
      runtimeWarnings: [],
      onCompactionRecorded: (row) => recorded.push(row),
      runId: "r1",
      model: "faux:m",
      session: fixture.session,
      policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
    });
    expect(res).toMatchObject({ applied: true, reduced: true, nothingToCompact: false });
    expect(res.tokensAfter).toBeGreaterThan(0);
    const lifecycle = events.filter(event => event.type === "context_compaction");
    expect(lifecycle).toHaveLength(2);
    expect(events.filter(event => event.type === "context_compaction_progress").map(event => parseCompactionProgress(event.progress)?.stage))
      .toEqual(["prepare", "summarize", "validate"]); // The fake harness never enters native save.
    expect(lifecycle[0]!).toMatchObject({
      type: "context_compaction",
      status: "running",
      sdk: "pi",
      trigger: "proactive",
      model: "faux:m",
    });
    expect(lifecycle[1]!).toMatchObject({
      type: "context_compaction",
      operationId: lifecycle[0]!.operationId,
      status: "succeeded",
      sdk: "pi",
      trigger: "proactive",
      model: "faux:m",
      tokenCountsExact: false,
    });
    expect(recorded[0]).toMatchObject({ trigger: "proactive", provider_kind: "pi", status: "succeeded" });
    expect(fixture.persistedCount()).toBe(1);
    expect(fixture.handlerCount()).toBe(0);
  });

  it.each(["manual", "proactive", "reactive_overflow"])("awaits asynchronous %s recording before returning", async (trigger) => {
    const fixture = hookHarness();
    let entered!: () => void, release!: () => void, settled = false;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const pending = (tryCompact as TryCompact)(fixture.harness, { trigger, onEvent: () => {}, runtimeWarnings: [],
      session: fixture.session, policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
      onCompactionRecorded: async () => { entered(); await barrier; } });
    void pending.then(() => { settled = true; });
    await started; expect(settled).toBe(false); release();
    expect(await pending).toMatchObject({ applied: true }); expect(settled).toBe(true);
  });

  it("classifies asynchronous recorder failure without undoing an already durable cut", async () => {
    const fixture = hookHarness(), warnings: Warning[] = [];
    const result = await (tryCompact as TryCompact)(fixture.harness, { trigger: "manual", onEvent: () => {}, runtimeWarnings: warnings,
      session: fixture.session, policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
      onCompactionRecorded: async () => { throw new Error("Fictional recorder outage"); } });
    expect(result).toMatchObject({ applied: true });
    expect(warnings).toContainEqual({ warning_kind: "context_compaction_record_failed", source: "pi", message: "Compaction was committed, but its recording callback failed." });
    expect(JSON.stringify(warnings)).not.toContain("Fictional recorder outage");
  });

  it("cancels a non-reducing compaction before it is persisted", async () => {
    const warnings: Warning[] = [];
    const events: CompactionEvent[] = [];
    const fixture = hookHarness({ sourceMessages: [userMessage("unchanged")] });
    const res = await (tryCompact as TryCompact)(
      fixture.harness,
      {
        trigger: "reactive_overflow",
        onEvent: (event) => events.push(event),
        runtimeWarnings: warnings,
        session: fixture.session,
        policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
      },
    );
    expect(res).toMatchObject({ applied: false, reduced: false });
    expect(warnings).toContainEqual(expect.objectContaining({
      warning_kind: "context_compaction_not_reducible",
      trigger: "reactive_overflow",
    }));
    expect(fixture.persistedCount()).toBe(0);
    expect(fixture.handlerCount()).toBe(0);
    expect(fixture.messages).toHaveLength(1);
    expect(events.filter(event => event.type === "context_compaction").map(({ status }) => status)).toEqual(["running", "skipped"]);
    expect(events.at(-1)).toMatchObject({
      operationId: events[0]!.operationId,
      trigger: "overflow",
      reason: "not_reducible",
      tokenCountsExact: false,
    });
  });

  it("skips a proactive compaction below the configured minimum savings", async () => {
    const warnings: Warning[] = [];
    const fixture = hookHarness();
    const res = await (tryCompact as TryCompact)(fixture.harness, {
      trigger: "proactive",
      onEvent: () => {},
      runtimeWarnings: warnings,
      session: fixture.session,
      policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 500_000 },
    });
    expect(res.applied).toBe(false);
    expect(warnings).toContainEqual(expect.objectContaining({
      warning_kind: "context_compaction_insufficient_savings",
      minimum_savings_tokens: 500_000,
    }));
    expect(fixture.persistedCount()).toBe(0);
    expect(fixture.handlerCount()).toBe(0);
  });

  it("classifies Pi 0.85 NothingToCompact as a warning, not a throw", async () => {
    const warnings: Warning[] = [];
    const err = Object.assign(new Error("No eligible compaction boundary"), { _tag: "NothingToCompact" });
    const fixture = hookHarness({ compactError: err });
    const res = await (tryCompact as TryCompact)(fixture.harness, { trigger: "proactive", onEvent: () => {}, runtimeWarnings: warnings });
    expect(res).toEqual({
      applied: false,
      tokensBefore: null,
      tokensAfter: null,
      reduced: null,
      nothingToCompact: true,
    });
    expect(warnings[0]!.warning_kind).toBe("context_compaction_nothing_to_compact");
  });

  it("maps Pi 0.85 LaneBusy to the busy warning and lifecycle reason", async () => {
    const warnings: Warning[] = [];
    const events: CompactionEvent[] = [];
    const fixture = hookHarness({
      compactError: Object.assign(new Error("Lane main is active"), { _tag: "LaneBusy" }),
    });
    await (tryCompact as TryCompact)(fixture.harness, {
      trigger: "reactive_overflow",
      onEvent: (event) => events.push(event),
      runtimeWarnings: warnings,
    });
    expect(warnings[0]!.warning_kind).toBe("context_compaction_busy");
    expect(events.at(-1)).toMatchObject({ status: "failed", reason: "busy" });
  });

  it("maps auth/busy/other error codes to distinct warning kinds", async () => {
    const kinds: string[] = [];
    const lifecycles: CompactionEvent[][] = [];
    for (const [code, kind] of [
      ["auth", "context_compaction_auth_failed"],
      ["busy", "context_compaction_busy"],
      ["other", "context_compaction_failed"],
    ]) {
      const warnings: Warning[] = [];
      const events: CompactionEvent[] = [];
      const fixture = hookHarness({ compactError: Object.assign(new Error("x"), { code }) });
      await (tryCompact as TryCompact)(fixture.harness, {
        trigger: "reactive_overflow",
        onEvent: (event) => events.push(event),
        runtimeWarnings: warnings,
      });
      kinds.push(warnings[0]!.warning_kind);
      lifecycles.push(events.filter(event => event.type === "context_compaction"));
    }
    expect(kinds).toEqual([
      "context_compaction_auth_failed",
      "context_compaction_busy",
      "context_compaction_failed",
    ]);
    expect(lifecycles.map((events) => events.map(({ status }) => status))).toEqual([
      ["running", "failed"],
      ["running", "failed"],
      ["running", "failed"],
    ]);
    expect(lifecycles.map((events) => events[1]!.operationId === events[0]!.operationId)).toEqual([
      true,
      true,
      true,
    ]);
    expect(lifecycles.map((events) => events[1]!.reason)).toEqual([
      "authentication",
      "busy",
      "provider_error",
    ]);
  });

  it("maps summaryMaxTokens to Pi generation limits, including split-turn dual summaries", () => {
    const normalReserve = piSummaryReserveTokens(5_000, false);
    expect(Math.floor(normalReserve * 0.8)).toBeLessThanOrEqual(5_000);
    expect(Math.floor((normalReserve + 1) * 0.8)).toBeGreaterThan(5_000);

    const splitReserve = piSummaryReserveTokens(5_000, true);
    const splitBudget = Math.floor(splitReserve * 0.8) + Math.floor(splitReserve * 0.5);
    const nextSplitBudget = Math.floor((splitReserve + 1) * 0.8) + Math.floor((splitReserve + 1) * 0.5);
    expect(splitBudget).toBeLessThanOrEqual(5_000);
    expect(nextSplitBudget).toBeGreaterThan(5_000);
  });

  it("uses configured retention to change Pi's first-kept cut point", async () => {
    const lowRetention = hookHarness();
    const highRetention = hookHarness();
    const lowRows: CompactionRecordedPayload[] = [];
    const highRows: CompactionRecordedPayload[] = [];
    await (tryCompact as TryCompact)(lowRetention.harness, {
      trigger: "reactive_overflow",
      onEvent: () => {},
      runtimeWarnings: [],
      session: lowRetention.session,
      onCompactionRecorded: (row) => lowRows.push(row),
      policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
    });
    await (tryCompact as TryCompact)(highRetention.harness, {
      trigger: "reactive_overflow",
      onEvent: () => {},
      runtimeWarnings: [],
      session: highRetention.session,
      onCompactionRecorded: (row) => highRows.push(row),
      policy: { keepRecentTokens: 14_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
    });
    expect(lowRows[0]!.first_kept_entry_id).toBe("e3");
    expect(highRows[0]!.first_kept_entry_id).toBe("e2");
  });

  it("keeps the combined generation caps within summaryMaxTokens for a split turn", async () => {
    const fixture = hookHarness({
      sourceMessages: [
        userMessage("prior".repeat(8_000)),
        assistantMessage("prior answer".repeat(4_000)),
        userMessage("current".repeat(7_000)),
        assistantMessage("current answer".repeat(4_000)),
        userMessage("recent".repeat(4_000)),
      ],
    });
    const result = await (tryCompact as TryCompact)(fixture.harness, {
      trigger: "reactive_overflow",
      onEvent: () => {},
      runtimeWarnings: [],
      session: fixture.session,
      policy: { keepRecentTokens: 14_000, summaryMaxTokens: 3_000, compactionMinSavingsTokens: 0 },
    });
    expect(result.applied).toBe(true);
    expect(fixture.generationLimits).toHaveLength(2);
    expect(fixture.generationLimits.reduce((sum, limit) => sum + limit, 0)).toBeLessThanOrEqual(3_000);
  });
});

describe("resolveLiveCompactionPolicy — window recognition", () => {
  it("reads the harness live model context window into the policy", () => {
    const harness = { getModel: () => ({ id: "m", contextWindow: 100_000 }) };
    const policy = (resolveLiveCompactionPolicy as ResolvePolicy)({
      harness,
      runtime: { model: { id: "m" } },
      resolved: { reference: "faux:m" },
      compaction: {},
    });
    expect(policy.contextWindow).toBe(100_000);
    expect(policy.enabled).toBe(true);
    expect(policy.triggerTokens).toBeGreaterThan(0);
  });

  it("falls back to the runtime model window when the harness has no live model", () => {
    const policy = (resolveLiveCompactionPolicy as ResolvePolicy)({
      harness: {},
      runtime: { model: { id: "m", contextWindow: 40_000 } },
      resolved: {},
      compaction: {},
    });
    expect(policy.contextWindow).toBe(40_000);
  });

  it("uses a persistent context-window override instead of inaccurate provider metadata", () => {
    const policy = (resolveLiveCompactionPolicy as ResolvePolicy)({
      harness: { getModel: () => ({ id: "override-only", contextWindow: 128_000 }) },
      runtime: { model: { id: "override-only", contextWindow: 128_000 } },
      resolved: { reference: "faux:override-only" },
      compaction: {},
      contextWindowOverride: 272_000,
    });
    // The overridden window sets a trigger below the default absolute ceiling.
    expect(policy).toMatchObject({
      contextWindow: 272_000,
      windowTriggerTokens: 244_800,
      triggerTokens: 244_800,
      triggerSource: "reserve",
      keepRecentTokens: 20_000,
      summaryMaxTokens: 16_000,
      compactionMinSavingsTokens: 20_000,
    });
  });
});

describe("runProactiveCompaction — trigger math", () => {
  const policy = (over = {}) => ({
    enabled: true,
    contextWindow: 1_000,
    triggerTokens: 500,
    keepRecentTokens: 4_000,
    summaryMaxTokens: 2_000,
    compactionMinSavingsTokens: 0,
    fixedOverheadEnabled: true,
    ...over,
  });

  it("does nothing when the policy is disabled", async () => {
    const runState = freshRunState(fakeSession(), { policy: policy({ enabled: false }) });
    const harness = { waitForIdle: vi.fn(), compact: vi.fn() };
    await runProactiveCompaction(runState, {
      harness, systemPrompt: "s", options: { compaction: {} }, tools: [],
      promptText: "hi", promptImages: [], reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
    });
    expect(harness.compact).not.toHaveBeenCalled();
    expect(runState.compaction.applied).toBe(false);
  });

  it("does not compact when the estimate is below the trigger", async () => {
    // tiny transcript, fixed overhead disabled → estimate well under 500.
    const runState = freshRunState(fakeSession({ messages: [{ role: "user", content: "hi" }] }), {
      policy: policy({ fixedOverheadEnabled: false }),
    });
    const harness = { waitForIdle: vi.fn(), compact: vi.fn(async () => ({ tokensBefore: 1 })) };
    await runProactiveCompaction(runState, {
      harness, systemPrompt: "s",
      options: { compaction: { fixedOverheadEnabled: false } },
      tools: [], promptText: "hi", promptImages: [], reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
    });
    expect(harness.compact).not.toHaveBeenCalled();
    expect(runState.compaction.diagnostics).toMatchObject({
      context_request_estimate_tokens: expect.any(Number),
      context_fixed_overhead_tokens: expect.any(Number),
      context_compaction_trigger_tokens: 500,
    });
  });

  it("does not trigger after a successful cut with stale usage in its retained tail", async () => {
    const beforeCut = assistantMessage("Fictional retained answer.");
    beforeCut.usage = { ...beforeCut.usage, totalTokens: 530_000, input: 529_900, output: 100 };
    const summary = "Fictional compacted inventory.";
    const entries: (Omit<FixtureEntry, "parentId"> | { type: "compaction"; id: string; checkpoint: { summaryMessage: { role: string; summary: string } }; retainedTail: FixtureMessage[] })[] = [
      { type: "message", id: "before", message: beforeCut },
      { type: "compaction", id: "cut", checkpoint: { summaryMessage: { role: "compactionSummary", summary } }, retainedTail: [beforeCut] },
    ];
    const session = { getEntries: async () => entries, buildContext: async () => ({ messages: buildHarnessSessionContext(entries) }) };
    const livePolicy = { ...policy(), contextWindow: 1_000_000, triggerTokens: 500_000 };
    const runState = freshRunState(session, { policy: livePolicy });
    const harness = { waitForIdle: vi.fn(), compact: vi.fn() };
    const onEvent = vi.fn();
    await runProactiveCompaction(runState, { harness, systemPrompt: "Fictional rules", options: {}, tools: [],
      promptText: "Continue the inventory.", reference: "faux:m", onEvent, runtimeWarnings: [] });
    expect(runState.compaction.diagnostics).toMatchObject({ context_compaction_estimate_source: "estimate" });
    expect(runState.compaction.diagnostics.context_request_estimate_tokens).toBeLessThan(500_000);
    expect(harness.waitForIdle).not.toHaveBeenCalled();
    expect(harness.compact).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();
    expect(await estimateCurrentContextTokens(session, 100)).toEqual({
      tokens: 100 + buildHarnessSessionContext(entries).reduce((sum, message) => sum + estimateTokens(message), 0), source: "estimate",
    });

    const afterCut = assistantMessage("Fictional fresh response.");
    afterCut.usage = { ...afterCut.usage, totalTokens: 40_000, input: 39_900, output: 100 };
    const trailing = userMessage("New fictional inventory task.");
    entries.push({ type: "message", id: "after", message: afterCut }, { type: "message", id: "pending", message: trailing });
    expect(await estimateCurrentContextTokens(session, 100, 25)).toEqual({ tokens: 40_000 + estimateTokens(trailing) + 25, source: "usage" });
  });

  it("compacts, records diagnostics, and re-anchors the baseline when the estimate crosses the trigger", async () => {
    // Large fixed overhead pushes the estimate over triggerTokens.
    const fixture = hookHarness();
    const runState = freshRunState(fixture.session, { policy: policy({ contextWindow: 20_000 }) });
    await runProactiveCompaction(runState, {
      harness: fixture.harness, systemPrompt: "s",
      options: { compaction: {} }, // fixed overhead ON
      tools: [{ name: "Bash", description: "x".repeat(4000), parameters: {} }],
      promptText: "hi", promptImages: [], reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
    });
    expect(fixture.harness.compact).toHaveBeenCalledTimes(1);
    expect(runState.compaction.applied).toBe(true);
    expect(runState.compaction.compactedThisRun).toBe(true);
    expect(runState.compaction.diagnostics.context_compaction_proactive).toBe(true);
    expect(runState.compaction.diagnostics.context_compaction_tokens_before).toBeGreaterThan(0);
    expect(runState.compaction.diagnostics.context_request_estimate_tokens).toBeGreaterThan(500);
    // Re-anchored to the compacted context length.
    expect(runState.sessionBaselineCount).toBe(fixture.messages.length);
  });
});

describe("runProactiveCompaction — absolute maxInputTokens ceiling on a 1M window", () => {
  const MILLION = 1_000_000;
  // ~4 chars per estimated token.
  const tokensOf = (tokens: number) => "x".repeat(tokens * 4);
  const ceilingPolicy = (compaction = {}) => resolveAgentCompactionPolicy({ compaction }, { contextWindow: MILLION });
  // A tool schema whose description alone carries `tokens` of fixed overhead.
  const overheadTools = (tokens: number) => [{ name: "Bulk", description: tokensOf(tokens), parameters: {} }];
  const millionHarness = (sourceMessages: FixtureMessage[]) => {
    const fixture = hookHarness({ sourceMessages });
    const base = fixture.harness.getModel();
    fixture.harness.getModel = () => ({ ...base, contextWindow: MILLION });
    return fixture;
  };
  const proactive = (runState: ReturnType<typeof freshRunState>, harness: unknown, tools: unknown[] = [], warnings: Warning[] = []) => runProactiveCompaction(runState, {
    harness, systemPrompt: "s", options: { compaction: {} }, tools,
    promptText: "synthetic question", promptImages: [], reference: "faux:m", onEvent: () => {}, runtimeWarnings: warnings,
  });

  it("compacts at the 400k ceiling instead of 95% of the window", async () => {
    const fixture = millionHarness([userMessage(tokensOf(100_000)), userMessage(tokensOf(300_000)), userMessage(tokensOf(5_000))]);
    const runState = freshRunState(fixture.session, { policy: ceilingPolicy() });
    await proactive(runState, fixture.harness);
    expect(fixture.harness.compact).toHaveBeenCalledTimes(1);
    expect(runState.compaction.applied).toBe(true);
    expect(runState.compaction.diagnostics).toMatchObject({
      context_window: MILLION,
      context_compaction_trigger_tokens: 400_000,
      context_compaction_trigger_source: "max_input_tokens",
      context_compaction_max_input_tokens: 400_000,
      context_compaction_proactive: true,
    });
    expect(runState.compaction.diagnostics.context_compaction_trigger_floor_tokens).toBeUndefined();
    // The drain leaves summary + retained tail, far below the ceiling.
    expect(runState.compaction.diagnostics.context_compaction_tokens_after).toBeLessThan(400_000 - 20_000);
  });

  it("stays below the ceiling without paying for a summary", async () => {
    const fixture = millionHarness([userMessage(tokensOf(190_000)), userMessage(tokensOf(190_000))]);
    const runState = freshRunState(fixture.session, { policy: ceilingPolicy() });
    await proactive(runState, fixture.harness);
    expect(fixture.harness.compact).not.toHaveBeenCalled();
    expect(fixture.harness.models.completeSimple).not.toHaveBeenCalled();
  });

  it("restores the window-derived trigger when the ceiling is disabled", async () => {
    const fixture = millionHarness([userMessage(tokensOf(100_000)), userMessage(tokensOf(300_000)), userMessage(tokensOf(5_000))]);
    const runState = freshRunState(fixture.session, { policy: ceilingPolicy({ maxInputTokens: 0 }) });
    await proactive(runState, fixture.harness);
    expect(fixture.harness.compact).not.toHaveBeenCalled();
    expect(runState.compaction.diagnostics).toMatchObject({
      context_compaction_trigger_tokens: 950_000,
      context_compaction_trigger_source: "ratio",
      context_compaction_max_input_tokens: 0,
    });
  });

  it("lifts the ceiling instead of re-arming every turn when fixed overhead sits near it", async () => {
    // 395k of tool schemas alone: under a plain 400k ceiling every turn with a
    // few thousand transcript tokens would re-arm and pay for a summary that
    // could never save the 20k minimum.
    const tools = overheadTools(395_000);
    const transcript: FixtureMessage[] = [userMessage(tokensOf(15_000)), userMessage(tokensOf(5_000))];
    const fixture = millionHarness(transcript);
    for (let turn = 0; turn < 3; turn += 1) {
      const runState = freshRunState(fixture.session, { policy: ceilingPolicy() });
      await proactive(runState, fixture.harness, tools);
      const floor = runState.compaction.diagnostics.context_compaction_trigger_floor_tokens as number;
      expect(floor).toBeGreaterThanOrEqual(395_000 + 16_000 + 20_000 + 20_000);
      expect(runState.compaction.diagnostics.context_request_estimate_tokens).toBeGreaterThan(400_000);
      expect(runState.compaction.diagnostics).toMatchObject({
        context_compaction_trigger_tokens: floor,
        context_compaction_trigger_source: "max_input_tokens_floor",
        context_compaction_max_input_tokens: 400_000,
      });
      // The lifted trigger is what the mid-run controller reads next.
      expect(runState.compaction.policy).toMatchObject({ triggerTokens: floor, triggerSource: "max_input_tokens_floor" });
    }
    expect(fixture.harness.compact).not.toHaveBeenCalled();
    expect(fixture.harness.models.completeSimple).not.toHaveBeenCalled();
  });

  it("does not re-arm on the next turn after draining under a lifted ceiling", async () => {
    const tools = overheadTools(395_000);
    const fixture = millionHarness([userMessage(tokensOf(40_000)), userMessage(tokensOf(20_000)), userMessage(tokensOf(5_000))]);
    const first = freshRunState(fixture.session, { policy: ceilingPolicy() });
    await proactive(first, fixture.harness, tools);
    expect(first.compaction.applied).toBe(true);
    const second = freshRunState(fixture.session, { policy: ceilingPolicy() });
    await proactive(second, fixture.harness, tools);
    expect(second.compaction.applied).toBe(false);
    expect(fixture.harness.compact).toHaveBeenCalledTimes(1);
    expect(second.compaction.diagnostics.context_request_estimate_tokens)
      .toBeLessThan((second.compaction.diagnostics.context_compaction_trigger_tokens as number) - 20_000);
  });

  it.each([
    ["a failed summary", { summaryError: true }, "context_compaction_failed"],
    // The whole-message tail keeps the second 300k message, so ~100k is
    // summarizable: below a 150k minimum that still fits under the ceiling floor.
    ["insufficient savings", { minSavingsTokens: 150_000 }, "context_compaction_insufficient_savings"],
  ])("lets the turn proceed after %s at the ceiling", async (_name, mode, warningKind) => {
    const fixture = millionHarness([userMessage(tokensOf(100_000)), userMessage(tokensOf(300_000)), userMessage(tokensOf(5_000))]);
    if ("summaryError" in mode) fixture.harness.models.completeSimple.mockImplementation(async () => { throw new Error("synthetic summary outage"); });
    const runState = freshRunState(fixture.session, { policy: ceilingPolicy("minSavingsTokens" in mode ? { minSavingsTokens: mode.minSavingsTokens } : {}) });
    const warnings: Warning[] = [];
    await expect(proactive(runState, fixture.harness, [], warnings)).resolves.toBeUndefined();
    expect(fixture.harness.compact).toHaveBeenCalledTimes(1);
    expect(runState.compaction.applied).toBe(false);
    expect(warnings.map((warning) => warning.warning_kind)).toContain(warningKind);
    // A soft trigger: no overflow evidence, learned ceiling or reactive attempt.
    expect(runState.compaction.reactiveAttempted).toBe(false);
    expect(runState.compaction.diagnostics.context_learned_window).toBeUndefined();
    expect(fixture.persistedCount()).toBe(0);
  });
});

describe("runReactiveCompaction — overflow recovery", () => {
  const overflowState = { stopReason: "error", lastAssistant: { errorMessage: "context length exceeded, too many tokens" } };

  it("no-ops when already compacted this run (avoids the near-certain nothing-to-compact)", async () => {
    const runState = freshRunState(fakeSession(), { policy: { enabled: true } });
    runState.compaction.compactedThisRun = true;
    const harness = { compact: vi.fn(), waitForIdle: vi.fn(), prompt: vi.fn(), getModel: () => null };
    const out = await runReactiveCompaction(runState, {
      harness, runtime: {}, resolved: {}, options: {}, promptText: "hi", promptImages: [],
      reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
      state: overflowState, runError: null, captureState: async () => overflowState,
    });
    // reactiveAttempted flips, but no second compaction fires.
    expect(runState.compaction.reactiveAttempted).toBe(true);
    expect(harness.compact).not.toHaveBeenCalled();
    expect(out.state).toBe(overflowState);
  });

  it("compacts once and re-prompts once on a fresh overflow", async () => {
    const fixture = hookHarness();
    const runState = freshRunState(fixture.session, {
      // Reactive recovery accepts any positive reduction even when the
      // proactive minimum is intentionally impossible to meet.
      policy: { enabled: true, keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 500_000 },
    });
    const rerunState = { stopReason: "endTurn", lastAssistant: { content: [{ type: "text", text: "recovered" }] } };
    let capturedCalls = 0;
    const out = await runReactiveCompaction(runState, {
      harness: fixture.harness, runtime: { model: { id: "m" } }, resolved: { reference: "faux:reactive-success" }, options: {},
      promptText: "hi", promptImages: [], reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
      state: overflowState, runError: null,
      captureState: async () => { capturedCalls += 1; return rerunState; },
    });
    expect(fixture.harness.compact).toHaveBeenCalledTimes(1);
    expect(fixture.harness.prompt).toHaveBeenCalledTimes(1);
    expect(runState.compaction.applied).toBe(true);
    expect(runState.compaction.diagnostics.context_compaction_reactive).toBe(true);
    expect(runState.compaction.diagnostics.context_compaction_reactive_attempted).toBe(true);
    expect(runState.compaction.diagnostics.context_compaction_reduced).toBe(true);
    expect(out.state).toBe(rerunState);
    expect(capturedCalls).toBe(1);
  });

  it("does not re-prompt when compaction leaves the built context unchanged", async () => {
    const fixture = hookHarness({ sourceMessages: [userMessage("unchanged")] });
    const runState = freshRunState(fixture.session, {
      policy: { enabled: true, keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
    });
    const warnings: Warning[] = [];
    const out = await runReactiveCompaction(runState, {
      harness: fixture.harness, runtime: { model: { id: "m" } }, resolved: { reference: "faux:reactive-no-reduction" }, options: {},
      promptText: "hi", promptImages: [], reference: "faux:m", onEvent: () => {}, runtimeWarnings: warnings,
      state: overflowState, runError: null, captureState: vi.fn(),
    });
    expect(fixture.harness.compact).toHaveBeenCalledTimes(1);
    expect(fixture.harness.prompt).not.toHaveBeenCalled();
    expect(runState.compaction.diagnostics.context_compaction_reduced).toBe(false);
    expect(warnings).toContainEqual(expect.objectContaining({ warning_kind: "context_compaction_not_reducible" }));
    expect(out.state).toBe(overflowState);
  });

  it.each(["generic_overflow", "byte_limit"] as const)("recovers from %s without learning a token window from bytes", async (kind) => {
    const byteLimit = kind === "byte_limit";
    const state = byteLimit ? { stopReason: "error", lastAssistant: {
      errorMessage: '400: {"error":{"message":"Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes"}}',
    } } : overflowState;
    const fixture = hookHarness({
      sourceMessages: [
        userMessage("a".repeat(100_000)),
        userMessage("b".repeat(100_000)),
        userMessage("c".repeat(100_000)),
      ],
    });
    const reference = byteLimit ? "opencode-go:fictional-byte-limit-model" : "faux:generic-ceiling";
    const runState = freshRunState(fixture.session, {
      policy: { enabled: true, keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
    });
    await runReactiveCompaction(runState, {
      harness: fixture.harness,
      runtime: { model: { id: "m", contextWindow: 128_000 } },
      resolved: { reference },
      options: {},
      promptText: "hi",
      promptImages: [],
      reference,
      onEvent: () => {},
      runtimeWarnings: [],
      state,
      runError: null,
      captureState: async () => ({ stopReason: "endTurn", lastAssistant: null }),
    });
    expect(fixture.harness.compact).toHaveBeenCalledOnce();
    expect(fixture.harness.prompt).toHaveBeenCalledOnce();
    const failedEstimate = runState.compaction.diagnostics.context_failed_request_estimate_tokens;
    expect(failedEstimate).toBeGreaterThan(0);
    expect(failedEstimate).toBeLessThan(128_000);
    const learnedLimit = byteLimit ? null : Math.floor(failedEstimate * 0.90);
    expect(runState.compaction.diagnostics.context_learned_window).toBe(learnedLimit);
    expect(runState.compaction.diagnostics.context_learned_window_source).toBe(kind);
    const nextSession = hookHarness({ sourceMessages: [userMessage("Next text-only request")] });
    const policyOptions = {
      harness: nextSession.harness,
      runtime: { model: { id: "m", contextWindow: 128_000 } },
      resolved: { reference },
      compaction: {},
    };
    expect(resolveLiveCompactionPolicy(policyOptions).contextWindow).toBe(learnedLimit ?? 128_000);
    expect(resolveLiveCompactionPolicy({ ...policyOptions, contextWindowOverride: 200_000 }).contextWindow)
      .toBe(learnedLimit ?? 200_000);
  });

  it("does not fire on a non-overflow error", async () => {
    const runState = freshRunState(fakeSession(), { policy: { enabled: true } });
    const harness = { compact: vi.fn(), waitForIdle: vi.fn(), prompt: vi.fn(), getModel: () => null };
    const benign = { stopReason: "error", lastAssistant: { errorMessage: "401 unauthorized" } };
    const out = await runReactiveCompaction(runState, {
      harness, runtime: {}, resolved: {}, options: {}, promptText: "hi", promptImages: [],
      reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
      state: benign, runError: null, captureState: async () => benign,
    });
    expect(harness.compact).not.toHaveBeenCalled();
    expect(runState.compaction.reactiveAttempted).toBe(false);
    expect(out.runError).toBeNull();
  });

  it("skips when the run was externally aborted or hit max turns", async () => {
    const runState = freshRunState(fakeSession(), { policy: { enabled: true } });
    runState.externalAbort = true;
    const harness = { compact: vi.fn(), waitForIdle: vi.fn(), prompt: vi.fn() };
    await runReactiveCompaction(runState, {
      harness, runtime: {}, resolved: {}, options: {}, promptText: "hi", promptImages: [],
      reference: "faux:m", onEvent: () => {}, runtimeWarnings: [],
      state: overflowState, runError: null, captureState: async () => overflowState,
    });
    expect(runState.compaction.reactiveAttempted).toBe(false);
    expect(harness.compact).not.toHaveBeenCalled();
  });
});

describe("host envelopes at compaction boundaries", () => {
  it("keeps the latest envelope in the retained tail and does not assert an older skill body survived", async () => {
    const latest = '<host_turn_context>Latest Session facts. Skill bodies may remain.</host_turn_context>\n\ncurrent ask';
    const fixture = hookHarness({ sourceMessages: [
      userMessage('<host_turn_context>Old Session facts.</host_turn_context>\n' + 'old '.repeat(20_000)),
      assistantMessage('old skill body '.repeat(5_000)),
      userMessage('intermediate question '.repeat(2_000)),
      assistantMessage('intermediate answer '.repeat(2_000)),
      userMessage(latest),
    ], summary: 'Earlier work was summarized.' });
    const result = await (tryCompact as TryCompact)(fixture.harness, {
      trigger: 'proactive', onEvent: () => {}, runtimeWarnings: [], session: fixture.session,
      policy: { keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 },
    });
    expect(result.applied).toBe(true);
    expect(JSON.stringify(fixture.messages)).toContain(latest.replaceAll('\n', '\\n'));
    expect(JSON.stringify(fixture.messages).includes('old skill body')).toBe(false);
  });
});

describe("terminal compaction accounting", () => {
  it.each(["length", "empty", "aborted", "error", "throw", "no_savings", "success"])("retains operation accounting for %s and commits only usable replies", async (mode) => {
    const fixture = hookHarness();
    const original = [...fixture.messages];
    const events: CompactionEvent[] = [];
    fixture.harness.models.completeSimple.mockImplementation(async () => {
      if (mode === "throw") throw new Error("PRIVATE /secret/path");
      return { ...assistantMessage(mode === "empty" ? "" : "private generated summary"), stopReason: ["length", "aborted", "error"].includes(mode) ? mode : "stop",
        usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 35, cost: { total: 0.03 } } };
    });
    await (tryCompact as TryCompact)(fixture.harness, { trigger: "proactive", session: fixture.session, onEvent: (event) => events.push(event), runtimeWarnings: [], fixedOverheadTokens: 321,
      policy: { keepRecentTokens: 4000, summaryMaxTokens: 2000, compactionMinSavingsTokens: mode === "no_savings" ? 500000 : 0 } });
    const applied = mode === "success" || mode === "length";
    expect(events.filter(event => event.type === "context_compaction").map((event) => event.status)).toEqual(["running", applied ? "succeeded" : mode === "no_savings" ? "skipped" : "failed"]);
    const terminal = events.at(-1)!;
    expect(terminal.accounting.requests).toHaveLength(1);
    expect(terminal.accounting.requests[0]!.costUsd).toBe(mode === "throw" ? null : 0.03);
    expect(terminal.accounting.fullRequestBefore - terminal.accounting.transcriptBefore).toBe(321);
    expect(terminal.accounting.policy.summaryMaxTokens).toBe(2000);
    expect(terminal.accounting.afterSource).toBe(applied ? "persisted" : mode === "no_savings" ? "preview" : null);
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE|secret|private generated/u);
    expect(fixture.persistedCount()).toBe(applied ? 1 : 0);
    if (!applied) expect(fixture.messages).toEqual(original);
    expect(fixture.handlerCount()).toBe(0);
  });
});

describe("1M overflow ceiling across toggles", () => {
  it("keeps learned provider limits authoritative through ON/OFF/ON and global corrections", async () => {
    const fixture = hookHarness();
    const reference = "openai-codex:gpt-6.1-sol";
    let declared = 1_000_000;
    const base = fixture.harness.getModel();
    fixture.harness.getModel = () => ({ ...base, contextWindow: declared });
    const runState = freshRunState(fixture.session, { policy: { enabled: true, keepRecentTokens: 4_000, summaryMaxTokens: 2_000, compactionMinSavingsTokens: 0 } });
    await runReactiveCompaction(runState, {
      harness: fixture.harness, runtime: { model: { ...base, contextWindow: declared } }, resolved: { reference }, options: {},
      promptText: "synthetic question", promptImages: [], reference, onEvent: () => {}, runtimeWarnings: [],
      state: { stopReason: "error", lastAssistant: { errorMessage: "maximum context length is 200000 tokens" } }, runError: null,
      captureState: async () => ({ stopReason: "endTurn", lastAssistant: null }),
    });
    for (declared of [1_000_000, 272_000, 1_000_000]) {
      for (const correction of [undefined, 100_000, 1_200_000]) {
        const policy = (resolveLiveCompactionPolicy as ResolvePolicy)({ harness: fixture.harness, runtime: {}, resolved: { reference }, contextWindowOverride: correction });
        expect(policy.contextWindow).toBe(correction === 100_000 ? 100_000 : 200_000);
      }
    }
  });
});

it("does not suppress reactive recovery after a proactive savings veto in the same run", async () => {
  const fixture = hookHarness();
  (fixture.harness as typeof fixture.harness & { compactionFailureKey: string }).compactionFailureKey = "fictional-savings-recovery";
  const policy = { keepRecentTokens: 4000, summaryMaxTokens: 2000, compactionMinSavingsTokens: 500000 };
  const options = { onEvent: () => {}, runtimeWarnings: [], session: fixture.session, policy };
  expect((await (tryCompact as TryCompact)(fixture.harness, { ...options, trigger: "proactive" })).applied).toBe(false);
  expect(fixture.harness.models.completeSimple).toHaveBeenCalledTimes(1);
  expect((await (tryCompact as TryCompact)(fixture.harness, { ...options, trigger: "reactive_overflow" })).applied).toBe(true);
  expect(fixture.harness.models.completeSimple).toHaveBeenCalledTimes(2);
  expect(fixture.persistedCount()).toBe(1);
});
