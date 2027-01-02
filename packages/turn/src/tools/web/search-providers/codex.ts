// @ts-check
import type { SearchProvider } from "./contract.js";
import { claimWebSearchRequest } from "../web-search-state.js";
export const codexProvider: SearchProvider = {
  name: "codex", relevance: "ranked", batchesQueries: false, primaryOnly: true,
  // domains: "unverified" — the query text (including site:) is passed through
  // verbatim, but the subscription search is model-mediated through the Codex
  // app-server's unpublished server-side search tool, so server-side operator
  // support cannot be claimed without a live probe; only the client-side
  // domain filter can be relied on.
  filterSupport: { language: "advisory", timeRange: "advisory", country: "advisory", domains: "unverified" },
  configure(input: any) {
    const model = typeof input?.codex?.model === "string" && input.codex.model.trim()
      ? input.codex.model.trim() : "gpt-5.6-luna";
    if (model.length > 160 || /[\u0000-\u001f\u007f]/u.test(model)) {
      return { error: "Codex web search model must be a valid model id." };
    }
    return { value: { codex: { model } } };
  },
  eligibility: () => true,
  admission: () => ({ kind: "codex", key: "codex", processPolicy: "provider-owned" }),
  networkTargets: () => ["https://chatgpt.com"],
  search: (query: any, options: any) => options.codexSearch(query, {
    model: options.config.codex.model, signal: options.signal, coordinator: options.coordinator,
    language: options.language, timeRange: options.timeRange, country: options.country,
    claimRequest: () => {
      claimWebSearchRequest(options.searchState, "codex", options.callClaims);
      options.recordQueries([query]);
    },
  }),
};
