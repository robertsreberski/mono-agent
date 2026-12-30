import { zstdDecompressSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { getBuiltinModel, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { buildRunModels } from "../../execution/pi/run.js";
import type { PiRuntime } from "../../execution/pi/types.js";
import { getPiBuiltinModel, listPiBuiltinModels, reasoningLevelsForPiModel } from "../../providers/pi/catalog.js";
import { resolvePiRuntimeModel } from "../../providers/pi/models.js";
import { estimateCost, resolvePricing } from "../../telemetry/cost.js";

const provider = "opencode-go";
const cases = [
  {
    id: "minimax-m4", api: "anthropic-messages", path: "anthropic/v1/messages",
    efforts: ["none", "minimal", "low", "medium", "high"], effort: "high",
    contextWindow: 1_000_000, maxTokens: 262_144,
    cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
    estimated: 0.00395,
  },
  ...(["subq-savant-1.4", "subq-savant-1.5"] as const).map((id) => ({
    id, api: "openai-responses", path: "openai/v1/responses",
    efforts: ["low", "high", "max"], effort: "max",
    contextWindow: 4_194_304, maxTokens: 4_194_304,
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
    estimated: 0.00061,
  } as const)),
] as const;
afterEach(() => vi.unstubAllGlobals());

it.each(cases)("resolves and prices $id like a native Pi chat row", ({ id, api, efforts, contextWindow, maxTokens, cost, estimated }) => {
  const reference = `${provider}:${id}`;
  const snapshot = getPiBuiltinModel(provider, id)!;
  expect(getBuiltinModel(provider, id)).toMatchObject({ provider, id, api, input: ["text", "image"], contextWindow, maxTokens, cost });
  expect(snapshot).toMatchObject({ provider, id, api, input: ["text", "image"], contextWindow, maxTokens, cost });
  expect(listPiBuiltinModels(provider).filter((row) => row.id === id)).toEqual([snapshot]);
  expect(reasoningLevelsForPiModel(snapshot)).toEqual(efforts);
  expect(resolvePiRuntimeModel({ provider, model: id }, {})).toMatchObject({
    model: snapshot,
    capabilities: { vision: true, reasoning_levels: efforts, reasoning_disable_supported: efforts.some((level) => level === "none") },
  });
  snapshot.cost.input = -1;
  expect(resolvePricing({ model: reference })).toEqual({ ...cost, source: "pi-catalog", priced: true });
  expect(estimateCost({ model: reference, inputTokens: 1000, outputTokens: 1000, cachedTokens: 1000 })).toBeCloseTo(estimated, 10);
});

it("retains Pi's native GLM-5.4 model and all other native chat rows", () => {
  const id = "glm-5.4";
  const native = getBuiltinModel(provider, id);
  expect(native).toMatchObject({ api: "openai-completions", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 131_072 });
  expect(resolvePiRuntimeModel({ provider, model: id }, {})).toMatchObject({
    model: native,
    capabilities: { vision: true, reasoning_levels: ["low", "high", "max"] },
  });
  const listed = listPiBuiltinModels(provider);
  expect(listed.filter((row) => row.id === id)).toEqual([native]);
  expect(listed.map((model) => model.id)).toEqual(getBuiltinModels(provider).map((model) => model.id));
});

it.each(["opencode-go", "opencode"] as const)("does not redirect the retired free %s route to a paid model", (route) => {
  const id = "subq-savant-1.4-free";
  expect(getBuiltinModels(route).some((row) => row.id === id)).toBe(false);
  expect(getPiBuiltinModel(route, id)).toBeUndefined();
  expect(() => resolvePiRuntimeModel({ provider: route, model: id }, {})).toThrow(`pi model not found: ${route}:${id}`);
  expect(resolvePricing({ model: `${route}:${id}` })).toMatchObject({ priced: false, source: "unknown" });
});

it("does not invent unknown ids or other providers", () => {
  expect(getPiBuiltinModel("opencode", "minimax-m4")).toBeUndefined();
  expect(getPiBuiltinModel(provider, "fictional-missing-model")).toBeUndefined();
  expect(() => resolvePiRuntimeModel({ provider, model: "fictional-missing-model" }, {}))
    .toThrow("pi model not found: opencode-go:fictional-missing-model");
});

it.each(cases)("dispatches $id through Pi's native OpenCode Go adapter", async ({ id, api, path, effort, maxTokens }) => {
  const events = api === "openai-responses" ? [
    { type: "response.created", response: { id: "fictional", status: "in_progress", output: [] } },
    { type: "response.completed", response: { id: "fictional", status: "completed", output: [] } },
  ] : [
    { type: "message_start", message: { id: "fictional", type: "message", role: "assistant", model: id, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "ready" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const transport = vi.fn(async (_url: string | URL, _request: RequestInit) => new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  ));
  vi.stubGlobal("fetch", transport);
  const models = buildRunModels({ apiKeys: new Map([[provider, "fictional-opencode-key"]]) } as PiRuntime, {}, []);
  const model = models.getModel(provider, id)!;
  expect(model).toEqual(getPiBuiltinModel(provider, id));
  expect(models.getModelOfType("chat", provider, id)).toEqual(model);
  expect(models.getModelsOfType("classifier", provider).length).toBeGreaterThan(0);
  const reply = await models.completeSimple(model, { messages: [{ role: "user", content: "Fictional request", timestamp: 0 }] }, {
    reasoning: effort, sessionId: "fictional-session", maxRetries: 0, transport: "sse", cacheRetention: "long",
  });
  expect(reply.stopReason, reply.errorMessage).toBe("stop");
  expect(transport).toHaveBeenCalledOnce();
  const [url, init] = transport.mock.calls[0]!;
  const target = new URL(url);
  expect(`${target.origin}${target.pathname}`).toBe(`https://opencode.ai/inference/go/${path}`);
  const headers = new Headers(init.headers);
  expect(headers.get("x-opencode-session")).toBe("fictional-session");
  const body = headers.get("content-encoding") === "zstd"
    ? zstdDecompressSync(Buffer.from(init.body as Uint8Array)).toString()
    : init.body as string;
  const payload = JSON.parse(body);
  expect(payload).toMatchObject({ model: id });
  expect(payload.temperature).toBeUndefined();
  if (api === "openai-responses") {
    expect(headers.get("authorization")).toBe("Bearer fictional-opencode-key");
    expect(payload.reasoning.effort).toBe(effort);
    expect(payload.max_output_tokens).toBeGreaterThan(0);
    expect(payload.max_output_tokens).toBeLessThan(maxTokens);
    expect(payload.prompt_cache_key).toBeUndefined();
    expect(payload.prompt_cache_retention).toBeUndefined();
    expect(headers.get("session-id")).toBeNull();
  } else {
    expect(headers.get("x-api-key")).toBe("fictional-opencode-key");
    expect(payload.thinking).toMatchObject({ type: "enabled" });
    expect(payload.max_tokens).toBeGreaterThan(0);
    expect(payload.max_tokens).toBeLessThanOrEqual(maxTokens);
    expect(reply.content).toContainEqual(expect.objectContaining({ type: "text", text: "ready" }));
  }
});
