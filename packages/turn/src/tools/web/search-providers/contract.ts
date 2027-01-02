import type { SearchQueryPlan } from "../web-search-query.js";

/**
 * Source-level provider contract. The chain owns relevance, fusion, deadlines,
 * deferrals and refund settlement. Adapters own request shaping and parsing.
 * configure returns a normalized config patch or a deterministic error; selected
 * identifies an explicit selection (requirements must not silently skip it).
 * networkTargets are sandbox-gated before admission; transports must also gate
 * computed destinations and reject unsafe redirects. Admission keys and outcome
 * metadata must never contain queries, bodies or credentials.
 * search claims immediately before dispatch, via web-search-state; setup and
 * failed responses are refunded by the chain. batchesQueries providers receive
 * options.queryPlans in primary-first order; others receive one candidate.
 * Call recordQueries at dispatch with the supplied/shaped query text, never
 * provider-authored text. Do not record preflight, cooldown or readiness skips.
 * An optional preflight may refuse the attempt before admission is constructed
 * or the coordinator is touched (no quota claimed, no dispatch); it returns a
 * failure object or nullish to proceed.
 */
export type SearchProvider = {
  name: string;
  configure: (raw: any, selected: boolean) => {
      value?: any;
      error?: string;
      code?: string;
  };
  eligibility: (config: any) => boolean;
  admission: (config: any) => {
      kind: string;
      key: string;
      processPolicy: string;
  };
  networkTargets: (config: any) => string[];
  filterSupport: {
      language: string;
      timeRange: string;
      country: string;
      domains: string;
  };
  /**
   * Composite owns per-request URL policy and admission; never perform aggregate gating/admission.
   */
  ownsRequests?: boolean;
  /** Ranked providers supply discovery leads; only raw/keyword adapters need a lexical gate. */
  relevance: "ranked" | "lexical";
  batchesQueries: boolean;
  primaryOnly?: boolean;
  chainDeadlineMs?: number;
  preflight?: ((options: SearchDispatchOptions) => {
      code: string;
      message: string;
      retryable: boolean;
  } | null | undefined);
  search: (query: string, options: SearchDispatchOptions) => any;
};

type SearchDispatchOptions = {
  queryPlans: SearchQueryPlan[];
  sandbox: any;
  policy: any;
  recordQueries(queries: string[]): void;
  [key: string]: any;
};
