import { isDeepStrictEqual as equal } from "node:util";
import { resolveConfiguredProviders, subagentProviderRoutes, type MonoAgentConfig } from "@mono-agent/config";
import type { SettingsJson } from "@mono-agent/contracts";
import { getPiBuiltinModel } from "@mono-agent/turn/ai";
import { DEFAULT_PI_MAX_RETRIES, DEFAULT_PI_MAX_RETRY_DELAY_MS, isAutodiscoverableProviderId, isPiBuiltinProvider, parseMonoRuntimeModelReference, validateAuthoredProviderEndpoint } from "@mono-agent/turn/host/config";
import type { LocalProviderModelDefinition, ProviderDefinition, RuntimeModelReference } from "@mono-agent/turn/host/types";
import type { SettingsV2Effect, SettingsV2Issue } from "@mono-agent/channel-operator";
import { DEFAULT_PI_REQUEST_RETRY_BUDGET_MS } from "../composition/configured-runtime-options.js";
import { selectProviderAuthCheckModel } from "../providers/provider-model-catalog.js";
import { lookup, record } from "./agent-settings-registry.js";
import { canonicalProviderRows } from "./settings-provider-rows.js";

const list = <T>(value: T | readonly T[] | undefined, defaultValue: readonly T[]): readonly T[] =>
  value === undefined ? defaultValue : Array.isArray(value) ? value : [value as T];
const modelFor = (provider: ProviderDefinition | undefined, model: string) => provider?.models?.find((row) => row.name === model || row.alias === model);
const embeddingOnly = (model: LocalProviderModelDefinition | undefined) => {
  const caps = model?.capabilities?.advertised_capabilities;
  return Array.isArray(caps) && caps.includes("embedding") && !caps.includes("completion");
};
const destination = (provider: ProviderDefinition | undefined) => provider && [provider.type, provider.baseUrl, provider.apiKey, provider.apiKeyEnv];
const bound = (provider: ProviderDefinition | undefined) => provider?.apiKey !== undefined || provider?.apiKeyEnv !== undefined;
const routes = (config: MonoAgentConfig) => [config.runtime.model, ...(config.runtime.fallbacks ?? []).map(({ model }) => model)];
const parseModel = (raw: unknown) => {
  try { return typeof raw === "string" ? [parseMonoRuntimeModelReference(raw)] : []; } catch { return []; }
};
const allRoutes = (config: MonoAgentConfig, json: SettingsJson) => {
  const upkeep = config.runtime.session.continuity?.upkeep?.extractionModel;
  const configured = [...routes(config), ...(upkeep ? [upkeep] : []),
    ...(config.memory?.llm?.provider === "agent-host" ? parseModel(config.memory.llm.model) : []), ...parseModel(config.memory?.capture?.reconcileModel)];
  for (const [section, key] of [["cron", "jobs"], ["webhook", "endpoints"]] as const) {
    const parent = record(json[section]);
    const rows = parent?.[key];
    if (Array.isArray(rows) && parent?.enabled !== false) for (const raw of rows) {
      const row = record(raw);
      if (row?.enabled !== false) configured.push(...parseModel(row?.model));
    }
  }
  return [...configured, ...subagentProviderRoutes(config.subagents).map(({ model }) => model)];
};
function isTextRoute(ref: RuntimeModelReference, prior: ProviderDefinition | undefined, next: ProviderDefinition | undefined) {
  if (next?.enabled === false) return false;
  const model = modelFor(next, ref.model);
  if (model?.enabled === false || embeddingOnly(model)) return false;
  if (!model && (modelFor(prior, ref.model) || next?.models?.length)) return false;
  if (next?.type !== undefined || next?.baseUrl !== undefined && isAutodiscoverableProviderId(ref.provider)) return true;
  if (isPiBuiltinProvider(ref.provider)) return getPiBuiltinModel(ref.provider, model?.name ?? ref.model) !== undefined;
  return isAutodiscoverableProviderId(ref.provider) && prior?.baseUrl === next?.baseUrl;
}
const webCredentialPaths = ["tools.web.search.parallel.apiKeyEnv", "tools.web.fetch.parallel.apiKeyEnv", "tools.web.search.ollama.apiKeyEnv",
  "tools.web.search.parallel.apiKey", "tools.web.fetch.parallel.apiKey", "tools.web.search.ollama.apiKey"] as const;

/** No I/O. Used in both directions, including down-worker recovery and the owner CLI. */
export function webProviderPolicy(before: MonoAgentConfig, after: MonoAgentConfig, old: SettingsJson, next: SettingsJson, loaded?: MonoAgentConfig) {
  const issues: SettingsV2Issue[] = [];
  const effects: SettingsV2Effect[] = [];
  const a = before.tools.web, b = after.tools.web;
  const oldSearch = list(a?.search.backend, ["parallel", "ollama"] as const);
  const search = list(b?.search.backend, ["parallel", "ollama"] as const);
  const oldFetch = list(a?.fetch.provider, ["local"] as const);
  const fetch = list(b?.fetch.provider, ["local"] as const);
  const searchDestination = (web: typeof a, order: typeof search) => [order,
    order.includes("searxng") ? web?.search.searxng?.endpoint : undefined,
    order.includes("ollama") ? [web?.search.ollama?.baseUrl, web?.search.ollama?.apiKeyEnv] : undefined,
    order.includes("parallel") ? web?.search.parallel?.apiKeyEnv : undefined];
  const fetchDestination = (web: typeof a, order: typeof fetch) => [order, order.includes("parallel") ? web?.fetch.parallel?.apiKeyEnv : undefined];
  if (!equal(searchDestination(a, oldSearch), searchDestination(b, search))) effects.push({ code: "search-audience", order: search });
  const hostedUnbound = (web: typeof a) => web?.search.ollama?.baseUrl === "https://ollama.com"
    && web.search.ollama.apiKeyEnv === undefined && !web.search.ollama.apiKey;
  const onlyOllama = (order: typeof search) => order.length === 1 && order[0] === "ollama";
  const strict = onlyOllama(search);
  if (hostedUnbound(b) && (!hostedUnbound(a) || (!oldSearch.includes("ollama") && search.includes("ollama"))
      || (strict && !onlyOllama(oldSearch)))) {
    effects.push({ code: "ollama-credential-required", strict });
  }
  if (!equal(fetchDestination(a, oldFetch), fetchDestination(b, fetch))) effects.push({ code: "fetch-audience", order: fetch });
  // Removing the credential reference belongs to its owner too; no config Undo
  // may add/remove/replace one, or move an endpoint while a key remains bound.
  for (const path of webCredentialPaths) {
    if (!equal(lookup(old, path), lookup(next, path))) issues.push({ code: "credential-bound", field: path.startsWith("tools.web.fetch") ? "tools.web.fetch.provider" : "tools.web.search.backend" });
  }
  if (lookup(old, "tools.web.search.ollama.baseUrl") !== lookup(next, "tools.web.search.ollama.baseUrl")
    && (a?.search.ollama?.baseUrl !== b?.search.ollama?.baseUrl || loaded?.tools.web?.search.ollama?.baseUrl !== b?.search.ollama?.baseUrl)
    && (lookup(old, "tools.web.search.ollama.apiKeyEnv") !== undefined || loaded?.tools.web?.search.ollama?.apiKeyEnv !== undefined)) {
    issues.push({ code: "credential-bound", field: "tools.web.search.ollama.baseUrl" });
  }
  const renders = b?.fetch.render === "auto";
  if (a?.fetch.render === "auto" && !renders) effects.push({ code: "browser-rendering-disabled" });
  if (renders && (!equal(a?.fetch.render, b.fetch.render) || a?.fetch.browserCommand !== b.fetch.browserCommand)) effects.push({ code: "browser-rendering" });
  if ((a?.coordination ?? "process") !== (b?.coordination ?? "process")) effects.push({ code: "host-web-coordination" });
  if (a?.search.maxRequestsPerRun !== b?.search.maxRequestsPerRun || (oldSearch.includes("codex") || search.includes("codex")) && a?.search.codex?.model !== b?.search.codex?.model) effects.push({ code: "search-budget-model" });
  const pa = before.providers?.piNative, pb = after.providers?.piNative;
  // The config parser normalizes legacy numeric strings to numbers. Compare
  // the effective policy, including the absence of retries when disabled.
  const piRequest = (p: typeof pa) => {
    const retries = p?.piMaxRetries ?? DEFAULT_PI_MAX_RETRIES;
    return [p?.cacheRetention ?? "long", retries, ...(retries === 0 ? []
      : [p?.maxRetryDelayMs ?? DEFAULT_PI_MAX_RETRY_DELAY_MS, p?.requestRetryBudgetMs ?? DEFAULT_PI_REQUEST_RETRY_BUDGET_MS])];
  };
  if (!equal(piRequest(pa), piRequest(pb))) effects.push({ code: "pi-retry-cache" });
  if ((pa?.promptCacheDiagnostics ?? false) !== (pb?.promptCacheDiagnostics ?? false)) effects.push({ code: "pi-diagnostics" });

  for (const [path, field] of [["tools.web.search.endpoint", "tools.web.search.searxng.endpoint"], ["tools.web.search.searxng.endpoint", "tools.web.search.searxng.endpoint"], ["tools.web.search.ollama.baseUrl", "tools.web.search.ollama.baseUrl"]] as const) {
    const target = lookup(next, path);
    if (typeof target === "string" && target !== lookup(old, path)) {
      try { validateAuthoredProviderEndpoint(target, { trustPublicUrl: field === "tools.web.search.ollama.baseUrl" && (b?.search.ollama?.baseUrl === "https://ollama.com" || b?.search.ollama?.trustPublicUrl === true) }); }
      catch { issues.push({ code: "invalid-value", field }); }
    }
  }
  const from = resolveConfiguredProviders(before), to = resolveConfiguredProviders(after);
  const rawBefore = new Map(canonicalProviderRows(old.providers)), rawAfter = new Map(canonicalProviderRows(next.providers));
  const alreadyLoaded = loaded === undefined ? undefined : resolveConfiguredProviders(loaded).byId;
  const targetRoutes = allRoutes(after, next);
  const providerIds = new Set([...from.byId.keys(), ...to.byId.keys()]);
  const changed = new Set<SettingsV2Effect["code"]>();
  for (const id of providerIds) {
    const prior = from.byId.get(id), candidate = to.byId.get(id);
    const raw = record(rawBefore.get(id)), proposed = record(rawAfter.get(id));
    const keyChanged = prior?.apiKey !== candidate?.apiKey || prior?.apiKeyEnv !== candidate?.apiKeyEnv;
    const retargeted = raw?.type !== proposed?.type || raw?.baseUrl !== proposed?.baseUrl || prior?.baseUrl !== candidate?.baseUrl || prior?.type !== candidate?.type;
    if (keyChanged || (retargeted || !prior || !candidate) && (bound(prior) || bound(candidate) || bound(alreadyLoaded?.get(id)))) {
      issues.push({ code: "credential-bound", field: "providers" });
    }
    if (equal(prior, candidate) && !retargeted) continue;
    if (retargeted && candidate?.baseUrl !== undefined) {
      try { validateAuthoredProviderEndpoint(String(proposed?.baseUrl ?? candidate.baseUrl), { trustPublicUrl: candidate.trustPublicUrl === true }); }
      catch { issues.push({ code: "invalid-value", field: "providers" }); }
    }
    if (!equal(destination(prior), destination(candidate)) && (prior?.baseUrl !== undefined || candidate?.baseUrl !== undefined)) changed.add("provider-destination");
    const affectedRoutes = targetRoutes.filter((ref) => ref.provider === id);
    if (affectedRoutes.some((ref) => !isTextRoute(ref, prior, candidate))) issues.push({ code: "route-stranded", field: "providers" });
    if (candidate?.models?.some((model) => embeddingOnly(model) && !embeddingOnly(modelFor(prior, model.name)))) changed.add("embedding-only-route");
    if (candidate?.models?.some((model) => !embeddingOnly(model) && embeddingOnly(modelFor(prior, model.name)))) changed.add("text-route-restored");
    const prices = (entry: ProviderDefinition | undefined) => entry?.models?.flatMap(({ name, pricing }) => pricing === undefined ? [] : [[name, pricing.input_per_million, pricing.output_per_million]]);
    if (prior && candidate && !equal(prices(prior), prices(candidate))) {
      const modelInput = { providers: [candidate], configuredRoutes: targetRoutes };
      const baseline = { ...candidate, ...(candidate.models === undefined ? {} : { models: candidate.models.map((row) => {
        const pricing = prior.models?.find(({ name }) => name === row.name)?.pricing;
        const { pricing: _removed, ...rest } = row;
        return pricing === undefined ? rest : { ...rest, pricing };
      }) }) };
      const fromPrice = selectProviderAuthCheckModel(id, { ...modelInput, providers: [baseline] });
      const toPrice = selectProviderAuthCheckModel(id, modelInput);
      if (toPrice.kind === "selected") {
        if (fromPrice.kind !== "selected" || fromPrice.model.reference !== toPrice.model.reference) changed.add("pricing-probe-changed");
      } else if (fromPrice.kind === "selected") changed.add("pricing-probe-unavailable");
    }
  }
  for (const code of changed) effects.push({ code });
  return { issues: issues.filter((item, index) => issues.findIndex((other) => equal(item, other)) === index), effects };
}
