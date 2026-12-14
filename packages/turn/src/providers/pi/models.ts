import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { getPiCatalogModel } from "./builtin-models.js";
import { withContext1M } from "./context-1m.js";
import type { RuntimeModelRef } from "../../contracts/model.js";
import { DEFAULT_RUNTIME_BRAND, type RuntimeBrand } from "../../runtime-brand.js";

export const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function rootUrl(baseUrl: any): string {
  return String(baseUrl || "").replace(/\/+$/, "").replace(/\/(api|v1)$/, "");
}

function openAiCompatBaseUrl(provider: any): string {
  const baseUrl = String(provider?.base_url || "").replace(/\/+$/, "");
  if (provider?.provider_type === "ollama") return `${rootUrl(baseUrl)}/v1`;
  return /\/v\d+$/.test(baseUrl) ? baseUrl : `${baseUrl}/v1`;
}

function customPiModelIdentity(provider: string, id: string, brand?: Pick<RuntimeBrand, "providerModelPrefix">) {
  return { provider: `${brand?.providerModelPrefix ?? DEFAULT_RUNTIME_BRAND.providerModelPrefix}-${provider}`, id, api: "openai-completions" };
}

/** Project a public selection into its exact native binding without resolving
 * credentials or consulting the journal. A pinned Pi model bypasses custom
 * model construction and must itself match the selected public identity. */
export function nativePiModelIdentity(
  selected: RuntimeModelRef,
  options: { readonly customProvider?: unknown; readonly piResolvedModel?: unknown },
  brand?: Pick<RuntimeBrand, "providerModelPrefix">,
): { provider: string; id: string; api?: string } {
  const custom = options.customProvider;
  if (!options.piResolvedModel && custom && typeof custom === "object" && "id" in custom && custom.id === selected.provider) {
    return customPiModelIdentity(selected.provider, selected.model, brand);
  }
  return { provider: selected.provider, id: selected.model };
}

function customProviderKey(provider: any, isPrivate: boolean): any {
  if (provider?.api_key) return provider.api_key;
  return isPrivate ? "ollama" : "";
}

function customCompat(capabilities: any, isPrivate: boolean) {
  return {
    supportsStore: false,
    supportsDeveloperRole: !isPrivate,
    supportsReasoningEffort: capabilities?.reasoning_mode === "effort",
    maxTokensField: "max_tokens",
  };
}

/**
 * Translate Pi's model-native thinking levels to mono-agent's public effort
 * spelling. Pi calls the disabled level `off`; mono-agent calls it `none`.
 * Keeping this derived from the model lets new native levels (such as `max`)
 * flow through without maintaining a second hard-coded catalog.
 */
export function reasoningLevelsForPiModel(model: any): string[] {
  return getSupportedThinkingLevels(model).map((level) => level === "off" ? "none" : level);
}

// Build the pi-runtime view of a custom provider/model from
// pre-resolved primitives. The caller (core/ai.js#generateResponse) reads
// the provider/model rows and computes the capabilities + isPrivate flag
// before invoking the provider, so this function never reaches into the
// domain layer.
function resolveCustomPiModel(resolved: any, options: any) {
  const provider = options.customProvider;
  if (!provider) {
    throw new Error(
      `pi custom provider context missing for ${resolved.provider}: caller must pass options.customProvider`,
    );
  }
  if (!provider.enabled) throw new Error(`provider disabled: ${resolved.provider}`);
  const modelRow = options.customModel || null;
  if (modelRow && modelRow.enabled === false) {
    throw new Error(`model disabled: ${resolved.model}`);
  }
  const capabilities = options.modelCapabilities;
  if (!capabilities || typeof capabilities !== "object") {
    throw new Error(
      `pi custom model capabilities missing for ${resolved.model}: caller must pass options.modelCapabilities`,
    );
  }
  const isPrivate = typeof options.isPrivateProvider === "boolean"
    ? options.isPrivateProvider
    : false;
  const identity = customPiModelIdentity(provider.id, resolved.model, options.toolContext?.runtimeBrand);
  const pricing = modelRow?.pricing || {};
  return {
    model: {
      ...identity,
      name: modelRow?.display_name || resolved.model,
      baseUrl: openAiCompatBaseUrl(provider),
      reasoning: !!capabilities.reasoning,
      input: capabilities.vision === false ? ["text"] : ["text", "image"],
      cost: {
        input: Number(pricing.input_per_million) || 0,
        output: Number(pricing.output_per_million) || 0,
        cacheRead: Number(pricing.cached_input_per_million) || 0,
        cacheWrite: Number(pricing.cache_write_per_million) || 0,
      },
      contextWindow: Number(capabilities.context_window || capabilities.num_ctx) || 128000,
      maxTokens: Number(capabilities.max_tokens) || 16384,
      compat: customCompat(capabilities, isPrivate),
    },
    capabilities,
    apiKeys: new Map([[identity.provider, customProviderKey(provider, isPrivate)]]),
  };
}

// `options.customProvider`, when present, takes UNCONDITIONAL precedence for
// ANY pi model ref resolved in this run — it is not scoped to the specific
// model reference passed in. A fallback-router chain that mixes a custom-pi
// entry with a builtin-pi entry therefore routes ALL pi entries in that chain
// through the same custom provider once options.customProvider is set for the
// run (the router does not re-derive customProvider per chain entry).
export function resolvePiRuntimeModel(resolved: any, options: any): {
    model: {
        id: any;
        name: any;
        api: string;
        provider: string;
        baseUrl: string;
        reasoning: boolean;
        input: string[];
        cost: {
            input: number;
            output: number;
            cacheRead: number;
            cacheWrite: number;
        };
        contextWindow: number;
        maxTokens: number;
        compat: {
            supportsStore: boolean;
            supportsDeveloperRole: boolean;
            supportsReasoningEffort: boolean;
            maxTokensField: string;
        };
    };
    capabilities: any;
    apiKeys: Map<string, any>;
} | {
    model: any;
    capabilities: {
        tool_use: boolean;
        reasoning: boolean;
        reasoning_mode: string;
        reasoning_levels: string[];
        reasoning_disable_supported: boolean;
        vision: boolean;
        json_mode: boolean;
    };
    apiKeys: Map<any, any>;
} {
  const provider = resolved.provider;
  const model = resolved.model;
  if (
    typeof provider !== "string"
    || provider.length === 0
    || typeof model !== "string"
    || model.length === 0
  ) {
    throw new Error("invalid pi model reference: provider and model are required");
  }
  if (options.customProvider) return resolveCustomPiModel(resolved, options);
  const builtinModel = getPiCatalogModel(provider, model);
  if (!builtinModel) {
    // Phrasing matters: this must match telemetry/failure.js's NON_RETRYABLE_PROVIDER_RE
    // `model[_ ]not[_ ]found` alternation so the router classifies a catalog miss
    // as non-retryable and bails cleanly instead of retrying/misclassifying it as
    // a transient provider_unavailable failure.
    throw new Error(`pi model not found: ${provider}:${model}`);
  }
  const catalogModel = structuredClone(builtinModel);
  const reasoningLevels = reasoningLevelsForPiModel(catalogModel);
  return {
    model: withContext1M(catalogModel, options.context1MModels),
    capabilities: {
      tool_use: true,
      reasoning: !!catalogModel.reasoning,
      reasoning_mode: catalogModel.reasoning ? "effort" : "none",
      reasoning_levels: catalogModel.reasoning ? reasoningLevels : undefined,
      reasoning_disable_supported: reasoningLevels.includes("none"),
      vision: Array.isArray(catalogModel.input) ? catalogModel.input.includes("image") : false,
      json_mode: true,
    },
    apiKeys: new Map(),
  };
}
