import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getBuiltinModel, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { getPiBuiltinModel, listPiBuiltinModels, reasoningLevelsForPiModel } from "../../providers/pi/catalog.js";
import { effectivePayloadEffort } from "../../providers/pi/effective-effort.js";
import { resolvePiRuntimeModel } from "../../providers/pi/models.js";
import { supportsPiContext1M } from "../../providers/pi/context-1m.js";
import { estimateCost, resolvePricing } from "../../telemetry/cost.js";
import { buildRunModels } from "../../execution/pi/run.js";
import type { PiRuntime } from "../../execution/pi/types.js";

// Pi 1.10.0 ships GPT-6.3 Astra natively on `openai` and `openai-codex`.
// Exercise the real pinned catalog and the real run collection: no mono-agent
// row may be added, copied or overridden for these routes.
const providers = ["openai", "openai-codex"] as const;
const id = "gpt-6.3-astra";
const lookup = getBuiltinModel as (provider: string, id: string) => import("@earendil-works/pi-ai").Model<string> | undefined;
afterEach(() => vi.unstubAllGlobals());

for (const provider of providers) {
  const reference = `${provider}:${id}`;
  const efforts = provider === "openai"
    ? ["low", "medium", "high", "xhigh", "max"]
    : ["minimal", "low", "medium", "high", "xhigh", "max"];

  describe(reference, () => {
    it("uses Pi's single native row for lookup, listing and runtime resolution", () => {
      const native = lookup(provider, id)!;
      expect(native).toBeDefined();
      expect(getBuiltinModels(provider).filter((row) => row.id === id)).toHaveLength(1);
      const model = getPiBuiltinModel(provider, id)!;
      expect(model).toEqual(native);
      expect(model).toMatchObject({
        id, name: "GPT-6.3 Astra", provider, type: "chat", reasoning: true, input: ["text", "image"],
        contextWindow: 272_000, maxTokens: 128_000,
        api: provider === "openai" ? "openai-responses" : "openai-codex-responses",
        compat: { supportsToolSearch: true, supportsAdditionalTools: true, supportsMidConvoEffort: true },
      });
      expect(listPiBuiltinModels(provider).filter((row) => row.id === id)).toEqual([model]);
      expect(reasoningLevelsForPiModel(model)).toEqual(efforts);
      expect(supportsPiContext1M(reference)).toBe(true);
      const runtime = resolvePiRuntimeModel({ provider, model: id, reference }, {});
      expect(runtime.model).toEqual(native);
      expect(runtime.capabilities).toMatchObject({ reasoning_levels: efforts, reasoning_disable_supported: false });
      expect(resolvePiRuntimeModel({ provider, model: id }, { context1MModels: { [reference]: true } }).model.contextWindow).toBe(1_000_000);
      model.cost.input = -1;
      expect(getPiBuiltinModel(provider, id)!.cost.input).toBe(8);
      expect(lookup(provider, id)!.cost.input).toBe(8);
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
      }
    });

    it("dispatches the native row through the real run collection with isolated transport", async () => {
      const access = ["fictional", Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fictional-account" } })).toString("base64"), "fictional"].join(".");
      const credential = provider === "openai-codex"
        ? { type: "oauth" as const, access, refresh: "fictional", expires: Date.now() + 3_600_000 }
        : { type: "api_key" as const, key: "sk-fictional-test-only" };
      const resolver = Object.assign(async () => "sk-fictional-test-only", { readCredential: async () => credential });
      const models = buildRunModels({ apiKeys: new Map() } as PiRuntime, { resolvePiApiKey: resolver }, []);
      const model = models.getModel(provider, id)!;
      expect(model).toEqual(getPiBuiltinModel(provider, id));
      expect(models.getModelOfType("chat", provider, id)).toEqual(model);
      expect(models.getModels(provider).filter((row) => row.id === id)).toHaveLength(1);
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

it("uses Copilot's own native Astra route and window, not the OpenAI opt-in policy", () => {
  const provider = "github-copilot";
  const native = getBuiltinModel(provider, id);
  expect(native).toMatchObject({ provider, id, api: "openai-responses", contextWindow: 1_050_000, maxTokens: 128_000 });
  expect(getPiBuiltinModel(provider, id)).toEqual(native);
  expect(listPiBuiltinModels(provider).filter((row) => row.id === id)).toEqual([native]);
  const reference = `${provider}:${id}`;
  expect(supportsPiContext1M(reference)).toBe(false);
  const resolved = resolvePiRuntimeModel({ provider, model: id }, { context1MModels: { [reference]: true } });
  expect(resolved.model).toEqual(native);
  expect(resolved.capabilities.reasoning_levels).toEqual(["low", "medium", "high", "xhigh", "max"]);
});

it.each(["openai-codex", "github-copilot"])("keeps unknown %s refs out of the catalog", (provider) => {
  const model = "gpt-6.3-sol";
  expect(() => resolvePiRuntimeModel({ provider, model }, {})).toThrow("pi model not found");
  expect(getPiBuiltinModel(provider, model)).toBeUndefined();
  expect(listPiBuiltinModels(provider).some((row) => row.id === model)).toBe(false);
});
