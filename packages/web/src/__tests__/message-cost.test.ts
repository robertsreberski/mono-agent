import { describe, expect, it } from "vitest";

import {
  latestMessageCostUsd,
  messageUsageRollup,
  normalizeUsage,
  sumMessageCosts,
  type CostTelemetryPart,
} from "../message-cost.js";
import { projectSummaryCost, sumScopedThreadUsage, sumThreadUsage } from "../thread-usage.js";

const telemetry = (event: string, data: unknown): CostTelemetryPart => ({ type: "telemetry", event, data });
const text = (value: string): CostTelemetryPart => ({ type: "text", text: value }) as CostTelemetryPart;
const subagent = (costUsd: number): CostTelemetryPart => ({
  type: "subagent",
  toolCallId: "call-1",
  name: "researcher",
  status: "complete",
  costUsd,
  calls: [],
}) as unknown as CostTelemetryPart;

describe("latestMessageCostUsd", () => {
  it("reads the latest aggregate cost observation in a message", () => {
    expect(latestMessageCostUsd([
      text("hello"),
      telemetry("usage_update", { type: "usage_update", cumulativeUsd: 0.5 }),
      telemetry("usage_update", { type: "usage_update", cumulativeUsd: 1.25 }),
    ])).toBe(1.25);
  });

  it("excludes context-occupancy observations from pricing", () => {
    expect(latestMessageCostUsd([
      telemetry("context_usage", {
        type: "runtime_telemetry",
        kind: "context_usage",
        data: { contextWindow: 100_000, tokens: { total: 5_000 }, cost: 99 },
      }),
    ])).toBeUndefined();
  });

  it("reads nested provider payload layers with inner precedence", () => {
    expect(normalizeUsage({
      cost: 3,
      data: { data: { cumulativeUsd: 0.75 } },
    })?.cost).toBe(0.75);
    expect(latestMessageCostUsd([
      telemetry("cost_report", { data: { total_usd: 2.5 } }),
    ])).toBe(2.5);
  });

  it("never adds subagent delegation costs on top of the aggregate", () => {
    expect(latestMessageCostUsd([
      subagent(4),
      telemetry("usage_update", { type: "usage_update", cumulativeUsd: 1 }),
    ])).toBe(1);
    expect(latestMessageCostUsd([subagent(4)])).toBeUndefined();
  });

  it("ignores unpriced and malformed telemetry", () => {
    expect(latestMessageCostUsd([])).toBeUndefined();
    expect(latestMessageCostUsd([text("x")])).toBeUndefined();
    expect(latestMessageCostUsd([
      telemetry("usage_update", { type: "usage_update", cumulativeUsd: Number.NaN }),
      telemetry("usage_update", { type: "usage_update" }),
    ])).toBeUndefined();
  });
});

describe("sumMessageCosts", () => {
  it("omits the total when nothing was priced and keeps a measured zero", () => {
    expect(sumMessageCosts([])).toBeUndefined();
    expect(sumMessageCosts([undefined, undefined])).toBeUndefined();
    expect(sumMessageCosts([undefined, 0])).toBe(0);
    expect(sumMessageCosts([1.5, undefined, 0.25])).toBeCloseTo(1.75, 10);
  });
});

describe("messageUsageRollup", () => {
  const usage = (cost: number | undefined, model = "atlas/standard") => telemetry("usage_update", {
    model, ...(cost === undefined ? {} : { cumulativeUsd: cost }),
    tokens: { input: 50, cacheRead: 20, cacheWrite: 5, output: 10 },
  });
  it("uses the latest aggregate, ignores context and compaction, and retains zero", async () => {
    const { messageUsageRollup } = await import("../message-cost.js");
    expect(messageUsageRollup({ parts: [usage(2), telemetry("context_usage", { cost: 100 }),
      telemetry("context_compaction", { cost: 100 }), usage(0)] }).main).toMatchObject({
      model: "atlas/standard", costUsd: 0,
      tokens: { input: 50, cacheRead: 20, cacheWrite: 5, output: 10 },
    });
  });
  it("treats synchronous cost as a subset and detached cost as additional", async () => {
    const { messageUsageRollup } = await import("../message-cost.js");
    const { sumThreadUsage } = await import("../thread-usage.js");
    const child = { ...subagent(4), attribution: { executed: { model: "grove/fast" } } };
    const card = { type: "process-job", job: { subagentProgress: { costUsd: 3, route: { executed: { model: "grove/fast" } } } } };
    const rolled = messageUsageRollup({ parts: [child, usage(1), card] });
    const total = sumThreadUsage([rolled]);
    expect(rolled.main).toMatchObject({ costUsd: 4 });
    expect(total.total).toMatchObject({ costUsd: 7 });
    expect(total.subagents).toMatchObject({ costUsd: 7, runs: 2, tokensPartial: true });
    expect(total.total.tokensPartial).toBe(true);
    expect(total.byModel.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBe(7);
    expect(sumThreadUsage([messageUsageRollup({ parts: [subagent(0), usage(0)] })]).total.costUsd).toBe(0);
    expect(sumThreadUsage([messageUsageRollup({ parts: [subagent(0)] })]).total).toMatchObject({ costUsd: 0 });
  });
  it("counts Antigravity CLI spend once, foreground inclusive and detached additional, under its runner and pinned model", () => {
    const tokens = { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 };
    const child = { ...subagent(0.002), runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", usage: tokens,
      attribution: { requested: { model: "example-model-1", effort: "high" }, disposition: "unknown", transitions: [], retries: [] } };
    const parent = telemetry("usage_update", { model: "atlas/standard", cumulativeUsd: 1.002, tokens: { input: 650, cacheRead: 420, cacheWrite: 5, output: 310 } });
    const card = { type: "process-job", job: { subagentProgress: { runner: "antigravity-cli", costUsd: 0.003, usage: { ...tokens, reasoning: 200 },
      route: { requested: { model: "example-model-1" } } } } };
    const rolled = messageUsageRollup({ parts: [child, parent, card] as unknown as CostTelemetryPart[] });
    // Foreground child spend is already inside the parent receipt; the detached job adds once.
    expect(rolled.main.costUsd).toBe(1.002);
    expect(rolled.subagents.map((row) => row.model)).toEqual(["antigravity-cli:example-model-1", "antigravity-cli:example-model-1"]);
    const total = sumThreadUsage([rolled]);
    expect(total.total.costUsd).toBeCloseTo(1.005, 10);
    // Reasoning is a subset of output and never another token category.
    expect(total.total.tokens).toMatchObject({ output: 610 });
    // Turns of one instance that switched models are grouped under the model each turn actually ran on.
    const switched = { ...card, job: { subagentProgress: { ...card.job.subagentProgress, costUsd: 0.004, route: { requested: { model: "gemini-4-hydrogen-medium", effort: "medium" } } } } };
    expect(messageUsageRollup({ parts: [card, switched] as unknown as CostTelemetryPart[] }).subagents.map((row) => [row.model, row.costUsd]))
      .toEqual([["antigravity-cli:example-model-1", 0.003], ["antigravity-cli:gemini-4-hydrogen-medium", 0.004]]);
    const unpinned = { type: "process-job", job: { subagentProgress: { runner: "antigravity-cli", costUsd: null } } };
    expect(messageUsageRollup({ parts: [unpinned] as unknown as CostTelemetryPart[] }).subagents[0]).toMatchObject({ model: "antigravity-cli:default", costUsd: null });
  });
  it("drops the total lower bound once every detached job reports tokens", () => {
    const card = { type: "process-job", job: { subagentProgress: { costUsd: 0.25,
      usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 } } } } as unknown as CostTelemetryPart;
    const accounted = sumThreadUsage([messageUsageRollup({ parts: [usage(1), card] })]);
    expect(accounted.total).toMatchObject({ tokens: { input: 54, output: 11 }, costUsd: 1.25 });
    expect(accounted.total.tokensPartial).toBeUndefined();
    expect(accounted.subagents).toMatchObject({ runs: 1, runsWithTokens: 1, tokens: { input: 4 } });
    const oldCard = { type: "process-job", job: { subagentProgress: { costUsd: 0.25 } } } as unknown as CostTelemetryPart;
    expect(sumThreadUsage([messageUsageRollup({ parts: [usage(1), oldCard] })]).total.tokensPartial).toBe(true);
  });
  it("drops malformed token samples without disabling the conversation aggregate", () => {
    const bad = messageUsageRollup({ parts: [telemetry("usage_update", {
      model: "atlas/standard", cumulativeUsd: 0.25, tokens: { input: -1, output: 3.2 },
    })] });
    const good = messageUsageRollup({ parts: [telemetry("usage_update", {
      model: "atlas/standard", cumulativeUsd: 0.5, tokens: { input: 4, output: 1 },
    })] });
    expect(bad.main.tokens).toBeUndefined();
    expect(sumThreadUsage([bad, good]).total).toMatchObject({
      costUsd: 0.75, tokens: { input: 4, output: 1 }, tokensPartial: true,
    });
    const huge = { main: { tokens: { input: Number.MAX_SAFE_INTEGER, output: 0, cacheRead: 0, cacheWrite: 0 } }, subagents: [] };
    expect(sumThreadUsage([huge, good]).total).toMatchObject({ tokens: { input: Number.MAX_SAFE_INTEGER }, tokensPartial: true });
  });
  it("marks partial when a later malformed sample supersedes an earlier valid one", () => {
    const rolled = messageUsageRollup({ parts: [usage(0.25), telemetry("usage_update", {
      cumulativeUsd: 0.5, tokens: { input: -2, output: 1 },
    })] });
    expect(rolled.main.tokens?.input).toBe(50);
    expect(rolled.main.tokensPartial).toBe(true);
    expect(sumThreadUsage([rolled]).total).toMatchObject({ tokensPartial: true, costUsd: 0.5 });
    const unpriced = messageUsageRollup({ parts: [usage(0.25), telemetry("usage_update", { tokens: { input: -2 } })] });
    expect(unpriced.main.tokensPartial).toBe(true);
    const recovered = messageUsageRollup({ parts: [telemetry("usage_update", {
      cumulativeUsd: 0.1, tokens: { input: -2 },
    }), usage(0.5)] });
    expect(recovered.main.tokens).toMatchObject({ input: 50 });
    expect(recovered.main.tokensPartial).toBeUndefined();
  });
  it("counts reported child tokens, retains mixed gaps and keeps sync tokens out of model rows", () => {
    const sample = { input: 8, output: 2, cacheRead: 3, cacheWrite: 1 };
    const rolled = messageUsageRollup({ parts: [usage(2),
      { ...subagent(0.5), usage: sample, attribution: { executed: { model: "grove/fast" } } },
      subagent(0.25),
    ] });
    const total = sumThreadUsage([rolled]);
    expect(total.subagents).toMatchObject({ runs: 2, runsWithTokens: 1, tokens: sample, tokensPartial: true });
    expect(total.total.tokens).toMatchObject({ input: 50 });
    expect(total.byModel.find((row) => row.model === "grove/fast")?.tokens).toBeUndefined();
    const complete = sumThreadUsage([messageUsageRollup({ parts: [usage(2), { ...subagent(0.5), usage: sample }] })]);
    expect(complete.subagents).toMatchObject({ runs: 1, runsWithTokens: 1 });
    expect(complete.subagents?.tokensPartial).toBeUndefined();
  });
  it("guards the main token total against late synchronous child reports per field", () => {
    const child = { ...subagent(0.25), usage: { input: 12, output: 4, cacheRead: 3, cacheWrite: 2 } };
    const underreported = messageUsageRollup({ parts: [telemetry("usage_update", {
      cumulativeUsd: 0.5, tokens: { input: 5, output: 9, cacheRead: 1, cacheWrite: 0 },
    }), child] });
    expect(underreported.main.tokens).toEqual({ input: 12, output: 9, cacheRead: 3, cacheWrite: 2 });
    expect(underreported.main.tokensPartial).toBe(true);
    const onlyChild = messageUsageRollup({ parts: [child] });
    expect(onlyChild.main.tokens).toEqual(child.usage);
    expect(onlyChild.main.tokensPartial).toBe(true);
    expect(sumThreadUsage([onlyChild]).total).toMatchObject({ tokens: child.usage, tokensPartial: true });
    const complete = messageUsageRollup({ parts: [usage(0.5), child] });
    expect(complete.main.tokensPartial).toBeUndefined();
  });
  it("marks cost partial only for token telemetry without a cost observation", async () => {
    const { messageUsageRollup } = await import("../message-cost.js");
    expect(messageUsageRollup({ parts: [usage(undefined)] }).main.costPartial).toBe(true);
    expect(messageUsageRollup({ parts: [telemetry("context_usage", { tokens: { input: 5 } })] }).main.costPartial).toBeUndefined();
    expect(messageUsageRollup({ parts: [usage(0)] }).main.costPartial).toBeUndefined();
    expect(messageUsageRollup({ parts: [usage(2, "" )], attribution: { executed: { model: "grove/fast" } } }).main.model).toBe("grove/fast");
  });
});

describe("model token attribution", () => {
  it("does not add synchronous child tokens twice when future children report them", async () => {
    const { sumThreadUsage } = await import("../thread-usage.js");
    const tokens = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0 });
    const result = sumThreadUsage([{ main: { model: "provider:parent", tokens: tokens(100), costUsd: 2 },
      subagents: [
        { detached: false, model: "provider:child", tokens: tokens(5), costUsd: 1 },
        { detached: true, model: "provider:child", tokens: tokens(10), costUsd: 1 },
      ] }]);
    expect(result.total.tokens?.input).toBe(110);
    expect(result.subagents?.tokens?.input).toBe(15);
    expect(result.byModel.reduce((sum, row) => sum + (row.tokens?.input ?? 0), 0)).toBe(110);
    expect(result.byModel.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBe(3);
  });
});

describe("model-reference attribution", () => {
  it("groups Pi's usage, synchronous result and detached route under one reference", () => {
    const model = "openai-codex:gpt-5.6-sol";
    const rollup = messageUsageRollup({ parts: [
      { type: "telemetry", event: "usage_update", data: { model, cumulativeUsd: 2 } },
      { type: "subagent", attribution: { executed: { model } }, costUsd: 1 } as unknown as CostTelemetryPart,
      { type: "process-job", job: { subagentProgress: { route: { executed: { model } }, costUsd: 1 } } } as unknown as CostTelemetryPart,
    ] });
    const usage = sumThreadUsage([rollup]);
    expect(usage.byModel).toEqual([{ model, costUsd: 3 }]);
    expect(usage.total.costUsd).toBe(3);
    const failed = messageUsageRollup({
      parts: [telemetry("usage_update", { cumulativeUsd: 0.5 })],
      attribution: { attempted: { model } },
    });
    expect(sumThreadUsage([failed]).byModel).toEqual([{ model, costUsd: 0.5 }]);
  });
});

describe("compaction spend", () => {
  const summary = (version = 2, included = true, cost: number | null = 1.25) => ({ type: "telemetry", event: "context_compaction", data: {
    model: "faux:summary", accounting: { version, usageIncluded: included, requests: [{ requestId: "fictional:1", model: "faux:summary", status: "rejected", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: cost }] },
  } });
  const aggregate = (cost = 1.75) => ({ type: "telemetry", event: "usage_update", data: { cumulativeUsd: cost, model: "faux:main", tokens: { input: 110, output: 22, cacheRead: 0, cacheCreation: 0 } } });
  it("treats included compaction as a subset and dedupes lifecycle rows", async () => {
    const { messageUsageRollup } = await import("../message-cost.js");
    const { sumThreadUsage } = await import("../thread-usage.js");
    const parts = [summary(), summary(), aggregate()];
    expect(latestMessageCostUsd(parts)).toBe(1.75);
    const rollup = messageUsageRollup({ parts });
    expect(rollup.compaction).toMatchObject({ requests: 1, costUsd: 1.25 });
    const total = sumThreadUsage([rollup]);
    expect(total.total.costUsd).toBe(1.75);
    expect(total.compaction?.costUsd).toBe(1.25);
    expect(total.byModel.find((row) => row.model === "faux:main")?.costUsd).toBe(0.5);
    expect(total.byModel.find((row) => row.model === "faux:summary")?.costUsd).toBe(1.25);
  });
  it("adds legacy and later manual receipts to the prior aggregate", () => {
    expect(latestMessageCostUsd([aggregate(0.5), summary(1, false)])).toBe(1.75);
    expect(latestMessageCostUsd([aggregate(0.5), summary(2, false)])).toBe(1.75);
  });
  it("preserves unknown and measured-zero compaction costs", async () => {
    const { messageUsageRollup } = await import("../message-cost.js");
    expect(latestMessageCostUsd([summary(2, false, null)])).toBeNull();
    expect(messageUsageRollup({ parts: [summary(2, false, null)] }).compaction).toMatchObject({ costPartial: true });
    expect(latestMessageCostUsd([summary(2, false, 0)])).toBe(0);
  });
});

describe("compaction token and non-dispatch boundaries", () => {
  const summary = (requests: unknown[]) => telemetry("context_compaction", { accounting: { version: 2, usageIncluded: false, requests } });
  const row = { requestId: "fictional:1", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 };
  it.each([1.5, -1, Number.MAX_SAFE_INTEGER + 1])("drops invalid compaction tokens %s without losing thread cost", (input) => {
    const parts = [summary([{ ...row, input }])];
    const usage = sumThreadUsage([messageUsageRollup({ parts })], "2026-01-01T00:00:00Z");
    expect(usage.total.costUsd).toBe(1.25);
    expect(usage.total.tokens).toBeUndefined();
    expect(usage.compaction).toMatchObject({ requests: 1, requestsWithUsage: 0, tokensPartial: true });
  });
  it("bounds sums of safe compaction samples", () => {
    const usage = messageUsageRollup({ parts: [summary([{ ...row, input: Number.MAX_SAFE_INTEGER }, { ...row, requestId: "fictional:2" }])] });
    expect(usage.compaction?.tokens?.input).toBe(Number.MAX_SAFE_INTEGER);
    expect(usage.compaction?.tokensPartial).toBe(true);
  });
  it("omits never-invoked requests from UI cost/counts while retaining measured free summaries", () => {
    const local = summary([{ ...row, input: 0, output: 0, costUsd: 0, providerInvoked: false }]);
    expect(messageUsageRollup({ parts: [local] }).compaction).toBeUndefined();
    expect(latestMessageCostUsd([local])).toBeUndefined();
    expect(sumThreadUsage([messageUsageRollup({ parts: [local] })], "2026-01-01T00:00:00Z").compaction).toBeUndefined();
    const mixed = messageUsageRollup({ parts: [local, summary([{ ...row, requestId: "fictional:2", costUsd: 0, providerInvoked: true }])] });
    expect(mixed.compaction).toMatchObject({ requests: 1, requestsWithUsage: 1, costUsd: 0 });
  });
});

it("retains an observed token model when a priced follow-up omits its model, without repricing", () => {
  const parts = [
    { type: "telemetry", event: "usage_update", data: { model: "fictional:observed", tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5 } } },
    { type: "telemetry", event: "usage_update", data: { cumulativeUsd: 0.5 } },
  ];
  const rollup = messageUsageRollup({ parts, attribution: { executed: { model: "fictional:configured" } } });
  const thread = sumThreadUsage([rollup]);
  expect(thread.total).toMatchObject({ costUsd: 0.5, tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5 } });
  expect(thread.byModel[0]?.model).toBe("fictional:observed");
  expect(projectSummaryCost(sumScopedThreadUsage([{ threadId: "atlas", role: "assistant", rollup }])).costUsd).toBe(0.5);
});

describe("project month ledger", () => {
  const dispatch = { version: 1, usageIncluded: false, operationId: "atlas-operation", runId: "atlas-run", conversationId: "atlas-conversation", model: "atlas:extractor", budget: "bootstrap", phase: "dispatch", invocation: "uncertain", outcome: "uncertain", inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, costUsd: null } as const;
  const result = { ...dispatch, phase: "result", invocation: "invoked", outcome: "valid", inputTokens: 11, cacheReadTokens: 12, cacheWriteTokens: 13, outputTokens: 14, costUsd: 0.25 } as const;
  const upkeep = (accounting: unknown): CostTelemetryPart => telemetry("runtime_telemetry", { kind: "continuity_upkeep", data: { accounting } });
  const priced = (cost: number | null, known?: number): CostTelemetryPart => telemetry("usage_update", {
    model: "atlas/standard", cumulativeUsd: cost, ...(known === undefined ? {} : { knownCostUsd: known }),
  });
  const job = (progress: Record<string, unknown>): CostTelemetryPart => ({ type: "process-job", job: { subagentProgress: progress } }) as unknown as CostTelemetryPart;
  const unknownChild = { ...subagent(0), costUsd: null } as unknown as CostTelemetryPart;
  const message = (threadId: string, parts: readonly CostTelemetryPart[], role = "assistant") => ({ threadId, role, rollup: messageUsageRollup({ parts }) });
  const project = (messages: readonly ReturnType<typeof message>[]) => projectSummaryCost(sumScopedThreadUsage(messages));
  const cost = ({ costUsd, knownCostUsd }: { costUsd?: number | null; knownCostUsd?: number }) =>
    ({ ...(costUsd === undefined ? {} : { costUsd }), ...(knownCostUsd === undefined ? {} : { knownCostUsd }) });
  const threadTotal = (messages: readonly ReturnType<typeof message>[]) => sumThreadUsage(messages.map((row) => row.rollup)).total;

  it("adds a detached job's explicit unknown and known subtotal exactly like its conversation", () => {
    const rows = [message("morgan", [job({ costUsd: null, knownCostUsd: 5 })])];
    expect(threadTotal(rows)).toMatchObject({ costUsd: null, knownCostUsd: 5 });
    expect(project(rows)).toMatchObject({ costUsd: null, knownCostUsd: 5 });
  });

  it("keeps an explicitly unknown synchronous child unknown under a numeric parent aggregate", () => {
    const rows = [message("morgan", [priced(2), unknownChild])];
    expect(threadTotal(rows)).toMatchObject({ costUsd: null, knownCostUsd: 2 });
    expect(project(rows)).toMatchObject({ costUsd: null, knownCostUsd: 2 });
  });

  it("deduplicates one upkeep operation across messages of the same conversation only", () => {
    const split = [message("morgan", [priced(1), upkeep(dispatch)]), message("morgan", [priced(1), upkeep(result)])];
    expect(threadTotal(split).costUsd).toBeCloseTo(2.25, 10);
    expect(project(split).costUsd).toBeCloseTo(2.25, 10);
    const repeated = [message("morgan", [priced(1), upkeep(result)]), message("morgan", [priced(1), upkeep(result)])];
    expect(threadTotal(repeated).costUsd).toBeCloseTo(2.25, 10);
    expect(project(repeated).costUsd).toBeCloseTo(2.25, 10);
    // Two conversations never share an operation: each one is its own charge.
    const separate = [message("morgan", [priced(1), upkeep(result)]), message("riley", [priced(1), upkeep(result)])];
    expect(project(separate).costUsd).toBeCloseTo(2.5, 10);
  });

  it("turns a known lower bound into an unknown total with its priced floor", () => {
    // No parent aggregate yet, one priced synchronous child.
    const absent = [message("morgan", [{ ...subagent(0.25), usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 } }])];
    expect(threadTotal(absent)).toMatchObject({ costUsd: 0.25, costPartial: true });
    expect(project(absent)).toMatchObject({ costUsd: null, knownCostUsd: 0.25 });
    // The summary has no partial flag: the unknown total and its floor replace it.
    expect(project(absent)).not.toHaveProperty("costPartial");
    // An old under-reported aggregate is a floor; an over-reported one stays exact.
    expect(project([message("morgan", [priced(0.1), subagent(0.25)])])).toMatchObject({ costUsd: null, knownCostUsd: 0.25 });
    expect(cost(project([message("morgan", [priced(1), subagent(0.25)])]))).toEqual({ costUsd: 1 });
  });

  it("keeps measured zero, all-absent and legacy positive totals unchanged", () => {
    expect(cost(project([message("morgan", [priced(0)]), message("riley", [subagent(0)])]))).toEqual({ costUsd: 0 });
    expect(cost(project([message("morgan", [text("no observation")]), message("riley", [])]))).toEqual({});
    expect(cost(project([]))).toEqual({});
    expect(cost(project([message("morgan", [priced(1.5)]), message("riley", [priced(0.5)])]))).toEqual({ costUsd: 2 });
  });

  it("counts a priced legacy non-assistant row once and ignores unpriced ones", () => {
    const rows = [message("morgan", [priced(1)]), message("morgan", [priced(0.75)], "system"),
      message("morgan", [telemetry("quote", { text: "Morgan's earlier reply" }), text("hello")], "user")];
    expect(cost(project(rows))).toEqual({ costUsd: 1.75 });
    expect(cost(project(rows.filter((row) => row.role !== "system")))).toEqual({ costUsd: 1 });
  });

  it("equals the sum of each member conversation's own total", () => {
    const rows = [
      message("morgan", [priced(1), subagent(0.4)]), message("morgan", [job({ costUsd: 2 })]),
      message("morgan", [job({ costUsd: 0.5 })]), message("riley", [priced(0.25), upkeep(result)]),
    ];
    const morgan = threadTotal(rows.filter((row) => row.threadId === "morgan"));
    const riley = threadTotal(rows.filter((row) => row.threadId === "riley"));
    expect(project(rows).costUsd).toBeCloseTo((morgan.costUsd ?? 0) + (riley.costUsd ?? 0), 10);
    expect(project(rows).costUsd).toBeCloseTo(4, 10);
  });
});

describe("running so-far receipts", () => {
  // Stored shapes: the browser wire turns a null price into `costUnknown: true`.
  const soFar = (cost: number) => telemetry("usage_update", { type: "usage_update", model: "atlas/standard", provisional: true, cumulativeUsd: cost });
  const soFarUnknown = (known: number) => telemetry("usage_update", { type: "usage_update", model: "atlas/standard", provisional: true, costUnknown: true, knownCostUsd: known });
  const final = (cost: number) => telemetry("usage_update", { type: "usage_update", model: "atlas/standard", cumulativeUsd: cost,
    tokens: { input: 40, output: 2, cacheRead: 0, cacheCreation: 0 } });
  const legacyMidRun = (known: number) => telemetry("usage_update", { type: "usage_update", model: "atlas/standard", costUnknown: true, knownCostUsd: known });
  const syncChild = { ...subagent(0.25) } as CostTelemetryPart;
  const detachedJob = { type: "process-job", job: { subagentProgress: { costUsd: 0.5 } } } as unknown as CostTelemetryPart;
  const main = (parts: readonly CostTelemetryPart[], status?: string) => messageUsageRollup({ parts, ...(status === undefined ? {} : { status }) }).main;

  it("shows a running message's fully priced spend as a number so far, in the message and the conversation total", () => {
    expect(main([soFar(0.4)], "running")).toMatchObject({ costUsd: 0.4 });
    expect(main([soFar(0.4)], "running")).not.toHaveProperty("knownCostUsd");
    expect(latestMessageCostUsd([soFar(0.4)], "running")).toBe(0.4);
    const total = sumThreadUsage([messageUsageRollup({ parts: [final(1)], status: "complete" }),
      messageUsageRollup({ parts: [soFar(0.4)], status: "running" })]).total;
    expect(total.costUsd).toBeCloseTo(1.4, 12);
    expect(total).not.toHaveProperty("knownCostUsd");
    expect(projectSummaryCost(sumScopedThreadUsage([{ threadId: "morgan", role: "assistant", rollup: messageUsageRollup({ parts: [soFar(0.4)], status: "running" }) }])))
      .toMatchObject({ costUsd: 0.4 });
  });

  it.each(["cancelled", "failed", "interrupted", "complete", undefined])("reads a so-far receipt as an unknown floor once the message is %s without a final one", (status) => {
    expect(main([soFar(0.4)], status)).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
    expect(latestMessageCostUsd([soFar(0.4)], status)).toBeNull();
    expect(sumThreadUsage([messageUsageRollup({ parts: [soFar(0.4)], ...(status === undefined ? {} : { status }) })]).total)
      .toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
  });

  it("keeps a completed message's final receipt exact", () => {
    expect(main([soFar(0.4), final(0.6)], "complete")).toMatchObject({ costUsd: 0.6, tokens: { input: 40, output: 2 } });
    expect(main([soFar(0.4), final(0.6)], "complete")).not.toHaveProperty("knownCostUsd");
    expect(main([final(0.6)], "complete")).toMatchObject({ costUsd: 0.6 });
  });

  it("keeps a running message with an unpriced request unknown", () => {
    expect(main([soFarUnknown(0.4)], "running")).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
    expect(main([soFar(0.2), soFarUnknown(0.4)], "running")).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
  });

  it("applies the same rule beside a settled synchronous child and a detached job", () => {
    const running = messageUsageRollup({ parts: [soFar(0.4), syncChild, detachedJob], status: "running" });
    expect(running.main).toMatchObject({ costUsd: 0.4 });
    expect(sumThreadUsage([running]).total.costUsd).toBeCloseTo(0.9, 12);
    const ended = messageUsageRollup({ parts: [soFar(0.4), syncChild, detachedJob], status: "cancelled" });
    expect(ended.main).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
    expect(sumThreadUsage([ended]).total).toMatchObject({ costUsd: null, knownCostUsd: 0.9 });
    // An explicitly unknown child keeps the running total unknown.
    const unknownChild = { ...subagent(0), costUsd: null, knownCostUsd: 0.1 } as unknown as CostTelemetryPart;
    expect(messageUsageRollup({ parts: [soFar(0.4), unknownChild], status: "running" }).main).toMatchObject({ costUsd: null });
  });

  it("keeps a legacy mid-run unknown row unknown, and a legacy numeric row numeric", () => {
    expect(main([legacyMidRun(0.4)], "running")).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
    expect(main([legacyMidRun(0.4)], "complete")).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
    expect(main([telemetry("usage_update", { type: "usage_update", cumulativeUsd: 0.4 })], "cancelled")).toMatchObject({ costUsd: 0.4 });
  });
});
