// @ts-check

import { parallelSessionId } from "./parallel-mcp.js";
import { withWebDeadline } from "./web-request.js";
import { passthroughSandbox } from "../../agent/sandbox-seam.js";
import { searchCodexSubscription } from "./codex-subscription-search.js";
import { requireToolContext, resolveSandboxPolicy } from "../shared/tool-context.js";
import { webSearchProviders, expandSearchProvider } from "./search-providers/registry.js";
import { guardedSearch, canonicalizeSearchUrl, collapseWhitespace, cooldownBackendNames } from "./search-providers/shared.js";
export { canonicalizeSearchUrl, __resetWebSearchThrottleForTests } from "./search-providers/shared.js";

export { parseStartpageResults } from "./search-providers/startpage.js";
import { acceptSearchResults, INVALID_SEARCH_DOMAINS, INVALID_SEARCH_OBJECTIVE, normalizeSearchDomains, normalizeSearchObjective, planSearchQueries, type SearchQueryPlan } from "./web-search-query.js";
import { boundWebSearchEntries, sliceWellFormedCodePoints } from "./web-search-output.js";
import { buildWebNextAction, formatActionableEnvelope, webStatusForCode } from "./web-actionable.js";
import { normalizeSearchCountry, unsupportedCountryFilter } from "./web-search-country.js";
import {
  refundWebSearchRequests,
  createWebSearchRunState,
  deferWebSearchProvider,
  deferredWebSearchProvider,
  MAX_WEB_SEARCH_REQUESTS_PER_RUN,
  webSearchBudgetSnapshot,
} from "./web-search-state.js";

type WebSearchParameters = {
  query: string; objective?: string; limit?: number; alternate_queries?: string[];
  domains?: string[]; exclude_domains?: string[]; language?: string; country?: string; time_range?: string;
};

const RRF_K = 60;

// Only bounded, sanitized attempt metadata survives between calls in a run.
// Weak ownership avoids retaining finished run states or their query text.
const runProviderFailures = new WeakMap();

/**
 * Compatibility wrapper for direct callers.
 */
export async function webSearchToolImpl(params: WebSearchParameters, options: { ctx: import("../shared/tool-context.js").ToolContext; sandboxPolicy?: any; signal?: AbortSignal; coordinator?: any; searchConfig?: any; fetchImpl?: typeof fetch }): Promise<any> {
  return (await performWebSearch(params, options)).text;
}

/**
 * Search through an explicitly selected Ollama endpoint, an operator-owned
 * SearXNG endpoint, ChatGPT-subscription Codex search, and/or the keyless HTML fallback chain. Returns a structured
 * internal outcome for the Pi bridge.
 */
export async function performWebSearch(params: WebSearchParameters, options: { ctx: import("../shared/tool-context.js").ToolContext; sandboxPolicy?: any; signal?: AbortSignal; coordinator?: any; searchConfig?: any; searchState?: any; fetchImpl?: typeof fetch; codexSearch?: typeof searchCodexSubscription }): Promise<any> {
  const resolvedCtx = requireToolContext(options?.ctx);
  const resolvedOptions = { ...(options ?? {}), ctx: resolvedCtx };
  return await withWebDeadline(resolvedOptions.signal, 60_000, (signal: any) => performSearch(params, { ...resolvedOptions, signal }));
}

/**
 * Search through an operator-owned SearXNG endpoint, ChatGPT-subscription
 * Codex search, and/or the keyless HTML fallback chain. Returns a structured
 * internal outcome for the Pi bridge.
 */
async function performSearch(
  {
    query,
    objective: requestedObjective,
    limit = 5,
    alternate_queries = [],
    domains = [],
    exclude_domains = [],
    language,
    country: requestedCountry,
    time_range,
  }: WebSearchParameters,
  {
    sandboxPolicy,
    ctx,
    signal,
    searchConfig,
    searchState: suppliedSearchState,
    coordinator,
    fetchImpl = globalThis.fetch,
    codexSearch = searchCodexSubscription,
  }: { sandboxPolicy?: any; ctx?: any; signal?: AbortSignal; coordinator?: any; searchConfig?: any; searchState?: any; fetchImpl?: typeof fetch; codexSearch?: typeof searchCodexSubscription; } = {},
) {
  const startedAt = Date.now();
  const searchState = createWebSearchRunState(searchConfig, suppliedSearchState);
  const callClaims = { requests: 0 };
  const normalizedQuery = typeof query === "string" ? query.trim() : "";
  if (!normalizedQuery) {
    return searchFailure("Error: WebSearch query must not be empty.", "invalid_query", startedAt, searchState, callClaims.requests);
  }
  const objective = normalizeSearchObjective(requestedObjective);
  if (objective === null) {
    return searchFailure(`Error: ${INVALID_SEARCH_OBJECTIVE}`, "invalid_objective", startedAt, searchState, callClaims.requests);
  }
  const normalizedCountry = normalizeSearchCountry(requestedCountry);
  if (normalizedCountry.error) {
    return searchFailure(`Error: ${normalizedCountry.error}`, "invalid_country", startedAt, searchState, callClaims.requests);
  }
  const country = normalizedCountry.value;
  const max = clampInteger(limit, 1, 10, 5);
  const explicitDomains = normalizeSearchDomains(domains);
  const excludedDomains = normalizeSearchDomains(exclude_domains);
  const initialQueries = uniqueStrings([normalizedQuery, ...alternate_queries], 4);
  const queryPlan = explicitDomains && excludedDomains && planSearchQueries(initialQueries, explicitDomains, excludedDomains);
  if (!queryPlan) {
    return searchFailure(`Error: ${INVALID_SEARCH_DOMAINS}`, "invalid_domains", startedAt, searchState, callClaims.requests);
  }
  const { plans, excludeDomains, requestedDomains: includeDomains } = queryPlan;
  if (!plans.some(({ domains, branches }) => domains?.length !== 0 && (domains?.length || branches.length))) {
    const contradictory = plans.some(({ domains }) => domains?.length === 0);
    return searchFailure(contradictory
      ? "Error: The WebSearch domain restrictions exclude every host. Remove the conflicting site:, domains or exclude_domains entry."
      : "Error: WebSearch requires a positive search term or a usable site restriction.", "invalid_query", startedAt, searchState, callClaims.requests);
  }
  const domainsRequested = includeDomains.length > 0 || excludeDomains.length > 0;
  const config = normalizeSearchConfig(searchConfig);
  if ("error" in config) return searchFailure(
    `Error: ${config.error}`,
    config.code ?? "invalid_search_config",
    startedAt,
    searchState,
    callClaims.requests,
  );

  const resolvedCtx = requireToolContext(ctx);
  const sandbox = resolvedCtx.sandbox ?? passthroughSandbox;
  const policy = resolveSandboxPolicy(resolvedCtx, sandboxPolicy);
  const rankedLists: Array<Array<{title: string, url: string, snippet: string, backend: string}>> = [];
  const providerNotes: any[] = [];
  const answeredBackends = new Set<string>();
  const engineOutcomes: any[] = [];
  let partialEngines = false;
  let localStopped = false;
  const providersUsed = new Set<string>();
  const attemptedBackends = new Set<string>();
  const actualQueries = new Set<string>();
  let actualQueriesTruncated = false;
  let queryRewritten = false;
  const queryCoverage = () => ({ actualQueries: [...actualQueries],
    ...(actualQueriesTruncated ? { actualQueriesTruncated } : {}), ...(queryRewritten ? { queryRewritten } : {}) });
  const recordQueries = (queries: string[]) => {
    for (const query of queries) {
      const bounded = sliceWellFormedCodePoints(query, 1_000);
      if (bounded !== query || (!actualQueries.has(bounded) && actualQueries.size >= 12)) actualQueriesTruncated = true;
      if (actualQueries.size < 12) actualQueries.add(bounded);
    }
  };
  let attempts = 0;
  let queueWaitMs = 0;
  let backendDurationMs = 0;

  const runQuery = async (candidate: SearchQueryPlan, backend: string, stageSignal: AbortSignal | undefined = signal) => {
    attempts += 1;
    attemptedBackends.add(backend);
    return await searchOneQuery(
      // An alternate inherits the primary query's inline scope; send it, so the
      // engine does not spend the request on hosts the client then rejects.
      queryWithDomains(candidate.raw, candidate.sites.some((site) => !site.excluded) ? explicitDomains : candidate.domains ?? []),
      {
        config: { ...config, backend },
        coordinator,
        queryPlans: webSearchProviders.get(backend)?.batchesQueries ? plans : [candidate],
        objective, includeDomains, excludeDomains, recordQueries,
        chained: Array.isArray(config.backend) && config.backend.length > 1,
        language,
        country,
        timeRange: time_range,
        sandbox,
        policy,
        signal: stageSignal,
        fetchImpl,
        codexSearch,
        searchState,
        callClaims,
        maxResults: max,
        sessionId: parallelSessionId(resolvedCtx, searchState),
      },
    );
  };
  const recordResult = (result: any) => {
    queueWaitMs += result.coordinationWaitMs || 0;
    backendDurationMs += result.backendDurationMs || 0;
    // Chain failures are reported even when a later backend rescued the query,
    // so a silent degradation to the fallback is still visible in the outcome.
    providerNotes.push(...result.notes);
    for (const note of result.notes) if (note.answered) answeredBackends.add(note.backend);
    queryRewritten ||= result.queryRewritten === true || result.notes.some((note: any) => note.queryRewritten === true);
    if (result.backend === "local" && Array.isArray(result.engineOutcomes)) {
      engineOutcomes.push(...result.engineOutcomes.slice(0, 3));
      partialEngines ||= result.partial === true;
      // Only a terminal local-provider failure (no answer possible now) marks
      // the provider stopped. A per-engine denial on a search that still
      // answered must never gate the chain or the remaining query variants.
      localStopped ||= result.ok === false && result.engineOutcomes.some((entry: any) => ["robots_denied", "robots_unavailable", "robots_crawl_delay", "access_challenge", "authentication_required", "rate_limited", "search_budget_exhausted", "network_denied"].includes(entry.code));
    }
    if (result.ok && result.results.length) {
      answeredBackends.add(result.backend);
      providersUsed.add(result.backend);
      rankedLists.push(result.results);
      return true;
    }
    return false;
  };

  // A primary query walks the explicit ordered chain before alternate wording.
  // A single provider name remains strict; keyless is a virtual group.
  const eligibleBackends = Array.isArray(config.backend) ? config.backend : [config.backend];
  const disabledForCall = new Set();
  let merged = [];
  let winningQuery = normalizedQuery;
  for (let queryIndex = 0; queryIndex < plans.length && merged.length === 0; queryIndex += 1) {
    const candidate = plans[queryIndex]!;
    if (candidate.domains?.length === 0) continue; // no host can satisfy this variant
    for (const backend of eligibleBackends) {
      if (signal?.aborted || disabledForCall.has(backend)) continue;
      // Subscription search remains exactly one turn per WebSearch call.
      if ((webSearchProviders.get(backend)?.primaryOnly || webSearchProviders.get(backend)?.batchesQueries) && queryIndex > 0) continue;
      const run = (stageSignal: any) => runQuery(candidate, backend, stageSignal);
      const result = webSearchProviders.get(backend)?.chainDeadlineMs && eligibleBackends.length > 1
        ? await withWebDeadline(signal, webSearchProviders.get(backend)!.chainDeadlineMs, run)
        : await run(signal);
      const usable = recordResult(result);
      if (usable) {
        merged = mergeRankedResults(rankedLists, max);
        winningQuery = candidate.raw;
        break;
      }
      if (!result.ok && !result.notes.some((note: any) => note.answered)) disabledForCall.add(backend);
      // A stopped local provider only stops further local attempts (via
      // disabledForCall above); the chain still advances to the next
      // configured backend, and alternate queries still run against it. Only
      // run-wide terminal conditions stop the whole call.
      if (isTerminalSearchFailure(result)) break;
    }
    if (providerNotes.some(isTerminalSearchFailure)) break;
  }
  const providerFailures = providerNotes.filter((entry) => !entry.answered);
  const rateLimited = providerFailures.some((entry) => entry.rateLimited || entry.cooldown
    || entry.code === "rate_limited" || entry.code === "cooldown");
  rememberRunProviderFailures(searchState, providerFailures);
  if (signal?.aborted) {
    return searchFailure("Error: WebSearch was aborted or exceeded its deadline.", signal.reason?.code === "deadline_exceeded" ? "deadline_exceeded" : "aborted", startedAt, searchState, callClaims.requests, {
      attempts,
      ...queryCoverage(),
      retryable: false,
    });
  }

  if (providerFailures.some((r: any) => r.code === "coordination_unavailable")) {
    return searchFailure("Error: Web request coordination is unavailable; no uncoordinated fallback was attempted.", "coordination_unavailable", startedAt, searchState, callClaims.requests, {
      attempts, ...queryCoverage(), attemptedBackends: [...attemptedBackends], providerAttempts: providerAttemptMetadata(providerNotes), rateLimited,
    });
  }
  if (providerFailures.some((entry: any) => entry.code === "search_budget_exhausted")) {
    return searchFailure(searchBudgetExhaustionMessage(searchState, providerFailures), "search_budget_exhausted", startedAt, searchState, callClaims.requests, {
      attempts, ...queryCoverage(),
      ...(engineOutcomes.length ? { engineOutcomes: engineOutcomes.slice(0, 12) } : {}),
      backend: config.backend,
      attemptedBackends: [...attemptedBackends],
      providerAttempts: providerAttemptMetadata(providerNotes),
      retryInRun: false,
      nextAction: "use_available_evidence",
    });
  }
  if (answeredBackends.size === 0) {
    // Only a unanimous provider refusal should headline an entire chain.
    // Otherwise keep the per-provider cause and avoid a universal cooldown.
    const failures = sanitizeFailureMetadata(providerFailures);
    const headlineCode = (code: string | undefined) => code === "cooldown" ? "rate_limited" : code;
    const first = headlineCode(failures[0]?.code);
    const unanimous = failures.every((entry) => headlineCode(entry.code) === first);
    const code = !Array.isArray(config.backend) && config.backend !== "keyless"
      ? headlineCode(providerFailures[0]?.code) ?? (first === "unavailable" ? "backend_unavailable" : first)
      : unanimous && first !== "unavailable" ? first : "backend_unavailable";
    const reason = [...new Set(providerFailures.map((entry) => entry.message || `${entry.backend}: ${sanitizeFailureMetadata([entry])[0]?.code}`))].join("; ")
      || "No search backend was available.";
    const retryAfterMs = code === "rate_limited" ? shortestRetry(providerFailures) : undefined;
    const retryAt = code === "rate_limited" ? earliestRetryAt(providerFailures) : undefined;
    return searchFailure(code === "network_denied"
      ? "Error: Network access denied by sandbox policy."
      : `Error: WebSearch failed: ${reason}`,
    code ?? "backend_unavailable", startedAt, searchState, callClaims.requests, {
      attempts, ...queryCoverage(),
      ...(engineOutcomes.length ? { engineOutcomes: engineOutcomes.slice(0, 12) } : {}),
      backend: config.backend,
      retryable: providerFailures.some((entry) => entry.retryable),
      rateLimited,
      cooldownBackends: cooldownBackendNames(searchState),
      attemptedBackends: [...attemptedBackends],
      failureMetadata: failures,
      queueWaitMs, backendDurationMs,
      cooldownSkipCount: providerFailures.filter((r) => r.cooldown).length,
      quotaSkipCount: providerFailures.filter((r) => r.quotaSkipped).length,
      retryAfterMs,
      ...(retryAt === undefined ? {} : { retryAt: new Date(retryAt).toISOString() }),
      retryInRun: false,
      nextAction: "use_available_evidence",
      providerAttempts: providerAttemptMetadata(providerNotes),
      ...(country || domainsRequested ? {
        filterSupport: {
          ...(country ? { country: failures.length > 0 && failures.every((entry) => entry.code === "unsupported_country_filter") ? "unsupported" : "not_applied" } : {}),
          ...(domainsRequested ? { domains: domainFilterMechanism(config.backend) } : {}),
        },
        requestedFilters: {
          ...(country ? { country } : {}),
          ...(domainsRequested ? { domains: includeDomains } : {}),
          note: [
            country ? "Country is a provider-dependent localization preference, not a guarantee that results are located there; IP-based ranking may still apply." : null,
            domainsRequested ? domainFilterNote(config.backend, domainFilterMechanism(config.backend)) : null,
          ].filter(Boolean).join(" "),
        },
      } : {}),
    });
  }

  const answerBackends = providersUsed.size ? providersUsed : answeredBackends;
  const answerNames = [...answerBackends];
  const backend = answerNames.length === 1 ? answerNames[0]! : "mixed";
  const reportedSupport = (filter: "language" | "country" | "timeRange", fallback: string) => {
    const support = new Set(answerNames.map((name) => webSearchProviders.get(name)?.filterSupport[filter]));
    return support.size === 1 ? [...support][0] ?? fallback : "provider_dependent";
  };
  const domainSupport = domainsRequested ? domainFilterMechanism(answerNames) : "not_requested";
  const bounded = boundWebSearchEntries(merged);
  const budget = webSearchBudgetSnapshot(searchState, callClaims.requests);
  const retryInRun = budget.requestsRemaining > 0 && budget.dispatchesRemaining > 0
    && [...answeredBackends].some((name) => !(name === "local" && localStopped) && !deferredWebSearchProvider(searchState, name));
  const nextAction = bounded.resultCount > 0
    ? "fetch_existing_sources"
    : retryInRun ? "refine_query" : "use_available_evidence";
  const code = bounded.resultCount === 0 ? "no_results" : "ok";
  // Lossy output truncation is honest incompleteness; a rescued chain whose
  // results are whole stays ok with its degradation disclosed in coverage.
  // Result entries double as the source citations (title/url/published), so no
  // separate sources array duplicates them. The entries JSON is already bounded
  // to the 64 KiB allocation inside boundWebSearchEntries; envelope framing
  // (summary, coverage, next actions) stays outside it, as the old
  // control/metadata framing did.
  const fittedEntries = bounded.entries;
  const omittedCount = bounded.omittedCount;
  const truncatedFinal = bounded.truncated;
  const status = truncatedFinal || partialEngines ? "partial" : "ok";
  const failureMetadata = sanitizeFailureMetadata(providerNotes);
  const providerAttempts = providerAttemptMetadata(providerNotes);
  const failureSummary = failureMetadata
    .map((entry: { backend: string; code: any; }) => `${entry.backend}:${entry.code}`);
  const coverage = {
    resultCount: fittedEntries.length,
    ...(engineOutcomes.length ? { engineOutcomes: engineOutcomes.slice(0, 12), partialEngines, searchStopped: localStopped } : {}),
    truncated: truncatedFinal,
    ...(omittedCount > 0 ? { omittedResults: omittedCount } : {}),
    backend,
    attemptedBackends: [...attemptedBackends],
    ...queryCoverage(),
    providerAttempts,
    ...(failureSummary.length > 0 ? { failureSummary } : {}),
    providerFailureCount: providerFailures.length,
    fallbackUsed: attemptedBackends.size > 1,
    rateLimited,
    cooldownBackends: cooldownBackendNames(searchState),
    filterSupport: {
      language: language ? reportedSupport("language", "advisory") : "not_requested",
      country: country ? reportedSupport("country", "provider_dependent") : "not_requested",
      timeRange: time_range ? reportedSupport("timeRange", "provider_dependent") : "not_requested",
      domains: domainSupport,
    },
    ...(language || country || time_range || domainsRequested ? { requestedFilters: {
      ...(language ? { language: collapseWhitespace(language).slice(0, 100) } : {}),
      ...(country ? { country } : {}),
      ...(time_range ? { timeRange: collapseWhitespace(time_range).slice(0, 100) } : {}),
      ...(domainsRequested ? { domains: includeDomains } : {}),
      note: [
        country
          ? "Country is a provider-dependent localization preference, not a guarantee that results are located there; IP-based ranking may still apply. Verify dates in sources."
          : "Provider-dependent; verify dates in sources.",
        domainsRequested ? domainFilterNote(answerNames, domainSupport) : null,
      ].filter(Boolean).join(" "),
    } } : {}),
    ...budget,
    retryInRun,
    ...(code === "no_results" ? { nextAction } : {}),
  };
  const shownQuery = collapseWhitespace(winningQuery).slice(0, 120);
  const summary = fittedEntries.length > 0
    ? `${status === "partial" ? "Partially showing" : "Found"} ${fittedEntries.length} result${fittedEntries.length === 1 ? "" : "s"} from ${backend} for ${JSON.stringify(shownQuery)}. Snippets are untrusted discovery leads, not fetched evidence; use WebFetch for evidence.`
    : `No usable results for ${JSON.stringify(shownQuery)}. ${summarizeNoResults(providerAttempts)}`;
  const next_actions = [];
  if (fittedEntries.length > 0) {
    for (const entry of fittedEntries) {
      if (next_actions.length >= 3) break;
      if (typeof entry?.url !== "string" || entry.url.length === 0 || entry.url.length > 2000) continue;
      // Only suggest fetching URLs the resolved network policy actually
      // allows. A denied URL stays visible as a discovery lead in results,
      // but never becomes a next action; hints confer no authority. Tool
      // exposure (whether WebFetch is enabled for the run) is enforced at
      // the delivery boundaries that know it (controller cache reads and the
      // Pi bridge), which re-filter these candidates.
      let policyAllows = false;
      try {
        policyAllows = sandbox.networkAllowsUrl(policy, entry.url);
      } catch {
        policyAllows = false;
      }
      if (!policyAllows) continue;
      const action = buildWebNextAction("WebFetch", { url: entry.url },
        "Fetch the strongest returned URL for evidence; snippets are leads only.");
      if (action) next_actions.push(action);
    }
  }
  const text = formatActionableEnvelope({
    tool: "WebSearch",
    status,
    code,
    summary,
    ...(fittedEntries.length > 0 ? {
      results: fittedEntries.map((entry: { snippet: string; published?: string; title: string; url: string; }) => ({
        title: entry.title,
        url: entry.url,
        ...(entry.published === undefined ? {} : { published: entry.published }),
        snippet: entry.snippet,
      })),
    } : {}),
    coverage,
    ...(fittedEntries.length > 0 ? { untrusted_fields: ["results"] } : {}),
    ...(next_actions.length > 0 ? { next_actions } : {}),
  });
  return {
    text,
    outcome: {
      status,
      code,
      retryable: false,
      attempts,
      backend,
      cacheHit: false,
      durationMs: Date.now() - startedAt,
      bytes: Buffer.byteLength(text, "utf8"),
      truncated: truncatedFinal,
      resultCount: fittedEntries.length,
      queueWaitMs, backendDurationMs,
      cooldownSkipCount: providerFailures.filter((r: any) => r.cooldown).length,
      quotaSkipCount: providerFailures.filter((r: any) => r.quotaSkipped).length,
      filterSupport: coverage.filterSupport,
      ...(engineOutcomes.length ? { engineOutcomes: engineOutcomes.slice(0, 12), partialEngines, searchStopped: localStopped } : {}),
      providerFailureCount: providerFailures.length,
      rateLimited: coverage.rateLimited,
      cooldownBackends: coverage.cooldownBackends,
      attemptedBackends: coverage.attemptedBackends,
      ...queryCoverage(),
      failureMetadata,
      ...budget,
      fallbackUsed: coverage.fallbackUsed,
      retryInRun,
      nextAction,
      ...(next_actions.length > 0 ? { next_actions } : {}),
      providerAttempts,
    },
    error: false,
  };
}

function deferredResult(searchState: any, backend: any) {
  const deferred = deferredWebSearchProvider(searchState, backend);
  if (!deferred) return null;
  const retryAfterMs = deferred.retryAtMs === undefined ? undefined : Math.max(0, deferred.retryAtMs - Date.now());
  return {
    ok: false,
    backend,
    code: "rate_limited",
    message: `${backend} is deferred for the remainder of this run.`,
    retryable: true,
    retryInRun: false,
    cooldown: true,
    rateLimited: true,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs, retryAtMs: deferred.retryAtMs }),
  };
}

function rememberProviderDeferral(result: any, searchState: any) {
  if (result?.rateLimited || result?.cooldown) {
    const retryAtMs = Number.isFinite(result.retryAtMs)
      ? result.retryAtMs
      : Number.isFinite(result.retryAfterMs) ? Date.now() + result.retryAfterMs : undefined;
    deferWebSearchProvider(searchState, result.backend, retryAtMs);
  }
  return result;
}

async function searchWithRequestCount({ searchState, callClaims }: { searchState: any; callClaims: any; }, execute: any) {
  // Provider attempts within a call are sequential; concurrent calls each have
  // their own counter. Never derive a refund from the shared run-state delta.
  const before = callClaims.requests;
  const result = await execute();
  if (result.ok !== true) {
    refundWebSearchRequests(searchState, callClaims.requests - before, callClaims);
  }
  return {
    ...result,
    requestsConsumed: callClaims.requests - before,
    // Codex and coordinator failures may preserve only the error code. Recover
    // the marker from the monotonic counter without changing those contracts.
    ...(result.code === "search_budget_exhausted" && searchState.dispatchesUsed >= searchState.maxRequests * 4
      ? { reason: "dispatch_ceiling" } : {}),
  };
}

function abortedSearch(backend: string, notes: any[]) {
  return {
    ok: false,
    backend,
    message: "WebSearch was aborted.",
    retryable: false,
    notes,
  };
}

export function mergeRankedResults(rankedLists: any, limit: number = 10): any[] {
  const merged = new Map();
  for (const list of rankedLists) {
    for (let index = 0; index < list.length; index += 1) {
      const result = list[index];
      const url = canonicalizeSearchUrl(result.url);
      if (!url) continue;
      const existing = merged.get(url);
      const score = 1 / (RRF_K + index + 1);
      if (existing) {
        existing.score += score;
        if (!existing.snippet && result.snippet) existing.snippet = result.snippet;
      } else {
        merged.set(url, { ...result, url, score });
      }
    }
  }
  return [...merged.values()]
    .sort((left: any, right: any) => right.score - left.score || left.url.localeCompare(right.url))
    .slice(0, clampInteger(limit, 1, 10, 10))
    .map(({ score: _score, ...result }: any) => result);
}

function normalizeSearchConfig(input: any) {
  const backend = input?.backend ?? ["parallel", "ollama"];
  if (backend === "auto") {
    const previous = [...(input?.ollama ? ["ollama"] : []), ...(input?.endpoint || input?.searxng?.endpoint ? ["searxng"] : []), "codex", "keyless"];
    return { error: `tools.web.search.backend "auto" was removed; use ${JSON.stringify(previous)} (the previous auto order for this configuration)` };
  }
  const names = Array.isArray(backend) ? backend : [backend];
  if (names.some((name: any) => name === "hound")) {
    return { error: '`tools.web.search.backend` value `hound` was renamed to `local`; use `local` instead.' };
  }
  if (!names.length || names.some((name: any) => name !== "keyless" && !webSearchProviders.has(name))) {
    return { error: "Unknown web search provider." };
  }
  if (new Set(names).size !== names.length) return { error: "Web search chain contains duplicate providers." };
  const maxRequestsPerRun = input?.maxRequestsPerRun ?? 4;
  if (!Number.isSafeInteger(maxRequestsPerRun) || maxRequestsPerRun < 1 || maxRequestsPerRun > MAX_WEB_SEARCH_REQUESTS_PER_RUN) {
    return { error: `Web search maxRequestsPerRun must be an integer from 1 to ${MAX_WEB_SEARCH_REQUESTS_PER_RUN}.` };
  }
  const config: {backend: string | string[], maxRequestsPerRun: number, [key: string]: any} = { backend, maxRequestsPerRun };
  for (const provider of webSearchProviders.values()) {
    const result = provider.configure(input, names.includes(provider.name));
    if (result.error) return { error: result.error, code: result.code };
    Object.assign(config, result.value);
  }
  return config;
}

function queryWithDomains(query: string, domains: string[]) {
  return domains.length ? `${query} (${domains.map((domain) => `site:${domain}`).join(" OR ")})` : query;
}

function isTerminalSearchFailure(entry: { code?: string }) {
  return entry.code === "coordination_unavailable" || entry.code === "search_budget_exhausted";
}

function summarizeNoResults(attempts: ReturnType<typeof providerAttemptMetadata>) {
  return attempts.map(({ backend, code }) => {
    if (code === "no_in_domain_results") return `${backend} returned no results within the requested domains`;
    if (code === "no_relevant_results") return `${backend} returned no keyword matches`;
    if (code === "no_results") return `${backend} returned no results`;
    return `${backend}: ${code}`;
  }).join("; ") + ".";
}

// Domain constraints travel as site: operators in the query text; the
// per-provider mechanism is declared in each adapter's filterSupport.domains:
// "operator" means the provider honours site: server-side, "unverified" means
// only the client-side domain filter can be relied on. Results are always
// filtered client-side by filterByDomains as well.
function domainFilterMechanism(backend: any) {
  const names = Array.isArray(backend) ? backend : [backend];
  const mechanisms = names
    .flatMap((name: any) => name === "keyless" ? expandSearchProvider(name) : [name])
    .map((name: any) => webSearchProviders.get(name)?.filterSupport.domains)
    .filter((mechanism: string | undefined) => typeof mechanism === "string");
  if (mechanisms.length === 0) return "provider_dependent";
  if (mechanisms.every((mechanism: string) => mechanism === "operator")) return "operator";
  if (mechanisms.every((mechanism: string) => mechanism === "unverified")) return "unverified";
  return "provider_dependent";
}

function domainFilterNote(backend: any, mechanism: any) {
  const target = Array.isArray(backend) ? backend.join(", ") : String(backend);
  if (mechanism === "operator") {
    return `Include domains are passed as site: operators where supported by ${target}; inclusion and exclusion are enforced client-side by domain.`;
  }
  if (mechanism === "unverified") {
    return `Domain support is unverified for ${target}: host restrictions are enforced client-side even when site: operators are ignored.`;
  }
  return "Domain constraints are enforced client-side by domain filtering; provider-side handling is provider-dependent.";
}

function sanitizeFailureMetadata(failures: any) {
  const seen = new Set();
  const metadata = [];
  for (const failureEntry of failures) {
    const backend = collapseWhitespace(failureEntry?.backend).slice(0, 40) || "unknown";
    const code = ["no_results", "no_in_domain_results", "no_relevant_results", "robots_denied", "robots_unavailable", "robots_crawl_delay", "authentication_required", "deadline_exceeded", "invalid_parallel_config", "invalid_query", "response_too_large", "auth_missing", "quota_reserved", "quota_unavailable", "coordination_unavailable", "search_budget_exhausted", "auth_failed", "invalid_response", "endpoint_not_supported", "timeout", "provider_unavailable", "access_challenge", "unsupported_country_filter"].includes(failureEntry?.code) ? failureEntry.code : failureEntry?.rateLimited || failureEntry?.code === "rate_limited" ? "rate_limited"
        : failureEntry?.cooldown ? "cooldown"
          : (failureEntry?.code === "network_denied" || failureEntry?.message === "Network access denied by sandbox policy.")
            ? "network_denied"
            : "unavailable";
    const key = `${backend}:${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    metadata.push({ backend, code });
    if (metadata.length >= 12) break;
  }
  return metadata;
}

function providerAttemptMetadata(failures: any) {
  return sanitizeFailureMetadata(failures).slice(0, 12).map((entry: { backend: string; code: any; }) => {
    const source = failures.find((failureEntry: any) => collapseWhitespace(failureEntry?.backend).slice(0, 40) === entry.backend
      && sanitizeFailureMetadata([failureEntry])[0]?.code === entry.code);
    const retryAtMs = source ? earliestRetryAt([source]) : undefined;
    return {
      backend: entry.backend,
      code: entry.code,
      disposition: source?.answered ? "answered" : source?.cooldown || source?.rateLimited ? "deferred_for_run" : "advanced",
      requests: Number.isSafeInteger(source?.requestsConsumed)
        ? source.requestsConsumed
        : source?.cooldown || source?.quotaSkipped || source?.preflightSkipped ? 0 : 1,
      ...(Number.isFinite(source?.retryAfterMs) ? { retryAfterMs: source.retryAfterMs } : {}),
      ...(retryAtMs === undefined ? {} : { retryAt: new Date(retryAtMs).toISOString() }),
    };
  });
}

function rememberRunProviderFailures(state: any, failures: any) {
  const history = runProviderFailures.get(state) ?? [];
  for (const entry of providerAttemptMetadata(failures)) {
    if (entry.code === "search_budget_exhausted") continue;
    if (history.some((prior: any) => prior.backend === entry.backend && prior.code === entry.code)) continue;
    if (history.length >= 12) break;
    history.push(entry);
  }
  runProviderFailures.set(state, history);
}

function searchBudgetExhaustionMessage(state: any, failures: any) {
  const dispatchCeiling = failures.some((entry: any) => entry.reason === "dispatch_ceiling");
  const prefix = dispatchCeiling
    ? `Error: WebSearch request budget exhausted: this run spent its dispatches on failing providers (${state.dispatchesUsed}/${state.maxRequests * 4} dispatches).`
    : "Error: WebSearch request budget exhausted for this run.";
  const history = runProviderFailures.get(state) ?? [];
  if (history.length === 0) return prefix;
  const attempts = [...history, ...providerAttemptMetadata(failures).filter((entry: { retryAt?: string; retryAfterMs?: any; backend: string; code: any; disposition: string; requests: any; }) => entry.code === "search_budget_exhausted")];
  const seen = new Set();
  const summary = [];
  for (const entry of attempts) {
    // Never render provider-controlled strings (URLs, bodies, or credentials).
    const backend = webSearchProviders.has(entry.backend) ? entry.backend : "unknown";
    const key = `${backend}:${entry.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const retryMs = entry.retryAt ? Math.max(0, Date.parse(entry.retryAt) - Date.now()) : entry.retryAfterMs;
    const retry = Number.isFinite(retryMs) && retryMs > 0
      ? ` (retry in ${Math.ceil(retryMs / 1000)}s)` : "";
    summary.push(entry.code === "search_budget_exhausted"
      ? `${backend} next dispatch refused`
      : `${backend} ${entry.code}${retry}`);
    if (summary.length >= 8) break;
  }
  return `${prefix} Provider failures this run: ${summary.join("; ")}.`.slice(0, 1000);
}

function earliestRetryAt(failures: any) {
  const values = failures.flatMap((entry: any) => {
    if (Number.isFinite(entry.retryAtMs)) return [entry.retryAtMs];
    if (Number.isFinite(entry.retryAfterMs)) return [Date.now() + entry.retryAfterMs];
    return [];
  }).filter((value: any) => value >= 0 && value <= 8_640_000_000_000_000);
  return values.length ? Math.min(...values) : undefined;
}

function uniqueStrings(values: any, limit: any) {
  const out: any[] = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== "string") continue;
    const normalized = value.trim();
    if (!normalized || out.includes(normalized)) continue;
    out.push(normalized);
    if (out.length >= limit) break;
  }
  return out;
}

function failure(text: any, code: any, startedAt: any, extra: any = {}) {
  return {
    text,
    outcome: {
      status: "error",
      code,
      retryable: false,
      attempts: 0,
      backend: "none",
      cacheHit: false,
      durationMs: Date.now() - startedAt,
      bytes: Buffer.byteLength(text, "utf8"),
      truncated: false,
      ...extra,
    },
    error: true,
  };
}

function searchFailure(text: any, code: any, startedAt: any, searchState: any, requestsThisCall: any, extra: any = {}) {
  const budget = webSearchBudgetSnapshot(searchState, requestsThisCall);
  const status = webStatusForCode(code);
  const retryAfterMs = extra.retryAfterMs;
  const retryAt = extra.retryAt;
  const cooldownGuidance = "Do not sleep or retry WebSearch to wait out this cooldown in this run. Fetch already returned URLs, or answer from available evidence and state the limitation.";
  const guidance = code === "rate_limited"
    ? `Provider retry${Number.isFinite(retryAfterMs) ? ` after ${Math.ceil(retryAfterMs / 1000)} seconds` : " time is unknown"}${retryAt ? `, at ${retryAt}` : ""}. ${cooldownGuidance}`
    : code === "search_budget_exhausted"
      ? "Do not retry WebSearch in this run. Fetch already returned URLs, or answer from available evidence and state the limitation."
      : extra.rateLimited ? `At least one provider is cooling down; see provider attempts for details. ${cooldownGuidance}` : "";
  const completeText = guidance
    ? `${text}\n${guidance}\nSearch requests used: ${budget.requestsUsed}/${budget.maxRequestsPerRun}.`
    : text;
  const summary = completeText;
  const envelope = formatActionableEnvelope({
    tool: "WebSearch",
    status,
    code,
    summary,
    coverage: {
      ...budget,
      retryInRun: extra.retryInRun ?? false,
      ...(extra.attemptedBackends === undefined ? {} : { attemptedBackends: extra.attemptedBackends }),
      ...(extra.actualQueries === undefined ? {} : { actualQueries: extra.actualQueries }),
      ...(extra.actualQueriesTruncated ? { actualQueriesTruncated: true } : {}),
      ...(extra.queryRewritten ? { queryRewritten: true } : {}),
      ...(extra.providerAttempts === undefined ? {} : { providerAttempts: extra.providerAttempts }),
      ...(extra.failureMetadata === undefined ? {} : {
        failureSummary: extra.failureMetadata.map((entry: any) => `${entry.backend}:${entry.code}`),
      }),
      ...(extra.rateLimited === undefined ? {} : { rateLimited: extra.rateLimited }),
      ...(extra.engineOutcomes === undefined ? {} : { engineOutcomes: extra.engineOutcomes }),
      ...(extra.filterSupport === undefined ? {} : { filterSupport: extra.filterSupport }),
      ...(extra.requestedFilters === undefined ? {} : { requestedFilters: extra.requestedFilters }),
      ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
      ...(retryAt === undefined ? {} : { retryAt }),
    },
  });
  return failure(envelope, code, startedAt, {
    ...extra,
    ...budget,
    status,
    retryInRun: extra.retryInRun ?? false,
    nextAction: extra.nextAction ?? "use_available_evidence",
    bytes: Buffer.byteLength(envelope, "utf8"),
  });
}

function clampInteger(value: any, min: any, max: any, fallback: any) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

function shortestRetry(failures: any) {
  const waits = failures.map((r: any) => r.retryAfterMs).filter((n: any) => Number.isFinite(n) && n > 0);
  return waits.length ? Math.min(...waits) : undefined;
}

async function searchOneQuery(query: string, options: any) {
  const notes: any[] = [];
  let emptyAnswer;
  let coordinationWaitMs = 0;
  let backendDurationMs = 0;
  const finish = (result: any) => ({ ...result, notes, coordinationWaitMs, backendDurationMs });
  for (const name of expandSearchProvider(options.config.backend)) {
    if (options.signal?.aborted) return finish(abortedSearch(name, notes));
    const provider = webSearchProviders.get(name)!;
    // Deterministic capability refusal takes precedence over cooldown and
    // admission, without touching shared state or claiming a request.
    const preflight = options.country && provider.filterSupport.country === "unsupported"
      ? unsupportedCountryFilter(name)
      : provider.preflight?.(options);
    if (preflight) {
      notes.push({ ok: false, backend: name, ...preflight, requestsConsumed: 0 });
      continue;
    }
    const deferred = deferredResult(options.searchState, name);
    if (deferred) { notes.push(deferred); continue; }
    if (!provider.eligibility(options.config)) {
      notes.push({ ok: false, backend: name, code: "backend_unavailable", message: `${name} requirements are not satisfied.`, retryable: false, requestsConsumed: 0 });
      continue;
    }
    const accept = (result: any) => {
      if (!result.ok) return result;
      const filtered = acceptSearchResults(result.results, options.queryPlans, options.excludeDomains, provider.relevance);
      if (!filtered.results.length && result.engineOutcomes?.some((entry: any) => entry.code === "search_budget_exhausted")) {
        return { ...result, ok: false, code: "search_budget_exhausted", message: "WebSearch request budget exhausted without useful results.", retryable: false };
      }
      return { ...result, results: filtered.results, code: filtered.code };
    };
    let result;
    if (provider.ownsRequests === true) {
      // Composite adapters gate the actual child URL before every admission.
      // Apply acceptance inside the settlement to preserve its budget rule.
      result = await searchWithRequestCount(options, async () => accept(await provider.search(query, options)));
    } else if (provider.networkTargets(options.config).some((url: string) => !options.sandbox.networkAllowsUrl(options.policy, url))) {
      result = { ok: false, backend: name, message: "Network access denied by sandbox policy.", retryable: false, requestsConsumed: 0 };
    } else {
      const admission = provider.admission(options.config);
      result = accept(await searchWithRequestCount(options, () => guardedSearch(admission.kind, admission.key,
        { ...options, admission }, () => provider.search(query, options))));
    }
    coordinationWaitMs += result.coordinationWaitMs || 0;
    backendDurationMs += result.backendDurationMs || 0;
    rememberProviderDeferral(result, options.searchState);
    if (result.ok && result.results.length) return finish(result);
    if (result.ok) {
      const { backend, code, requestsConsumed, queryRewritten } = result;
      notes.push({ backend, code, requestsConsumed, queryRewritten, answered: true });
      emptyAnswer ??= result;
    } else {
      notes.push(result);
      if (isTerminalSearchFailure(result)) return finish(result);
    }
  }
  return finish(emptyAnswer ?? notes.at(-1) ?? { ok: false, backend: options.config.backend });
}
