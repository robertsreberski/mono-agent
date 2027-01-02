// @ts-check

import { localEndpointError } from "./local/config.js";
import { parallelCacheIdentity, parallelSessionId } from "./parallel-mcp.js";
import { createHash, randomUUID } from "node:crypto";
import { passthroughSandbox } from "../../agent/sandbox-seam.js";
import { requireToolContext, resolveSandboxPolicy } from "../shared/tool-context.js";
import { performWebFetch, formatWebFetchDocument } from "./web-fetch.js";
import { performWebSearch } from "./web-search.js";
import { filterEnvelopeNextActions, normalizeWebResearchOptions, refreshCachedSearchEnvelope, webFailureEnvelope } from "./web-actionable.js";
import { createWebSearchRunState, webSearchBudgetSnapshot } from "./web-search-state.js";
import { INVALID_SEARCH_OBJECTIVE, normalizeSearchObjective } from "./web-search-query.js";
import { normalizeSearchCountry } from "./web-search-country.js";

const MAX_CACHE_ENTRIES = 64;
const MAX_SHARED_SEARCH_ENTRIES = 256;
const SHARED_SEARCH_TTL_MS = 15 * 60_000;

// Search results are shared process-wide rather than per model run. A run-scoped
// cache dies at the end of every turn and is invisible to sibling subagents, so
// an agent that keeps circling the same topic re-hits the network every time —
// which is exactly the request volume that gets keyless engines to rate-limit.
// One process is one agent instance, so the sharing stays inside one tenant.
//
// Only completed results are shared. In-flight promises stay per-controller on
// purpose: they carry the originating run's AbortSignal, and handing that to a
// sibling would let one turn's cancellation fail another turn's search.
const sharedSearchCache: Map<string, {value: any, expiresAt: number}> = new Map();

/**
 * One ephemeral web-tool controller for one model run. It owns in-memory
 * deduplication, the fetch result cache, anonymous browser namespaces, and
 * cleanup. Search results are the exception: they live in the process-wide
 * cache above so sibling subagents and later turns can reuse them.
 */
export function createWebToolController({
  coordinator,
  searchConfig,
  searchState: suppliedSearchState,
  fetchConfig,
  browserCommandResolver,
  sandboxPolicy,
  sandboxEngine,
  ctx,
  fetchImpl,
  browserRenderer,
  codexSearch,
}: { coordinator?: any; searchConfig?: any; searchState?: any; fetchConfig?: any; browserCommandResolver?: any; sandboxPolicy?: any; sandboxEngine?: any; ctx?: any; fetchImpl?: typeof fetch; browserRenderer?: any; codexSearch?: any } = {}): { namespace: string; search(params: any, execution?: {}): Promise<any>; fetch(params: any, execution?: {}): Promise<any>; close(): Promise<void> } {
  const namespace = `mono-agent-web-${randomUUID()}`;
  const fetchCache = new Map();
  const searchInFlight = new Map();
  const fetchInFlight = new Map();
  const cleanups = new Set();
  let closed = false;
  const searchState = createWebSearchRunState(searchConfig, suppliedSearchState);

  function registerCleanup(cleanup: any) {
    if (closed) {
      void Promise.resolve().then(cleanup);
      return () => {};
    }
    cleanups.add(cleanup);
    return () => cleanups.delete(cleanup);
  }

  async function cachedRun(cache: Map<string, any>, inFlight: Map<string, Promise<any>>, key: string, execute: () => Promise<any>) {
    if (closed) return closedResult("WebFetch");
    const cached = cache.get(key);
    if (cached) return withCacheHit(cached);
    const active = inFlight.get(key);
    if (active) return withCacheHit(await active);
    const task = Promise.resolve().then(execute);
    inFlight.set(key, task);
    try {
      const result = await task;
      if (!result.error) {
        cache.set(key, cloneResult(result));
        while (cache.size > MAX_CACHE_ENTRIES || [...cache.values()].reduce((n: any, r: any) => n + Buffer.byteLength(r.document?.body || "", "utf8"), 0) > 32 * 1024 * 1024) {
          cache.delete(cache.keys().next().value!);
        }
      }
      return result;
    } finally {
      inFlight.delete(key);
    }
  }

  async function cachedSearch(key: string, execute: () => Promise<any>) {
    if (closed) return closedResult("WebSearch");
    const cached = readSharedSearch(key);
    if (cached) return withSearchCacheHit(cached, searchState);
    const active = searchInFlight.get(key);
    if (active) {
      const result = await active;
      return result.error ? withCacheHit(result) : withSearchCacheHit(result, searchState);
    }
    const task = Promise.resolve().then(execute);
    searchInFlight.set(key, task);
    try {
      const result = await task;
      // A transiently unavailable fallback may have evidence on the next
      // call. Don't freeze a degraded empty result for the full cache TTL.
      if (!result.error && (result.outcome.code !== "no_results" || result.outcome.providerFailureCount === 0)) {
        writeSharedSearch(key, cloneResult(result));
      }
      return result;
    } finally {
      searchInFlight.delete(key);
    }
  }

  return {
    namespace,

    async search(params: any, execution: any = {}) {
      const migration = localEndpointError(searchConfig?.hound);
      if (migration) return webFailureEnvelope("WebSearch", "invalid_local_config", migration);
      if (execution.signal?.aborted) return webFailureEnvelope("WebSearch", "aborted", "Error: WebSearch was aborted.");
      const normalizedCountry = normalizeSearchCountry(params.country);
      if (normalizedCountry.error) return webFailureEnvelope("WebSearch", "invalid_country", `Error: ${normalizedCountry.error}`);
      const objective = normalizeSearchObjective(params.objective);
      if (objective === null) return webFailureEnvelope("WebSearch", "invalid_objective", `Error: ${INVALID_SEARCH_OBJECTIVE}`);
      // All normalized tool inputs, including the optional goal, identify the
      // result: identical keywords can seek different evidence.
      const normalizedParams = { ...params, objective };
      if (normalizedCountry.value) normalizedParams.country = normalizedCountry.value;
      else delete normalizedParams.country;
      // The key must pin the backend, the endpoint AND the network policy the
      // search actually ran under. A params-only key was safe while the cache
      // lived and died with one run; process-wide it would let controllers with
      // different backends read each other's results.
      //
      // The policy has to be the RESOLVED one, computed exactly as
      // performWebSearch computes it: the effective policy is the context
      // policy merged with the request policy, so keying on the request half
      // alone would let a run whose context denies network read entries a
      // network-allowed run had populated. Resolved per call because
      // the owning runtime may update its explicit tool context.
      //
      // The snapshot is then handed to performWebSearch as the request policy
      // rather than letting it re-resolve. Execution is deferred by a microtask
      // and updateToolContext mutates the context in place by design, so a
      // re-resolve could enforce a policy the key never described — caching a
      // network-allowed result under a denied key. Merging is monotonic, so
      // passing the snapshot back in means enforcement can only be at least as
      // strict as the key claims.
      const resolvedCtx = requireToolContext(ctx);
      const policy = resolveSandboxPolicy(resolvedCtx, sandboxPolicy);
      const key = stableKey({ params: normalizedParams, searchConfig: safeSearchCacheIdentity(searchConfig), policy, coordination: coordinator?.scope });
      const result = await cachedSearch(key, async () => performWebSearch(normalizedParams, {
        coordinator,
        searchConfig,
        sandboxPolicy: policy,
        ctx: resolvedCtx,
        fetchImpl,
        codexSearch,
        searchState,
        signal: execution.signal,
      } as Parameters<typeof performWebSearch>[1]));
      // Cached envelopes carry the producing call's next actions. Re-filter
      // for the consuming call's resolved policy so a shared-cache hit can
      // never deliver a stale permission-sensitive suggestion. Fresh results
      // were already filtered at creation, so this is a no-op for them.
      return filterResultActionsForPolicy(result, resolvedCtx, policy);
    },

    async fetch(params: any, execution: any = {}) {
      const migration = localEndpointError(fetchConfig?.hound);
      if (migration) return webFailureEnvelope("WebFetch", "invalid_fetch_config", migration);
      if (execution.signal?.aborted) return webFailureEnvelope("WebFetch", "aborted", "Error: WebFetch was aborted.");
      const resolvedCtx = requireToolContext(ctx);
      const policy = resolveSandboxPolicy(resolvedCtx, sandboxPolicy);
      // Focus and link selection are deterministic post-extraction views over
      // the cached document: validated up front, excluded from the transport
      // cache key, and applied per call during formatting. Slicing stays
      // outside the key for the same reason.
      const { start_line, max_lines, max_output_chars, focus, include_links, ...request } = params;
      if ((start_line !== undefined && (!Number.isSafeInteger(start_line) || start_line < 1))
        || (max_lines !== undefined && (!Number.isSafeInteger(max_lines) || max_lines < 1 || max_lines > 10000))) {
        return webFailureEnvelope("WebFetch", "invalid_range", "Error: Invalid WebFetch line range.");
      }
      const researchOptions = normalizeWebResearchOptions({ focus, include_links });
      if (researchOptions.error) {
        return webFailureEnvelope("WebFetch", researchOptions.error.code, researchOptions.error.message);
      }
      const key = stableKey({ request, fetchConfig: { ...fetchConfig, parallel: parallelCacheIdentity(fetchConfig?.parallel) }, policy, coordination: coordinator?.scope });
      const result = await cachedRun(fetchCache, fetchInFlight, key, async () => performWebFetch(request, {
        documentOnly: true, coordinator, fetchConfig, browserCommandResolver, sandboxPolicy: policy, sandboxEngine,
        ctx: resolvedCtx, fetchImpl, browserRenderer, signal: execution.signal,
        namespace, registerCleanup, sessionId: parallelSessionId(resolvedCtx, searchState),
      } as Parameters<typeof performWebFetch>[1]));
      if (result.error || !result.document) return result;
      const sliced = formatWebFetchDocument({ ...result.document, outcome: result.outcome }, params, resolvedCtx);
      const merged = { ...sliced, document: undefined, outcome: { ...sliced.outcome, cacheHit: result.outcome.cacheHit } };
      return filterResultActionsForPolicy(merged, resolvedCtx, policy) ?? merged;
    },

    async close() {
      if (closed) return;
      closed = true;
      const pending = [...cleanups];
      cleanups.clear();
      await Promise.allSettled(pending.map((cleanup: any) => Promise.resolve().then(cleanup)));
      // The shared search cache deliberately outlives the controller; only
      // run-owned state (browser namespaces, fetch results, in-flight work) is
      // dropped here.
      fetchCache.clear();
      searchInFlight.clear();
      fetchInFlight.clear();
    },
  };
}

function safeSearchCacheIdentity(searchConfig: any) {
  if (!searchConfig || typeof searchConfig !== "object") return searchConfig;
  const { maxRequestsPerRun: _budget, ...identity } = searchConfig;
  if (searchConfig.parallel) identity.parallel = parallelCacheIdentity(searchConfig.parallel);
  if (searchConfig.ollama) identity.ollama = ollamaCacheIdentity(searchConfig.ollama);
  if (typeof searchConfig?.ollama?.apiKey !== "string") return identity;
  return {
    ...identity,
    ollama: {
      ...identity.ollama,
      apiKey: `sha256:${createHash("sha256").update(searchConfig.ollama.apiKey).digest("hex")}`,
    },
  };
}

/** Only a digest of the current credential may influence a shared cache key. */
export function ollamaCacheIdentity(config: any): any {
  if (config?.apiKeyEnv === undefined) return config;
  const value = process.env[config.apiKeyEnv];
  return {
    ...config,
    apiKeyEnv: config.apiKeyEnv,
    credentialDigest: value ? createHash("sha256").update(value.trim()).digest("hex") : "missing",
  };
}

function readSharedSearch(key: any) {
  const entry = sharedSearchCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    sharedSearchCache.delete(key);
    return null;
  }
  return entry.value;
}

function writeSharedSearch(key: any, value: any) {
  sharedSearchCache.set(key, { value, expiresAt: Date.now() + SHARED_SEARCH_TTL_MS });
  // Drop expired entries before falling back to insertion-order eviction, so a
  // burst of stale keys cannot push a live one out.
  for (const [entryKey, entry] of sharedSearchCache) {
    if (Date.now() >= entry.expiresAt) sharedSearchCache.delete(entryKey);
  }
  while (sharedSearchCache.size > MAX_SHARED_SEARCH_ENTRIES) {
    sharedSearchCache.delete(sharedSearchCache.keys().next().value!);
  }
}

/** Test hook: the shared cache is module state and would leak between cases.
 * @coreScanRetained
 */
export function __resetSharedSearchCacheForTests(): void {
  sharedSearchCache.clear();
}

function stableKey(value: any) {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: any): any {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left]: [string, any], [right]: [string, any]) => left.localeCompare(right))
      .map(([key, entry]: [string, any]) => [key, sortValue(entry)]),
  );
}

function cloneResult(result: any) {
  return {
    ...result,
    outcome: result.outcome ? {
      ...result.outcome,
      ...(Array.isArray(result.outcome.providerAttempts)
        ? { providerAttempts: result.outcome.providerAttempts.map((entry: any) => ({ ...entry })) }
        : {}),
      ...(Array.isArray(result.outcome.failureMetadata)
        ? { failureMetadata: result.outcome.failureMetadata.map((entry: any) => ({ ...entry })) }
        : {}),
    } : result.outcome,
  };
}

function withCacheHit(result: any) {
  return {
    ...cloneResult(result),
    outcome: {
      ...(result.outcome || {}),
      cacheHit: true,
      attempts: 0, durationMs: 0, queueWaitMs: 0, backendDurationMs: 0,
      cooldownSkipCount: 0, quotaSkipCount: 0,
      ...(Number.isSafeInteger(result.outcome?.requestsThisCall) ? { requestsThisCall: 0 } : {}),
    },
  };
}

function withSearchCacheHit(result: any, searchState: any) {
  const cloned = withCacheHit(result);
  const budget = webSearchBudgetSnapshot(searchState, 0);
  const refreshed = refreshCachedSearchEnvelope(cloned.text, budget);
  const text = refreshed ?? cloned.text;
  const resultCount = Number.isSafeInteger(cloned.outcome?.resultCount) ? cloned.outcome.resultCount : 0;
  const retryInRun = budget.requestsRemaining > 0 && budget.dispatchesRemaining > 0
    && !(cloned.outcome?.backend === "local" && cloned.outcome?.searchStopped === true);
  const nextAction = resultCount > 0
    ? "fetch_existing_sources"
    : retryInRun ? "refine_query" : "use_available_evidence";
  const {
    retryAfterMs: _retryAfterMs,
    retryAt: _retryAt,
    retryAtMs: _retryAtMs,
    actualQueriesTruncated: _actualQueriesTruncated,
    queryRewritten: _queryRewritten,
    ...cachedOutcome
  } = cloned.outcome || {};
  return {
    ...cloned,
    text,
    outcome: {
      ...cachedOutcome,
      ...budget,
      bytes: Buffer.byteLength(text, "utf8"),
      attemptedBackends: [],
      actualQueries: [],
      providerAttempts: [],
      failureMetadata: [],
      providerFailureCount: 0,
      rateLimited: false,
      cooldownBackends: [],
      fallbackUsed: false,
      retryInRun,
      nextAction,
    },
  };
}

function closedResult(tool: any) {
  return webFailureEnvelope(tool === "WebFetch" ? "WebFetch" : "WebSearch", "controller_closed", "Error: Web tool controller has already closed.");
}

/**
 * Re-filter a delivery-time result's next actions against the consuming
 * call's resolved network policy. Fresh results were filtered at creation;
 * shared-cache hits reuse the producer's envelope, so this strips any
 * suggestion the current policy denies. Returns the original result when
 * nothing was removed (filterEnvelopeNextActions returns null then).
 */
function filterResultActionsForPolicy(result: any, resolvedCtx: any, policy: any) {
  if (!result || result.error || typeof result.text !== "string" || !result.outcome) return result;
  const sandbox = resolvedCtx?.sandbox ?? passthroughSandbox;
  const filtered = filterEnvelopeNextActions(result.text, result.outcome, (action: any) => {
    if (action?.tool === "WebFetch") {
      const url = action?.args?.url;
      if (typeof url !== "string") return false;
      try {
        return sandbox.networkAllowsUrl(policy, url);
      } catch {
        return false;
      }
    }
    return true;
  });
  if (!filtered) return result;
  return { ...result, text: filtered.text, outcome: filtered.outcome };
}
