import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { performWebSearch, __resetWebSearchThrottleForTests } from "../../tools/web/web-search.js";
import { performWebFetch } from "../../tools/web/web-fetch.js";
import { createWebToolController, __resetSharedSearchCacheForTests } from "../../tools/web/web-controller.js";
import { createWebSearchRunState } from "../../tools/web/web-search-state.js";
import { callParallelMcp, inspectParallelWeb, parallelFailure, parallelSessionId, PARALLEL_MCP_URL } from "../../tools/web/parallel-mcp.js";
import { parseParallelSearch } from "../../tools/web/search-providers/parallel.js";
const search = JSON.parse(readFileSync(new URL("./fixtures/parallel-search.json", import.meta.url)) as unknown as string);
const extract = JSON.parse(readFileSync(new URL("./fixtures/parallel-fetch.json", import.meta.url)) as unknown as string);
const target = extract.results[0].url;
const sandbox: any = { networkAllowsUrl: () => true, mergePolicies: (_a: any, b: any) => b };
const ctx: any = { sandbox, runId: "private-run-identifier" };
function transport(result: any = { structuredContent: search }, customize?: any, getStatus: any = 405) {
  const calls: any[] = [];
  const fetchImpl: any = vi.fn(async (url: any, init: any) => {
    expect(String(url)).toBe(PARALLEL_MCP_URL);
    expect(init.redirect).toBe("error");
    if (init.method === "GET") return new Response(null, { status: getStatus });
    const message = JSON.parse(init.body);
    if (message.method === "notifications/initialized") return new Response(new ReadableStream({
      async pull(controller: any) { await new Promise((resolve: any) => setTimeout(resolve, 1)); try { controller.close(); } catch { /* cancelled by SDK */ } },
    }), { status: 202 });
    let value;
    if (message.method === "initialize") value = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    else if (message.method === "tools/list") value = { tools: ["web_search", "web_fetch"].map((name: any) => ({ name, inputSchema: { type: "object" } })) };
    else {
      calls.push(message.params);
      const special = await customize?.(message, init);
      if (special) return special;
      value = { content: [], ...(typeof result === "function" ? result(message.params) : result) };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: value }), { headers: { "content-type": "application/json" } });
  });
  return { fetchImpl, calls };
}
function searchOptions(fetchImpl: any, extra: any = {}) { return { ctx, fetchImpl, searchConfig: { backend: "parallel" }, ...extra }; }
beforeEach(() => { __resetWebSearchThrottleForTests({ minSpacingMs: 0 }); __resetSharedSearchCacheForTests(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("Parallel Search MCP", () => {
  it("defaults to Parallel then local Ollama without probing keyless", async () => {
    const remote = transport({ isError: true, content: [{ type: "text", text: "Unavailable" }] });
    const fetchImpl: any = vi.fn((url: any, init: any) => String(url) === PARALLEL_MCP_URL ? remote.fetchImpl(url, init)
      : Promise.resolve(new Response(JSON.stringify({ results: [{ url: "https://example.com", title: "Search MCP", content: "Search MCP evidence" }] }))));
    const result = await performWebSearch({ query: "Search MCP" }, { ctx, fetchImpl });
    expect(result.outcome).toMatchObject({ backend: "ollama", attemptedBackends: ["parallel", "ollama"], requestsThisCall: 1 });
    expect(fetchImpl.mock.calls.map(([url]: any) => String(url))).toContain("http://127.0.0.1:11434/api/experimental/web_search");
    expect(fetchImpl.mock.calls.some(([url]: any) => /duckduckgo|startpage/.test(String(url)))).toBe(false);
  });
  it("shapes a goal and short keywords, preserves site paths only in the objective, and enforces domains", async () => {
    const row = (url: string) => ({ url, title: "A guide to autumn events", excerpts: ["Registration opens soon"], publish_date: null });
    const { fetchImpl, calls } = transport({ structuredContent: { search_id: "synthetic", results: [
      row("https://museum.example/visit"), row("https://closed.museum.example./visit"), row("https://elsewhere.example/visit"),
    ] } });
    const result = await performWebSearch({
      objective: "Find current autumn workshop times for families.",
      query: '("lantern painting" OR "paper folding") autumn workshops site:museum.example/education -site:closed.museum.example',
      domains: ["museum.example", "archive.example"],
      alternate_queries: ["museum family autumn craft calendar registration"],
    }, searchOptions(fetchImpl));
    const args = calls[0].arguments;
    expect(args.objective).toContain("Find current autumn workshop times for families.");
    expect(args.objective).toContain("museum.example/education");
    expect(args.objective).toContain("Avoid these domains: closed.museum.example.");
    expect(args.search_queries).toEqual(expect.arrayContaining([
      "lantern painting autumn workshops site:museum.example", "paper folding autumn workshops site:museum.example",
    ]));
    expect(args.search_queries.length).toBeLessThanOrEqual(5);
    expect(args.search_queries.every((q: string) => q.length <= 200 && !/["()]|\bOR\b|-site:|example\//u.test(q))).toBe(true);
    const envelope = JSON.parse(result.text);
    expect(envelope.coverage.actualQueries).toEqual(args.search_queries);
    expect(envelope.results.map((entry: any) => entry.url)).toEqual(["https://museum.example/visit"]);
  });
  it("uses domains parameters in the wire keywords and separates cache entries by objective", async () => {
    const { fetchImpl, calls } = transport({ structuredContent: { search_id: "synthetic", results: [{
      url: "https://museum.example/visit", title: "Family events", excerpts: ["Open Saturday"], publish_date: null,
    }] } });
    const controller = createWebToolController(searchOptions(fetchImpl));
    const params = { query: "museum lantern craft workshop", domains: ["museum.example", "archive.example"] };
    for (const objective of ["Find family craft schedules.", "Find material lists.", "Find material lists."]) {
      expect((await controller.search({ ...params, objective })).outcome.code).toBe("ok");
    }
    expect(calls.map(({ arguments: args }) => args.objective)).toEqual([
      expect.stringContaining("Find family craft schedules."), expect.stringContaining("Find material lists."),
    ]);
    expect(calls[0].arguments.search_queries).toEqual([
      "museum lantern craft workshop site:museum.example", "museum lantern craft workshop site:archive.example",
    ]);
    await controller.close();
  });
  it("bounds legacy queries at the keyword payload and preserves the optional key path", async () => {
    vi.stubEnv("TEST_PARALLEL_AUTH", "fixture-only-bearer");
    const { fetchImpl, calls } = transport();
    const parts = ["archive".repeat(50), "collection", "schedule", "opening", "museum", "family", "accessibility", "tickets"];
    const query = `"${parts.join(" ")}" OR guided tours schedules site:docs.parallel.ai/education`;
    const result = await performWebSearch({ query }, searchOptions(fetchImpl, {
      searchConfig: { backend: "parallel", parallel: { apiKeyEnv: "TEST_PARALLEL_AUTH" } },
    }));
    expect(result.outcome.code).toBe("ok");
    expect(calls).toHaveLength(1);
    expect(calls[0].arguments.search_queries.every((value: string) => value.length <= 200 && !/["()]|\bOR\b|site:[^ ]*\//u.test(value))).toBe(true);
    expect(calls[0].arguments.search_queries).toContain("guided tours schedules site:docs.parallel.ai");
    expect(calls[0].arguments.objective).toContain("docs.parallel.ai/education");
    for (const [url, init] of fetchImpl.mock.calls) {
      expect(String(url)).toBe(PARALLEL_MCP_URL);
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-only-bearer");
    }
    expect(JSON.stringify(result)).not.toContain("fixture-only-bearer");
  });
  const queryCases: Array<{
    name: string;
    args: Parameters<typeof performWebSearch>[0];
    keywords?: string[];
    code?: string;
    message?: RegExp;
    includedUrl?: string;
    objectiveIncludes?: string;
    objectiveOmits?: RegExp;
    lexical?: { accepted: string; rejected: string };
  }> = [
    { name: "Hindi combining marks", args: { query: '"हिंदी समाचार" आज' }, keywords: ["हिंदी समाचार आज"],
      lexical: { accepted: "हिंदी समाचार आज", rejected: "हेंदी समाचार आज" } },
    { name: "Thai combining marks", args: { query: "คู่มือ วาดภาพ วันนี้" }, keywords: ["คู่มือ วาดภาพ วันนี้"] },
    { name: "C#, C++, and .NET punctuation", args: { query: "C#, C++: .NET." }, keywords: ["C# C++ .NET"] },
    { name: "apostrophes and prices", args: { query: "McDonald's $19.99 menu" }, keywords: ["McDonald's $19.99 menu"] },
    { name: "double-hyphen flag", args: { query: "--ephemeral shell guide" }, keywords: ["--ephemeral shell guide"], objectiveIncludes: "--ephemeral" },
    { name: "single-hyphen word", args: { query: "garden guide -beginner" }, keywords: ["garden guide"], objectiveOmits: /beginner/u },
    { name: "standalone hyphen", args: { query: "garden - guide" }, keywords: ["garden guide"] },
    { name: "negated phrase", args: { query: 'python tutorial -"python 2"' }, keywords: ["python tutorial"],
      objectiveOmits: /python 2/u, lexical: { accepted: "Python tutorial", rejected: "Autumn festival" } },
    { name: "negated group and nested terms", args: { query: "python -(beginner OR (kids AND school)) tutorial" },
      keywords: ["python tutorial"], objectiveOmits: /beginner|kids|school/u },
    { name: "punctuation after site", args: { query: "lantern calendar site:museum.example," },
      keywords: ["lantern calendar site:museum.example"], includedUrl: "https://museum.example/visit" },
    { name: "site URL with path", args: { query: "lantern calendar site:https://museum.example/education" },
      keywords: ["lantern calendar site:museum.example"], includedUrl: "https://museum.example/visit", objectiveIncludes: "museum.example/education" },
    { name: "include and exclude URLs", args: { query: "lantern calendar", domains: ["https://museum.example/"], exclude_domains: ["https://closed.museum.example/"] },
      keywords: ["lantern calendar site:museum.example"], includedUrl: "https://museum.example/visit" },
    { name: "malformed inline domain", args: { query: "lantern calendar site:museum..example" }, code: "invalid_domains" },
    { name: "unsupported inline URL scheme", args: { query: "lantern calendar site:ftp://museum.example" }, code: "invalid_domains" },
    { name: "bare site operator as text", args: { query: "lantern calendar site: operator" }, keywords: ["lantern calendar site operator"] },
    { name: "top-level domain scope", args: { query: "lantern calendar site:.example" }, keywords: ["lantern calendar site:example"] },
    { name: "top-level domain entry", args: { query: "lantern calendar", domains: [".example"] }, keywords: ["lantern calendar site:example"] },
    { name: "quoted site", args: { query: 'site:"museum.example" lantern calendar' }, keywords: ["lantern calendar site:museum.example"], includedUrl: "https://museum.example/visit" },
    { name: "colon after site", args: { query: "site:museum.example: lantern calendar" }, keywords: ["lantern calendar site:museum.example"], includedUrl: "https://museum.example/visit" },
    { name: "possessive site", args: { query: "site:museum.example's calendar" }, keywords: ["calendar site:museum.example"], includedUrl: "https://museum.example/visit" },
    { name: "single-letter flags", args: { query: "gcc -O2 vs -O3 python -m venv" }, keywords: ["gcc -O2 vs -O3 python -m", "-O2 vs -O3 python -m venv"] },
    { name: "negative number", args: { query: "convert -40 celsius" }, keywords: ["convert -40 celsius"] },
    { name: "short excluded word", args: { query: "jaguar habitat -car" }, keywords: ["jaguar habitat"], objectiveOmits: /\bcar\b/u },
    { name: "excluded group of sites", args: { query: "lantern calendar -(site:elsewhere.example OR site:closed.example)" }, keywords: ["lantern calendar"], includedUrl: "https://museum.example/visit" },
    { name: "malformed site in an excluded group", args: { query: "lantern calendar -(site:museum..example)" }, code: "invalid_domains" },
    { name: "malformed include entry after a valid one", args: { query: "lantern calendar", domains: ["museum.example", "https://"] }, code: "invalid_domains" },
    { name: "malformed exclude entry", args: { query: "lantern calendar", exclude_domains: ["www..museum.example"] }, code: "invalid_domains" },
    { name: "oversize keyword cannot be sent intact", args: { query: "m".repeat(201) }, code: "invalid_query" },
    { name: "exclusion-only query has no searchable terms", args: { query: "-site:museum.example" }, code: "invalid_query" },
    { name: "wordless alternate", args: { query: "lantern calendar", alternate_queries: ["site:museum.example"] }, keywords: ["lantern calendar"] },
    { name: "contradictory alternate", args: { query: "lantern calendar site:museum.example", alternate_queries: ["bus schedules site:elsewhere.example"] },
      keywords: ["lantern calendar site:museum.example"] },
    { name: "contradictory primary", args: { query: "lantern calendar site:museum.example -site:museum.example" }, code: "invalid_query", message: /exclude every host/u },
    { name: "site-only primary", args: { query: "site:museum.example" }, keywords: ["site:museum.example"] },
  ];
  it("keeps SearXNG results whose excerpts omit the quoted phrase", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ results: [{ url: "https://museum.example/visit", title: "Opening hours", content: "Tickets" }] }));
    const result = await performWebSearch({ query: '"lantern calendar"' }, searchOptions(fetchImpl, { searchConfig: { backend: "searxng", endpoint: "http://127.0.0.1:8088" } }));
    expect(JSON.parse(result.text).results.map((entry: any) => entry.url)).toEqual(["https://museum.example/visit"]);
  });
  it("does not veto a result that matches only an OR alternative beyond the expansion cap", async () => {
    const query = Array.from({ length: 20 }, (_, index) => `topic${String.fromCharCode(97 + index)}`).join(" OR ");
    const result = await performWebSearch({ query }, searchOptions(async () => new Response(
      '<div class="result"><a class="result__a" href="https://museum.example/t">topict</a></div>'), { searchConfig: { backend: "duckduckgo" } }));
    expect(JSON.parse(result.text).results).toHaveLength(1);
  });
  it("sends the primary query's inline host scope with an alternate", async () => {
    const queries: string[] = [];
    const fetchImpl = async (url: any, init: any) => {
      queries.push(new URL(String(url)).searchParams.get("q") ?? new URLSearchParams(String(init?.body ?? "")).get("q") ?? "");
      return new Response(JSON.stringify({ results: [] }));
    };
    await performWebSearch({ query: "lantern calendar site:museum.example", alternate_queries: ["festival dates", "bus times site:elsewhere.example"] },
      searchOptions(fetchImpl, { searchConfig: { backend: "searxng", endpoint: "http://127.0.0.1:8088" } }));
    // The contradictory second alternate can match no host, so it is never sent.
    expect(queries).toEqual(["lantern calendar site:museum.example", "festival dates (site:museum.example)"]);
  });
  it.each(queryCases)("shapes or refuses $name before sending malformed queries", async ({ args, code, message, keywords, includedUrl, objectiveIncludes, objectiveOmits, lexical }) => {
    const row = (url: string) => ({ url, title: "A visitor guide", excerpts: ["Hours and tickets"], publish_date: null });
    const { fetchImpl, calls } = transport({ structuredContent: { search_id: "synthetic", results: [
      row("https://museum.example/visit"), row("https://elsewhere.example/visit"),
      // The plain site-scope cases also allow subdomains; the explicit URL exclusion does not.
      ...(args.exclude_domains ? [row("https://closed.museum.example/visit")] : []),
    ] } });
    const coordinator = { acquire: vi.fn(async () => ({ complete: vi.fn() })) };
    const result = await performWebSearch(args, searchOptions(fetchImpl, { coordinator }));
    if (code) {
      expect(result.outcome).toMatchObject({ code, requestsThisCall: 0, dispatchesUsed: 0 });
      if (message) expect(result.text).toMatch(message);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(coordinator.acquire).not.toHaveBeenCalled();
      return;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].arguments.search_queries).toEqual(keywords);
    if (objectiveIncludes) expect(calls[0].arguments.objective).toContain(objectiveIncludes);
    if (objectiveOmits) expect(calls[0].arguments.objective).not.toMatch(objectiveOmits);
    if (includedUrl) expect(JSON.parse(result.text).results.map((entry: any) => entry.url)).toEqual([includedUrl]);
    if (lexical) {
      const raw = await performWebSearch(args, searchOptions(async () => new Response(`
        <div class="result"><a class="result__a" href="https://garden.example/a">${lexical.accepted}</a></div>
        <div class="result"><a class="result__a" href="https://garden.example/b">${lexical.rejected}</a></div>`), { searchConfig: { backend: "duckduckgo" } }));
      expect(JSON.parse(raw.text).results.map((entry: any) => entry.url)).toEqual(["https://garden.example/a"]);
    }
  });
  it("falls back from anonymous lockout to advisory-country Codex without a lexical veto", async () => {
    const { fetchImpl, calls } = transport({ isError: true, content: [{ type: "text", text: "Rate limit exceeded" }] });
    const codexSearch = vi.fn(async (_query, options) => {
      options.claimRequest();
      return { ok: true, backend: "codex", results: [{ url: "https://museum.example/events", title: "Events", snippet: "See our calendar" }] };
    });
    const state = createWebSearchRunState({});
    const options = searchOptions(fetchImpl, { searchState: state, codexSearch, searchConfig: { backend: ["parallel", "codex"] } });
    const query = '"lantern painting" OR "paper folding" -site:closed.museum.example';
    for (const word of ["museum", "gallery"]) {
      const result = await performWebSearch({ query: `${word} ${query}`, country: "gb" }, options);
      expect(result.outcome).toMatchObject({ code: "ok", backend: "codex", requestsThisCall: 1, filterSupport: { country: "advisory" } });
      expect(result.outcome.providerAttempts).toContainEqual(expect.objectContaining({ backend: "parallel", code: "rate_limited", disposition: "deferred_for_run" }));
    }
    expect(calls).toHaveLength(1);
    expect(codexSearch).toHaveBeenNthCalledWith(1, `museum ${query}`, expect.objectContaining({ country: "GB" }));
    expect(codexSearch).toHaveBeenCalledTimes(2);
  });
  it.each(["rate_limited", "access_challenge"])("keeps an out-of-domain answer distinct from a %s fallback", async (code) => {
    const { fetchImpl } = transport();
    const codexSearch = vi.fn(async () => ({ ok: false, backend: "codex", code, rateLimited: code === "rate_limited", retryAfterMs: 120_000 }));
    const result = await performWebSearch({ query: "wooden toy workshop schedule", domains: ["museum.example"] },
      searchOptions(fetchImpl, { codexSearch, searchConfig: { backend: ["parallel", "codex"] } }));
    const output = JSON.parse(result.text);
    expect(output.code).toBe("no_results");
    expect(output.summary).toContain("parallel returned no results within the requested domains");
    expect(output.summary).not.toContain("Do not sleep or retry WebSearch");
    expect(output.coverage).toMatchObject({ retryInRun: true, nextAction: "refine_query" });
    expect(output.coverage).not.toHaveProperty("retryAt");
    expect(output.coverage.providerAttempts).toEqual([
      expect.objectContaining({ backend: "parallel", code: "no_in_domain_results", disposition: "answered" }),
      expect.objectContaining({ backend: "codex", code, disposition: code === "rate_limited" ? "deferred_for_run" : "advanced" }),
    ]);
  });
  it("parses observed structured content, with JSON text fallback only", () => {
    expect(parseParallelSearch({ structuredContent: search })).toHaveLength(10);
    expect(parseParallelSearch({ content: [{ type: "text", text: JSON.stringify(search) }] })).toHaveLength(10);
    for (const response of [{ content: [] }, { structuredContent: {}, content: [{ type: "text", text: JSON.stringify(search) }] }, { structuredContent: { search_id: "s", results: [{ url: "bad" }] } }]) {
      expect(() => parseParallelSearch(response)).toThrow();
    }
  });
  it("batches primary/alternate keywords once, claims one answer, and hashes the run id", async () => {
    const { fetchImpl, calls } = transport();
    const result = await performWebSearch({ query: '"Search MCP"', alternate_queries: ["parallel MCP", "site:docs.parallel.ai MCP"], limit: 10, language: "en", country: "pl", time_range: "year" }, searchOptions(fetchImpl));
    expect(result.outcome).toMatchObject({ status: "ok", backend: "parallel", requestsThisCall: 1, dispatchesUsed: 1, filterSupport: { language: "advisory", country: "advisory", timeRange: "advisory" } as any });
    expect(calls).toHaveLength(1);
    expect(calls[0].arguments.search_queries).toEqual(["Search MCP", "parallel MCP", "MCP site:docs.parallel.ai"]);
    expect(calls[0].arguments.objective).toContain("Prefer search results localized for country PL.");
    expect(calls[0].arguments.session_id).toBe(`mono-${createHash("sha256").update(ctx.runId).digest("hex")}`);
    const searchPayload = JSON.parse(result.text);
    expect(searchPayload).toMatchObject({ tool: "WebSearch", status: "ok" });
    expect(searchPayload.results.length).toBeGreaterThan(0);
    expect(searchPayload.results.some((entry: any) => entry.published === "2025-07-14")).toBe(true);
  });
  it("declares operator domain support: site: reaches search_queries and is reported", async () => {
    const { fetchImpl, calls } = transport();
    const result = await performWebSearch({ query: "site:docs.parallel.ai Search MCP" }, searchOptions(fetchImpl));
    expect(result.outcome).toMatchObject({ status: "ok", backend: "parallel",
      filterSupport: { domains: "operator", language: "not_requested", country: "not_requested", timeRange: "not_requested" } as any });
    expect(calls[0].arguments.search_queries).toEqual(["Search MCP site:docs.parallel.ai"]);
    expect(calls[0].arguments.objective).toContain("Prefer these domains: docs.parallel.ai.");
    const payload = JSON.parse(result.text);
    expect(payload.coverage.filterSupport.domains).toBe("operator");
    expect(payload.coverage.requestedFilters).toMatchObject({ domains: ["docs.parallel.ai"] });
    expect(payload.coverage.requestedFilters.note).toContain("site: operators");
  });
  it("reports domain constraints on an empty answer instead of degrading silently", async () => {
    const { fetchImpl } = transport();
    const result = await performWebSearch({ query: "site:elsewhere.example Search MCP" }, searchOptions(fetchImpl));
    expect(result).toMatchObject({ error: false, outcome: { code: "no_results" } });
    const payload = JSON.parse(result.text);
    expect(payload.coverage.filterSupport).toMatchObject({ domains: "operator" });
    expect(payload.coverage.requestedFilters).toMatchObject({ domains: ["elsewhere.example"] });
  });
  it("counts a genuine empty answer once and never replays the batch for alternates", async () => {
    const { fetchImpl, calls } = transport({ structuredContent: { ...search, results: [] } });
    const result = await performWebSearch({ query: "nothing", alternate_queries: ["nothing else"] }, searchOptions(fetchImpl));
    expect(result.outcome).toMatchObject({ code: "no_results", requestsThisCall: 1 });
    expect(calls).toHaveLength(1);
  });
  it.each([
    ["malformed", { structuredContent: { results: null } }, "backend_unavailable"],
    ["MCP error", { isError: true, content: [{ type: "text", text: "private response sentinel" }] }, "backend_unavailable"],
    ["MCP HTTP 429", { isError: true, content: [{ type: "text", text: "HTTP 429 sentinel" }] }, "rate_limited"],
    ["MCP non-status 1429", { isError: true, content: [{ type: "text", text: "HTTP 1429 sentinel" }] }, "backend_unavailable"],
    ["MCP rate limit", { isError: true, content: [{ type: "text", text: "Rate limit exceeded sentinel" }] }, "rate_limited"],
  ])("refunds %s without leaking response material", async (_label: any, response: any, code: any) => {
    const { fetchImpl } = transport(response);
    const result = await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl));
    expect(result.outcome).toMatchObject({
      status: code === "rate_limited" ? "blocked" : "error",
      code,
      requestsThisCall: 0,
      dispatchesUsed: 1,
    });
    expect(result.text).not.toContain("sentinel");
    expect(JSON.stringify(result.outcome)).not.toContain("sentinel");
  });
  it.each([true, false])("maps HTTP 429 to cooldown and refunds without reconnecting on a later call (transport=%s)", async (http: any) => {
    const { fetchImpl } = http
      ? transport(undefined, () => new Response("sentinel", { status: 429, headers: { "retry-after": "120" } }))
      : transport({ isError: true, content: [{ type: "text", text: "HTTP 429" }] });
    const state = createWebSearchRunState({});
    const options: any = searchOptions(fetchImpl, { searchState: state });
    expect((await performWebSearch({ query: "Search MCP" }, options)).outcome).toMatchObject({ code: "rate_limited", requestsThisCall: 0, retryAfterMs: http ? 120000 : 60000 });
    const count = fetchImpl.mock.calls.length;
    expect((await performWebSearch({ query: "Search MCP again" }, options)).outcome.code).toBe("rate_limited");
    expect(fetchImpl).toHaveBeenCalledTimes(count);
  });
  it.each([["HTTP 429", "rate_limited"], ["status (429)", "rate_limited"], ["HTTP 1429", "backend_unavailable"], ["HTTP 4290", "backend_unavailable"]])("classifies bounded status tokens without exposing %s", (message: any, code: any) => {
    const result = parallelFailure(new Error(`${message} private sentinel`));
    expect(result.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain("sentinel");
  });
  it("gates the endpoint before connecting, and claims no budget on sandbox denial", async () => {
    const fetchImpl: any = vi.fn();
    const result = await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl, { ctx: { sandbox: { ...sandbox, networkAllowsUrl: () => false } as any } as unknown as import("../../tools/shared/tool-context.js").ToolContext }));
    expect(result.outcome).toMatchObject({ code: "network_denied", dispatchesUsed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("refuses an exhausted budget before opening the MCP connection", async () => {
    const state = createWebSearchRunState({ maxRequestsPerRun: 1 }); state.requestsUsed = 1;
    const fetchImpl: any = vi.fn();
    const result = await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl, { searchState: state }));
    expect(result.outcome.code).toBe("search_budget_exhausted"); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("rejects redirects and missing credentials before connecting", async () => {
    const { fetchImpl } = transport(undefined, () => new Response(null, { status: 307, headers: { location: "https://other.example" } }));
    expect((await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl))).outcome.code).toBe("backend_unavailable");
    const missing = vi.fn();
    const result = await performWebSearch({ query: "Search MCP" }, searchOptions(missing, { searchConfig: { backend: "parallel", parallel: { apiKeyEnv: "MISSING_TEST_PARALLEL_KEY" } } }));
    expect(result.outcome.code).toBe("invalid_parallel_config"); expect(missing).not.toHaveBeenCalled();
  });
  it("enforces cumulative streaming byte ceilings and closes SDK ownership", async () => {
    const closed = vi.spyOn(Client.prototype, "close");
    const transportClosed = vi.spyOn(StreamableHTTPClientTransport.prototype, "close");
    const { fetchImpl } = transport(undefined, () => new Response(new ReadableStream({ start(controller: any) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)); controller.close(); } }), { headers: { "content-type": "application/json" } }));
    expect((await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl))).outcome).toMatchObject({ code: "response_too_large", requestsThisCall: 0 });
    expect(closed).toHaveBeenCalled(); expect(transportClosed).toHaveBeenCalled();
  });
  it.each([405, 404, 400, 403])("tolerates optional auxiliary GET HTTP %s while POST succeeds", async (status: any) => {
    const { fetchImpl } = transport(undefined, undefined, status);
    expect((await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl))).outcome.code).toBe("ok");
  });
  it("keeps the POST alive when an open auxiliary GET stream errors mid-read", async () => {
    const postStarted = Promise.withResolvers();
    const getFailed = Promise.withResolvers();
    const originalConnect = Client.prototype.connect;
    vi.spyOn(Client.prototype, "connect").mockImplementation(function (this: Client, ...args: Parameters<typeof originalConnect>) {
      this.onerror = (error: any) => { if (error.message.includes("auxiliary read sentinel")) getFailed.resolve(); };
      return originalConnect.apply(this, args);
    });
    const remote = transport(undefined, async (_message: any, init: any) => {
      postStarted.resolve();
      await getFailed.promise;
      init.signal.throwIfAborted();
    });
    const fetchImpl: any = vi.fn((url: any, init: any) => init.method !== "GET" ? remote.fetchImpl(url, init)
      : Promise.resolve(new Response(new ReadableStream({
        start(controller: any) { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")); },
        async pull(controller: any) { await postStarted.promise; controller.error(new Error("auxiliary read sentinel")); },
      }), { headers: { "content-type": "text/event-stream" } })));
    const result = await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl));
    expect(result.outcome).toMatchObject({ code: "ok", backend: "parallel", requestsThisCall: 1 });
    expect(remote.calls).toHaveLength(1);
    expect(fetchImpl.mock.calls.filter(([, init]: any) => init.method === "GET")).toHaveLength(1);
  });
  it("accepts bounded SSE tool responses through the real SDK parser", async () => {
    const { fetchImpl } = transport(undefined, (message: any) => new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { content: [], structuredContent: search } })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
    expect((await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl))).outcome.code).toBe("ok");
  });
  it("propagates abort and closes a blocked transport", async () => {
    const controller = new AbortController();
    const closed = vi.spyOn(Client.prototype, "close");
    const { fetchImpl } = transport(undefined, async (_message: any, init: any) => {
      controller.abort();
      init.signal.throwIfAborted();
    });
    const result = await performWebSearch({ query: "Search MCP" }, searchOptions(fetchImpl, { signal: controller.signal }));
    expect(result.outcome.code).toBe("aborted"); expect(closed).toHaveBeenCalled();
  });
  it("memoizes anonymous run sessions, but does not share across run states", () => {
    const a = {}, b = {};
    expect(parallelSessionId({}, a)).toBe(parallelSessionId({}, a));
    expect(parallelSessionId({}, a)).not.toBe(parallelSessionId({}, b));
    expect(parallelSessionId({}, a)).toMatch(/^mono-[a-f0-9]{64}$/);
  });
  it("probes tools/list only, with endpoint gating", async () => {
    const { fetchImpl, calls } = transport();
    expect(await inspectParallelWeb({ sandbox, fetchImpl })).toEqual({ ok: true, reason: "tools_advertised" });
    expect(calls).toHaveLength(0);
    const denied = vi.fn();
    expect(await inspectParallelWeb({ sandbox: { networkAllowsUrl: () => false } as any, fetchImpl: denied })).toEqual({ ok: false, reason: "network_denied" });
    expect(denied).not.toHaveBeenCalled();
  });
});

describe("Parallel WebFetch", () => {
  it.each([
    ["url", "unusable_content"], ["title", "unusable_content"], ["empty", "unusable_content"],
    ["challenge", "access_challenge"],
  ])("rejects remote %s non-evidence", async (kind: any, code: any) => {
    const remoteUrl = "https://example.test/hotel/harbor-lodge";
    const title = "Harbor Lodge";
    const full_content = kind === "url" ? remoteUrl : kind === "title" ? `# ${title}` : kind === "empty" ? " "
      : "Show us your human side. We can't tell if you're a human or a bot.";
    const { fetchImpl } = transport({ structuredContent: { extract_id: "fixture", errors: [],
      results: [{ url: remoteUrl, title, full_content, excerpts: [] }] } });
    const result = await performWebFetch({ url: remoteUrl }, { ctx, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result).toMatchObject({ error: true, outcome: { code } });
  });
  it.each(["&nbsp;&nbsp;", "&#160;&#xA0;", "title-url", "url-title"])("rejects remote encoded or combined non-evidence: %s", async (content: any) => {
    const remoteUrl = "https://example.test/hotel/harbor-lodge";
    const title = "Harbor Lodge";
    const full_content = content === "title-url" ? `${title} ${remoteUrl}`
      : content === "url-title" ? `${remoteUrl} ... ${title}` : content;
    const { fetchImpl } = transport({ structuredContent: { extract_id: "fixture", errors: [],
      results: [{ url: remoteUrl, title, full_content, excerpts: [] }] } });
    const result = await performWebFetch({ url: remoteUrl }, { ctx, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result).toMatchObject({ error: true, outcome: { code: "unusable_content" } });
  });
  it("advances after total HTML parser failure with render disabled", async () => {
    const remote = transport({ structuredContent: extract });
    const fetchImpl: any = vi.fn((url: any, init: any) => String(url) === PARALLEL_MCP_URL ? remote.fetchImpl(url, init)
      : Promise.resolve(new Response('<html><body><script>hydrate()</script></body></html>', { headers: { "content-type": "text/html" } })));
    const result = await performWebFetch({ url: target, render: "never" }, { ctx, fetchImpl, fetchConfig: { provider: ["local", "parallel"] } });
    expect(result.outcome).toMatchObject({ backend: "parallel", attemptedProviders: ["local", "parallel"], fallbackUsed: true });
  });
  it.each([true, false])("prefers full content or explicitly marks excerpts (full=%s)", async (full: any) => {
    const data = { ...extract, results: [{ ...extract.results[0], full_content: full ? "# Complete\nFull content evidence" : null }] };
    const { fetchImpl, calls } = transport({ structuredContent: data });
    const result = await performWebFetch({ url: target, format: "text" }, { ctx, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result.outcome).toMatchObject({
      status: full ? "ok" : "partial",
      backend: "parallel",
      excerptsOnly: !full,
    });
    const fetchPayload = JSON.parse(result.text);
    expect(fetchPayload).toMatchObject({ tool: "WebFetch", status: full ? "ok" : "partial" });
    expect(fetchPayload.content).toContain(full ? "Full content evidence" : "Search MCP");
    if (!full) expect(fetchPayload.summary).toContain("excerpts only");
    expect(result.text.includes("[excerpts only]")).toBe(!full);
    expect(calls[0].arguments).toMatchObject({ urls: [target], full_content: true });
  });
  it.each([{ format: "raw" }, { headers: { Accept: "text/plain" } }, { render: "auto" }, { render: "always" }, { include_links: true }])("rejects unsupported options before network: %j", async (params: any) => {
    const fetchImpl: any = vi.fn();
    const result = await performWebFetch({ url: target, ...params }, { ctx, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result.outcome.code).toBe("unsupported_parameter"); expect(result.text).toContain(Object.keys(params)[0]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([target, PARALLEL_MCP_URL])("gates both target and endpoint: %s", async (denied: any) => {
    const fetchImpl: any = vi.fn();
    const result = await performWebFetch({ url: target }, { ctx: { sandbox: { ...sandbox, networkAllowsUrl: (_p: any, url: any) => url !== denied } as any } as unknown as import("../../tools/shared/tool-context.js").ToolContext, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result.outcome.code).toBe("network_denied"); expect(fetchImpl).not.toHaveBeenCalled();
  });
  it("preserves extraction errors[] HTTP status without echoing error bodies", async () => {
    const { fetchImpl } = transport({ structuredContent: { ...extract, results: [], errors: [{ url: target, error_type: "http_error", http_status_code: 503, content: "private sentinel" }] } });
    const result = await performWebFetch({ url: target }, { ctx, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result.outcome).toMatchObject({ code: "http_503", statusCode: 503, retryable: true });
    expect(result.text).not.toContain("sentinel");
  });
  it.each(["unusable_content", "http_503"])("advances from local %s in an explicit chain", async (code: any) => {
    const remote = transport({ structuredContent: extract });
    const local = code === "unusable_content" ? '<html><body><div id="root">Loading</div><script src="/one.js"></script><script src="/two.js"></script><script>window.__NEXT_DATA__={}</script></body></html>' : "unavailable";
    const fetchImpl: any = vi.fn((url: any, init: any) => String(url) === PARALLEL_MCP_URL ? remote.fetchImpl(url, init) : Promise.resolve(new Response(local, { status: code === "http_503" ? 503 : 200, headers: { "content-type": "text/html" } })));
    const result = await performWebFetch({ url: target }, { ctx, fetchImpl, retryDelaysMs: [], fetchConfig: { provider: ["local", "parallel"] } });
    // The shared fetch fixture carries excerpts only, so the rescued chain is
    // honestly partial rather than full success.
    expect(result.outcome).toMatchObject({ status: "partial", backend: "parallel", attemptedProviders: ["local", "parallel"], fallbackUsed: true });
    expect(JSON.parse(result.text)).toMatchObject({ tool: "WebFetch", status: "partial" });
  });
  it.each(["authentication_required", "network_denied", "aborted"])("never falls through terminal local %s", async (code: any) => {
    const signal = new AbortController();
    if (code === "aborted") signal.abort();
    const fetchImpl: any = vi.fn(async () => new Response("Authentication required. Sign in to continue.", { status: 401, headers: { "content-type": "text/plain" } }));
    const context = code === "network_denied" ? { sandbox: { ...sandbox, networkAllowsUrl: () => false } as any } : ctx;
    const result = await performWebFetch({ url: target }, { ctx: context as unknown as import("../../tools/shared/tool-context.js").ToolContext, signal: signal.signal, fetchImpl, retryDelaysMs: [], fetchConfig: { provider: ["local", "parallel"] } });
    expect(result.outcome.code).toBe(code);
    expect(fetchImpl.mock.calls.some(([url]: any) => String(url) === PARALLEL_MCP_URL)).toBe(false);
  });
  it("uses local for incompatible options, even when Parallel is first", async () => {
    const fetchImpl: any = vi.fn(async () => new Response("raw evidence", { headers: { "content-type": "text/plain" } }));
    const result = await performWebFetch({ url: target, format: "raw" }, { ctx, fetchImpl, fetchConfig: { provider: ["parallel", "local"] } });
    expect(result.outcome).toMatchObject({ status: "ok", backend: "http", attemptedProviders: ["local"] });
    expect(String(fetchImpl!.mock.calls[0][0])).toBe(target);
  });
  it("shares a run session across search/fetch and fetch continuation, while key rotation invalidates caches", async () => {
    vi.stubEnv("TEST_PARALLEL_KEY", "first-secret");
    const { fetchImpl, calls } = transport((params: any) => ({ structuredContent: params.name === "web_search" ? search : extract }));
    const controller = createWebToolController({ ctx: { sandbox } as unknown as import("../../tools/shared/tool-context.js").ToolContext, fetchImpl, searchConfig: { backend: "parallel", parallel: { apiKeyEnv: "TEST_PARALLEL_KEY" } }, fetchConfig: { provider: "parallel", parallel: { apiKeyEnv: "TEST_PARALLEL_KEY" } } });
    await controller.search({ query: "Search MCP" });
    await controller.fetch({ url: target, max_lines: 2 });
    await controller.fetch({ url: target, start_line: 3, max_lines: 2 });
    expect(calls).toHaveLength(2);
    expect(calls[0].arguments.session_id).toBe(calls[1].arguments.session_id);
    vi.stubEnv("TEST_PARALLEL_KEY", "second-secret");
    await controller.search({ query: "Search MCP" });
    await controller.fetch({ url: target });
    expect(calls).toHaveLength(4);
    await controller.close();
  });
  it("enforces the fetch transport ceiling", async () => {
    const { fetchImpl } = transport(undefined, () => new Response(new Uint8Array(20 * 1024 * 1024 + 1), { headers: { "content-type": "application/json" } }));
    const result = await performWebFetch({ url: target }, { ctx, fetchImpl, fetchConfig: { provider: "parallel" } });
    expect(result.outcome.code).toBe("response_too_large");
  });
});

declare global {
  interface PromiseConstructor {
    withResolvers<T = unknown>(): { promise: Promise<T>; resolve: (value?: T) => void; reject: (reason?: unknown) => void };
  }
}
