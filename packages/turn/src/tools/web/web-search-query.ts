import { canonicalizeSearchUrl, collapseWhitespace } from "./search-providers/shared.js";
import { toWellFormedText } from "./web-search-output.js";

export const WEB_SEARCH_OBJECTIVE_MAX_CHARS = 500;
export const WEB_SEARCH_MAX_DOMAINS = 10;
export const INVALID_SEARCH_DOMAINS = `WebSearch requires valid site: hosts and up to ${WEB_SEARCH_MAX_DOMAINS} valid domains or HTTP(S) URLs per domain list.`;
export const INVALID_SEARCH_OBJECTIVE = `WebSearch objective must be non-empty text of at most ${WEB_SEARCH_OBJECTIVE_MAX_CHARS} characters.`;

export function normalizeSearchObjective(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || Array.from(value).length > WEB_SEARCH_OBJECTIVE_MAX_CHARS) return null;
  return collapseWhitespace(value);
}

type Site = { domain: string; path: string; excluded: boolean };
type Word = { text: string; phrase: boolean };
type Token = Word | "(" | ")" | "OR";
export type SearchQueryPlan = {
  raw: string;
  terms: string;
  sites: Site[];
  branches: Word[][];
  /** Undefined is unrestricted; an empty list is a contradictory allowlist. */
  domains: string[] | undefined;
};

const STOP_WORDS = new Set([
  "about", "after", "before", "best", "find", "from", "into", "latest",
  "near", "news", "that", "the", "their", "this", "time", "what", "when",
  "where", "which", "with", "your",
]);
const MAX_BRANCHES = 16;
/** One-letter flags (`-m`, `-O2`) and negative numbers are text, not exclusions. */
const LITERAL_DASH = /^-(?:[a-z]\d*|\d+(?:[.,]\d+)*(?:°?[a-z]|%)?)[.,;:!?]*$/iu;

/** Recognize existing operators without re-tokenizing ordinary search words. */
function parseQuery(raw: string): Omit<SearchQueryPlan, "domains"> | null {
  const sites: Site[] = [];
  const tokens: Token[] = [];
  const terms: string[] = [];
  let excludedDepth = 0;
  let group: { sites: string[]; words: boolean } = { sites: [], words: false };
  for (const [part] of raw.matchAll(/-?site:"[^"]*"|-?"[^"]*"|-?“[^”]*”|-\(|[()]|[^\s()"“”]+/gu)) {
    if (excludedDepth) {
      if (part === "(" || part === "-(") excludedDepth++;
      else if (part === ")") excludedDepth--;
      else if (/^site:./iu.test(part)) group.sites.push(part.slice(5));
      else if (part !== "OR" && part !== "|") group.words = true;
      // `-(site:a OR site:b)` excludes both hosts. Mixed with words, the group
      // excludes a combination, which must not remove a whole host.
      if (!excludedDepth && !group.words) for (const value of group.sites) {
        const target = normalizeSite(value);
        if (!target) return null;
        sites.push({ ...target, excluded: true });
      }
      continue;
    }
    if (part === "-(") { excludedDepth = 1; group = { sites: [], words: false }; continue; }
    // A bare `site:` names no host, so it is ordinary text.
    const site = /^(-?)site:(.+)$/iu.exec(part);
    if (site) {
      const target = normalizeSite(site[2]);
      if (!target) return null;
      sites.push({ ...target, excluded: site[1] === "-" });
    } else if (part === "OR" || part === "|") {
      tokens.push("OR");
      terms.push("or");
    } else if (part === "(" || part === ")") {
      tokens.push(part);
    } else if (part !== "AND" && part !== "-" && (LITERAL_DASH.test(part) || !/^-(?!-)(?:["“]|.*[\p{L}\p{N}\p{M}])/u.test(part))) {
      const phrase = part.startsWith('"') || part.startsWith("“");
      const text = phrase ? part.slice(1, -1) : part;
      if (text.trim()) { tokens.push({ text, phrase }); terms.push(text); }
    }
  }
  return { raw, terms: collapseWhitespace(terms.join(" ")).replace(/^(?:or ?)+$|^or | or$/giu, ""), sites, branches: alternatives(tokens) };
}

/** Expand explicit OR (including grouped OR) without an unbounded Cartesian product. */
function alternatives(tokens: Token[]): Word[][] {
  let branches: Word[][] = [];
  let clause: Word[][] = [[]];
  const stack: { branches: Word[][]; clause: Word[][] }[] = [];
  const append = (left: Word[][], right: Word[][]) => {
    if (left.length === 1 && left[0]?.length === 0) return right;
    const product: Word[][] = [];
    for (const prefix of left) for (const suffix of right) {
      product.push([...prefix, ...suffix]);
      if (product.length >= MAX_BRANCHES) return product;
    }
    return product;
  };
  const flush = () => [...branches, ...clause.filter((part) => part.length > 0)].slice(0, MAX_BRANCHES);
  for (const token of tokens) {
    if (token === "OR") { branches = flush(); clause = [[]]; }
    else if (token === "(") {
      stack.push({ branches, clause }); branches = []; clause = [[]];
    } else if (token === ")") {
      const outer = stack.pop();
      if (outer) { const inner = flush(); branches = outer.branches; clause = inner.length ? append(outer.clause, inner) : outer.clause; }
    } else {
      for (const part of clause) part.push(token);
    }
  }
  while (stack.length) {
    const inner = flush();
    const outer = stack.pop()!;
    branches = outer.branches;
    clause = inner.length ? append(outer.clause, inner) : outer.clause;
  }
  return flush();
}

/** Site restrictions are hosts, even if the caller supplied a URL or path. */
function normalizeSite(value: unknown): Pick<Site, "domain" | "path"> | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/^"|"$/gu, "").replace(/^\*?\./u, "").replace(/(?:['’]s?|[.,;:!?…。！？、])+$/u, "");
  // Don't let the URL parser silently repair a malformed scheme, backslash
  // or whitespace, or reinterpret credentials as a different allowed host.
  const absolute = /^https?:\/\//iu.test(text);
  const authority = text.replace(/^https?:\/\//iu, "").split(/[/?#]/u, 1)[0];
  if (!authority || (!absolute && authority.includes(":")) || /[\s\\\u0000-\u001f\u007f]/u.test(text)) return undefined;
  let url: URL;
  try { url = new URL(absolute ? text : `https://${text}`); }
  catch { return undefined; }
  if (url.username || url.password || authority.includes("@")) return undefined;
  const domain = url.hostname.replace(/\.$/u, "");
  if (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(domain)) return undefined;
  return { domain, path: url.pathname };
}

export function normalizeSearchDomains(values: unknown): string[] | null {
  if (!Array.isArray(values) || values.length > WEB_SEARCH_MAX_DOMAINS) return null;
  const domains = new Set<string>();
  for (const entry of values) {
    const site = normalizeSite(entry);
    if (!site) return null;
    domains.add(site.domain);
  }
  return [...domains];
}

function domainMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function intersectDomains(left: string[] | undefined, right: string[]): string[] | undefined {
  if (right.length === 0) return left;
  if (!left) return right;
  return [...new Set(left.flatMap((a) => right.flatMap((b) => domainMatches(a, b) ? [a] : domainMatches(b, a) ? [b] : [])))];
}

export function planSearchQueries(queries: string[], explicitDomains: string[], excludedDomains: string[]) {
  const parsed: Array<NonNullable<ReturnType<typeof parseQuery>>> = [];
  for (const query of queries) {
    const candidate = parseQuery(query);
    if (!candidate) return null;
    parsed.push(candidate);
  }
  const inclusions = (query: typeof parsed[number]) => query.sites.filter((site) => !site.excluded).map((site) => site.domain);
  const primaryDomains = intersectDomains(explicitDomains.length ? explicitDomains : undefined, parsed[0] ? inclusions(parsed[0]) : []);
  const excludeDomains = [...new Set([...excludedDomains, ...parsed.flatMap((query) => query.sites.filter((site) => site.excluded).map((site) => site.domain))])];
  const plans: SearchQueryPlan[] = parsed.map((query, index) => {
    const allowed = index === 0 ? primaryDomains : intersectDomains(primaryDomains, inclusions(query));
    return { ...query, domains: allowed?.filter((domain) => !excludeDomains.some((excluded) => domainMatches(domain, excluded))) };
  });
  return { plans, excludeDomains, requestedDomains: [...new Set([...explicitDomains, ...parsed.flatMap(inclusions)])].slice(0, WEB_SEARCH_MAX_DOMAINS) };
}

function comparableText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, " ").trim();
}

export function acceptSearchResults<T extends { title: string; snippet: string; url: string }>(
  results: T[], plans: SearchQueryPlan[], exclusions: string[], relevance: "ranked" | "lexical",
): { results: T[]; code?: "no_results" | "no_in_domain_results" | "no_relevant_results" } {
  if (results.length === 0) return { results, code: "no_results" };
  const scopes = plans.map(({ domains, branches }) => ({ domains,
    // A capped expansion is missing alternatives, so it cannot veto a result.
    clauses: relevance === "ranked" || branches.length >= MAX_BRANCHES ? [] : branches.map((words) => ({
    phrases: words.filter((word) => word.phrase).map((word) => comparableText(word.text)).filter(Boolean),
    terms: [...new Set(words.filter((word) => !word.phrase).flatMap((word) => comparableText(word.text).split(" "))
      .filter((term) => term.length >= 3 && !STOP_WORDS.has(term)))].slice(0, 20),
  })).filter(({ terms, phrases }) => terms.length > 0 || phrases.length > 0) }));
  let inDomain = false;
  const accepted = results.filter((result) => {
    const url = canonicalizeSearchUrl(result.url);
    if (!url) return false;
    const host = new URL(url).hostname.replace(/\.$/u, "");
    if (exclusions.some((domain) => domainMatches(host, domain))) return false;
    const matching = scopes.filter(({ domains }) => !domains || domains.some((domain) => domainMatches(host, domain)));
    if (!matching.length) return false;
    inDomain = true;
    if (relevance === "ranked") return true;
    const excerpt = comparableText(`${result.title} ${result.snippet} ${url}`);
    return matching.some(({ clauses }) => clauses.length === 0 || clauses.some(({ phrases, terms }) => {
      const minimum = terms.length >= 3 ? 2 : terms.length > 0 ? 1 : 0;
      return phrases.every((phrase) => excerpt.includes(phrase))
        && terms.filter((term) => excerpt.includes(term)).length >= minimum;
    }));
  });
  return { results: accepted, ...(accepted.length === 0 ? { code: inDomain ? "no_relevant_results" : "no_in_domain_results" } : {}) };
}

/** Transport preference only. Host allow/deny lists are never relaxed to fit the wire budget. */
export function parallelSearchKeywords(plans: SearchQueryPlan[]): string[] {
  const siteOnly: string[] = [];
  const groups = plans.flatMap((plan, planIndex) => {
    if (plan.domains?.length === 0) return [];
    const domains = (plan.domains ?? []).filter((domain) => domain.length <= 195).slice(0, 5);
    siteOnly.push(...domains.map((domain) => `site:${domain}`));
    return plan.branches.flatMap((branch, branchIndex) => {
      const rawWords = branch.flatMap(({ text }) => text.split(/\s+/u)
        .map((word) => word.replace(/^[,;:!?…。！？、]+|[.,;:!?…。！？、]+$/gu, ""))
        .filter((word) => word && word !== "-" && !/^(?:AND|OR|NOT)$/u.test(word)));
      if (!rawWords.length) return [];
      const useful = rawWords.filter((word) => !STOP_WORDS.has(word.toLowerCase()));
      const words = rawWords.length > 6 && useful.length >= 3 ? useful : rawWords;
      const targets = domains.length ? domains : [undefined];
      // Rotate the chosen domain across variants so a busy keyword batch
      // doesn't spend all five slots on the same host when several were asked for.
      const offset = (planIndex + branchIndex) % targets.length;
      const rotated = [...targets.slice(offset), ...targets.slice(0, offset)];
      const primary = rotated.map((domain) => keywordLine(words.slice(0, 6), domain));
      return [[...primary, ...(words.length > 6 ? [keywordLine(words.slice(-6), rotated[0])] : [])]];
    });
  });
  const queries = new Set<string>();
  for (let i = 0; groups.some((group) => i < group.length) && queries.size < 5; i++) {
    for (const group of groups) {
      const query = group[i];
      if (query) queries.add(query);
      if (queries.size === 5) break;
    }
  }
  return queries.size ? [...queries] : [...new Set(siteOnly)].slice(0, 5);
}

function keywordLine(words: string[], domain?: string): string {
  const site = domain ? `site:${domain}` : "";
  const available = 200 - (site ? site.length + 1 : 0);
  let remaining = available;
  const keywords = [];
  for (const word of words) {
    const size = [...word].length;
    if (size > available) continue; // never cut a term in the middle
    if (size > remaining) break;
    keywords.push(toWellFormedText(word));
    remaining -= size + 1;
  }
  return keywords.length ? [...keywords, ...(site ? [site] : [])].join(" ") : "";
}
