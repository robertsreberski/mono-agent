import { mergeSplitSummaryUsage, sumKnownSummaryUsage } from "../../engine/compaction-kit/usage.js";
import { expect, it } from "vitest";
import { createCompactionUsage, withCompactionUsage, compactionCostEvent, manualCompactionAccounting, withProvisionalCompaction, provisionalCompactionRelay } from "../../telemetry/compaction-usage.js";
const request = (requestId: string, costUsd: number | null, status = "rejected") => ({ requestId, model: "faux:summary", status,
  input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd });
it("dedupes lifecycle snapshots and bills rejected and failed summaries exactly once", () => {
  const usage = createCompactionUsage();
  const event = { type: "context_compaction", accounting: { requests: [request("summary:1", 1.25)] } };
  usage.observe(event); usage.observe(event);
  usage.add([request("summary:2", 0.25, "failed")]);
  const result = withCompactionUsage({ usage: { input_tokens: 10, output_tokens: 2, cost_usd: 0.5 } }, usage);
  expect(result.usage).toMatchObject({ input_tokens: 210, output_tokens: 42, cost_usd: 2, compaction: { cost_usd: 1.5 } });
  expect(result.usage.compaction.requests).toHaveLength(2);
  expect(withCompactionUsage(result, usage).usage.cost_usd).toBe(2);
  expect(compactionCostEvent(result)).toMatchObject({ cumulativeUsd: 2, contextTokens: 12, tokens: { input: 210, output: 42 } });
});
it("keeps missing costs unknown, a measured zero zero and mixed prices partial", () => {
  const unknown = createCompactionUsage();
  unknown.add([request("unknown:1", null)]);
  expect(withCompactionUsage({ usage: {} }, unknown).usage).toMatchObject({ cost_usd: null, cost_partial: true, compaction: { cost_usd: null } });
  expect(compactionCostEvent(withCompactionUsage({ usage: {} }, unknown))).toMatchObject({ cumulativeUsd: null });
  unknown.add([request("zero:1", 0)]);
  expect(unknown.slice()).toMatchObject({ cost_usd: null, known_cost_usd: 0, cost_partial: true });
  const measured = createCompactionUsage(); measured.add([request("zero:2", 0, "succeeded")]);
  expect(measured.slice()).toMatchObject({ cost_usd: 0 });
  expect(measured.slice()).not.toHaveProperty("cost_partial");
});

it("preserves non-dispatch evidence in accounting and bounded manual receipts", () => {
  const collector = createCompactionUsage();
  collector.add([{ ...request("local:1", 0), providerInvoked: false, input: 0, output: 0 }]);
  expect(collector.slice()!.requests![0]!.providerInvoked).toBe(false);
  expect(manualCompactionAccounting(collector.slice())!.requests![0]!.providerInvoked).toBe(false);
});

it("excludes never-dispatched summaries from costs and known subtotals", () => {
  const collector = createCompactionUsage();
  collector.add([{ ...request("synthetic:not-dispatched", null, "failed"), providerInvoked: false }]);
  expect(collector.slice()).toMatchObject({ cost_usd: 0 });
  expect(collector.slice()).not.toHaveProperty("known_cost_usd");
  expect(withCompactionUsage({ usage: { cost_usd: 3 } }, collector).usage.cost_usd).toBe(3);
  expect(withCompactionUsage({ usage: { cost_usd: null, input_tokens: 10 } }, collector).usage).not.toHaveProperty("known_cost_usd");
  collector.add([{ ...request("synthetic:not-dispatched", 99, "failed"), providerInvoked: false },
    { ...request("synthetic:priced", 2), providerInvoked: true }]);
  expect(collector.slice()).toMatchObject({ cost_usd: 2 });
  collector.add([{ ...request("synthetic:unpriced", null), providerInvoked: true }]);
  expect(collector.slice()).toMatchObject({ cost_usd: null, known_cost_usd: 2 });
});

const nativeUsage = { input: 10, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 19,
  cost: { input: 1, output: 2, cacheRead: 0.3, cacheWrite: 0.4, total: 3.7 } };
it("keeps the complete native usage shape when one truncated request is unknown", () => {
  expect(sumKnownSummaryUsage(undefined, nativeUsage)).toEqual({ ...nativeUsage, partial: true });
  expect(sumKnownSummaryUsage(undefined, undefined)).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, partial: true });
});
it("sums only known fields, carries partial status and preserves optional native counts", () => {
  const partial = sumKnownSummaryUsage({ input: 2, output: NaN, cacheRead: -1, cost: { input: 0.1 }, cacheWrite1h: 5 }, nativeUsage);
  expect(partial).toMatchObject({ input: 12, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 21, cacheWrite1h: 5, partial: true });
  expect(partial.cost.total).toBeCloseTo(3.8);
  const combined = sumKnownSummaryUsage(partial, { ...nativeUsage, reasoning: 1 });
  expect(combined).toMatchObject({ input: 22, totalTokens: 40, reasoning: 1, cacheWrite1h: 5, partial: true });
});
it("does not mark complete native usage sums partial", () => {
  const usage = sumKnownSummaryUsage(nativeUsage, nativeUsage);
  expect(usage).toMatchObject({ input: 20, output: 4, totalTokens: 38, cost: { total: 7.4 } });
  expect(usage).not.toHaveProperty("partial");
});

it("keeps ordinary split totals measured and unreported cost components null on disk", () => {
  const sparse = { ...nativeUsage, cost: { total: 0.25 } };
  // Some providers report only a total; exercise the runtime shape even
  // though Pi's declared interface models all cost components as present.
  const usage = mergeSplitSummaryUsage(sparse as typeof nativeUsage, sparse as typeof nativeUsage, false);
  expect(JSON.parse(JSON.stringify(usage))).toEqual({ input: 20, output: 4, cacheRead: 6, cacheWrite: 8, totalTokens: 38,
    cost: { input: null, output: null, cacheRead: null, cacheWrite: null, total: 0.5 } });
});

it.each(["history", "prefix"])("keeps known split usage when the %s receipt is missing", part => {
  const left = part === "history" ? undefined : nativeUsage;
  const right = part === "prefix" ? undefined : nativeUsage;
  expect(mergeSplitSummaryUsage(left, right, false)).toEqual({ ...nativeUsage, partial: true });
});

it("merges a complete retry subtotal with a sparse receipt without losing measured components", () => {
  const recovered = sumKnownSummaryUsage(nativeUsage, nativeUsage);
  const sparse = { ...nativeUsage, cost: { total: 0.25 } } as typeof nativeUsage;
  expect(JSON.parse(JSON.stringify(recovered))).toEqual({ input: 20, output: 4, cacheRead: 6, cacheWrite: 8, totalTokens: 38,
    cost: { input: 2, output: 4, cacheRead: 0.6, cacheWrite: 0.8, total: 7.4 } });
  for (const [left, right] of [[recovered, sparse], [sparse, recovered]] as const) {
    expect(mergeSplitSummaryUsage(left, right, false)).toEqual({ ...recovered, input: 30, output: 6, cacheRead: 9, cacheWrite: 12, totalTokens: 57,
      cost: { ...recovered.cost, total: 7.65 }, partial: true });
  }
});

it("folds observed summary requests into a provisional receipt only, once per snapshot", () => {
  const usage = createCompactionUsage();
  const provisional = { type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.5, tokens: { input: 10, output: 2, cacheReadTokens: 0, cacheCreationTokens: 0 } };
  expect(withProvisionalCompaction(provisional, usage)).toBe(provisional);
  const event = { type: "context_compaction", accounting: { requests: [request("summary:1", 1.25)] } };
  usage.observe(event); usage.observe(event);
  expect(withProvisionalCompaction(provisional, usage)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 1.75, tokens: { input: 110, output: 22 } });
  // A final receipt is folded by withCompactionUsage, never here.
  const final = { type: "cost_accumulated", cumulativeUsd: 0.5 };
  expect(withProvisionalCompaction(final, usage)).toBe(final);
  // An unpriced summary adds no known amount; the receipt is already unknown.
  usage.add([request("summary:2", null)]);
  expect(withProvisionalCompaction(provisional, usage)).toMatchObject({ cumulativeUsd: null, knownCostUsd: 1.75 });
});

it("does not create a known zero when neither the receipt nor the summary has a price", () => {
  const usage = createCompactionUsage();
  usage.add([request("summary:unpriced", null)]);
  const provisional = { type: "cost_accumulated", provisional: true, cumulativeUsd: null, tokens: { input: 10, output: 2, cacheReadTokens: 0, cacheCreationTokens: 0 } };
  const folded = withProvisionalCompaction(provisional, usage);
  expect(folded).toMatchObject({ cumulativeUsd: null, tokens: { input: 110, output: 22 } });
  expect(folded).not.toHaveProperty("knownCostUsd");
  // An observed zero on either side is a known amount.
  expect(withProvisionalCompaction({ ...provisional, knownCostUsd: 0 }, usage)).toMatchObject({ knownCostUsd: 0 });
  const local = createCompactionUsage();
  local.add([{ ...request("local:1", 0), providerInvoked: false, input: 0, output: 0 }]);
  expect(withProvisionalCompaction(provisional, local)).not.toHaveProperty("knownCostUsd");
});

it("publishes settled summary spend as a provisional receipt once per change", () => {
  const sink: Array<Record<string, unknown>> = [];
  const relay = provisionalCompactionRelay(createCompactionUsage(), (event) => sink.push(event), "faux:fictional");
  const receipts = () => sink.filter((event) => event.type === "cost_accumulated");
  // A summary before the first request still leaves a receipt.
  const summary = { type: "context_compaction", status: "completed", accounting: { requests: [request("summary:1", 0.2, "succeeded")] } };
  relay(summary);
  // Before any request the priced summary is the whole so-far spend.
  expect(receipts()).toEqual([expect.objectContaining({ provisional: true, cumulativeUsd: 0.2, tokens: expect.objectContaining({ input: 100, output: 20 }) })]);
  expect(receipts()[0]).not.toHaveProperty("knownCostUsd");
  relay(summary);
  expect(receipts()).toHaveLength(1);
  // A request's receipt is folded with the summary seen so far…
  relay({ type: "cost_accumulated", provisional: true, cumulativeUsd: null, knownCostUsd: 0.4, tokens: { input: 10, output: 2, cacheReadTokens: 0, cacheCreationTokens: 0 } });
  expect(receipts().at(-1)).toMatchObject({ knownCostUsd: expect.closeTo(0.6, 12) });
  // …and a later summary updates the same snapshot, counting each summary once.
  relay({ type: "context_compaction", status: "completed", accounting: { requests: [request("summary:2", 0.3, "succeeded")] } });
  expect(receipts().at(-1)).toMatchObject({ provisional: true, knownCostUsd: expect.closeTo(0.9, 12), tokens: expect.objectContaining({ input: 210 }) });
  expect(receipts()).toHaveLength(3);
  // A never-dispatched summary is no spend and publishes nothing.
  const quiet: unknown[] = [];
  const local = provisionalCompactionRelay(createCompactionUsage(), (event) => quiet.push(event), "faux:fictional");
  local({ type: "context_compaction", status: "skipped", accounting: { requests: [{ ...request("local:1", 0), providerInvoked: false, input: 0, output: 0 }] } });
  expect(quiet).toHaveLength(1);
  // After the run's final receipt nothing provisional is published.
  const done: Array<Record<string, unknown>> = [];
  const settled = provisionalCompactionRelay(createCompactionUsage(), (event) => done.push(event), "faux:fictional");
  settled({ type: "cost_accumulated", cumulativeUsd: 0.4, tokens: {} });
  settled(summary);
  expect(done.filter((event) => event.type === "cost_accumulated")).toHaveLength(1);
});
