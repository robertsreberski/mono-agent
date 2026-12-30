// resolvePiRuntimeModel's builtin-catalog-miss guard.
//
// getPiModel (Pi's getBuiltinModel) returns `undefined` on an unknown
// provider/model instead of throwing, so a raw `!!model.reasoning` read used
// to throw an unguarded TypeError ("Cannot read properties of undefined") —
// a message that doesn't match any classifyFailure/retryableProviderFailureInfo
// pattern, so it fell through to a misleading provider_unavailable classification
// instead of failing cleanly as a non-retryable, unambiguous "model not found".
import { describe, expect, it } from "vitest";
import { nativePiModelIdentity, reasoningLevelsForPiModel, resolvePiRuntimeModel } from "../../providers/pi/models.js";
import { retryableProviderFailureInfo } from "../../telemetry/failure.js";
import { thinkingLevelForEffort } from "../../execution/pi/turn-runner.js";
import { getBuiltinModel, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { checkPiProviderAuth, describePiProviderAuth, getPiBuiltinModel, listPiBuiltinModels, listPiBuiltinProviders } from "../../providers/pi/catalog.js";
import { estimateCost } from "../../telemetry/cost.js";

// Exercise the real pinned chat catalog, not a mock or a copied row:
// pricing, dispatch, advertised effort and listing must agree.
describe("Pi 1.12.0 native model integration", () => {
  const rows = [
    ["anthropic", "claude-haiku-5-5", 1_000_000, ["none", "low", "medium", "high", "xhigh", "max"], 0.1, 0.5],
    ["anthropic", "claude-opus-5-6", 1_000_000, ["low", "medium", "high", "xhigh", "max"], 4, 20],
    ["anthropic", "claude-sonnet-5-6", 1_000_000, ["low", "medium", "high", "xhigh", "max"], 2, 10],
    ["anthropic", "claude-opus-5-5", 1_000_000, ["low", "medium", "high", "xhigh", "max"], 4, 20],
    ["anthropic", "claude-sonnet-5-5", 1_000_000, ["low", "medium", "high", "xhigh", "max"], 2, 10],
    ["openai-codex", "gpt-6-sol", 272_000, ["none", "minimal", "low", "medium", "high", "xhigh", "max"], 2, 10],
    ["openai-codex", "gpt-6-luna", 272_000, ["none", "minimal", "low", "medium", "high", "xhigh", "max"], 0.1, 0.5],
    ["openai", "gpt-6-sol", 272_000, ["none", "low", "medium", "high", "xhigh", "max"], 2, 10],
    ["openai", "gpt-6-luna", 272_000, ["none", "low", "medium", "high", "xhigh", "max"], 0.1, 0.5],
    // Pi 0.99.2 does not expose disabled effort for GPT-6.1 Sol.
    ["openai", "gpt-6.1-sol", 272_000, ["low", "medium", "high", "xhigh", "max"], 2, 10],
    ["openai-codex", "gpt-6.1-sol", 500_000, ["minimal", "low", "medium", "high", "xhigh", "max"], 2, 10],
    ["anthropic", "claude-fable-5-2", 1_000_000, ["minimal", "low", "medium", "high", "xhigh", "max"], 8, 40],
    ["openai", "gpt-6.1-terra", 272_000, ["none", "low", "medium", "high", "xhigh", "max"], 1, 5],
    ["openai-codex", "gpt-6.1-terra", 500_000, ["none", "minimal", "low", "medium", "high", "xhigh", "max"], 1, 5],
    ["github-copilot", "claude-opus-5.6", 1_000_000, ["minimal", "low", "medium", "high", "xhigh", "max"], 4, 20],
    ["github-copilot", "claude-sonnet-5.6", 1_000_000, ["minimal", "low", "medium", "high", "xhigh", "max"], 2, 10],
    ["opencode", "subq-savant-1.4", 4_194_304, ["low", "high", "max"], 0.1, 0.5],
    ["opencode", "subq-savant-1.5", 4_194_304, ["low", "high", "max"], 0.1, 0.5],
    ["opencode-go", "kimi-k3.2-flash", 1_048_576, ["low", "high", "max"], 0.3, 1.2],
    ["opencode-go", "kimi-k3.1-pro", 1_048_576, ["low", "high", "max"], 2, 10],
    ["opencode-go", "hy4", 1_048_576, ["none", "high"], 0.834, 2.501],
    ["opencode-go", "minimax-m3.1-flash", 1_000_000, ["low", "medium", "high", "xhigh", "max"], 0.15, 0.6],
    ["opencode-go", "gemini-4-argon", 1_048_576, ["low", "medium", "high"], 4, 20],
    ["opencode", "gemini-4-argon", 1_048_576, ["low", "medium", "high"], 4, 20],
    ["opencode", "muse-ember-1.0", 1_048_576, ["minimal", "low", "medium", "high", "xhigh", "max"], 0.1, 0.5],
    ["opencode", "muse-wonder-1.0", 1_048_576, ["minimal", "low", "medium", "high", "xhigh", "max"], 4, 20],
  ] as const;

  for (const [provider, model, contextWindow, levels, input, output] of rows) {
    it(`uses one upstream ${provider}:${model} row for listing, resolution and pricing`, () => {
      const upstream = (getBuiltinModel as (provider: string, model: string) => import("@earendil-works/pi-ai").Model<string>)(provider, model);
      expect(upstream).toBeDefined();
      expect(getBuiltinModels(provider).filter((row) => row.id === model)).toHaveLength(1);
      const listed = listPiBuiltinModels(provider).filter((row) => row.id === model);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toEqual(upstream);
      expect(getPiBuiltinModel(provider, model)).toEqual(upstream);
      const resolved = resolvePiRuntimeModel({ provider, model, reference: `${provider}:${model}` }, {});
      expect(resolved.model).toEqual(upstream);
      expect(resolved.model.contextWindow).toBe(contextWindow);
      expect(resolved.capabilities.reasoning_levels).toEqual(levels);
      expect(thinkingLevelForEffort(levels.at(-1)!, resolved.capabilities)).toBe(levels.at(-1)!);
      expect(estimateCost({ model: `${provider}:${model}`, inputTokens: 1_000, outputTokens: 1_000 }))
        .toBeCloseTo((input + output) / 1_000, 6);
    });
  }

  it("offers ChatGPT OAuth and API-key auth on OpenAI while retaining Codex OAuth", () => {
    expect(describePiProviderAuth("openai")?.methods.map((method) => method.type))
      .toEqual(["oauth", "api_key"]);
    expect(describePiProviderAuth("openai-codex")?.methods.map((method) => method.type))
      .toContain("oauth");
  });

  it("keeps unqualified catalog discovery chat-only after Pi's v6 catalog adds images/classifiers", () => {
    // Pi 0.99 includes non-chat entries under the same provider; the runtime
    // must not advertise these as promptable chat models.
    const listed = listPiBuiltinModels("openrouter");
    expect(listed).toEqual(getBuiltinModels("openrouter"));
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((row) => row.type === "chat")).toBe(true);
    expect(getPiBuiltinModel("typesafe", "system-one")).toBeUndefined();
  });

  it("does not advertise Google AI Ultra without an app-owned client", () => {
    const provider = "google-ai-ultra";
    const model = "gemini-4-neon";
    expect(getBuiltinModel(provider, model)).toBeDefined();
    expect(listPiBuiltinProviders().some(({ id }) => id === provider)).toBe(false);
    expect(listPiBuiltinModels(provider)).toEqual([]);
    expect(getPiBuiltinModel(provider, model)).toBeUndefined();
    expect(describePiProviderAuth(provider)).toBeUndefined();
    expect(() => resolvePiRuntimeModel({ provider, model }, {})).toThrow(`pi model not found: ${provider}:${model}`);
  });

  it("rejects genuinely unknown refs instead of inventing backfill rows", () => {
    for (const [provider, model] of [
      ["openai-codex", "gpt-6-nemesis"],
      ["anthropic", "claude-opus-9"],
      ["opencode-go", "deepseek-v4-flash"],
    ]) {
      expect(() => resolvePiRuntimeModel({ provider, model, reference: `${provider}:${model}` }, {}))
        .toThrow(`pi model not found: ${provider}:${model}`);
    }
  });

  it("honors Pi's >272K request tier for the two Codex models", () => {
    for (const [model, input, output] of [["gpt-6-sol", 4, 15], ["gpt-6-luna", 0.2, 0.75]] as const) {
      const upstream = getBuiltinModel("openai-codex", model);
      expect(upstream.cost.tiers).toMatchObject([{ inputTokensAbove: 272_000, input, output }]);
      expect(estimateCost({ model: `openai-codex:${model}`, inputTokens: 1_000_000, outputTokens: 1_000_000 }))
        .toBeCloseTo(input + output, 6);
    }
  });
});

// Pi 0.99.0 ships the Sonnet row natively; neither static discovery nor the
// harness needs a mono-agent backfill. Disabled effort remains unavailable.
describe("resolvePiRuntimeModel — unknown builtin model guard", () => {
  it("throws a clean 'pi model not found' error instead of a raw TypeError on a catalog miss", () => {
    expect(() => resolvePiRuntimeModel({ provider: "ollama", model: "nope", reference: "ollama:nope" }, {}))
      .toThrow("pi model not found: ollama:nope");
  });

  it("rejects a malformed reference before reaching the catalog lookup", () => {
    expect(() => resolvePiRuntimeModel({ provider: "", model: "claude-sonnet-4-6", reference: ":claude-sonnet-4-6" }, {}))
      .toThrow("invalid pi model reference: provider and model are required");
  });
});

describe("retryableProviderFailureInfo — 'pi model not found' classifies as non-retryable", () => {
  it("matches NON_RETRYABLE_PROVIDER_RE's model[_ ]not[_ ]found alternation", () => {
    expect(retryableProviderFailureInfo({
      errorText: "pi model not found: ollama:nope",
      failureKind: "provider_unavailable",
    })).toMatchObject({ retryable: false, subkind: "non_retryable" });
  });
});

describe("resolvePiRuntimeModel — OpenAI Codex GPT-5.6 metadata", () => {
  const expected = {
    "gpt-5.6-sol": {
      name: "GPT-5.6 Sol",
      cost: {
        input: 4,
        output: 20,
        cacheRead: 0.4,
        cacheWrite: 5,
        tiers: [{
          inputTokensAbove: 272_000,
          input: 8,
          output: 30,
          cacheRead: 0.8,
          cacheWrite: 10,
        }],
      },
    },
    "gpt-5.6-terra": {
      name: "GPT-5.6 Terra",
      cost: {
        input: 2,
        output: 12,
        cacheRead: 0.2,
        cacheWrite: 2.5,
        tiers: [{
          inputTokensAbove: 272_000,
          input: 4,
          output: 18,
          cacheRead: 0.4,
          cacheWrite: 5,
        }],
      },
    },
  };

  for (const [model, metadata] of Object.entries(expected)) {
    it(`resolves ${model} context, pricing tiers, and native max`, () => {
      const resolved = resolvePiRuntimeModel({
        provider: "openai-codex",
        model,
        reference: `openai-codex:${model}`,
      }, {});

      expect(resolved.model).toMatchObject({
        id: model,
        name: metadata.name,
        api: "openai-codex-responses",
        provider: "openai-codex",
        reasoning: true,
        // Mirrors pi's generated catalog, which corrected this from 372_000 to
        // 272_000 in the 0.83.0 upgrade — matching the tier boundary below.
        contextWindow: 272_000,
        maxTokens: 128_000,
        cost: metadata.cost,
      });
      expect(resolved.capabilities).toMatchObject({
        reasoning: true,
        reasoning_mode: "effort",
        reasoning_levels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
        vision: true,
      });
      expect(thinkingLevelForEffort("max", resolved.capabilities)).toBe("max");
    });
  }

  it("retains the xhigh compatibility ceiling when older model metadata omits max", () => {
    expect(thinkingLevelForEffort("max", {
      reasoning: true,
      reasoning_mode: "effort",
      reasoning_levels: ["none", "low", "medium", "high", "xhigh"],
    })).toBe("xhigh");
  });

  it("preserves minimal for sparse upstream maps instead of letting Pi clamp low upward", () => {
    const capabilities = {
      reasoning: true,
      reasoning_mode: "effort",
      reasoning_levels: reasoningLevelsForPiModel({
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: "MINIMAL",
          low: null,
          medium: null,
          high: "HIGH",
        },
      }),
    };

    expect(capabilities.reasoning_levels).toEqual(["minimal", "high"]);
    expect(thinkingLevelForEffort("minimal", capabilities)).toBe("minimal");
  });
});

describe("resolvePiRuntimeModel — OpenCode Go DeepSeek V4.1 Flash upstream builtin", () => {
  // pi-ai 0.87.0 ships this model natively (retiring the mono-agent catalog
  // backfill): the row below is the upstream row, and the resolution pins THAT
  // behavior. Upstream's thinkingLevelMap pins `off`/`minimal`/`medium`/
  // `xhigh` to null, so — unlike the retired backfill, which left `off`
  // unmapped — the derived levels carry no `none` entry.
  it("resolves opencode-go:deepseek-v4.1-flash exactly like a pi builtin", () => {
    const resolved = resolvePiRuntimeModel({
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      reference: "opencode-go:deepseek-v4.1-flash",
    }, {});

    expect(resolved.model).toMatchObject({
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash 1214",
      api: "openai-completions",
      provider: "opencode-go",
      baseUrl: "https://opencode.ai/inference/go/openai/v1",
      reasoning: true,
      input: ["text", "image"],
      compat: {
        supportsStore: false,
        maxTokensField: "max_tokens",
        requiresReasoningContentOnAssistantMessages: true,
        thinkingFormat: "deepseek",
      },
      contextWindow: 1000000,
      maxTokens: 384000,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
    });
    // The levels below are whatever `reasoningLevelsForPiModel` actually
    // derives from the upstream thinkingLevelMap — asserted, not forced.
    expect(resolved.capabilities).toMatchObject({
      tool_use: true,
      reasoning: true,
      reasoning_mode: "effort",
      reasoning_levels: ["low", "high", "max"],
      reasoning_disable_supported: false,
      vision: true,
      json_mode: true,
    });
    expect(thinkingLevelForEffort("max", resolved.capabilities)).toBe("max");
    expect(thinkingLevelForEffort("high", resolved.capabilities)).toBe("high");
  });

  it("still fails cleanly on a genuinely unknown opencode-go model", () => {
    expect(() => resolvePiRuntimeModel({
      provider: "opencode-go",
      model: "deepseek-v9-flash",
      reference: "opencode-go:deepseek-v9-flash",
    }, {})).toThrow("pi model not found: opencode-go:deepseek-v9-flash");
    expect(retryableProviderFailureInfo({
      errorText: "pi model not found: opencode-go:deepseek-v9-flash",
      failureKind: "provider_unavailable",
    })).toMatchObject({ retryable: false, subkind: "non_retryable" });
  });
});

describe("resolvePiRuntimeModel — GPT-6 Astra metadata", () => {
  const expected = {
    openai: {
      api: "openai-responses",
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    "openai-codex": {
      api: "openai-codex-responses",
      reasoningLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    },
  };

  for (const [provider, metadata] of Object.entries(expected)) {
    it(`resolves ${provider}:gpt-6-astra through the real Pi catalog`, () => {
      const resolved = resolvePiRuntimeModel({
        provider,
        model: "gpt-6-astra",
        reference: `${provider}:gpt-6-astra`,
      }, {});

      expect(resolved.model).toMatchObject({
        id: "gpt-6-astra",
        name: "GPT-6 Astra",
        api: metadata.api,
        provider,
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 272_000,
        maxTokens: 128_000,
        cost: {
          input: 10,
          output: 50,
          cacheRead: 1,
          cacheWrite: 12.5,
          tiers: [{
            inputTokensAbove: 272_000,
            input: 20,
            output: 75,
            cacheRead: 2,
            cacheWrite: 25,
          }],
        },
      });
      expect(resolved.capabilities).toMatchObject({
        reasoning: true,
        reasoning_mode: "effort",
        reasoning_levels: metadata.reasoningLevels,
        vision: true,
      });
      expect(thinkingLevelForEffort("max", resolved.capabilities)).toBe("max");
    });
  }
});

// Pi 0.99.2 adds Anthropic workload identity federation from SDK environment
// variables. The ids and token file path are configuration, not a credential,
// so status must keep reporting them as ambient evidence that cannot establish
// a usable credential, while an API key keeps precedence as environment auth.
describe("Pi 0.99.2 Anthropic workload identity federation", () => {
  const federation = {
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_example",
    ANTHROPIC_ORGANIZATION_ID: "org_example",
    ANTHROPIC_IDENTITY_TOKEN_FILE: "/nonexistent/identity-token",
  };

  it("reports complete federation settings as ambient evidence", async () => {
    await expect(checkPiProviderAuth("anthropic", undefined, federation))
      .resolves.toEqual({ source: "ambient", type: "api_key" });
  });

  it("ignores incomplete federation settings", async () => {
    await expect(checkPiProviderAuth("anthropic", undefined, { ANTHROPIC_ORGANIZATION_ID: "org_example" }))
      .resolves.toBeUndefined();
  });

  it("keeps an API key ahead of federation", async () => {
    await expect(checkPiProviderAuth("anthropic", undefined, { ...federation, ANTHROPIC_API_KEY: "example-key" }))
      .resolves.toEqual({ source: "environment", type: "api_key" });
  });
});

describe("nativePiModelIdentity — exact native binding for public selections", () => {
  const harbor = { id: "harbor", provider_type: "openai_compat", base_url: "http://127.0.0.1:2345", enabled: true };
  const selected = { provider: "harbor", model: "fictional:small", reference: "harbor:fictional:small" };
  const caps = { modelCapabilities: { tool_use: true, reasoning: false } };
  const native = (model: { provider: string; id: string; api?: string }) => ({ provider: model.provider, id: model.id, api: model.api });

  it("projects a configured custom provider to the identity its resolver binds", () => {
    const resolved = resolvePiRuntimeModel(selected, { ...caps, customProvider: harbor });
    expect(nativePiModelIdentity(selected, { customProvider: harbor })).toEqual(native(resolved.model));
    expect(nativePiModelIdentity(selected, { customProvider: harbor })).toEqual({ provider: "agent-harbor", id: "fictional:small", api: "openai-completions" });
    const branded = resolvePiRuntimeModel(selected, { ...caps, customProvider: harbor, toolContext: { runtimeBrand: { providerModelPrefix: "fictional" } } });
    expect(nativePiModelIdentity(selected, { customProvider: harbor }, { providerModelPrefix: "fictional" })).toEqual(native(branded.model));
  });

  it("keeps built-in and pinned selections raw and never maps a foreign endpoint", () => {
    const builtin = { provider: "openai", model: "gpt-6-luna", reference: "openai:gpt-6-luna" };
    expect(nativePiModelIdentity(builtin, {})).toEqual({ provider: "openai", id: "gpt-6-luna" });
    expect(native(resolvePiRuntimeModel(builtin, {}).model)).toMatchObject(nativePiModelIdentity(builtin, {}));
    expect(nativePiModelIdentity(selected, { customProvider: harbor, piResolvedModel: { provider: "harbor", id: "fictional:small" } }))
      .toEqual({ provider: "harbor", id: "fictional:small" });
    // A block for another endpoint is a misroute, not the selected identity.
    const foreign = { ...harbor, id: "other" };
    expect(nativePiModelIdentity(selected, { customProvider: foreign })).toEqual({ provider: "harbor", id: "fictional:small" });
    expect(resolvePiRuntimeModel(selected, { ...caps, customProvider: foreign }).model.provider).not.toBe(nativePiModelIdentity(selected, { customProvider: foreign }).provider);
  });
});
