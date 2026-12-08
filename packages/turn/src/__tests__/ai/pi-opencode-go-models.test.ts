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
    id: "minimax-m4", api: "openai-completions", path: "chat/completions",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    contextWindow: 1_000_000, maxTokens: 262_144,
    cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
    estimated: 0.00395,
  },
  {
    id: "subq-savant-1.4-free", api: "openai-responses", path: "responses",
    efforts: ["low", "high", "max"],
    contextWindow: 4_194_304, maxTokens: 4_194_304,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    estimated: 0,
  },
];
afterEach(() => vi.unstubAllGlobals());

it.each(cases)("resolves and prices $id like a native Pi chat row", ({ id, api, efforts, contextWindow, maxTokens, cost, estimated }) => {
  const reference = `${provider}:${id}`;
  const snapshot = getPiBuiltinModel(provider, id)!;
  expect(snapshot).toMatchObject({ provider, id, api, input: ["text", "image"], contextWindow, maxTokens, cost });
  expect(listPiBuiltinModels(provider).filter((row) => row.id === id)).toEqual([snapshot]);
  expect(reasoningLevelsForPiModel(snapshot)).toEqual(efforts);
  expect(resolvePiRuntimeModel({ provider, model: id }, {})).toMatchObject({
    model: snapshot,
    capabilities: { vision: true, reasoning_levels: efforts, reasoning_disable_supported: false },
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
  expect(listed.slice(0, getBuiltinModels(provider).length)).toEqual(getBuiltinModels(provider));
});

it("does not backfill unknown ids or other providers", () => {
  expect(getPiBuiltinModel("opencode", "minimax-m4")).toBeUndefined();
  expect(getPiBuiltinModel(provider, "fictional-missing-model")).toBeUndefined();
  expect(() => resolvePiRuntimeModel({ provider, model: "fictional-missing-model" }, {}))
    .toThrow("pi model not found: opencode-go:fictional-missing-model");
});

it.each(cases)("dispatches $id through Pi's OpenCode Go adapter with isolated transport", async ({ id, path, maxTokens }) => {
  const transport = vi.fn(async (_url: string | URL, _request: RequestInit) => {
    const sse = path === "responses"
      ? ["response.created", "response.completed"].map((type, i) => {
        const response = { id: "fictional", status: i ? "completed" : "in_progress", output: [] };
        return `event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`;
      }).join("")
      : 'data: {"id":"fictional","choices":[{"index":0,"delta":{"reasoning_content":"thinking","content":"ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", transport);
  const models = buildRunModels({ apiKeys: new Map([[provider, "fictional-opencode-key"]]) } as PiRuntime, {}, []);
  const model = models.getModel(provider, id)!;
  expect(model).toEqual(getPiBuiltinModel(provider, id));
  expect(models.getModelOfType("chat", provider, id)).toEqual(model);
  const reply = await models.completeSimple(model, { messages: [{ role: "user", content: "Fictional request", timestamp: 0 }] }, {
    reasoning: "max", sessionId: "fictional-session", maxRetries: 0, transport: "sse", cacheRetention: "long",
  });
  expect(reply.stopReason, reply.errorMessage).toBe("stop");
  expect(transport).toHaveBeenCalledOnce();
  const [url, init] = transport.mock.calls[0]!;
  expect(String(url)).toBe(`https://opencode.ai/inference/go/openai/v1/${path}`);
  const headers = new Headers(init.headers);
  expect(headers.get("authorization")).toBe("Bearer fictional-opencode-key");
  expect(headers.get("x-opencode-session")).toBe("fictional-session");
  const body = headers.get("content-encoding") === "zstd"
    ? zstdDecompressSync(Buffer.from(init.body as Uint8Array)).toString()
    : init.body as string;
  const payload = JSON.parse(body);
  expect(payload).toMatchObject({ model: id });
  expect(payload.temperature).toBeUndefined();
  if (path === "responses") {
    expect(payload.reasoning.effort).toBe("max");
    expect(payload.max_output_tokens).toBeGreaterThan(0);
    expect(payload.max_output_tokens).toBeLessThan(maxTokens);
    expect(payload.prompt_cache_key).toBeUndefined();
    expect(payload.prompt_cache_retention).toBeUndefined();
    expect(headers.get("session-id")).toBeNull();
  } else {
    expect(payload).toMatchObject({ reasoning_effort: "max", max_tokens: maxTokens });
    expect(reply.content).toContainEqual(expect.objectContaining({ type: "thinking", thinking: "thinking" }));
  }
});
