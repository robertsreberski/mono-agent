import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinModels, getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { getPiBuiltinModel, listPiBuiltinModels, reasoningLevelsForPiModel } from "../../providers/pi/catalog.js";
import { effectivePayloadEffort } from "../../providers/pi/effective-effort.js";
import { registerPiSupplementModels } from "../../providers/pi/supplement.js";
import { resolvePiRuntimeModel } from "../../providers/pi/models.js";
import { supportsPiContext1M } from "../../providers/pi/context-1m.js";
import { estimateCost, resolvePricing } from "../../telemetry/cost.js";
import { buildRunModels } from "../../execution/pi/run.js";
import type { PiRuntime } from "../../execution/pi/types.js";

// Temporary GPT-6.3 Astra backfill over the pinned Pi catalog. When a Pi
// upgrade ships the native rows, the gap precondition below fails: delete
// src/providers/pi/supplement.ts, its hooks and these supplement tests.
const providers = ["openai", "openai-codex"] as const;
const id = "gpt-6.3-astra";
const siblingId = "gpt-6.2-astra";
const lookup = getBuiltinModel as (provider: string, id: string) => import("@earendil-works/pi-ai").Model<string> | undefined;
afterEach(() => vi.unstubAllGlobals());

for (const provider of providers) {
  const reference = `${provider}:${id}`;
  const efforts = provider === "openai"
    ? ["low", "medium", "high", "xhigh", "max"]
    : ["minimal", "low", "medium", "high", "xhigh", "max"];

  describe(reference, () => {
    it("backfills only the pinned upstream gap from the GPT-6.2 Astra row", () => {
      expect(lookup(provider, id)).toBeUndefined();
      const sibling = lookup(provider, siblingId)!;
      expect(sibling).toBeDefined();
      const model = getPiBuiltinModel(provider, id)!;
      expect(model).toEqual({ ...sibling, id, name: "GPT-6.3 Astra" });
      expect(model).toMatchObject({
        provider, type: "chat", contextWindow: 272_000, maxTokens: 128_000,
        api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
        compat: { supportsToolSearch: true, supportsAdditionalTools: true, supportsMidConvoEffort: true },
      });
      expect(listPiBuiltinModels(provider).filter((row) => row.id === id)).toEqual([model]);
      expect(listPiBuiltinModels(provider).filter((row) => row.id === siblingId)).toEqual([sibling]);
      expect(reasoningLevelsForPiModel(model)).toEqual(efforts);
      expect(supportsPiContext1M(reference)).toBe(true);
      const runtime = resolvePiRuntimeModel({ provider, model: id, reference }, {});
      expect(runtime.model).toEqual(model);
      expect(runtime.capabilities).toMatchObject({ reasoning_levels: efforts, reasoning_disable_supported: false });
      expect(resolvePiRuntimeModel({ provider, model: id }, { context1MModels: { [reference]: true } }).model.contextWindow).toBe(1_000_000);
      model.cost.input = -1;
      expect(getPiBuiltinModel(provider, id)!.cost.input).toBe(8);
      expect(lookup(provider, siblingId)!.cost.input).toBe(8);
    });

    it("prices base, boundary and whole-request long-input tiers including caches", () => {
      expect(resolvePricing({ model: reference })).toMatchObject({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, priced: true });
      for (const tokens of [271_999, 272_000, 272_001]) {
        const long = tokens > 272_000;
        // Pi counts cached tokens toward the prompt threshold.
        const cost = estimateCost({ model: reference, inputTokens: tokens - 2000, cachedTokens: 1000, cacheWriteTokens: 1000, outputTokens: 100 });
        const expected = ((tokens - 2000) * (long ? 16 : 8)
          + 1000 * (long ? 0.8 : 0.4)
          + 1000 * (long ? 20 : 10)
          + 100 * (long ? 60 : 40)) / 1_000_000;
        expect(cost).toBeCloseTo(expected, 10);
        expect(cost).toBe(estimateCost({ model: `${provider}:${siblingId}`, inputTokens: tokens - 2000, cachedTokens: 1000, cacheWriteTokens: 1000, outputTokens: 100 }));
      }
    });

    it("dispatches through the real built-in provider implementation with isolated transport", async () => {
      const access = ["fictional", Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fictional-account" } })).toString("base64"), "fictional"].join(".");
      const credential = provider === "openai-codex"
        ? { type: "oauth" as const, access, refresh: "fictional", expires: Date.now() + 3_600_000 }
        : { type: "api_key" as const, key: "sk-fictional-test-only" };
      const resolver = Object.assign(async () => "sk-fictional-test-only", { readCredential: async () => credential });
      const models = buildRunModels({ apiKeys: new Map() } as PiRuntime, { resolvePiApiKey: resolver }, []);
      const model = models.getModel(provider, id)!;
      expect(model).toEqual(getPiBuiltinModel(provider, id));
      expect(models.getModelOfType("chat", provider, id)).toEqual(model);
      const transport = vi.fn(async () => new Response([
        { type: "response.created", response: { id: "fictional", status: "in_progress", output: [] } },
        { type: "response.completed", response: { id: "fictional", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }));
      vi.stubGlobal("fetch", transport);
      const result = await models.completeSimple(model, { messages: [{ role: "user", content: "Fictional request", timestamp: 0 }] }, { reasoning: "max", transport: "sse", maxRetries: 0 });
      expect(result.stopReason, result.errorMessage).not.toBe("error");
      expect(transport).toHaveBeenCalledOnce();
      const [url, init] = transport.mock.calls[0] as unknown as [string, RequestInit];
      expect(String(url)).toContain(provider === "openai" ? "api.openai.com/v1/responses" : "chatgpt.com/backend-api/codex/responses");
      const body = new Headers(init.headers).get("content-encoding") === "zstd"
        ? zstdDecompressSync(Buffer.from(init.body as Uint8Array)).toString()
        : init.body as string;
      const payload = JSON.parse(body);
      expect(payload.model).toBe(id);
      expect(effectivePayloadEffort(payload, model)).toBe("max");
    });
  });
}

it("registers the missing row once per provider, keeping siblings and classifiers", () => {
  const models = builtinModels();
  const classifiers = models.getModelsOfType("classifier", "openai");
  expect(classifiers.length).toBeGreaterThan(0);
  const setProvider = vi.spyOn(models, "setProvider");
  registerPiSupplementModels(models);
  registerPiSupplementModels(models);
  expect(setProvider).toHaveBeenCalledTimes(2);
  for (const provider of providers) {
    expect(models.getModels(provider).filter((row) => row.id === id)).toHaveLength(1);
    expect(models.getModel(provider, id)).toBe(models.getModel(provider, id));
    expect(models.getModel(provider, siblingId)).toEqual(lookup(provider, siblingId));
  }
  expect(models.getModelsOfType("classifier", "openai")).toEqual(classifiers);
  expect(models.getModel("github-copilot", id)).toBeUndefined();
});

it("does not populate absent providers or alter the verbatim Models seam", () => {
  const models = { getProvider: () => undefined, setProvider: vi.fn() };
  registerPiSupplementModels(models as never);
  expect(models.setProvider).not.toHaveBeenCalled();
  expect(buildRunModels({} as PiRuntime, { piResolvedModels: models as never }, [])).toBe(models);
});

it("keeps unknown refs and other providers out of the supplement", () => {
  expect(() => resolvePiRuntimeModel({ provider: "openai-codex", model: "gpt-6.3-sol" }, {})).toThrow("pi model not found");
  for (const provider of ["github-copilot", "azure"]) {
    expect(getPiBuiltinModel(provider, id)).toBeUndefined();
    expect(listPiBuiltinModels(provider).some((row) => row.id === id)).toBe(false);
  }
});
