import { grant } from "../agent/fixtures.js";
import { nativeSubagentResult } from "../../runtime/subagent-result.js";
import { expect, expectTypeOf, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { generateEngineTurnResponse } from "../../execution/pi/run.js";
import { createMetricsObserver } from "../../telemetry/observer.js";
import { estimateCost } from "../../telemetry/cost.js";
import { buildSuccessResult, emitUsageCostEvents, withSubagentUsage } from "../../execution/pi/result-builder.js";

const own = { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 };
const child = { input: 7, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 2 };

// `reported` is the run's own cost, already resolved request by request
// (measured price, else per-request tariff estimate, else explicit unknown).
it.each([
  { name: "unpriced alone", reported: null, delegated: 0, total: null, known: undefined },
  { name: "unpriced with priced child", reported: null, delegated: 2, total: null, known: 2 },
  { name: "priced with unknown child", reported: 3, delegated: null, total: null, known: 3 },
  { name: "provider price", reported: 3, delegated: 2, total: 5, known: undefined },
  { name: "estimated price", reported: 5, delegated: 2, total: 7, known: undefined },
  { name: "known zero price", reported: 0, delegated: 0, total: 0, known: undefined },
])("preserves complete and unknown accounting: $name", ({ reported, delegated, total, known }) => {
  const usage = withSubagentUsage({ ...own, cost: reported }, { ...child, costUsd: delegated });
  expect(usage).toMatchObject({ input: 10, output: 7, cost: total });
  expect(usage.knownCostUsd).toBe(known);
  const events: Array<{ type: string; cumulativeUsd?: unknown; knownCostUsd?: number }> = [];
  emitUsageCostEvents({ onEvent: (event) => events.push(event), reference: "faux:fictional", usage,
    start: Date.now(), externalAbort: false });
  expect(events.find((event) => event.type === "cost_accumulated"))
    .toMatchObject({ cumulativeUsd: total });
  expect(events.find((event) => event.type === "cost_accumulated")?.knownCostUsd).toBe(known);
  const result = buildSuccessResult({ finalText: "Synthetic reply", finalThinking: "", events, usage,
    start: Date.now(), turnCount: 1, runAssistantCount: 1, resolved: { provider: "faux", model: "fictional" }, options: {},
    externalAbort: false, errorMessage: null, errorDetails: null, diagnostics: {}, maxTurnsHit: false,
    providerSessionId: "fictional-session", runtimeWarnings: [], capabilitiesUsed: {}, structuredResult: undefined });
  expect(result.usage.cost_usd).toBe(total);
  expect(result.usage.known_cost_usd).toBe(known);
  expectTypeOf(result.failureKind).toEqualTypeOf<string | null>();
  expect(own.cost).toBe(0);
  expect(child.costUsd).toBe(2);
});

it("retains known descendants through an unknown inclusive child", () => {
  const middle = withSubagentUsage({ ...own, cost: null }, child);
  const parent = withSubagentUsage({ ...own, cost: 3 }, { ...child, costUsd: middle.cost ?? null, ...(middle.knownCostUsd === undefined ? {} : { knownCostUsd: middle.knownCostUsd }) });
  expect(parent).toMatchObject({ cost: null, knownCostUsd: 5 });
});

it("omits the price of a run without any measured request instead of reporting $0", () => {
  const usage = withSubagentUsage({ ...own, input: 0, output: 0, cost: undefined }, { ...child, input: 0, output: 0, costUsd: 0 });
  const events: Array<{ type: string; cumulativeUsd?: unknown }> = [];
  emitUsageCostEvents({ onEvent: (event) => events.push(event), reference: "faux:fictional", usage, start: Date.now(), externalAbort: false });
  expect(events.find((event) => event.type === "cost_accumulated")).not.toHaveProperty("cumulativeUsd");
  const result = buildSuccessResult({ finalText: "", finalThinking: "", events, usage,
    start: Date.now(), turnCount: 1, runAssistantCount: 1, resolved: { provider: "faux", model: "fictional" }, options: {},
    externalAbort: false, errorMessage: "Synthetic failure", errorDetails: null, diagnostics: {}, maxTurnsHit: false,
    providerSessionId: "fictional-session", runtimeWarnings: [], capabilitiesUsed: {}, structuredResult: undefined, usageMeasured: false });
  expect(result.usage).not.toHaveProperty("cost_usd");
  expect(result.usage).not.toHaveProperty("known_cost_usd");
});

it("does not price an unmeasured provider failure stub as a measured $0 in the result, events or observer", async () => {
  const root = await mkdtemp(join(tmpdir(), "synthetic-zero-usage-"));
  const faux = fauxProvider({ models: [{ id: "synthetic-unpriced", contextWindow: 100000, maxTokens: 4096 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const observer = createMetricsObserver();
  const events: Array<{ type: string; cumulativeUsd?: unknown; provisional?: boolean }> = [];
  const failure = vi.spyOn(faux.provider, "streamSimple").mockImplementation(() => { throw new Error("Synthetic provider failure before usage"); });
  try {
    const result = await generateEngineTurnResponse("Synthetic rules", {
      model: { provider: "faux", model: "synthetic-unpriced", reference: "faux:synthetic-unpriced" },
      piResolvedModel: faux.getModel(), piResolvedModels: models, cwd: root, allowedTools: [],
      messages: [{ role: "user", content: "Synthetic input" }], compaction: { enabled: false }, piMaxRetries: 0,
      onEvent(event: { type: string; cumulativeUsd?: unknown }) { events.push(event); observer.recordEvent(event); },
    });
    expect(estimateCost({ model: "faux:synthetic-unpriced" })).toBeNull();
    expect(failure).toHaveBeenCalled();
    expect(result.error).toBeTruthy();
    expect(result.usage).toMatchObject({ input_tokens: null, output_tokens: null });
    expect(result.usage).not.toHaveProperty("cost_usd");
    expect(result.usage).not.toHaveProperty("known_cost_usd");
    const costs = events.filter((event) => event.type === "cost_accumulated");
    expect(costs.length).toBeGreaterThan(0);
    // No provisional receipt either: nothing was measured.
    expect(costs.some((event) => event.provisional === true)).toBe(false);
    expect(costs.every((event) => !Object.hasOwn(event, "cumulativeUsd"))).toBe(true);
    // The observer keeps its pre-observation default; no receipt replaced it.
    expect(observer.snapshot().cost).toEqual({ cumulativeUsd: 0 });
  } finally {
    failure.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("streams a provisional so-far receipt per request that the final receipt replaces, all from the same evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "synthetic-provisional-"));
  const faux = fauxProvider({ models: [{ id: "synthetic-priced", contextWindow: 100000, maxTokens: 4096 }] });
  faux.setResponses([fauxAssistantMessage("Synthetic reply")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const events: Array<{ type: string; cumulativeUsd?: number | null; knownCostUsd?: number; provisional?: boolean }> = [];
  try {
    const result = await generateEngineTurnResponse("Synthetic rules", {
      model: { provider: "faux", model: "synthetic-priced", reference: "faux:synthetic-priced" },
      piResolvedModel: faux.getModel(), piResolvedModels: models, cwd: root, allowedTools: [],
      // A host tariff: $1 per million input and output tokens.
      resolveCustomPricing: () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, source: "synthetic", priced: true }),
      messages: [{ role: "user", content: "Synthetic input" }], compaction: { enabled: false }, piMaxRetries: 0,
      onEvent(event: { type: string }) { events.push(event); },
    });
    const costs = events.filter((event) => event.type === "cost_accumulated");
    const provisional = costs.filter((event) => event.provisional === true);
    const final = costs.at(-1)!;
    expect(provisional).toHaveLength(1);
    expect(costs.indexOf(provisional[0]!)).toBeLessThan(costs.indexOf(final));
    expect(final.provisional).toBeUndefined();
    expect(typeof result.usage.cost_usd).toBe("number");
    expect(result.usage.cost_usd).toBeGreaterThan(0);
    expect(final.cumulativeUsd).toBe(result.usage.cost_usd);
    // While working, a fully priced run reports its spend so far as a number,
    // marked provisional; only the final receipt is the certified total.
    expect(provisional[0]).toMatchObject({ provisional: true, cumulativeUsd: result.usage.cost_usd });
    expect(provisional[0]).not.toHaveProperty("knownCostUsd");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps spend observed before a throw as an incomplete receipt in the result and the stream", async () => {
  const root = await mkdtemp(join(tmpdir(), "synthetic-throw-"));
  const faux = fauxProvider({ models: [{ id: "synthetic-priced", contextWindow: 100000, maxTokens: 4096 }] });
  faux.setResponses([fauxAssistantMessage("Synthetic reply")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const events: Array<{ type: string; cumulativeUsd?: number | null; knownCostUsd?: number; provisional?: boolean }> = [];
  try {
    const result = await generateEngineTurnResponse("Synthetic rules", {
      model: { provider: "faux", model: "synthetic-priced", reference: "faux:synthetic-priced" },
      piResolvedModel: faux.getModel(), piResolvedModels: models, cwd: root, allowedTools: [],
      resolveCustomPricing: () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, source: "synthetic", priced: true }),
      messages: [{ role: "user", content: "Synthetic input" }], compaction: { enabled: false }, piMaxRetries: 0,
      // A host-side failure after the request was billed.
      onEvent(event: { type: string }) {
        if (event.type === "capabilities_resolved") throw new Error("Synthetic host failure");
        events.push(event);
      },
    });
    expect(result.error).toContain("Synthetic host failure");
    const costs = events.filter((event) => event.type === "cost_accumulated");
    const provisional = costs.find((event) => event.provisional === true)!;
    const last = costs.at(-1)!;
    expect(provisional.cumulativeUsd).toBeGreaterThan(0);
    // Completion is uncertain after a throw: unknown, with the billed part known.
    expect(last).toMatchObject({ cumulativeUsd: null, knownCostUsd: provisional.cumulativeUsd });
    expect(last.provisional).toBeUndefined();
    expect(result.usage).toMatchObject({ cost_usd: null, known_cost_usd: provisional.cumulativeUsd });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("refreshes the so-far receipt when a synchronous child settles, before the next request ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "synthetic-child-receipt-"));
  const faux = fauxProvider({ models: [{ id: "synthetic-priced", contextWindow: 100000, maxTokens: 4096 }] });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("Agent", { prompt: "Synthetic delegated task" }, { id: "delegate" })]),
    fauxAssistantMessage([fauxText("Synthetic reply")])]);
  const models = createModels();
  models.setProvider(faux.provider);
  const events: Array<{ type: string; phase?: string; cumulativeUsd?: number | null; knownCostUsd?: number; provisional?: boolean }> = [];
  try {
    const result = await generateEngineTurnResponse("Synthetic rules", {
      model: { provider: "faux", model: "synthetic-priced", reference: "faux:synthetic-priced" },
      piResolvedModel: faux.getModel(), piResolvedModels: models, cwd: root, allowedTools: ["Agent"],
      resolveCustomPricing: () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, source: "synthetic", priced: true }),
      subagents: { definitions: [{ name: "helper", description: "Synthetic helper", systemPrompt: "Synthetic work", grant }],
        run: async ({ onEvent }: { onEvent?: (event: unknown) => void }) => {
          onEvent?.({ type: "cost_accumulated", cumulativeUsd: 0.25, tokens: { input: 7, output: 1 } });
          return nativeSubagentResult({ text: "Synthetic child answer", usage: { input_tokens: 7, output_tokens: 1, cost_usd: 0.25 } });
        } },
      messages: [{ role: "user", content: "Synthetic input" }], compaction: { enabled: false }, piMaxRetries: 0,
      onEvent(event: { type: string }) { events.push(event); },
    } as Parameters<typeof generateEngineTurnResponse>[1]);
    const completed = events.findIndex((event) => event.type === "subagent_activity" && event.phase === "agent_completed");
    expect(completed).toBeGreaterThan(-1);
    const afterChild = events.slice(completed + 1).find((event) => event.type === "cost_accumulated")!;
    const beforeChild = events.slice(0, completed).filter((event) => event.type === "cost_accumulated").at(-1)!;
    expect(afterChild).toMatchObject({ provisional: true });
    expect(afterChild.cumulativeUsd).toBeCloseTo(beforeChild.cumulativeUsd! + 0.25, 10);
    expect(typeof result.usage.cost_usd).toBe("number");
    expect(events.filter((event) => event.type === "cost_accumulated").at(-1)?.cumulativeUsd).toBe(result.usage.cost_usd);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
