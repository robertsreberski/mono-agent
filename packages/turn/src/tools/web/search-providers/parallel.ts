// @ts-check
import type { SearchProvider } from "./contract.js";
import { claimWebSearchRequest } from "../web-search-state.js";
import { callParallelMcp, parallelFailure, parallelStructuredContent, PARALLEL_MCP_URL } from "../parallel-mcp.js";
import { parallelSearchKeywords, WEB_SEARCH_OBJECTIVE_MAX_CHARS, type SearchQueryPlan } from "../web-search-query.js";
import { sliceWellFormedCodePoints } from "../web-search-output.js";
import { canonicalizeSearchUrl, collapseWhitespace } from "./shared.js";

const NO_SEARCH_KEYWORDS = {
  code: "invalid_query", message: "Parallel requires a positive search term or a usable site restriction.", retryable: false,
};

export const parallelProvider: SearchProvider = {
  name: "parallel", relevance: "ranked", batchesQueries: true,
  // domains: "operator" — the MCP web_search tool takes no structured domain
  // filter, but honours site: tokens inside search_queries server-side
  // (verified live 2026-09-21: a site:amazingribs.com query returned only
  // amazingribs.com hosts while the same query without it did not). The
  // structured source_policy/include_domains shape exists only on the keyed
  // REST Search API, whose connection-level MCP overrides are ignored for
  // anonymous free-tier requests, so the operator text stays the mechanism.
  filterSupport: { language: "advisory", timeRange: "advisory", country: "advisory", domains: "operator" },
  configure: (input: any) => ({ value: { parallel: input?.parallel } }),
  eligibility: () => true,
  admission: () => ({ kind: "parallel", key: PARALLEL_MCP_URL, processPolicy: "endpoint" }),
  networkTargets: () => [PARALLEL_MCP_URL],
  preflight: ({ queryPlans }) => parallelSearchKeywords(queryPlans).length ? null : NO_SEARCH_KEYWORDS,
  async search(_query, options) {
    const plans = options.queryPlans;
    const searchQueries = parallelSearchKeywords(plans);
    if (!searchQueries.length) return { ok: false, backend: "parallel", ...NO_SEARCH_KEYWORDS };
    try {
      // Reserve before initialization too: an exhausted run must not connect.
      claimWebSearchRequest(options.searchState, "parallel", options.callClaims);
      const response = await callParallelMcp("web_search", {
        objective: parallelSearchObjective(plans, options),
        search_queries: searchQueries, session_id: options.sessionId,
      }, { ...options, config: options.config.parallel, onToolDispatch: () => options.recordQueries(searchQueries) });
      return { ok: true, backend: "parallel", results: parseParallelSearch(response) };
    } catch (error: any) { return parallelFailure(error, options.signal); }
  },
};

function parallelSearchObjective(plans: SearchQueryPlan[], options: any) {
  const terms = sliceWellFormedCodePoints(plans[0]?.terms ?? "", WEB_SEARCH_OBJECTIVE_MAX_CHARS).trimEnd();
  const sites = [...new Set(plans.flatMap((plan) => plan.sites.filter((site) => !site.excluded && site.path && site.path !== "/")
    .map((site) => sliceWellFormedCodePoints(`${site.domain}${site.path}`, 200))))].slice(0, 5);
  return sliceWellFormedCodePoints([
    options.objective || (terms ? `Find public sources relevant to: ${terms.replace(/[.!?]+$/u, "")}.` : "Find relevant public sources."),
    options.language ? `Prefer sources in ${collapseWhitespace(options.language).slice(0, 100)}.` : "",
    options.country ? `Prefer search results localized for country ${options.country}.` : "",
    options.timeRange ? `Prefer sources published within the last ${collapseWhitespace(options.timeRange).slice(0, 100)}.` : "",
    sites.length ? `Prefer these site paths: ${sites.join(", ")}.` : "",
    options.includeDomains.length ? `Prefer these domains: ${options.includeDomains.join(", ")}.` : "",
    options.excludeDomains.length ? `Avoid these domains: ${options.excludeDomains.join(", ")}.` : "",
  ].filter(Boolean).join(" "), 2_000);
}

export function parseParallelSearch(response: any): any {
  const data = parallelStructuredContent(response);
  if (typeof data.search_id !== "string") throw new Error("Malformed Parallel search response.");
  return data.results.map((entry: any) => {
    const url = canonicalizeSearchUrl(entry?.url);
    if (!url || !(entry.title === null || typeof entry.title === "string")
      || !Array.isArray(entry.excerpts) || entry.excerpts.some((text: any) => typeof text !== "string")
      || !(entry.publish_date === null || /^\d{4}-\d{2}-\d{2}$/u.test(entry.publish_date))) {
      throw new Error("Malformed Parallel search result.");
    }
    return { url, title: entry.title || url, snippet: entry.excerpts.join("\n\n"), backend: "parallel",
      ...(entry.publish_date ? { publishDate: entry.publish_date } : {}) };
  });
}
