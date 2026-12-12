import { parseCompactionProgress } from "@mono-agent/contracts";
import { estimateContextTokens as estimateProviderContext } from "@earendil-works/pi-ai/utils/estimate";
import { summaryRequestOptions } from "../../execution/pi/compaction/summary-policy.js";
import { resolveAgentCompactionPolicy } from "../../agent/compaction.js";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createModels, normalizeContext, fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createPiSessionAdapter } from "../../engine/session-adapter.js";
import { createHarnessAdapter } from "../../execution/pi/driver-adapter.js";
import { activateTurnHarness } from "../../execution/pi/turn-runner.js";
import { JsonlSessionRepo } from "../../engine/session-store.js";
import { createRunDriver } from "../../engine/run-driver.js";
import { resolveRetainedSummaryAdmission } from "../../engine/retained-summary.js";
import { estimateTokens, prepareCompaction } from "../../engine/compaction-kit/compaction.js";
import { checkNativeInheritedPrefix } from "../../execution/pi/handoff-producer.js";
import { projectContext, projectInheritedContext } from "../../engine/request-projection.js";
import { createMidRunCompaction } from "../../execution/pi/compaction/mid-run-compaction.js";
import { createCompactionUsage, manualCompactionAccounting } from "../../telemetry/compaction-usage.js";
import { tryCompact, runReactiveCompaction } from "../../execution/pi/compaction/compaction-driver.js";

import { createSummaryBudget, historicalTuples, protectedHistoricalInput } from "../../engine/compaction-kit/historical-preservation.js";
import { formatFileOperations } from "../../engine/compaction-kit/utils.js";

const tuple = "- Permit; m1; pending; no approval.";
const history = `## Historical events and corrections\n${tuple}\n## Pending items\n- None`;
const answer = (text: string) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }], usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });

async function fixture(summary = history, inherited = false, admitted: boolean | "carry" = false, seedText?: string, strictRecording = false) {
  const inheritedProjection = { messages: [{ role: "user", content: "Fictional inherited prefix.", timestamp: 1 }], coverage: { version: 1, sources: [{ journalId: "frozen", sourceTipId: "tip", sourceSeq: 7, sourceDigest: "3".repeat(64) }] } };
  const root = await mkdtemp(join(tmpdir(), "historical-liveness-"));
  const repo = new JsonlSessionRepo({ sessionsRoot: root });
  const raw = await repo.create({ cwd: "/fictional", ...(inherited ? { hostAuthority: { version: 1, rootId: "1".repeat(64), authorityId: "2".repeat(64), ownerKey: "fictional-owner", historyBucket: "fictional-bucket" }, assertOwned: async () => {} } : {}) });
  let candidate: any, access: any, seed: string | undefined;
  if (admitted) {
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const binding = { version: 1, logicalConversationId: "fictional-owner", conversationId: "fictional-bucket", recordId: "record", generationId: "generation",
      sha256: hash(summary), retainedBytes: Buffer.byteLength(summary), sourceEpoch: "source", sourceRevision: 1,
      publication: { journalId: "source-journal", operationId: "source-cut", sourceDigest: hash("coverage"), summaryDigest: hash(summary) } };
    const entry = `Generated summary evidence id="record" sha256="${hash(summary)}": ${JSON.stringify(summary)}\n`;
    seed = await raw.appendMessage({ role: "user", content: seedText ?? (admitted === "carry" ? "Fictional canonical replay." : entry), timestamp: 1 });
    candidate = { binding, selection: { recordId: binding.recordId, generationId: binding.generationId, sha256: binding.sha256,
      retainedBytes: binding.retainedBytes, packSha256: hash(entry), entry: { startByte: 0, endByte: Buffer.byteLength(entry), sha256: hash(entry) } } };
    if (admitted === "carry") delete candidate.selection;
    access = { destination: { logicalConversationId: "fictional-owner", conversationId: "fictional-bucket", epoch: "destination", handleId: raw.metadata.id },
      assertCurrent: async () => {}, resolve: async () => ({ text: summary }) };
  } else await raw.appendCompaction({ summary, tokensBefore: 10000, retainedTail: [], details: { readFiles: [], modifiedFiles: [] } });
  const faux = fauxProvider({ models: [{ id: "liveness", contextWindow: 100000, maxTokens: 10000 }], tokensPerSecond: 1000000 });
  const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxText("Fictional run continued.")])]);
  const model = faux.getModel();
  const completeSimple = vi.fn(async (..._args: any[]): Promise<any> => answer("Legacy lossy summary."));
  const preparing = vi.fn(async () => {});
  const driverOptions = { model, models, systemPrompt: "Fictional rules.", tools: [],
    ...(strictRecording ? { continuityRecording: true, onCompactionPreparing: preparing } : {}), ...(access ? { retainedSummaryAccess: access } : {}), ...(inherited ? { inheritedProjection } : {}) };
  const driver = createRunDriver(raw, driverOptions);
  if (admitted) {
    await driver.beginTurn("fictional-admission", "host", { kind: "host", ownerKey: "fictional-owner", historyBucket: "fictional-bucket", handleId: raw.metadata.id, turnId: "fictional-admission", baseRevision: 0 });
    await driver.admitRetainedSummary(candidate, seed!); await driver.endTurn("completed");
  }
  const session = { getEntries: () => raw.getEntries(), buildContext: async () => inherited ? projectInheritedContext(await raw.getEntries(), inheritedProjection) : projectContext(await raw.getEntries()) };
  const harness = { models: { completeSimple }, compactionFailureKey: root, getModel: () => model, waitForIdle: () => driver.waitForIdle(),
    setCompactionSettings: (settings: any) => driver.setCompactionSettings(settings),
    setMidRunCompactionArmed: (armed: boolean) => driver.setMidRunCompactionArmed(armed), subscribe: (listener: any) => driver.subscribe(listener),
    on: (_type: string, handler: any) => driver.hooks.on("before_compaction", handler), compact: (options?: Parameters<typeof driver.compact>[0]) => driver.compact(options), prompt: vi.fn((text: string) => driver.prompt(text)) };
  const events: any[] = [], warnings: any[] = [];
  const policy = { enabled: true, summaryMaxTokens: 1000, keepRecentTokens: 1000, compactionMinSavingsTokens: 0, effort: "none", failureCooldownMs: 900000 };
  const compact = (trigger: string, abortSignal?: AbortSignal) => tryCompact(harness, { trigger, abortSignal, ...(strictRecording ? { continuityRecording: true } : {}), onEvent: (event: any) => events.push(event), runtimeWarnings: warnings, session, policy });
  const grow = async () => { for (let i = 0; i < 2; i++) await raw.appendMessage({ role: "user", content: "Fictional context. ".repeat(2000), timestamp: 2 }); };
  const adapters: Awaited<ReturnType<typeof createHarnessAdapter>>[] = [];
  const useAdapter = async (target: ReturnType<typeof harness.getModel>) => {
    await driver.close();
    const adaptedSession = createPiSessionAdapter(raw);
    const adaptedHarness = await createHarnessAdapter(adaptedSession, { ...driverOptions, model: target, models: { completeSimple } });
    adapters.push(adaptedHarness);
    return { harness: adaptedHarness, session: adaptedSession };
  };
  return { root, raw, session, harness, driver, faux, completeSimple, events, warnings, policy, compact, grow, access, preparing, useAdapter,
    close: async () => { for (const adapter of adapters) await adapter.close(); await driver.close(); await raw.close(); await repo.close(); await rm(root, { recursive: true, force: true }); } };
}

// Exercise the old refusal/retry guard in its explicitly strict recording lane.
const strictFixture = (summary = history) => fixture(summary, false, false, undefined, true);

it("the real checkpoint scheduler ignores pre-cut usage in its retained tail", async () => {
  const f = await fixture();
  const beforeCompact = vi.fn(async () => ({ cancel: true }));
  const remove = f.driver.hooks.on("before_compaction", beforeCompact);
  try {
    const retained = { ...answer("Fictional prior answer"), timestamp: 3, usage: { ...answer("").usage, input: 90_000, totalTokens: 90_001 } };
    await f.raw.appendMessage(retained);
    await f.raw.appendCompaction({ summary: history, tokensBefore: 90_001, retainedTail: [retained], details: {} });
    expect((await f.session.buildContext()).messages).toContainEqual(retained);
    await f.driver.setCompactionSettings({ enabled: true, reserveTokens: 50_001, keepRecentTokens: 1000 });
    f.driver.setMidRunCompactionArmed(true);
    expect((await f.driver.prompt("Continue the fictional permit review.")).status).toBe("completed");
    expect(beforeCompact).not.toHaveBeenCalled();
  } finally { remove(); await f.close(); }
});

it("a real journal/driver refusal never suppresses reactive overflow: bypass, commit, and continue the run", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.events.at(-1)).toMatchObject({ status: "skipped", reason: "protected_tuples_missing" });
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    const before = await f.raw.getEntries();
    expect(before.filter((entry: any) => entry.type === "compaction")).toHaveLength(1);
    const runState = { session: f.session, sessionBaselineCount: 0, compaction: { policy: f.policy, diagnostics: {}, applied: false, compactedThisRun: false, reactiveAttempted: false } };
    const result = await runReactiveCompaction(runState, { harness: f.harness, runtime: { model: { contextWindow: 100000 } }, resolved: { reference: "faux:liveness" }, options: {},
      promptText: "Continue fictional work.", reference: "faux:liveness", onEvent: (event: any) => f.events.push(event), runtimeWarnings: f.warnings,
      state: { stopReason: "error" }, runError: new Error("context length exceeded"), captureState: async () => ({ stopReason: "stop" }) });
    expect(result.runError).toBeNull();
    expect(f.completeSimple).toHaveBeenCalledTimes(3); // history + failed correction, then one legacy-count overflow request
    expect(f.harness.prompt).toHaveBeenCalledTimes(1);
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "historical_preservation_bypassed", reason: "protected_tuples_missing" }));
    expect(f.events.some(event => event.reason === "recent_identical_failure")).toBe(false);
    expect((await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction")).toHaveLength(2);
    expect(JSON.stringify(await f.session.buildContext())).toContain("Fictional run continued.");
  } finally { await f.close(); }
});

it("monotone protected growth in real driver cuts reaches unfits and bypasses instead of dead-ending", async () => {
  const f = await strictFixture();
  try {
    let current = history;
    f.completeSimple.mockImplementation(async (_model?: any, context?: any) => {
      const protectedInput = JSON.stringify(context).includes("<protected-historical-tuples>");
      current = protectedInput ? current.replace("\n## Pending items", `\n- New event ${f.completeSimple.mock.calls.length}; ${"fictional detail ".repeat(20)}; pending.\n## Pending items`) : "Legacy compacted history.";
      return answer(current);
    });
    const sizes: number[] = [];
    for (let cut = 0; cut < 20; cut++) {
      await f.grow();
      const calls = f.completeSimple.mock.calls.length;
      expect((await f.compact("proactive")).applied).toBe(true);
      expect(f.completeSimple).toHaveBeenCalledTimes(calls + 1);
      const preservation = f.events.at(-1).accounting.preservation;
      sizes.push(preservation.protectedBytes);
      if (preservation.bypassReason) break;
    }
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "historical_preservation_bypassed", reason: "protected_history_unfits" }));
    expect(sizes.length).toBeGreaterThan(3);
    expect(sizes.every((size, index) => index === 0 || size > sizes[index - 1]!)).toBe(true);
    expect(JSON.stringify(await f.session.buildContext())).toContain("Legacy compacted history.");
  } finally { await f.close(); }
});

it.each(["manual", "reactive_overflow"])("%s reuses oversized protected output without another summary request", async trigger => {
  const f = await fixture();
  try {
    await f.grow();
    f.completeSimple.mockImplementation(async () => answer(history + "\n" + "Fictional prose. ".repeat(400)));
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "historical_preservation_bypassed", reason: "summary_budget_exceeded" }));
  } finally { await f.close(); }
});

it("idle proactive pays once per growth step, but changed protected history permits another attempt", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    for (let attempt = 0; attempt < 3; attempt++) expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(f.events.at(-1).reason).toBe("preservation_growth_required");
    await f.grow();
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(4);
    await f.raw.appendCompaction({ summary: history.replace(tuple, `${tuple} Changed event.`), tokensBefore: 10000,
      retainedTail: (await f.session.buildContext()).messages?.filter((message: any) => ["user", "assistant"].includes(message.role)), details: { readFiles: [], modifiedFiles: [] } });
    await f.raw.appendMessage({ role: "user", content: "Fictional changed summary delta.", timestamp: 3 });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(6);
  } finally { await f.close(); }
});
it.each(["", "(none)", "- (none)", "None", "- None"])("healthy zero-tuple section %s adds no warning/accounting key", async placeholder => {
  const f = await fixture(`## Historical events and corrections\n${placeholder}\n## Pending items\n- None`);
  try {
    await f.grow();
    expect((await f.compact("proactive")).applied).toBe(true);
    expect(f.warnings).toEqual([]);
    expect(f.completeSimple.mock.calls[0]![2].maxTokens).toBe(1000);
    expect(f.events.at(-1).accounting).not.toHaveProperty("preservation");
  } finally { await f.close(); }
});
it.each(["manual", "reactive_overflow"].flatMap(trigger => [false, true].map(split => ({ trigger, split }))))("protected truncation bypasses in $trigger split=$split with at most one extra request", async ({ trigger, split }) => {
  const f = await strictFixture();
  try {
    await f.grow();
    if (split) await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    f.completeSimple.mockImplementation(async () => f.completeSimple.mock.calls.length === 1 ? { ...answer(history), stopReason: "length" } : answer(history));
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(split ? 3 : 2);
    expect(f.events.at(-1).accounting.requests[0]).toMatchObject({ reason: "output_truncated", providerInvoked: true });
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "historical_preservation_bypassed", reason: "output_truncated" }));
  } finally { await f.close(); }
});
it("a protected length refusal is not cached as a failed provider request before reactive recovery", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    f.completeSimple.mockResolvedValueOnce({ ...answer(history), stopReason: "length" });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.events.at(-1).reason).toBe("output_truncated");
    expect((await f.compact("reactive_overflow")).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(f.events.some(event => event.reason === "recent_identical_failure")).toBe(false);
  } finally { await f.close(); }
});
it.each([false, true])("ready inherited-prefix admission bypasses its actual proactive preservation veto, truncated=%s", async truncated => {
  expect(await checkNativeInheritedPrefix([{ role: "user", content: "Fictional inherited prefix.", timestamp: 1 }], { maxTokens: 10000, contextWindow: 100000, reasoning: false }, { summaryMaxTokens: 1000 })).toEqual({ status: "ready" });
  const f = await fixture(history, true);
  try {
    await f.grow();
    if (truncated) f.completeSimple.mockResolvedValueOnce({ ...answer(history), stopReason: "length" });
    expect((await f.compact("proactive")).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(truncated ? 2 : 1);
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "historical_preservation_bypassed", reason: truncated ? "output_truncated" : "protected_tuples_missing" }));
    const checkpoint = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction").at(-1);
    expect(checkpoint.checkpoint.inheritedCoverage.sources[0].journalId).toBe("frozen");
  } finally { await f.close(); }
});
it("a changed split prefix cannot repay an idle refusal below the shared growth threshold", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    expect((await f.compact("proactive")).applied).toBe(false);
    await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "x".repeat(5000) }], timestamp: 3 });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(f.events.at(-1).reason).toBe("preservation_growth_required");
    await f.compact("proactive");
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
  } finally { await f.close(); }
});
it("successful manual recovery clears the idle refusal baseline even with unchanged protected tuples", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    await f.compact("proactive");
    f.completeSimple.mockResolvedValueOnce(answer(history));
    expect((await f.compact("manual")).applied).toBe(true);
    await f.raw.appendMessage({ role: "user", content: "x".repeat(8000), timestamp: 3 });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(5);
    expect(f.events.at(-1).reason).toBe("protected_tuples_missing");
  } finally { await f.close(); }
});

it.each(["manual", "reactive_overflow"])("%s retries only a truncated split prefix with legacy caps", async trigger => {
  const f = await strictFixture();
  try {
    await f.grow();
    await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    f.completeSimple.mockImplementation(async () => f.completeSimple.mock.calls.length === 2 ? { ...answer(history), stopReason: "length" } : answer(history));
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(3);
    expect(f.completeSimple.mock.calls[2]![2].maxTokens).toBeGreaterThan(f.completeSimple.mock.calls[1]![2].maxTokens);
    expect(JSON.stringify(f.completeSimple.mock.calls[2]![1])).not.toContain("<protected-historical-tuples>");
    expect(f.events.at(-1).accounting.requests[1]).toMatchObject({ reason: "output_truncated", providerInvoked: true });
  } finally { await f.close(); }
});
it("legacy truncation after the single extra retry fails normally without looping", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    f.completeSimple.mockResolvedValue({ ...answer(history), stopReason: "length" });
    expect((await f.compact("manual")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(f.completeSimple.mock.calls[1]![2].maxTokens).toBe(1000);
    expect(JSON.stringify(f.completeSimple.mock.calls[1]![1])).not.toContain("<protected-historical-tuples>");
    expect(f.events.at(-1).status).toBe("failed");
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(f.events.at(-1).reason).toBe("recent_identical_failure");
  } finally { await f.close(); }
});

it("shares a single paid refusal across idle, threshold checkpoints and new run controllers until real transcript growth", async () => {
  const f = await strictFixture();
  const runState = { session: f.session, sessionBaselineCount: 0, compaction: { policy: { ...f.policy, contextWindow: 100000, triggerTokens: 10000 },
    diagnostics: { context_fixed_overhead_tokens: 10000, context_user_message_tokens: 0 }, applied: false, compactedThisRun: false, reactiveAttempted: false } };
  const arm = () => createMidRunCompaction(runState, { harness: f.harness, options: { continuityRecording: true }, reference: "faux:liveness", onEvent: (event: any) => f.events.push(event), runtimeWarnings: f.warnings });
  let controller = arm();
  try {
    f.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage([fauxText("Fictional continuation.")])));
    await f.grow();
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(await controller.arm()).toBe(true);
    const unchanged = await f.driver.prompt("Continue fictional work.");
    expect(unchanged.status).toBe("completed");
    expect(f.events.at(-1)).toMatchObject({ reason: "preservation_growth_required", accounting: { midRun: true } });
    expect(f.completeSimple).toHaveBeenCalledTimes(2); // fixed overhead is not new transcript growth
    await controller.disarm();
    controller = arm(); // a fresh turn/controller cannot repay the idle refusal
    expect(await controller.arm()).toBe(true);
    await f.driver.prompt("Continue unchanged fictional work.");
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    await f.raw.appendMessage({ role: "user", content: "Fictional growth. ".repeat(4000), timestamp: 4 });
    await f.driver.prompt("Continue after meaningful growth.");
    expect(f.completeSimple).toHaveBeenCalledTimes(4);
    expect(f.events.at(-1)).toMatchObject({ reason: "protected_tuples_missing", accounting: { midRun: true, splitTurn: false } });
    await controller.disarm();
    await f.compact("proactive"); // threshold refusal also suppresses the next idle check
    expect(f.completeSimple).toHaveBeenCalledTimes(4);
    expect(f.events.at(-1).reason).toBe("preservation_growth_required");
    expect((await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction")).toHaveLength(1);
  } finally { await controller.disarm(); await f.close(); }
});
it("bounds split-cut refusals across idle and advancing mid-run tool steps by shared transcript growth", async () => {
  const f = await strictFixture();
  const runState = { session: f.session, sessionBaselineCount: 0, compaction: { policy: { ...f.policy, contextWindow: 100000, triggerTokens: 10000 },
    diagnostics: { context_fixed_overhead_tokens: 0, context_user_message_tokens: 0 }, applied: false, compactedThisRun: false, reactiveAttempted: false } };
  const cuts: { tokens: number; prefix: string; firstKeptId: string; splitTurn: boolean }[] = [];
  // Observe the real driver's cuts before the controller, without replacing its
  // preparation/dispatch path. A moving cut must not reset the paid baseline.
  const unobserve = f.driver.hooks.on("before_compaction", (event: any) => {
    const prepared = prepareCompaction(event.branchEntries, { keepRecentTokens: f.policy.keepRecentTokens }).value;
    const context = projectContext(event.branchEntries).messages!;
    cuts.push({ tokens: context.reduce((sum: number, message: any) => sum + estimateTokens(message), 0),
      prefix: JSON.stringify(prepared.turnPrefixMessages), splitTurn: prepared.isSplitTurn,
      firstKeptId: event.branchEntries.find((entry: any) => entry.type === "message" && entry.message === prepared.retainedTail[0])?.id });
  });
  const controller = createMidRunCompaction(runState, { harness: f.harness, options: { continuityRecording: true }, reference: "faux:liveness",
    onEvent: (event: any) => f.events.push(event), runtimeWarnings: f.warnings });
  const observed: { calls: number; tokens: number }[] = [];
  const step = vi.fn(async () => ({ content: [{ type: "text", text: "Fictional step completed." }] }));
  f.driver.setTools([{ name: "FictionalStep", description: "Fictional bounded step", parameters: { type: "object", properties: {} }, execute: step }]);
  try {
    await f.grow();
    await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "a".repeat(6000) }], timestamp: 3 });
    await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "b".repeat(2400) }], timestamp: 4 });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.events.at(-1)).toMatchObject({ reason: "protected_tuples_missing", accounting: { splitTurn: true } });
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    const baseline = cuts[0]!.tokens, growth = Math.max(8192, Math.ceil(baseline * 0.1));
    expect(growth).toBe(8192);
    f.faux.setResponses(Array.from({ length: 8 }, (_, index) => () => {
      observed.push({ calls: f.completeSimple.mock.calls.length, tokens: cuts.at(-1)!.tokens });
      return index === 7 ? fauxAssistantMessage([fauxText("Fictional run completed.")])
        : fauxAssistantMessage([fauxText("c".repeat(5600)), fauxToolCall("FictionalStep", {}, { id: `fictional-step-${index}` })]);
    }));
    expect(await controller.arm()).toBe(true);
    // This pending prompt shifts the idle cut to the next assistant while both
    // remain split. Subsequent tool rounds each move it further by >1,000 tokens.
    expect((await f.driver.prompt("p".repeat(2000))).status).toBe("completed");
    expect(step).toHaveBeenCalledTimes(7);
    expect(observed).toHaveLength(8);
    expect(cuts).toHaveLength(9); // idle + initial request + seven tool-round checkpoints
    expect(cuts.every(cut => cut.splitTurn)).toBe(true);
    expect(new Set(cuts.map(cut => cut.firstKeptId)).size).toBe(cuts.length);
    expect(cuts.every(cut => typeof cut.firstKeptId === "string")).toBe(true);
    expect(new Set(cuts.map(cut => cut.prefix)).size).toBe(cuts.length);
    expect(observed.map(row => row.calls)).toEqual([2, 2, 2, 2, 2, 2, 4, 4]);
    for (const row of observed.slice(0, 6)) expect(row.tokens - baseline).toBeLessThan(growth);
    for (let index = 1; index < observed.length; index++) {
      const added = observed[index]!.tokens - observed[index - 1]!.tokens;
      expect(added).toBeGreaterThan(1000);
      expect(added).toBeLessThan(growth);
    }
    expect(observed[6]!.tokens - baseline).toBeGreaterThanOrEqual(growth);
    expect(observed[7]!.tokens - observed[6]!.tokens).toBeLessThan(Math.max(8192, Math.ceil(observed[6]!.tokens * 0.1)));
    expect(f.events.filter(event => event.reason === "protected_tuples_missing")).toHaveLength(2);
    expect(f.events.filter(event => event.accounting?.midRun && event.status === "skipped").every(event => event.accounting.splitTurn)).toBe(true);
    await controller.disarm();
    await f.compact("proactive"); // growth-paid threshold refusal also gates idle, despite a changed prefix
    expect(f.completeSimple).toHaveBeenCalledTimes(4);
    expect(f.events.at(-1).reason).toBe("preservation_growth_required");
    expect((await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction")).toHaveLength(1);
  } finally { await controller.disarm(); unobserve(); await f.close(); }
});
it("zero-tuple legacy truncation remains a cached provider failure", async () => {
  const f = await strictFixture("## Goal\nFictional continuation without historical tuples.");
  try {
    await f.grow();
    f.completeSimple.mockResolvedValue({ ...answer("Legacy partial output"), stopReason: "length" });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.events.at(-1)).toMatchObject({ status: "failed", accounting: { requests: [expect.objectContaining({ reason: "output_truncated" })] } });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1).reason).toBe("recent_identical_failure");
    f.completeSimple.mockResolvedValueOnce(answer("Recovered fictional summary."));
    const runState = { session: f.session, sessionBaselineCount: 0, compaction: { policy: f.policy, diagnostics: {}, applied: false, compactedThisRun: false, reactiveAttempted: false } };
    const overflow = { harness: f.harness, runtime: {}, resolved: { reference: "faux:liveness-overflow" }, options: {},
      promptText: "Continue fictional work.", reference: "faux:liveness", onEvent: (event: any) => f.events.push(event), runtimeWarnings: f.warnings,
      state: { stopReason: "error" }, runError: new Error("context length exceeded"), captureState: async () => ({ stopReason: "stop" }) };
    const result = await runReactiveCompaction(runState, overflow);
    expect(result.runError).toBeNull();
    expect(f.events.at(-1)).toMatchObject({ trigger: "overflow", status: "succeeded" });
    await runReactiveCompaction(runState, overflow);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect(f.harness.prompt).toHaveBeenCalledTimes(1);
  } finally { await f.close(); }
});
it("keeps partial native usage defined across durable reload without inventing a complete bill", async () => {
  const f = await strictFixture();
  try {
    await f.grow();
    f.completeSimple.mockResolvedValueOnce({ ...answer(history), stopReason: "length", usage: undefined }).mockResolvedValue(answer(history));
    expect((await f.compact("manual")).applied).toBe(true);
    const native = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction").at(-1);
    expect(native.usage).toMatchObject({ input: 1, output: 1, totalTokens: 2, partial: true, cost: { total: 0 } });
    const collector = createCompactionUsage(); collector.observe(f.events.at(-1));
    expect(collector.slice()).toMatchObject({ input_tokens: 1, output_tokens: 1, cost_usd: null, cost_partial: true, known_cost_usd: 0 });
    expect(manualCompactionAccounting(collector.slice())).toMatchObject({ usageIncluded: false, requests: [{ costUsd: null }, { costUsd: 0 }] });
    await f.raw.sync();
    const metadata = f.raw.metadata;
    await f.driver.close(); await f.raw.close();
    const reopenedRepo = new JsonlSessionRepo({ sessionsRoot: f.root }), reopened = await reopenedRepo.open(metadata);
    try {
      const entries = await reopened.getEntries();
      expect(entries.filter((entry: any) => entry.type === "compaction").at(-1).usage).toEqual(native.usage);
      const projected = projectContext(entries).messages!;
      expect(JSON.stringify(projected)).toContain("Permit; m1; pending; no approval.");
      expect(projected.filter((message: any) => message.role === "compactionSummary").every((message: any) => message.usage === undefined)).toBe(true);
    } finally { await reopened.close(); await reopenedRepo.close(); }
  } finally { await f.close(); }
});

it.each([false, true])("authenticated cold predecessor reaches ordinary/split protection before budgeting (split=%s)", async split => {
  const f = await fixture(history, false, true);
  try {
    await f.grow();
    if (split) await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.events.at(-1)).toMatchObject({ reason: "protected_tuples_missing", accounting: { splitTurn: split, preservation: { protectedTupleCount: 1 } } });
    expect(JSON.stringify(f.completeSimple.mock.calls[0]![1])).toContain("<previous-summary>");
    expect(JSON.stringify(f.completeSimple.mock.calls[0]![1])).toContain("<protected-historical-tuples>");
    expect((await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction")).toHaveLength(0);
    await f.grow(); f.completeSimple.mockResolvedValue(answer(history));
    expect((await f.compact("proactive")).applied).toBe(true);
    const cut = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction").at(-1);
    expect(cut.checkpoint.retainedSummaryCoverage.admissionId).toBe(f.raw.validator.retainedSummaryAdmission.id);
  } finally { await f.close(); }
});
it.each(["manual", "reactive_overflow"])("authenticated cold predecessor preserves %s liveness bypass", async trigger => {
  const f = await fixture(history, false, true);
  try {
    await f.grow();
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "historical_preservation_bypassed", reason: "protected_tuples_missing" }));
  } finally { await f.close(); }
});
it("shares active admission's paid refusal across the real idle and threshold hooks", async () => {
  const f = await fixture(history, false, true);
  const state = { session: f.session, sessionBaselineCount: 0, compaction: { policy: { ...f.policy, contextWindow: 100000, triggerTokens: 10000 },
    diagnostics: { context_fixed_overhead_tokens: 10000, context_user_message_tokens: 0 }, applied: false, compactedThisRun: false, reactiveAttempted: false } };
  const controller = createMidRunCompaction(state, { harness: f.harness, options: {}, reference: "faux:liveness", onEvent: (event: any) => f.events.push(event), runtimeWarnings: f.warnings });
  try {
    await f.grow(); expect((await f.compact("proactive")).applied).toBe(false); expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(await controller.arm()).toBe(true);
    expect((await f.driver.prompt("Continue fictional work.")).status).toBe("completed");
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)).toMatchObject({ reason: "preservation_growth_required", accounting: { midRun: true } });
    expect((await f.raw.getEntries()).some((entry: any) => entry.type === "compaction")).toBe(false);
  } finally { await controller.disarm(); await f.close(); }
});

it("commits the paid retained-only cut when steering queues input during generation, before and after coverage", async () => {
  const f = await fixture(history, false, true);
  try {
    await f.grow();
    await f.driver.beginTurn("fictional-steered", "synthetic", { kind: "host", ownerKey: "fictional-owner", historyBucket: "fictional-bucket", handleId: f.raw.metadata.id, turnId: "fictional-steered", baseRevision: 1,
      reconciliation: { version: 1, purpose: "compaction", fenceDigest: "a".repeat(64), initialInputId: null } });
    f.completeSimple.mockImplementation(async () => {
      const before = { tip: f.raw.tip, seq: f.raw.seq };
      await f.driver.steer("Fictional queued input.", { inputId: `steer-${f.completeSimple.mock.calls.length}` });
      expect(f.raw.tip).toBe(before.tip); expect(f.raw.seq).toBeGreaterThan(before.seq);
      return answer(history);
    });
    for (let index = 0; index < 2; index++) {
      const attempt = await f.compact("proactive");
      expect(attempt.applied, JSON.stringify({ index, attempt, events: f.events, warnings: f.warnings })).toBe(true);
      expect((await f.raw.getEntries()).at(-1).checkpoint.retainedSummaryCoverage.admissionId).toBe(f.raw.validator.retainedSummaryAdmission.id);
      if (index === 0) await f.grow();
    }
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    expect([...f.raw.validator.inputs.values()].filter((input: any) => input.state === "queued")).toHaveLength(2);
    await f.driver.endTurn("completed", { text: null, error: null, failureKind: null, cancelled: false, stopReason: "compaction" });
  } finally { await f.close(); }
});

it.each([false, true])("counts the seed quotation, previous summary and protected frames in provider headroom (split=%s)", async split => {
  const f = await fixture(history, false, true);
  try {
    await f.grow();
    if (split) await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    await f.compact("proactive");
    const context = f.completeSimple.mock.calls[0]![1], prompt = context.messages[0].content[0].text;
    expect(prompt).toContain(JSON.stringify(history)); // Quoted copy in the actual seed pack.
    expect(prompt).toContain(`<previous-summary>\n${history}\n</previous-summary>`);
    expect(prompt).toContain("<protected-historical-tuples>");
    const input = estimateProviderContext(normalizeContext(context)).tokens;
    const recorded = f.events.at(-1).accounting.requests[0], minimum = recorded.minimumAnswerTokens;
    const model = { ...f.harness.getModel(), contextWindow: input + 4096 + minimum - 1, maxTokens: 10000 };
    const policy = (value: any) => summaryRequestOptions(model, value, { maxTokens: recorded.textTargetTokens }, "none", minimum);
    const full = policy(context);
    expect(full.metadata.availableProviderTokens).toBe(minimum - 1); expect(full.canDispatch).toBe(false);
    for (const remove of [JSON.stringify(history), `<previous-summary>\n${history}\n</previous-summary>\n\n`, /<protected-historical-tuples>[\s\S]*?<\/protected-historical-tuples>\s*/u]) {
      const reduced = structuredClone(context); reduced.messages[0].content[0].text = prompt.replace(remove, "");
      expect(estimateProviderContext(normalizeContext(reduced)).tokens).toBeLessThan(input);
      expect(policy(reduced).canDispatch).toBe(true);
    }
  } finally { await f.close(); }
});

it("applies a cut without retained coverage when source disappears after the summary, warning only once", async () => {
  const f = await fixture(history, false, true);
  try {
    await f.grow();
    const warnings: any[] = [], append = vi.spyOn(f.raw, "appendCompaction");
    f.driver.subscribe((event: any) => { if (event.code === "retained_summary_legacy_fallback") warnings.push(event); });
    const resolve = vi.fn(async (): Promise<{ text: string } | undefined> => ({ text: history }));
    f.access.resolve = resolve;
    f.completeSimple.mockImplementation(async () => {
      const result = answer(history); // Generation completed while the source was available.
      resolve.mockResolvedValue(undefined); // Purge before the driver's post-summary recheck/append.
      return result;
    });
    expect((await f.compact("manual")).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledOnce(); expect(resolve).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledOnce(); expect(append.mock.calls[0]![3]).toBeUndefined();
    const cuts = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction");
    expect(cuts).toHaveLength(1); expect(cuts[0].checkpoint.retainedSummaryCoverage).toBeUndefined();
    expect(warnings).toHaveLength(1); expect(JSON.stringify(warnings)).not.toContain(history);
    const warn = vi.fn();
    expect(await resolveRetainedSummaryAdmission(f.raw, f.access, warn)).toBeUndefined();
    expect(resolve).toHaveBeenCalledTimes(2); expect(warn).not.toHaveBeenCalled(); expect(warnings).toHaveLength(1);
  } finally { await f.close(); }
});

// The pack remains ordinary conversation data even at the future 16k ceiling.
// It is not the omitted predecessor, and PR2 does not raise the shipping cap.
it.each(["proactive", "manual", "reactive_overflow"].flatMap(trigger => [false, true].map(split => ({ trigger, split }))))("drops a retained-only predecessor before any dispatch: $trigger split=$split", async ({ trigger, split }) => {
  const source = `## Goal
${"Fictional source detail. ".repeat(18000)}

${history}`;
  const maximalPack = "Fictional pack evidence. ".repeat(2100).slice(0, 47952);
  const f = await fixture(source, false, "carry", maximalPack);
  try {
    f.harness.getModel().contextWindow = 50000;
    await f.grow();
    if (split) await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    f.completeSimple.mockImplementation(async (_model, context) => {
      const text = JSON.stringify(context);
      expect(text).not.toContain("<previous-summary>");
      expect(text).not.toContain("<protected-historical-tuples>");
      expect(text).not.toContain("Fictional source detail.");
      expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "retained_summary_legacy_fallback", reason: "destination_headroom" }));
      return answer("Legacy compacted context.");
    });
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(split ? 2 : 1);
    const cut = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction").at(-1);
    expect(cut.checkpoint.retainedSummaryCoverage).toBeUndefined();
    expect(f.raw.validator.retainedSummaryAdmission.kind).toBe("reseed_predecessor_admitted");
    // Branch-local native precedence, then rewind to the still-active receipt.
    expect(await resolveRetainedSummaryAdmission(f.raw, f.access)).toBeUndefined();
    await f.raw.moveTo(f.raw.validator.retainedSummaryAdmission.payload.seed.entryId);
    expect((await resolveRetainedSummaryAdmission(f.raw, f.access))?.text).toBe(source);
  } finally { await f.close(); }
});
it("drops an oversized retained split-reuse output envelope before dispatch, even with zero tuples", async () => {
  const f = await fixture(`## Goal
${"Fictional reused history. ".repeat(2000)}`, false, "carry", "Fictional canonical prefix. ".repeat(400));
  try {
    // Keep the seed inside the turn prefix; no separate history call is needed.
    await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    const result = await f.compact("proactive");
    expect(result.applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "retained_summary_legacy_fallback", reason: "destination_headroom" }));
    expect((await f.raw.getEntries()).at(-1).checkpoint.retainedSummaryCoverage).toBeUndefined();
  } finally { await f.close(); }
});

it.each(["proactive", "manual", "reactive_overflow"].flatMap(trigger => [false, true].map(split => ({ trigger, split }))))("keeps a fitted whole carry with maximal pack protected and covered: $trigger split=$split", async ({ trigger, split }) => {
  const source = `## Goal
${"Fictional source detail. ".repeat(2600)}

${history}`;
  const f = await fixture(source, false, "carry", "Fictional pack evidence. ".repeat(2100).slice(0, 47952));
  try {
    await f.grow();
    if (split) await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    f.completeSimple.mockImplementation(async () => answer(history));
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(split ? 2 : 1);
    expect(JSON.stringify(f.completeSimple.mock.calls[0]![1])).toContain("<previous-summary>");
    expect(JSON.stringify(f.completeSimple.mock.calls[0]![1])).toContain("<protected-historical-tuples>");
    expect(f.warnings).not.toContainEqual(expect.objectContaining({ warning_kind: "retained_summary_legacy_fallback" }));
    expect((await f.raw.getEntries()).at(-1).checkpoint.retainedSummaryCoverage.admissionId).toBe(f.raw.validator.retainedSummaryAdmission.id);
  } finally { await f.close(); }
});
it("retains a carry for reconsideration when even the legacy request cannot fit", async () => {
  const f = await fixture(`## Goal
${"Fictional source detail. ".repeat(3000)}

${history}`, false, "carry", "Fictional pack. ".repeat(3000));
  try {
    f.harness.getModel().contextWindow = 2000; await f.grow();
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).not.toHaveBeenCalled();
    expect(f.events.at(-1).reason).toBe("insufficient_summary_headroom");
    expect((await f.raw.getEntries()).some((entry: any) => entry.type === "compaction")).toBe(false);
    expect((await resolveRetainedSummaryAdmission(f.raw, f.access))?.admissionId).toBe(f.raw.validator.retainedSummaryAdmission.id);
  } finally { await f.close(); }
});

it.each([100, 300])("preflights the effective bypass frame at the exact destination boundary (tuple size=%s)", async repeats => {
  const source = `## Historical events and corrections\n- Fictional condition; ${"recorded evidence. ".repeat(repeats)}\n## Pending items\n- Review.`;
  const high = await fixture(source, false, "carry");
  const low = await fixture(source, false, "carry");
  const reason = repeats === 100 ? "protected_template_unfits" : "protected_history_unfits";
  try {
    await high.grow();
    expect((await high.compact("manual")).applied).toBe(true);
    const context = high.completeSimple.mock.calls[0]![1];
    const recorded = high.events.at(-1).accounting.requests[0];
    expect(high.events.at(-1).accounting.preservation.bypassReason).toBe(reason);
    expect(context.messages[0].content[0].text).toContain(`<previous-summary>\n${source}\n</previous-summary>`);
    expect(JSON.stringify(context)).not.toContain("<protected-historical-tuples>");
    const model = low.harness.getModel();
    model.contextWindow = estimateProviderContext(normalizeContext(context)).tokens + 4096 + recorded.minimumAnswerTokens;
    const options = { maxTokens: recorded.textTargetTokens };
    expect(summaryRequestOptions(model, context, options, "none", recorded.minimumAnswerTokens).canDispatch).toBe(true);
    const framed = structuredClone(context);
    framed.messages[0].content[0].text = framed.messages[0].content[0].text.replace("</previous-summary>\n\n",
      `</previous-summary>\n\n${protectedHistoricalInput(historicalTuples(source))}`);
    expect(summaryRequestOptions(model, framed, options, "none", recorded.minimumAnswerTokens).canDispatch).toBe(false);
    await low.grow();
    expect((await low.compact("manual")).applied).toBe(true);
    expect(low.completeSimple).toHaveBeenCalledOnce();
    expect(low.completeSimple.mock.calls[0]![1].messages[0].content[0].text).toContain(`<previous-summary>\n${source}\n</previous-summary>`);
    expect(JSON.stringify(low.completeSimple.mock.calls[0]![1])).not.toContain("<protected-historical-tuples>");
    expect(low.warnings).not.toContainEqual(expect.objectContaining({ warning_kind: "retained_summary_legacy_fallback" }));
    expect(low.events.at(-1).accounting.preservation.bypassReason).toBe(reason);
    expect((await low.raw.getEntries()).at(-1).checkpoint.retainedSummaryCoverage.admissionId).toBe(low.raw.validator.retainedSummaryAdmission.id);
  } finally { await high.close(); await low.close(); }
});

it("keeps the whole carry when only the dispatch frame-only input fallback fits", async () => {
  const source = `## Historical events and corrections\n- Fictional condition; ${"recorded evidence. ".repeat(40)}\n## Pending items\n- Review.`;
  const high = await fixture(source, false, "carry");
  const low = await fixture(source, false, "carry");
  try {
    await high.grow(); high.completeSimple.mockResolvedValue(answer(source));
    expect((await high.compact("proactive")).applied).toBe(true);
    const framed = high.completeSimple.mock.calls[0]![1];
    const recorded = high.events.at(-1).accounting.requests[0];
    expect(high.events.at(-1).accounting.preservation.bypassReason).toBeNull();
    const frame = protectedHistoricalInput(historicalTuples(source));
    expect(framed.messages[0].content[0].text).toContain(frame);
    const unframed = structuredClone(framed);
    unframed.messages[0].content[0].text = unframed.messages[0].content[0].text.replace(frame, "");
    const model = low.harness.getModel(), legacyMinimum = low.policy.summaryMaxTokens;
    model.contextWindow = estimateProviderContext(normalizeContext(unframed)).tokens + 4096 + legacyMinimum;
    expect(summaryRequestOptions(model, framed, { maxTokens: recorded.textTargetTokens }, "none", recorded.minimumAnswerTokens).canDispatch).toBe(false);
    expect(summaryRequestOptions(model, unframed, { maxTokens: legacyMinimum }, "none", legacyMinimum).canDispatch).toBe(true);
    await low.grow();
    expect((await low.compact("proactive")).applied).toBe(true);
    expect(low.completeSimple).toHaveBeenCalledOnce();
    const actual = low.completeSimple.mock.calls[0]![1].messages[0].content[0].text;
    expect(actual).toContain(`<previous-summary>\n${source}\n</previous-summary>`);
    expect(actual).not.toContain("<protected-historical-tuples>");
    expect(low.events.at(-1).accounting.preservation.bypassReason).toBe("protected_input_unfits");
    expect(low.events.at(-1).accounting.requests[0]).toMatchObject({ minimumAnswerTokens: legacyMinimum, textTargetTokens: legacyMinimum, providerInvoked: true });
    expect(low.warnings).not.toContainEqual(expect.objectContaining({ warning_kind: "retained_summary_legacy_fallback" }));
    expect((await low.raw.getEntries()).at(-1).checkpoint.retainedSummaryCoverage.admissionId).toBe(low.raw.validator.retainedSummaryAdmission.id);
  } finally { await high.close(); await low.close(); }
});

it.each([
  { name: "fits", draftCount: 25, revisionCount: 28, revisionTokens: 10740, useRevision: true, note: undefined },
  { name: "does not improve preservation", draftCount: 25, revisionCount: 25, revisionTokens: 10740, useRevision: false, note: "protected_tuples_missing" },
  { name: "restores only some tuples", draftCount: 25, revisionCount: 26, revisionTokens: 10740, useRevision: true, note: "protected_tuples_missing" },
  { name: "exceeds the composed target", draftCount: 25, revisionCount: 28, revisionTokens: 11100, useRevision: true, note: "summary_budget_exceeded" },
  { name: "is not needed for a size-only overrun", draftCount: 28, revisionCount: 28, revisionTokens: 10740, useRevision: false, note: "summary_budget_exceeded" },
])("commits a warm 12k cut when the draft revision $name", async ({ draftCount, revisionCount, revisionTokens, useRevision, note }) => {
  const tuples = Array.from({ length: 28 }, (_, i) => `- Fictional archive item ${i + 1}; version A superseded by B; review pending.`);
  const section = (count: number) => `## Historical events and corrections\n${tuples.slice(0, count).join("\n")}`;
  const sized = (count: number, tokens: number) => {
    const text = `${section(count)}\n\n## Critical Context\n`;
    return text + "x".repeat(tokens * 4 - text.length);
  };
  const f = await fixture(section(28));
  try {
    f.policy.summaryMaxTokens = 12000;
    const model = { ...f.harness.getModel(), provider: "openai-codex", api: "openai-codex-responses" };
    f.harness.getModel = () => model;
    const budget = createSummaryBudget(12000, estimateTokens);
    const file = "/fictional/inventory";
    const extraChars = 4 * (964 - budget.estimate(formatFileOperations([file], [])));
    const readFile = file + "/archive".repeat(Math.floor(extraChars / 8)) + "x".repeat(extraChars % 8);
    const metadata = formatFileOperations([readFile], []);
    await f.raw.appendCompaction({ summary: section(28), tokensBefore: 10000, retainedTail: [], details: { readFiles: [readFile] } });
    await f.grow();
    await f.grow(); // Leave real savings even after retaining one recent message.
    const draft = sized(draftCount, 11510);
    const revision = sized(revisionCount, revisionTokens);
    expect(budget.estimate(draft + metadata)).toBe(12474);
    if (revisionTokens === 10740) expect(budget.estimate(revision + metadata)).toBe(11704);
    f.completeSimple.mockResolvedValueOnce(answer(draft)).mockResolvedValueOnce(answer(revision));
    expect((await f.compact("proactive")).applied).toBe(true);
    const attempted = draftCount < 28;
    const missingTupleCount = 28 - (useRevision ? revisionCount : draftCount);
    expect(f.completeSimple).toHaveBeenCalledTimes(attempted ? 2 : 1);
    const event = f.events.at(-1);
    expect(event).toMatchObject({ type: "context_compaction", status: "succeeded",
      accounting: { splitTurn: false, preservation: { protectedTupleCount: 28, missingTupleCount,
        bypassReason: note ?? null, finalSummaryEstimateTokens: (useRevision ? revisionTokens : 11510) + 964 } } });
    expect(event.reason).toBe(note);
    expect(event.accounting.requests[0]).toMatchObject({ textTargetTokens: 9380, generatedSummaryTokens: 11510 });
    expect(event.accounting.preservation.revision).toEqual(!attempted ? undefined : useRevision ? { status: "accepted" }
      : { status: "rejected", reason: "tuples_missing", missingTupleCount: 28 - revisionCount });
    if (attempted) {
      expect(event.accounting.requests[1]).toMatchObject({ textTargetTokens: 8828, generatedSummaryTokens: revisionTokens, recoveryReason: "protected_tuples_missing" });
      expect(f.completeSimple.mock.calls[1]![1].systemPrompt).toContain("at most 35312 UTF-16 characters");
    }
    const checkpoints = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction");
    expect(checkpoints).toHaveLength(3);
    expect(checkpoints.at(-1).summary).toBe((useRevision ? revision : draft) + metadata);
  } finally { await f.close(); }
});

it.each(["proactive", "manual"])("keeps the paid split prefix and best history for warm %s", async trigger => {
  const f = await fixture();
  try {
    await f.grow();
    await f.raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional suffix. ".repeat(2000) }], timestamp: 3 });
    const draft = "## Goal\n- Review archived crates.";
    const prefix = "## Context for Suffix\n- Count the crates.";
    f.completeSimple.mockResolvedValueOnce(answer(draft)).mockResolvedValueOnce(answer(prefix)).mockResolvedValueOnce(answer(history));
    expect((await f.compact(trigger)).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(3);
    const event = f.events.at(-1);
    expect(event).toMatchObject({ status: "succeeded", accounting: { splitTurn: true, preservation: { revision: { status: "accepted" }, missingTupleCount: 0 } } });
    expect(event.accounting.requests[2].recoveryReason).toBe("protected_tuples_missing");
    const checkpoint = (await f.raw.getEntries()).at(-1);
    expect(checkpoint.summary).toBe(history + "\n\n---\n\n**Turn Context (split turn):**\n\n" + prefix);
  } finally { await f.close(); }
});

it("keeps a nonempty truncated warm draft with all protected tuples", async () => {
  const f = await fixture();
  try {
    await f.grow();
    f.completeSimple.mockResolvedValueOnce({ ...answer(history), stopReason: "length" });
    expect((await f.compact("manual")).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)).toMatchObject({ status: "succeeded", reason: "output_truncated" });
    expect((await f.raw.getEntries()).at(-1).summary).toBe(history);
  } finally { await f.close(); }
});

it("keeps the warm model window as a hard bound even for a paid summary that saves tokens", async () => {
  const f = await fixture();
  try {
    const model = { ...f.harness.getModel(), contextWindow: 40_000 };
    f.harness.getModel = () => model;
    await f.grow();
    await f.grow();
    f.completeSimple.mockResolvedValueOnce(answer(`${history}\n## Critical Context\n${"x".repeat(80_000)}`));
    expect((await tryCompact(f.harness, { trigger: "proactive", onEvent: (event: any) => f.events.push(event),
      runtimeWarnings: f.warnings, session: f.session, policy: f.policy, fixedOverheadTokens: 12_000 })).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)).toMatchObject({ status: "skipped", reason: "context_too_large" });
    expect((await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction")).toHaveLength(1);
  } finally { await f.close(); }
});

it("corrects a missing occurrence with one summary-only request and commits the exact provider revision", async () => {
  const predecessor = history.replace(tuple, `${tuple}\n${tuple}\n- Fictional independent event.`);
  const draft = history.replace(tuple, `${tuple}\n- Fictional independent event.`);
  const revised = `${predecessor}\n\n## Next Steps\n- Finish fictional review.`;
  const f = await fixture(predecessor);
  try {
    await f.grow();
    f.completeSimple.mockResolvedValueOnce(answer(draft)).mockResolvedValueOnce(answer(revised));
    expect((await f.compact("proactive")).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    const [, context, options] = f.completeSimple.mock.calls[1]!;
    const contents = context.messages[0].content;
    expect(contents).toContain(JSON.stringify(draft));
    expect(contents).toContain(protectedHistoricalInput([tuple]));
    expect(contents).not.toContain("Fictional context.");
    expect(context.tools ?? []).toEqual([]);
    expect(options).toMatchObject({ maxRetries: 0, transport: "sse", cacheRetention: "none" });
    expect(f.events.at(-1)).toMatchObject({ status: "succeeded", accounting: { requests: [
      { requestOrdinal: 1, providerInvoked: true, status: "succeeded", output: 1 },
      { requestOrdinal: 2, providerInvoked: true, status: "succeeded", recoveryReason: "protected_tuples_missing", output: 1 },
    ], preservation: { missingTupleCount: 0, bypassReason: null, hostCarriedBytes: 0, revision: { status: "accepted" } } } });
    const usage = createCompactionUsage();
    usage.observe(f.events.at(-1));
    expect(usage.slice()).toMatchObject({ input_tokens: 2, output_tokens: 2, cost_usd: 0 });
    const checkpoints = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction");
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints.at(-1).summary).toBe(revised);
  } finally { await f.close(); }
});

it.each([
  ["over byte limit", "over_length"],
  ["provider throws", "provider_error"],
  ["provider error reply", "provider_error"],
  ["truncated reply", "not_stop"],
  ["empty reply", "empty"],
  ["abort before correction", "aborted"],
  ["abort during correction", "aborted"],
  ["aborted reply", "aborted"],
])("records %s and reports %s for an unusable revision", async (failure, reason) => {
  const f = await fixture();
  const abort = new AbortController();
  try {
    await f.grow();
    f.completeSimple.mockImplementationOnce(async () => {
      if (failure === "abort before correction") abort.abort();
      return answer("Fictional omission.");
    }).mockImplementationOnce(async (_model, _context, options) => {
      if (failure === "provider throws") throw new Error("Fictional provider error");
      if (failure === "abort during correction") {
        abort.abort();
        expect(options.signal.aborted).toBe(true);
      }
      if (failure === "provider error reply") return { ...answer(history), stopReason: "error", errorMessage: "Fictional provider error" };
      if (failure === "truncated reply") return { ...answer(history), stopReason: "length" };
      if (failure === "aborted reply") return { ...answer(history), stopReason: "aborted" };
      return answer(failure === "over byte limit" ? "雪".repeat(350_000) : failure === "empty reply" ? " \n " : history);
    });
    const result = await f.compact("proactive", abort.signal);
    expect(result.applied).toBe(!abort.signal.aborted);
    expect(f.completeSimple).toHaveBeenCalledTimes(failure === "abort before correction" ? 1 : 2);
    const event = f.events.at(-1);
    if (!abort.signal.aborted) expect(event).toMatchObject({ type: "context_compaction", status: "succeeded", reason: "protected_tuples_missing",
      accounting: { preservation: { missingTupleCount: 1, bypassReason: "protected_tuples_missing", refusalReason: null } } });
    expect(event.accounting.preservation.revision).toEqual({ status: "rejected", reason, ...(reason === "over_length" ? { summaryBytes: 1_050_000 } : {}) });
    const checkpoints = (await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction");
    expect(checkpoints).toHaveLength(abort.signal.aborted ? 1 : 2);
    if (!abort.signal.aborted) expect(checkpoints.at(-1).summary).toBe("Fictional omission.");
  } finally { await f.close(); }
});

function useCodexSummaryModel(f: Awaited<ReturnType<typeof fixture>>) {
  const model = { ...f.harness.getModel(), id: "fictional-summarizer", provider: "openai-codex", api: "openai-codex-responses",
    contextWindow: 240_000, maxTokens: 32_000, reasoning: true, thinkingLevelMap: { off: null, minimal: null } };
  f.harness.getModel = () => model as ReturnType<typeof f.harness.getModel>;
  f.policy.summaryMaxTokens = resolveAgentCompactionPolicy({}, model).summaryMaxTokens;
}

const visibleTarget = (context: { systemPrompt: string }) => Number(/Visible summary target: at most (\d+) UTF-16/u.exec(context.systemPrompt)?.[1]);

// The engine cut lands inside a turn with old history and a tool-heavy prefix.
async function seedToolHeavySplit(f: Awaited<ReturnType<typeof fixture>>) {
  await f.grow();
  await f.grow();
  await f.raw.appendMessage({ ...answer("Fictional archive analysis."), timestamp: 3,
    content: [{ type: "toolCall", id: "fictional-read", name: "Read", arguments: { file_path: "/fictional/catalog" } }] });
  await f.raw.appendMessage({ role: "toolResult", toolName: "Read", toolCallId: "fictional-read", isError: false,
    content: [{ type: "text", text: "Fictional inventory row. ".repeat(9000) }], timestamp: 4 });
  await f.raw.appendMessage({ ...answer("Fictional recent evidence. ".repeat(400)), timestamp: 5 });
}

it.each(["ordinary", "protected", "bypassed"])("recovers a strict Codex split history cap stop (%s) before dispatching its prefix", async (kind) => {
  const prior = kind === "protected" ? history : kind === "bypassed"
    ? `## Historical events and corrections\n- Fictional archive: ${"catalog ".repeat(10_000)}` : "## Goal\nReview fictional crates.";
  const f = await strictFixture(prior);
  try {
    useCodexSummaryModel(f);
    await seedToolHeavySplit(f);
    const replacement = kind === "protected" ? history : "## Goal\nReview the new fictional inventory.";
    const prefix = "## Context for Suffix\nCount the fictional crates.";
    const measuredRetry = kind === "protected";
    const historyAnswer = answer(replacement), prefixAnswer = answer(prefix);
    f.completeSimple.mockImplementationOnce(async (_model, _context, options) => ({
      ...answer("DO NOT COMMIT partial draft."), stopReason: "length", usage: { ...answer("").usage, output: options.maxTokens },
    })).mockResolvedValueOnce(measuredRetry ? historyAnswer : { ...historyAnswer, usage: undefined })
      .mockResolvedValueOnce(measuredRetry ? { ...prefixAnswer, usage: { ...prefixAnswer.usage, cost: { total: 0 } } } : prefixAnswer);
    const before = await f.raw.getEntries();
    expect((await f.compact("proactive")).applied).toBe(true);
    const terminal = f.events.at(-1);
    expect(f.events.filter(event => event.type === "context_compaction").map(event => event.status)).toEqual(["running", "succeeded"]);
    expect(terminal.accounting).toMatchObject({ splitTurn: true, afterSource: "persisted", usageIncluded: true });
    expect(f.preparing).toHaveBeenCalledOnce();
    const [original, retry, prefixRow] = terminal.accounting.requests;
    expect(terminal.accounting.requests).toHaveLength(3);
    expect(original).toMatchObject({ requestOrdinal: 1, reason: "output_truncated", status: "rejected", providerInvoked: true });
    expect(original.output).toBe(original.textTargetTokens + original.reasoningAllowance);
    expect(retry).toMatchObject({ requestOrdinal: 2, recoveryReason: "output_truncated", status: "succeeded", costUsd: measuredRetry ? 0 : null,
      providerMaxTokens: original.providerMaxTokens, minimumAnswerTokens: original.minimumAnswerTokens });
    expect(prefixRow).toMatchObject({ requestOrdinal: 3, status: "succeeded", providerInvoked: true });
    expect(new Set(terminal.accounting.requests.map((row: any) => row.requestId)).size).toBe(3);
    const [first, second, third] = f.completeSimple.mock.calls;
    expect(second![1].messages).toBe(first![1].messages);
    expect(visibleTarget(second![1])).toBeLessThan(visibleTarget(first![1]));
    expect(visibleTarget(third![1])).toBeGreaterThan(0);
    expect(third![1].messages[0].content[0].text).toContain("This is the PREFIX of a turn");
    expect(first![2]).toMatchObject({ maxRetries: 0, transport: "sse", reasoning: "low", cacheRetention: "none" });
    expect(first![1].messages[0].content[0].text).toContain(`<previous-summary>\n${prior}`);
    if (kind === "bypassed") expect(terminal.accounting.preservation).toMatchObject({ bypassReason: "protected_history_unfits" });
    if (kind === "protected") expect(terminal.accounting.preservation).toMatchObject({ protectionActive: true, missingTupleCount: 0 });
    const entries = await f.raw.getEntries();
    expect(entries.slice(0, -1)).toEqual(before);
    expect(entries.at(-1)).toMatchObject({ type: "compaction", usage: { partial: true, output: original.output + (retry.output ?? 0) + prefixRow.output } });
    expect(entries.at(-1).summary).toContain(replacement);
    expect(entries.at(-1).summary).toContain(prefix);
    expect(entries.at(-1).summary).not.toContain("DO NOT COMMIT");
    const usage = createCompactionUsage();
    usage.observe(terminal);
    usage.observe(terminal);
    expect(usage.slice()).toMatchObject({ output_tokens: original.output + (retry.output ?? 0) + prefixRow.output,
      ...(measuredRetry ? { cost_usd: 0 } : { cost_usd: null, known_cost_usd: 0, cost_partial: true }) });
    if (measuredRetry) expect(usage.slice()).not.toHaveProperty("cost_partial");
  } finally { await f.close(); }
});

it.each([[8300, 32000], [8300, 12900], [7000, 32000], [100, 32000]] as const)("guides strict Codex split history with %i protected units under a %i cap and keeps the prefix usable", async (units, ceiling) => {
  // With the file suffix and wrapper reserved the protected targets are 8342 + 5215.
  // 8300 needs a transfer (only partial at the lower ceiling); 7000 hits both guide floors.
  const prior = `## Historical events and corrections\n- Fictional archive manifest; pending; `.padEnd(units * 4, "x");
  const f = await strictFixture(prior);
  try {
    useCodexSummaryModel(f);
    f.harness.getModel().maxTokens = ceiling;
    await seedToolHeavySplit(f);
    const budget = createSummaryBudget(f.policy.summaryMaxTokens, estimateTokens);
    const partial = { ...answer("Fictional interrupted draft."), stopReason: "length" };
    let replacement = "", prefix = "";
    f.completeSimple.mockResolvedValueOnce(partial).mockImplementationOnce(async (_model, context) => {
      replacement = `${prior}\n## Goal\nReview fictional crates.`.padEnd(visibleTarget(context), "a");
      return answer(replacement);
    }).mockImplementationOnce(async (_model, context) => {
      prefix = "## Context for Suffix\nContinue the inventory.".padEnd(visibleTarget(context), "b");
      return answer(prefix);
    });
    expect((await f.compact("proactive")).applied).toBe(true);
    expect(f.completeSimple).toHaveBeenCalledTimes(3);
    const [first, retry, last] = f.completeSimple.mock.calls;
    expect(retry![1].messages).toBe(first![1].messages);
    expect(visibleTarget(retry![1])).toBeLessThan(visibleTarget(first![1]));
    expect(visibleTarget(retry![1])).toBeGreaterThanOrEqual((units + budget.minimum) * 4);
    expect(visibleTarget(last![1])).toBeGreaterThan(1024 * 4);
    const { requests, preservation } = f.events.at(-1).accounting;
    expect(preservation).toMatchObject({ protectionActive: true, missingTupleCount: 0, bypassReason: null });
    const [original, recovered, suffix] = requests;
    expect(recovered).toMatchObject({ recoveryReason: "output_truncated", textTargetTokens: original.textTargetTokens, providerMaxTokens: original.providerMaxTokens });
    expect(visibleTarget(first![1])).toBeLessThanOrEqual((original.providerMaxTokens - original.reasoningAllowance) * 4);
    expect(original.providerMaxTokens).toBeLessThanOrEqual(ceiling);
    expect(original.textTargetTokens + suffix.textTargetTokens).toBe(8342 + 5215);
    expect(suffix.textTargetTokens).toBeGreaterThanOrEqual(suffix.minimumAnswerTokens);
    if (units === 8300) expect(original.textTargetTokens).toBeGreaterThan(8342);
    else expect(original.textTargetTokens).toBe(8342);
    if (units === 100) {
      expect(visibleTarget(first![1])).toBe(Math.floor(8342 * 0.8) * 4);
      expect(visibleTarget(retry![1])).toBe(Math.floor(8342 * 0.6) * 4);
    }
    const composed = replacement + "\n\n---\n\n**Turn Context (split turn):**\n\n" + prefix + formatFileOperations(["/fictional/catalog"], []);
    expect(budget.fits(composed)).toBe(true);
    expect(historicalTuples(composed)).toEqual(historicalTuples(prior));
    expect((await f.raw.getEntries()).at(-1).summary).toBe(composed);
  } finally { await f.close(); }
});

it.each(["prefix floor", "model ceiling", "retry exhausted"])("refuses truncated protected Codex split history at the %s boundary", async boundary => {
  const small = boundary === "prefix floor";
  const prior = "## Historical events and corrections\n- Fictional manifest; pending; ".padEnd((small ? 1500 : 8300) * 4, "x");
  const f = await strictFixture(prior);
  try {
    useCodexSummaryModel(f);
    if (small) f.policy.summaryMaxTokens = 3000;
    if (boundary === "model ceiling") f.harness.getModel().maxTokens = 12000;
    await seedToolHeavySplit(f);
    const before = await f.raw.getEntries();
    f.completeSimple.mockResolvedValue({ ...answer("Fictional interrupted draft."), stopReason: "length" });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledTimes(boundary === "retry exhausted" ? 2 : 1);
    expect(f.events.at(-1)).toMatchObject({ status: "skipped", reason: "output_truncated", accounting: {
      preservation: { protectionActive: true, refusalReason: "output_truncated" },
    } });
    expect(await f.raw.getEntries()).toEqual(before);
    expect(f.preparing).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(["history length", "prefix length", "missing tuples", "savings veto", "cancelled"])("keeps strict history unchanged on %s", async (failure) => {
  const protection = failure === "missing tuples";
  const f = await strictFixture(protection ? history : "## Goal\nReview fictional crates.");
  try {
    useCodexSummaryModel(f);
    await seedToolHeavySplit(f);
    const before = await f.raw.getEntries();
    const controller = new AbortController();
    const truncated = { ...answer("Fictional partial draft"), stopReason: "length", errorMessage: "Fictional provider detail must not be shared" };
    f.completeSimple.mockImplementationOnce(async () => {
      if (failure === "cancelled") controller.abort(new Error("Fictional abort detail must not be shared"));
      return truncated;
    });
    if (failure === "history length") f.completeSimple.mockResolvedValueOnce(truncated);
    else f.completeSimple.mockResolvedValueOnce(answer("Fictional complete summary."));
    if (failure === "prefix length") f.completeSimple.mockResolvedValueOnce(truncated);
    if (failure === "savings veto") f.policy.compactionMinSavingsTokens = 500_000;
    expect((await f.compact("proactive", controller.signal)).applied).toBe(false);
    expect(await f.raw.getEntries()).toEqual(before);
    expect(f.preparing).not.toHaveBeenCalled();
    const terminal = f.events.at(-1);
    expect(terminal).toMatchObject(failure === "cancelled" ? { status: "failed", reason: "cancelled" }
      : protection ? { status: "skipped", reason: "protected_tuples_missing" }
        : failure === "savings veto" ? { status: "skipped", reason: "insufficient_savings" }
          : { status: "failed", reason: "output_truncated" });
    const expectedCalls = failure === "cancelled" ? 1 : failure === "history length" || protection ? 2 : 3;
    expect(f.completeSimple).toHaveBeenCalledTimes(expectedCalls);
    expect(terminal.accounting.requests).toHaveLength(expectedCalls);
    const progress = f.events.filter(event => event.type === "context_compaction_progress").map(event => parseCompactionProgress(event.progress));
    const dispatched = progress.filter(stage => stage?.stage === "summarize");
    expect(dispatched).toHaveLength(expectedCalls);
    if (failure === "history length") expect(dispatched).toMatchObject([{ part: "history", attempt: 1 }, { part: "history", attempt: 2 }]);
    if (failure === "prefix length") expect(dispatched).toMatchObject([{ part: "history", attempt: 1 }, { part: "history", attempt: 2 }, { part: "prefix", attempt: 1 }]);
    expect(progress.some(stage => stage?.stage === "save")).toBe(false);
    expect(terminal.accounting.requests.filter((row: any) => row.recoveryReason)).toHaveLength(failure === "cancelled" ? 0 : 1);
    expect(JSON.stringify([...f.events, ...f.warnings])).not.toContain("must not be shared");
    if (failure.endsWith("length")) {
      expect(f.warnings).toContainEqual(expect.objectContaining({ reason: "output_truncated", message: "Summary was cut off; history unchanged." }));
      await f.compact("proactive");
      expect(f.events.at(-1).reason).toBe("recent_identical_failure");
      expect(f.completeSimple).toHaveBeenCalledTimes(expectedCalls);
    } else if (failure === "cancelled") {
      expect((await f.compact("proactive")).applied).toBe(true);
    }
  } finally { await f.close(); }
});

it.each([true, false])("guides a near-budget strict unsplit Codex draft before metadata (follows guidance=%s)", async (followsGuidance) => {
  const f = await strictFixture();
  try {
    useCodexSummaryModel(f);
    const limit = f.policy.summaryMaxTokens;
    const budget = createSummaryBudget(limit, estimateTokens);
    const readFile = "/fictional/inventory/" + "archive/".repeat(400) + "index";
    const metadata = formatFileOperations([readFile], []);
    await f.raw.appendCompaction({ summary: history, tokensBefore: 20_000, retainedTail: [], details: { readFiles: [readFile] } });
    for (let i = 0; i < 4; i++) await f.grow();
    const before = await f.raw.getEntries();
    const body = history + "\n\n## Critical Context\n";
    const barelyOversized = body.padEnd((limit + 1 - budget.estimate(metadata)) * 4, "x");
    expect(budget.estimate(barelyOversized)).toBeLessThan(limit);
    expect(budget.estimate(barelyOversized + metadata)).toBe(limit + 1);
    f.completeSimple.mockImplementationOnce(async (_model, context) => {
      const cap = visibleTarget(context);
      expect(cap).toBeGreaterThan(body.length);
      expect(cap).toBeLessThan(barelyOversized.length);
      return answer(followsGuidance ? barelyOversized.slice(0, cap) : barelyOversized);
    });
    expect((await f.compact("proactive")).applied).toBe(followsGuidance);
    expect(f.completeSimple).toHaveBeenCalledOnce();
    const terminal = f.events.at(-1);
    expect(terminal.accounting).toMatchObject({ splitTurn: false, preservation: { missingTupleCount: 0 } });
    if (followsGuidance) {
      expect(terminal.status).toBe("succeeded");
      expect((await f.raw.getEntries()).at(-1).summary).toContain(metadata);
      expect(f.preparing).toHaveBeenCalledOnce();
    } else {
      expect(terminal).toMatchObject({ status: "skipped", reason: "summary_budget_exceeded",
        accounting: { preservation: { revision: { status: "rejected", reason: "ineligible" }, finalSummaryEstimateTokens: limit + 1 } } });
      expect(await f.raw.getEntries()).toEqual(before);
      expect(f.preparing).not.toHaveBeenCalled();
    }
  } finally { await f.close(); }
});

it("does not extend the authenticated cold predecessor request sequence on truncation", async () => {
  const f = await fixture(history, false, true, undefined, true);
  try {
    useCodexSummaryModel(f);
    await seedToolHeavySplit(f);
    const before = await f.raw.getEntries();
    f.completeSimple.mockResolvedValue({ ...answer("Fictional partial summary."), stopReason: "length" });
    expect((await f.compact("proactive")).applied).toBe(false);
    expect(f.completeSimple).toHaveBeenCalledOnce();
    expect(f.completeSimple.mock.calls[0]![1].systemPrompt).not.toContain("Visible summary target");
    expect(f.events.at(-1)).toMatchObject({ status: "skipped", reason: "output_truncated" });
    expect(await f.raw.getEntries()).toEqual(before);
    expect(f.preparing).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(["recording failed", "cancelled", "commit_failed"])("retries only the stopped prefix within a strict mid-run checkpoint (%s)", async outcome => {
  const f = await strictFixture();
  useCodexSummaryModel(f);
  const policy = { ...f.policy, contextWindow: 240_000, triggerTokens: 30_000 };
  const runState = { session: f.session, sessionBaselineCount: 0, compaction: { policy, diagnostics: {}, applied: false, compactedThisRun: false, reactiveAttempted: false } };
  const recorded = vi.fn(async () => { throw new Error("Fictional mid-run recording marker"); });
  const controller = createMidRunCompaction(runState, { harness: f.harness,
    options: { continuityRecording: true, onCompactionRecorded: recorded }, reference: "fictional:summarizer",
    onEvent: (event: any) => f.events.push(event), runtimeWarnings: f.warnings });
  try {
    await seedToolHeavySplit(f);
    f.driver.setTools([{ name: "Inventory", description: "Fictional inventory lookup", parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "Fictional tool result.".repeat(500) }] }) }]);
    f.faux.setResponses([
      fauxAssistantMessage([fauxText("Fictional inventory check."), fauxToolCall("Inventory", {}, { id: "inventory" })]),
      fauxAssistantMessage([fauxText("Fictional run complete.")]),
    ]);
    f.completeSimple.mockResolvedValueOnce(answer(history))
      .mockResolvedValueOnce({ ...answer("Fictional incomplete prefix."), stopReason: "length" })
      .mockResolvedValueOnce(answer("Fictional complete prefix."));
    const accepted = outcome === "recording failed";
    if (outcome === "cancelled") f.preparing.mockImplementationOnce(async () => { await f.driver.abort(); });
    if (outcome === "commit_failed") vi.spyOn(f.raw, "appendCompaction")
      .mockRejectedValueOnce(new DOMException("Fictional mid-run append marker", "AbortError"));
    expect(await controller.arm()).toBe(true);
    const prompt = f.driver.prompt("Fictional request for inventory verification.");
    if (accepted) await expect(prompt).resolves.toMatchObject({ status: "completed" });
    else await expect(prompt).rejects.toMatchObject(outcome === "cancelled" ? { code: "aborted" } : { name: "AbortError" });
    expect(f.completeSimple).toHaveBeenCalledTimes(3);
    expect(f.events.filter(event => event.type === "context_compaction").map(event => event.status)).toEqual(["running", accepted ? "succeeded" : "failed"]);
    const stages = f.events.filter(event => event.type === "context_compaction_progress").map(event => parseCompactionProgress(event.progress));
    expect(stages.filter(stage => stage?.stage === "summarize")).toMatchObject([
      { part: "history", attempt: 1 }, { part: "prefix", attempt: 1 }, { part: "prefix", attempt: 2 },
    ]);
    expect(stages.at(-1)).toMatchObject({ stage: "save" });
    expect(f.events.at(-1).previewSupported).toBe(accepted ? true : undefined);
    expect((await f.raw.getEntries()).filter((entry: any) => entry.type === "compaction")).toHaveLength(accepted ? 2 : 1);
    if (accepted) expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "context_compaction_record_failed" }));
    else expect(f.events.at(-1).reason).toBe(outcome);
    expect(recorded).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(JSON.stringify([...f.events, ...f.warnings])).not.toContain("mid-run recording marker");
    expect(JSON.stringify([...f.events, ...f.warnings])).not.toContain("mid-run append marker");
    expect(f.events.at(-1)).toMatchObject({ accounting: { midRun: true, splitTurn: true, requests: [
      expect.objectContaining({ status: "succeeded" }), expect.objectContaining({ reason: "output_truncated", status: "rejected" }),
      expect.objectContaining({ recoveryReason: "output_truncated", status: "succeeded" }),
    ] } });
    const [original, prefix, retry] = f.completeSimple.mock.calls;
    expect(original![1].messages).not.toEqual(prefix![1].messages);
    expect(retry![1].messages).toBe(prefix![1].messages);
    expect(visibleTarget(retry![1])).toBeLessThan(visibleTarget(prefix![1]));
    expect(f.preparing).toHaveBeenCalledOnce();
  } finally { await controller.disarm(); await f.close(); }
});

it("persists retained coverage through the actual adapters only when normalized headroom admits the source", async () => {
  const source = `${history}\n## Goal\n${"Fictional predecessor notes. ".repeat(340)}`;
  const reference = await fixture(source, false, "carry", undefined, true);
  try {
    reference.policy.summaryMaxTokens = 3000;
    await reference.grow();
    reference.completeSimple.mockResolvedValueOnce(answer(history));
    expect((await reference.compact("proactive")).applied).toBe(true);
    const { minimumAnswerTokens, textTargetTokens } = reference.events.at(-1).accounting.requests[0];
    const framed = reference.completeSimple.mock.calls[0]![1], unframed = structuredClone(framed);
    const frame = protectedHistoricalInput(historicalTuples(source));
    expect(framed.messages[0].content[0].text.includes(frame)).toBe(true);
    unframed.messages[0].content[0].text = unframed.messages[0].content[0].text.replace(frame, "");
    for (const fits of [false, true]) {
      const f = await fixture(source, false, "carry", undefined, true);
      try {
        f.policy.summaryMaxTokens = reference.policy.summaryMaxTokens;
        await f.grow();
        const guideInput = fits ? normalizeContext(framed) : unframed;
        const model = { ...f.harness.getModel(), contextWindow: estimateProviderContext(guideInput).tokens + 4096 + minimumAnswerTokens };
        expect(summaryRequestOptions(model, framed, { maxTokens: textTargetTokens }, "none", minimumAnswerTokens).canDispatch).toBe(fits);
        if (!fits) expect(summaryRequestOptions(model, unframed, { maxTokens: textTargetTokens }, "none", minimumAnswerTokens).canDispatch).toBe(false);
        f.completeSimple.mockResolvedValueOnce(answer(fits ? history : "Fictional summary of the local work only."));
        const adapter = await f.useAdapter(model);
        expect((await tryCompact(adapter.harness, { trigger: "proactive", onEvent: (event: any) => f.events.push(event),
          continuityRecording: true, runtimeWarnings: f.warnings, session: adapter.session, policy: f.policy })).applied).toBe(true);
        expect(f.completeSimple).toHaveBeenCalledOnce();
        expect(f.completeSimple.mock.calls[0]![1].messages[0].content[0].text.includes(source)).toBe(fits);
        if (!fits) expect(f.warnings).toContainEqual(expect.objectContaining({ warning_kind: "retained_summary_legacy_fallback", reason: "destination_headroom" }));
        await f.raw.sync();
        const records = (await readFile(f.raw.metadata.path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
        const checkpoints = records.filter(record => record.kind === "compaction");
        expect(checkpoints).toHaveLength(1);
        const coverage = checkpoints[0].payload.compaction.checkpoint.retainedSummaryCoverage;
        expect(coverage).toEqual(fits ? { version: 1, admissionId: f.raw.validator.retainedSummaryAdmission.id } : undefined);
      } finally { await f.close(); }
    }
  } finally { await reference.close(); }
});

it.each([false, true])("retries a prefix-only strict cut despite large reused protected history (exhausted=%s)", async exhausted => {
  const reused = `## Historical events and corrections\n${Array.from({ length: 300 }, (_, i) =>
    `- Fictional archive bin ${i + 1}; moved from a former shelf to the current shelf; inventory reconciliation pending.`).join("\n")}`;
  const f = await strictFixture(reused);
  try {
    useCodexSummaryModel(f);
    await f.raw.appendMessage({ role: "user", timestamp: 2, content: "Fictional archive audit." });
    await f.raw.appendMessage({ ...answer("Fictional lookup"), timestamp: 3,
      content: [{ type: "toolCall", id: "archive", name: "Read", arguments: { file_path: "/fictional/archive" } }] });
    await f.raw.appendMessage({ role: "toolResult", toolName: "Read", toolCallId: "archive", isError: false, timestamp: 4,
      content: [{ type: "text", text: "Fictional inventory row. ".repeat(3200) }] });
    await f.raw.appendMessage({ ...answer("Fictional evidence retained. ".repeat(350)), timestamp: 5 });
    const before = await f.raw.getEntries();
    const truncated = { ...answer("Fictional truncated draft."), stopReason: "length", usage: undefined };
    const prefix = "## Context for Suffix\n- Complete fictional inventory check.";
    f.completeSimple.mockResolvedValueOnce(truncated).mockResolvedValueOnce(exhausted ? truncated : answer(prefix));
    expect((await f.compact("proactive")).applied).toBe(!exhausted);
    expect(f.completeSimple).toHaveBeenCalledTimes(2);
    const [first, second] = f.completeSimple.mock.calls;
    expect(second![1].messages).toBe(first![1].messages);
    expect(JSON.stringify(first![1].messages)).not.toContain("<previous-summary>");
    expect(JSON.stringify(first![1].messages)).toContain("This is the PREFIX of a turn");
    expect(visibleTarget(first![1])).toBeLessThan(reused.length);
    expect(visibleTarget(second![1])).toBeGreaterThan(0);
    expect(visibleTarget(second![1])).toBeLessThan(visibleTarget(first![1]));
    const terminal = f.events.at(-1);
    expect(terminal.accounting).toMatchObject({ splitTurn: true, preservation: { protectionActive: true, protectedTupleCount: 300 }, requests: [
      expect.objectContaining({ reason: "output_truncated", status: "rejected" }),
      expect.objectContaining({ recoveryReason: "output_truncated", status: exhausted ? "rejected" : "succeeded" }),
    ] });
    expect(terminal.accounting.requests[0].textTargetTokens * 4).toBeLessThan(reused.length);
    if (exhausted) {
      expect(terminal).toMatchObject({ status: "skipped", reason: "output_truncated" });
      expect(await f.raw.getEntries()).toEqual(before);
      expect(f.preparing).not.toHaveBeenCalled();
    } else {
      expect(terminal.status).toBe("succeeded");
      expect((await f.raw.getEntries()).at(-1).summary).toContain(reused + "\n\n---\n\n**Turn Context (split turn):**\n\n" + prefix);
      expect((await f.raw.getEntries()).at(-1).usage).toEqual({ ...answer(prefix).usage, partial: true });
      expect(f.preparing).toHaveBeenCalledOnce();
    }
  } finally { await f.close(); }
});

it.each(["prepare returned", "prepare threw", "append failed"])("reports the actual terminal outcome after an accepted pre-turn candidate (%s)", async mode => {
  const f = await strictFixture();
  const abort = new AbortController();
  const runState: any = {};
  try {
    useCodexSummaryModel(f);
    await seedToolHeavySplit(f);
    const before = await f.raw.getEntries();
    const adapter = await f.useAdapter(f.harness.getModel());
    activateTurnHarness(runState, { harness: adapter.harness, onEvent() {}, options: { abortSignal: abort.signal },
      toolLimits: {}, sdk: "pi", reference: "fictional:summarizer" });
    const append = vi.spyOn(f.raw, "appendCompaction");
    if (mode === "append failed") {
      // A misleading message cannot turn a commit failure into cancellation.
      append.mockRejectedValueOnce(new DOMException("Fictional cancelled-looking append error", "AbortError"));
    } else {
      f.preparing.mockImplementationOnce(async () => {
        abort.abort(new Error("Fictional abort marker"));
        if (mode === "prepare threw") throw new Error("Fictional prepare marker");
      });
    }
    f.completeSimple.mockResolvedValueOnce({ ...answer("Fictional truncated history"), stopReason: "length" })
      .mockResolvedValueOnce(answer(history)).mockResolvedValueOnce(answer("Fictional complete prefix."));
    const result = await tryCompact(adapter.harness, { trigger: "proactive", onEvent: (event: any) => f.events.push(event), abortSignal: abort.signal,
      continuityRecording: true, runtimeWarnings: f.warnings, session: adapter.session, policy: f.policy });
    expect(result.applied).toBe(false);
    expect(f.preparing).toHaveBeenCalledOnce();
    expect(f.events.filter(event => event.type === "context_compaction").map(event => event.status)).toEqual(["running", "failed"]);
    expect(f.events.at(-1)).toMatchObject({ reason: mode === "append failed" ? "commit_failed" : "cancelled" });
    expect(f.events.at(-1).accounting.requests).toHaveLength(3);
    expect(JSON.stringify(f.warnings)).not.toMatch(/abort marker|prepare marker|append error/);
    expect(append).toHaveBeenCalledTimes(mode === "append failed" ? 1 : 0);
    expect(await f.raw.getEntries()).toEqual(before);
  } finally { runState.removeAbortHandler?.(); await f.close(); }
});
