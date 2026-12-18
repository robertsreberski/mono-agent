import { grant, parent as childParent, pin } from "../agent/fixtures.js";
import { nativeSubagentResult } from "../../runtime/subagent-result.js";
// Router attempt accounting: what earlier attempts of one logical run spent is
// kept exactly once in the run's cost receipts and result. A deterministic fake
// multi-attempt backend stands in for the provider; every figure is fictional.
import { describe, expect, it } from "vitest";

import type { RuntimeModelRef } from "../../contracts/runtime.js";

type Event = { type: string; [key: string]: any };
type RunOptions = { onEvent?: (event: Event) => void; abortSignal?: AbortSignal; subagents?: any; [key: string]: unknown };
type AttemptScript = {
  events?: Event[];
  during?: (options: RunOptions) => Promise<void> | void;
  result: Record<string, any> | ((options: RunOptions) => Record<string, any> | Promise<Record<string, any>>);
};
type Router = { run(system: string, options?: RunOptions): Promise<Record<string, any>> };

const { createRouterRuntime } = await import("../../runtime/router.js") as unknown as {
  createRouterRuntime(options: Record<string, unknown>): Router;
};
const { withCompactionUsage, createCompactionUsage, compactionCostEvent, provisionalCompactionRelay, withReceiptParts } = await import("../../telemetry/compaction-usage.js");
const { createAgentTool, subagentUsageForRun } = await import("../../tools/delegation/agent-tool.js");
const { withSubagentUsage } = await import("../../execution/pi/result-builder.js");
const { addAttemptReceipts, withLogicalTotal, attemptInferenceReceipt, receiptFromUsage } = await import("../../telemetry/attempt-usage.js") as any;

const ref = (provider: string, model: string): RuntimeModelRef => ({ provider, model, reference: `${provider}:${model}` });
const PRIMARY = ref("faux", "fictional-primary");
const BACKUP = ref("faux", "fictional-backup");

const tokens = (input = 10, output = 2) => ({ input, output, cacheReadTokens: 0, cacheCreationTokens: 0 });
const provisional = (model: RuntimeModelRef, known: number, input = 10): Event => ({ type: "cost_accumulated", sdk: "pi", model: model.reference,
  provisional: true, cumulativeUsd: null, knownCostUsd: known, tokens: tokens(input) });
const final = (model: RuntimeModelRef, cost: number | null, extra: Record<string, unknown> = {}): Event => ({ type: "cost_accumulated", sdk: "pi", model: model.reference,
  cumulativeUsd: cost, tokens: tokens(), ...extra });
const usage = (cost: number | null, extra: Record<string, unknown> = {}) => ({ input_tokens: 10, output_tokens: 2, cache_read_tokens: 0,
  cache_write_tokens: 0, cache_creation_tokens: 0, cost_usd: cost, ...extra });
const retryableFailure = (model: RuntimeModelRef, cost: number | null | undefined, extra: Record<string, unknown> = {}) => ({
  text: null, error: "Connection error.", failureKind: "provider_unavailable", cancelled: false, model: model.reference, events: [],
  usage: cost === undefined ? {} : usage(cost), ...extra,
});
const success = (model: RuntimeModelRef, cost: number | null, extra: Record<string, unknown> = {}) => ({
  text: "done", error: null, failureKind: null, cancelled: false, model: model.reference, events: [], usage: usage(cost), ...extra,
});

/** One scripted attempt per call, in execution order. */
function fakeBackend(scripts: AttemptScript[]) {
  let index = 0;
  const runtime = {
    configureTools() {},
    async run(_system: string, options: RunOptions) {
      const script = scripts[index++];
      if (!script) throw new Error("unexpected attempt");
      for (const event of script.events ?? []) options.onEvent?.(event);
      await script.during?.(options);
      return typeof script.result === "function" ? await script.result(options) : script.result;
    },
  };
  return { runtime, attempts: () => index, resolveAttempt: () => ({ runtime }) };
}

async function runRouted(scripts: AttemptScript[], { chain = [PRIMARY, BACKUP], options = {}, resolveAttempt }: {
  chain?: unknown[]; options?: RunOptions; resolveAttempt?: (input: { attemptIndex: number; retryIndex: number }) => unknown;
} = {}) {
  const backend = fakeBackend(scripts);
  const events: Event[] = [];
  const router = createRouterRuntime({ chain, retry: { backoffMs: 0 }, resolveAttempt: resolveAttempt ?? backend.resolveAttempt });
  const result = await router.run("sys", { messages: [], ...options, onEvent: (event) => events.push(event) });
  const receipts = events.filter((event) => event.type === "cost_accumulated");
  return { result, events, receipts, attempts: backend.attempts };
}

describe("router attempt accounting", () => {
  it("keeps a measured failed attempt's spend: $0.30 failed then $0.70 succeeded is $1.00", async () => {
    const { result, receipts } = await runRouted([
      { events: [provisional(PRIMARY, 0.3), final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [provisional(BACKUP, 0.4), final(BACKUP, 0.7)], result: success(BACKUP, 0.7) },
    ]);
    expect(result.text).toBe("done");
    expect(result.usage).toMatchObject({ cost_usd: 1, input_tokens: 20, output_tokens: 4 });
    expect(result.usage).not.toHaveProperty("known_cost_usd");
    // The attempt-2 provisional receipt already carries attempt 1's spend, so a
    // latest-wins reader (web supersede, recorder recovery) never loses it.
    expect(receipts[2]).toMatchObject({ provisional: true, model: BACKUP.reference, cumulativeUsd: null, knownCostUsd: 0.7 });
    expect(receipts[3]).toMatchObject({ model: BACKUP.reference, cumulativeUsd: 1, tokens: { input: 20, output: 4 }, contextTokens: 12 });
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: 1, contextTokens: 12 });
    expect(receipts.at(-1)).not.toHaveProperty("knownCostUsd");
    expect(result.events.at(-1)).toMatchObject({ type: "cost_accumulated", cumulativeUsd: 1 });
    expect(result).not.toHaveProperty("inferenceUsage");
  });

  it("keeps an earlier explicit unknown: null + known then priced stays unknown with the known part kept", async () => {
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, null, { knownCostUsd: 0.25 })], result: retryableFailure(PRIMARY, null, { usage: usage(null, { known_cost_usd: 0.25 }) }) },
      { events: [provisional(BACKUP, 0.2), final(BACKUP, 0.5)], result: success(BACKUP, 0.5) },
    ]);
    expect(result.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.75 });
    expect(receipts[1]).toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 0.45 });
    expect(receipts[2]).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.75 });
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.75 });
  });

  it("does not double count repeated cumulative receipts or a same-model retry", async () => {
    const { result, receipts } = await runRouted([
      { events: [provisional(PRIMARY, 0.1), provisional(PRIMARY, 0.2), final(PRIMARY, 0.3), final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [provisional(PRIMARY, 0.4), provisional(PRIMARY, 0.4), final(PRIMARY, 0.7)], result: success(PRIMARY, 0.7) },
    ], { chain: [{ model: PRIMARY, attempts: 2 }] });
    expect(result.failoverHistory).toEqual([expect.objectContaining({ model: PRIMARY })]);
    expect(result.usage.cost_usd).toBe(1);
    expect(receipts.slice(4).map((event) => event.cumulativeUsd ?? event.knownCostUsd)).toEqual([0.7, 0.7, 1, 1]);
  });

  it("adds nothing for a route skipped before dispatch and keeps the receipts as reported", async () => {
    const backend = fakeBackend([{ events: [provisional(BACKUP, 0.2), final(BACKUP, 0.5)], result: success(BACKUP, 0.5) }]);
    const raw = [provisional(BACKUP, 0.2), final(BACKUP, 0.5)];
    const { result, receipts } = await runRouted([], {
      resolveAttempt: ({ attemptIndex }) => {
        if (attemptIndex === 0) throw new Error("fictional resolver outage");
        return backend.resolveAttempt();
      },
    });
    expect(result.failoverHistory).toHaveLength(1);
    expect(result.usage).toEqual(usage(0.5));
    expect(receipts).toEqual(raw);
  });

  it("adds nothing for an earlier attempt without any observation (legacy chains read the same)", async () => {
    const { result, receipts } = await runRouted([
      { result: retryableFailure(PRIMARY, undefined) },
      { events: [provisional(BACKUP, 0.2), final(BACKUP, 0.5)], result: success(BACKUP, 0.5) },
    ]);
    expect(result.usage).toEqual(usage(0.5));
    expect(receipts).toEqual([provisional(BACKUP, 0.2), final(BACKUP, 0.5)]);
  });

  it("keeps a measured zero earlier attempt as zero without changing the total", async () => {
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0)], result: retryableFailure(PRIMARY, 0) },
      { events: [final(BACKUP, 0.5)], result: success(BACKUP, 0.5) },
    ]);
    expect(result.usage.cost_usd).toBe(0.5);
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: 0.5 });
  });

  it("leaves a single-attempt run with summaries numerically unchanged", async () => {
    const request = { requestId: "fictional-summary:1", model: PRIMARY.reference, status: "succeeded", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 };
    const compaction = { type: "context_compaction", trigger: "threshold", status: "succeeded", accounting: { requests: [request] } };
    const attempt = success(PRIMARY, 0.5);
    const collector = createCompactionUsage();
    collector.add([request]);
    const legacy = withCompactionUsage({ ...attempt, usage: { ...attempt.usage } }, collector);
    const { result, receipts } = await runRouted([{ events: [compaction, provisional(PRIMARY, 1.45), final(PRIMARY, 0.5)], result: attempt }]);
    expect(result.usage).toEqual(legacy.usage);
    expect(receipts.slice(0, 2)).toEqual([provisional(PRIMARY, 1.45), final(PRIMARY, 0.5)]);
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: 1.75 });
  });

  it("counts a summary request once across attempts and folds earlier summaries into later receipts", async () => {
    const request = { requestId: "fictional-summary:1", model: PRIMARY.reference, status: "succeeded", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 };
    const compaction = { type: "context_compaction", trigger: "threshold", status: "succeeded", accounting: { requests: [request] } };
    const collector = createCompactionUsage();
    collector.add([request]);
    // Pi folds its summaries into `usage` and reports the receipt without them.
    const piFailure = (own: Record<string, unknown>) => {
      const folded = withCompactionUsage({ usage: own }, collector).usage;
      return { ...retryableFailure(PRIMARY, undefined), usage: folded, inferenceUsage: own };
    };
    const { result, receipts } = await runRouted([
      { events: [compaction, provisional(PRIMARY, 1.35), final(PRIMARY, 0.3)], result: piFailure(usage(0.3)) },
      // The backup reports the same summary request again: still counted once.
      { events: [compaction, provisional(BACKUP, 1.45), final(BACKUP, 0.5)], result: success(BACKUP, 0.5) },
    ]);
    expect(result.usage).toMatchObject({ cost_usd: 2.05, input_tokens: 120, output_tokens: 24 });
    expect(result.usage.compaction.requests).toHaveLength(1);
    expect(receipts.find((event) => event.model === BACKUP.reference)).toMatchObject({ provisional: true, knownCostUsd: 1.75 });
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: 2.05, contextTokens: 12 });

    // An attempt whose own requests were never measured adds only its summary.
    const summaryOnly = await runRouted([
      { events: [compaction, provisional(PRIMARY, 1.25)], result: piFailure({}) },
      { events: [provisional(BACKUP, 0.2), final(BACKUP, 0.5)], result: success(BACKUP, 0.5) },
    ]);
    expect(summaryOnly.result.usage).toMatchObject({ cost_usd: 1.75 });
    expect(summaryOnly.result.usage).not.toHaveProperty("known_cost_usd");
    // The router-level summary evidence reaches the backup's provisional receipt.
    expect(summaryOnly.receipts[1]).toMatchObject({ provisional: true, model: BACKUP.reference, knownCostUsd: 1.45 });
    expect(summaryOnly.receipts.at(-1)).toMatchObject({ cumulativeUsd: 1.75 });
  });

  it("counts a shared synchronous child budget once across attempts", async () => {
    const subagents = { definitions: [{ name: "researcher", description: "Fictional helper.", systemPrompt: "Help.", grant }],
      run: async (request: any) => {
        request.onEvent({ type: "cost_accumulated", sdk: "pi", model: "faux:child", cumulativeUsd: 0.5, tokens: tokens(40, 5) });
        return nativeSubagentResult({ text: "child done", events: [] });
      } };
    // The Pi bridge folds the logical run's synchronous child budget into each
    // attempt receipt the same way.
    const withChildren = (options: RunOptions, own: { cost: number; input: number }) => {
      const folded = withSubagentUsage({ input: own.input, output: 2, cacheRead: 0, cacheWrite: 0, cost: own.cost }, subagentUsageForRun(options.subagents, "logical-1"));
      return { input_tokens: folded.input, output_tokens: folded.output, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: folded.cost };
    };
    const delegate = async (options: RunOptions) => {
      options.onEvent?.({ type: "tool_execution_start", toolName: "Agent", toolCallId: "fictional-call" });
      await createAgentTool(options.subagents, { model: childParent, parentRunId: "logical-1", onEvent: (event) => options.onEvent?.(event as Event) })!.execute("fictional-call", { prompt: "x" });
    };
    const { result, receipts } = await runRouted([
      { result: (options) => ({ ...retryableFailure(PRIMARY, undefined), usage: withChildren(options, { cost: 0.1, input: 10 }) }) },
      { during: delegate, result: (options) => success(BACKUP, null, { usage: withChildren(options, { cost: 0.2, input: 10 }) }) },
    ], { options: { subagents } });
    expect(result.usage).toMatchObject({ input_tokens: 60 });
    expect(result.usage.cost_usd).toBeCloseTo(0.8, 10);
    expect(receipts.at(-1)!.cumulativeUsd).toBeCloseTo(0.8, 10);

    // An attempt that ran the child never gets a successor: the child is
    // counted in that attempt's receipt once.
    const fenced = await runRouted([
      { during: delegate, result: (options) => ({ ...retryableFailure(PRIMARY, undefined), usage: withChildren(options, { cost: 0.1, input: 10 }) }) },
      { result: success(BACKUP, 0.7) },
    ], { options: { subagents: { ...subagents } } });
    expect(fenced.attempts()).toBe(1);
    expect(fenced.result.usage.cost_usd).toBe(0.6);
  });

  it("keeps earlier attempts' spend when a later attempt is cancelled or capped", async () => {
    const controller = new AbortController();
    const cancelled = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [provisional(BACKUP, 0.2)], during: () => controller.abort(),
        result: { text: null, cancelled: true, model: BACKUP.reference, events: [], usage: usage(null, { known_cost_usd: 0.2 }) } },
    ], { options: { abortSignal: controller.signal } });
    expect(cancelled.result.cancelled).toBe(true);
    expect(cancelled.result.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.5 });
    expect(cancelled.receipts[1]).toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 0.5 });
    expect(cancelled.receipts.at(-1)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.5 });

    const capped = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [final(BACKUP, 0.4)], result: { text: null, error: "max turns reached", failureKind: "usage_limit", cancelled: false, model: BACKUP.reference, events: [], usage: usage(0.4) } },
    ]);
    expect(capped.result.failureKind).toBe("usage_limit");
    expect(capped.result.usage.cost_usd).toBeCloseTo(0.7, 10);
    expect(capped.receipts.at(-1)!.cumulativeUsd).toBeCloseTo(0.7, 10);

    // Exhausted: the returned failure is the last attempt's, the others are kept.
    const exhausted = await runRouted([
      { result: retryableFailure(PRIMARY, 0.3) },
      { result: retryableFailure(BACKUP, undefined) },
    ]);
    expect(exhausted.result.failureKind).toBe("provider_unavailable_exhausted");
    expect(exhausted.result.usage.cost_usd).toBe(0.3);
  });
});

describe("attempt receipt arithmetic", () => {
  const receipt = (cost: number | null | undefined, knownCostUsd?: number) => ({ cost, ...(knownCostUsd === undefined ? {} : { knownCostUsd }), input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });

  it("adds an observation to none, keeps unknowns unknown and every priced part known", () => {
    expect(addAttemptReceipts(receipt(undefined), receipt(0.3))).toMatchObject({ cost: 0.3, input: 2 });
    expect(addAttemptReceipts(receipt(null), receipt(0.3))).toEqual({ cost: null, knownCostUsd: 0.3, input: 2, output: 2, cacheRead: 0, cacheWrite: 0 });
    expect(addAttemptReceipts(receipt(null, 0.1), receipt(null, 0.2)).knownCostUsd).toBeCloseTo(0.3, 12);
    expect(addAttemptReceipts(receipt(null), receipt(null))).not.toHaveProperty("knownCostUsd");
  });

  it("keeps a provisional total marked so far and keeps a final receipt's own context tokens", () => {
    const total = receipt(0.5);
    const soFar = withLogicalTotal({ type: "cost_accumulated", provisional: true, cumulativeUsd: 0.2, tokens: { input: 5, output: 1 } }, total);
    expect(soFar).toMatchObject({ provisional: true, cumulativeUsd: 0.5, tokens: { input: 1, output: 1 } });
    expect(soFar).not.toHaveProperty("contextTokens");
    expect(withLogicalTotal({ type: "cost_accumulated", provisional: true, cumulativeUsd: null, tokens: { input: 5, output: 1 } }, receipt(null, 0.5)))
      .toMatchObject({ provisional: true, cumulativeUsd: null, knownCostUsd: 0.5 });
    const finalEvent = withLogicalTotal({ type: "cost_accumulated", cumulativeUsd: 0.2, tokens: { input: 5, output: 1 } }, total);
    expect(finalEvent).toMatchObject({ cumulativeUsd: 0.5, contextTokens: 6, tokens: { input: 1, output: 1 } });
    // A cost-only receipt stays cost-only: no token sample, no occupancy.
    const costOnly = withLogicalTotal({ type: "cost_accumulated", cumulativeUsd: 0.2 }, total);
    expect(costOnly).toEqual({ type: "cost_accumulated", cumulativeUsd: 0.5 });
    const other = { type: "tool_use", cumulativeUsd: 1 };
    expect(withLogicalTotal(other, total)).toBe(other);
  });

  it("subtracts a runtime's included summary slice when it reports no separate receipt", () => {
    const folded = { input_tokens: 110, output_tokens: 22, cost_usd: 1.55, compaction: { input_tokens: 100, output_tokens: 20, cost_usd: 1.25 } };
    expect(attemptInferenceReceipt({ usage: folded })).toMatchObject({ input: 10, output: 2 });
    expect(attemptInferenceReceipt({ usage: folded }).cost).toBeCloseTo(0.3, 12);
    expect(attemptInferenceReceipt({ usage: folded, inferenceUsage: {} })).toMatchObject({ cost: undefined, input: 0 });
    expect(receiptFromUsage({ cost_usd: 2, cost_partial: true })).toMatchObject({ cost: null, knownCostUsd: 2 });
  });
});

describe("router attempt accounting: evidence, summaries and occupancy", () => {
  const THIRD = ref("faux", "fictional-third");
  const value = (event: Event) => Math.round((event.cumulativeUsd ?? event.knownCostUsd) * 1e9) / 1e9;
  const SUMMARY = { requestId: "fictional-summary:1", model: PRIMARY.reference, status: "succeeded", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 };
  const summaryEvent = { type: "context_compaction", trigger: "threshold", status: "succeeded", accounting: { requests: [SUMMARY] } };

  /**
   * One attempt shaped like the Pi bridge: its relay folds settled summaries
   * into "so far" receipts, then the inference-only final receipt, then (with
   * summaries) the summary-inclusive final receipt and `inferenceUsage`.
   */
  function piAttempt(model: RuntimeModelRef, steps: Array<"summary" | number>, own: number, { failed = false, resultOnly = [] as typeof SUMMARY[] } = {}): AttemptScript {
    return { result: (options) => {
      const collector = createCompactionUsage();
      const relay = provisionalCompactionRelay(collector, options.onEvent, model.reference);
      for (const step of steps) relay(step === "summary" ? summaryEvent : provisional(model, step));
      relay(final(model, own));
      collector.add(resultOnly);
      const inference = usage(own);
      const result: Record<string, any> = withCompactionUsage({ ...(failed ? retryableFailure(model, own) : success(model, own)), usage: inference }, collector);
      if (result.usage.compaction) {
        result.inferenceUsage = inference;
        options.onEvent?.(withReceiptParts(compactionCostEvent(result), { inference: receiptFromUsage(inference), summaries: [...result.usage.compaction.requests] }));
      }
      return result;
    } };
  }

  it("settles a thrown attempt from the receipt it streamed: unknown, with its known spend kept", async () => {
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [provisional(BACKUP, 0.2)], result: () => { throw new Error("Connection error."); } },
      { events: [provisional(THIRD, 0.4), final(THIRD, 0.7)], result: success(THIRD, 0.7) },
    ], { chain: [PRIMARY, BACKUP, THIRD] });
    expect(result.text).toBe("done");
    expect(result.usage).toMatchObject({ cost_usd: null });
    expect(result.usage.known_cost_usd).toBeCloseTo(1.2, 12);
    expect(receipts.map(value)).toEqual([0.3, 0.5, 0.9, 1.2, 1.2]);
    expect(receipts.slice(3).map((event) => event.cumulativeUsd)).toEqual([null, null]);
  });

  it("settles an attempt that returned without usage from the receipt it streamed", async () => {
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [provisional(BACKUP, 0.2)], result: { text: null, error: "Connection error.", failureKind: "provider_unavailable", cancelled: false, events: [] } },
      { events: [final(THIRD, 0.7)], result: success(THIRD, 0.7) },
    ], { chain: [PRIMARY, BACKUP, THIRD] });
    expect(result.usage).toMatchObject({ cost_usd: null });
    expect(result.usage.known_cost_usd).toBeCloseTo(1.2, 12);
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: null });
    expect(receipts.at(-1)!.knownCostUsd).toBeCloseTo(1.2, 12);
  });

  it("never certifies a cancelled attempt's so-far amount as exact", async () => {
    const controller = new AbortController();
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [provisional(BACKUP, 0.2)], during: () => controller.abort(), result: { text: null, cancelled: true, events: [] } },
    ], { options: { abortSignal: controller.signal } });
    expect(result.cancelled).toBe(true);
    expect(result.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.5 });
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.5 });
  });

  it("publishes a fully priced routed so-far receipt as a number and never certifies it when cancelled", async () => {
    const soFar = (model: RuntimeModelRef, cost: number): Event => ({ type: "cost_accumulated", sdk: "pi", model: model.reference,
      provisional: true, cumulativeUsd: cost, tokens: tokens() });
    const controller = new AbortController();
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [soFar(BACKUP, 0.2)], during: () => controller.abort(), result: { text: null, cancelled: true, events: [] } },
    ], { options: { abortSignal: controller.signal } });
    expect(receipts[1]).toMatchObject({ provisional: true, cumulativeUsd: 0.5 });
    expect(receipts[1]).not.toHaveProperty("knownCostUsd");
    expect(result.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.5 });
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.5 });
    expect(receipts.at(-1)!.provisional).toBeUndefined();
  });

  it("keeps every summary in every receipt of a later attempt, including between its two finals", async () => {
    const { result, receipts } = await runRouted([
      piAttempt(PRIMARY, ["summary", 0.1], 0.3, { failed: true }),
      // The backup reports the same summary request again: still counted once.
      piAttempt(BACKUP, ["summary", 0.2], 0.5),
    ]);
    // Attempt 1 as Pi reported it; attempt 2 never drops the summary, so a
    // seal between its inference-only and summary-inclusive finals reads $2.05.
    expect(receipts.map(value)).toEqual([1.25, 1.35, 0.3, 1.55, 1.55, 1.75, 2.05, 2.05, 2.05]);
    expect(receipts.map((event) => event.provisional === true)).toEqual([true, true, false, false, true, true, false, false, false]);
    expect(result.usage.cost_usd).toBeCloseTo(2.05, 12);
    expect(result.usage.compaction.requests).toHaveLength(1);
  });

  it("adds a summary once when the later attempt includes it only in its result", async () => {
    const { result, receipts } = await runRouted([
      piAttempt(PRIMARY, ["summary", 0.1], 0.3, { failed: true }),
      piAttempt(BACKUP, [0.2], 0.5, { resultOnly: [SUMMARY] }),
    ]);
    expect(receipts.map(value)).toEqual([1.25, 1.35, 0.3, 1.55, 1.75, 2.05, 2.05, 2.05]);
    expect(result.usage.cost_usd).toBeCloseTo(2.05, 12);
  });

  it("never gives a cost-only receipt a token sample and keeps the answering attempt's own occupancy", async () => {
    // The occupancy reader itself (responder usage_update into the ACP bridge's
    // `used`) is exercised end to end in packages/app acp-bridge.test.ts; here
    // the router's receipts carry exactly the fields that path reads.
    const costOnly = { type: "cost_accumulated", sdk: "pi", model: BACKUP.reference, provisional: true, cumulativeUsd: null, knownCostUsd: 0.2 };
    const { receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3, { tokens: tokens(90, 10) })], result: retryableFailure(PRIMARY, 0.3, { usage: usage(0.3, { input_tokens: 90, output_tokens: 10 }) }) },
      { events: [costOnly, final(BACKUP, 0.7, { contextTokens: 12 })], result: success(BACKUP, 0.7, { usage: usage(0.7, { input_tokens: 90, output_tokens: 10 }) }) },
    ]);
    expect(receipts[1]).toEqual({ ...costOnly, knownCostUsd: 0.5 });
    expect(receipts.slice(2).map((event) => event.contextTokens)).toEqual([12, 12]);
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: 1, contextTokens: 12, tokens: { input: 180, output: 20 } });
  });

  it("marks an unknown logical total partial on the result and its final receipt", async () => {
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [final(BACKUP, null, { knownCostUsd: 0.5 })], result: success(BACKUP, null, { usage: usage(null, { known_cost_usd: 0.5 }) }) },
    ]);
    expect(result.usage).toMatchObject({ cost_usd: null, known_cost_usd: 0.8, cost_partial: true });
    expect(receipts.at(-1)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 0.8, costPartial: true });
    // A numeric logical total stays unmarked.
    const priced = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [final(BACKUP, 0.7)], result: success(BACKUP, 0.7) },
    ]);
    expect(priced.result.usage).not.toHaveProperty("cost_partial");
    expect(priced.receipts.at(-1)).not.toHaveProperty("costPartial");
  });

  it("keeps a thrown attempt's streamed tokens when its receipt reported no cost", async () => {
    // A runtime that reports tokens without a price; no cost is made up for it.
    const tokensOnly = { type: "cost_accumulated", sdk: "fictional", model: BACKUP.reference, tokens: tokens(40, 8) };
    const { result, receipts } = await runRouted([
      { events: [final(PRIMARY, 0.3)], result: retryableFailure(PRIMARY, 0.3) },
      { events: [tokensOnly], result: () => { throw new Error("Connection error."); } },
      { events: [final(THIRD, 0.7)], result: success(THIRD, 0.7) },
    ], { chain: [PRIMARY, BACKUP, THIRD] });
    expect(result.usage).toMatchObject({ input_tokens: 60, output_tokens: 12 });
    expect(result.usage.cost_usd).toBeCloseTo(1, 12);
    expect(receipts.at(-1)).toMatchObject({ tokens: { input: 60, output: 12 }, contextTokens: 12 });
    expect(receipts.at(-1)!.cumulativeUsd).toBeCloseTo(1, 12);
    // A returned result's own tokens still take precedence over its stream.
    const returned = await runRouted([
      { events: [tokensOnly], result: { ...retryableFailure(BACKUP, undefined), usage: { input_tokens: 50, output_tokens: 9 } } },
      { events: [final(THIRD, 0.7)], result: success(THIRD, 0.7) },
    ], { chain: [BACKUP, THIRD] });
    expect(returned.result.usage).toMatchObject({ input_tokens: 60, output_tokens: 11, cost_usd: 0.7 });
  });
});
