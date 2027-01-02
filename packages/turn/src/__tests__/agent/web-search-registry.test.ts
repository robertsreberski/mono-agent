import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { performWebSearch, __resetWebSearchThrottleForTests } from "../../tools/web/web-search.js";
import { registerSearchProvider, webSearchProviders } from "../../tools/web/search-providers/registry.js";
import { claimWebSearchRequest } from "../../tools/web/web-search-state.js";
import { createToolContext } from "../../tools/shared/tool-context.js";

const ctx: any = createToolContext();

const cleanup: any[] = [];
beforeEach(() => __resetWebSearchThrottleForTests({ minSpacingMs: 0 }));
afterEach(() => { cleanup.splice(0).forEach((fn: any) => fn()); __resetWebSearchThrottleForTests(); });
function register(name: any, search: any, overrides: any = {}) {
  cleanup.push(registerSearchProvider({
    name, configure: () => ({ value: {} }), eligibility: () => true,
    admission: () => ({ kind: name, key: name, processPolicy: "endpoint" }),
    networkTargets: () => ["https://example.com"], batchesQueries: false, relevance: "ranked",
    filterSupport: { language: "advisory", timeRange: "advisory", country: "unsupported" } as any, search,
    ...overrides,
  }));
}
describe("source-level search registry", () => {
  it("keeps ranked results even when neither exact phrases nor keywords appear in their excerpts", async () => {
    const search = vi.fn(async (_query, options) => {
      claimWebSearchRequest(options.searchState, "test-ranked", options.callClaims);
      return { ok: true, backend: "test-ranked", results: [{ url: "https://events.example/announcements", title: "September program", snippet: "See page seven" }] };
    });
    register("test-ranked", search, { relevance: "ranked" });
    const result = await performWebSearch({ query: '"lantern workshop" OR "paper sculpture"' }, { ctx, searchConfig: { backend: "test-ranked" } });
    expect(JSON.parse(result.text).results).toEqual([expect.objectContaining({ url: "https://events.example/announcements" })]);
  });
  it("checks alternate wording and OR branches in raw HTML, without accepting unrelated rows", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const query = new URL(String(url)).searchParams.get("q");
      return new Response(query === 'museum opening hours' ? '<html></html>' : `
        <div class="result"><a class="result__a" href="https://garden.example/program">Festival origami class</a></div>
        <div class="result"><a class="result__a" href="https://garden.example/unrelated">Origami class</a></div>
        <div class="result"><a class="result__a" href="https://garden.example/weather">Weather forecasts</a></div>`);
    });
    const result = await performWebSearch({ query: "museum opening hours", alternate_queries: ['festival ("lantern painting" OR "origami class")'] },
      { ctx, searchConfig: { backend: "duckduckgo" }, fetchImpl });
    expect(JSON.parse(result.text).results.map((entry: any) => entry.url)).toEqual(["https://garden.example/program"]);
  });

  it("declares a domains filter mechanism for every registered provider", () => {
    expect(webSearchProviders.size).toBeGreaterThan(0);
    for (const provider of webSearchProviders.values()) {
      expect(["operator", "unverified"]).toContain(provider.filterSupport.domains);
    }
    // Parallel honours site: inside search_queries server-side (verified live).
    // Codex is model-mediated through an unpublished server-side search tool
    // and SearXNG support belongs to each deployment's configured upstreams,
    // so neither claims operator support; Ollama documents only a raw query.
    expect(webSearchProviders.get("parallel")?.filterSupport.domains).toBe("operator");
    expect(webSearchProviders.get("duckduckgo")?.filterSupport.domains).toBe("operator");
    expect(webSearchProviders.get("codex")?.filterSupport.domains).toBe("unverified");
    expect(webSearchProviders.get("searxng")?.filterSupport.domains).toBe("unverified");
    expect(webSearchProviders.get("ollama")?.filterSupport.domains).toBe("unverified");
  });  it("executes a newly registered provider without editing the chain", async () => {
    register("fake", (query: any, options: any) => {
      claimWebSearchRequest(options.searchState, "fake", options.callClaims);
      return { ok: true, backend: "fake", results: [{ url: "https://example.com", title: query, snippet: "evidence", backend: "fake" }] };
    });
    const result = await performWebSearch({ query: "registry evidence" }, { ctx, searchConfig: { backend: "fake" } });
    expect(result.outcome).toMatchObject({ status: "ok", backend: "fake", requestsThisCall: 1 });
  });
  it("falls through a failing registered provider to a virtual group", async () => {
    register("fake-fail", () => ({ ok: false, backend: "fake-fail", retryable: true, message: "Unavailable" }));
    const fetchImpl: any = vi.fn(async () => new Response('<div class="result"><a class="result__a" href="https://example.com">Registry evidence</a></div>'));
    const result = await performWebSearch({ query: "registry evidence" }, { ctx, searchConfig: { backend: ["fake-fail", "keyless"] }, fetchImpl });
    expect(result.outcome).toMatchObject({ status: "ok", backend: "duckduckgo", attemptedBackends: ["fake-fail", "keyless"], fallbackUsed: true });
  });

  it("centrally rejects a declared unsupported country before admission, search, or budget", async () => {
    const admission = vi.fn(() => ({ kind: "fake-countryless", key: "fake-countryless", processPolicy: "endpoint" }));
    const search = vi.fn();
    register("fake-countryless", search, { admission });
    const result = await performWebSearch({ query: "registry evidence", country: "PL" }, {
      ctx, searchConfig: { backend: "fake-countryless" },
    });
    expect(result).toMatchObject({ error: true, outcome: {
      code: "unsupported_country_filter", requestsUsed: 0, requestsThisCall: 0, dispatchesUsed: 0,
      providerAttempts: [{ backend: "fake-countryless", code: "unsupported_country_filter", requests: 0 }],
    } });
    expect(admission).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("advances from a registered country-unsupported provider to a capable provider", async () => {
    const admission = vi.fn();
    const search = vi.fn();
    register("fake-countryless-chain", search, { admission });
    const fetchImpl: any = vi.fn(async () => new Response('<div class="result"><a class="result__a" href="https://example.com">Registry evidence</a></div>'));
    const result = await performWebSearch({ query: "registry evidence", country: "PL" }, {
      ctx, searchConfig: { backend: ["fake-countryless-chain", "duckduckgo"] }, fetchImpl,
    });
    expect(result.outcome).toMatchObject({
      status: "ok", backend: "duckduckgo", requestsUsed: 1, dispatchesUsed: 1,
      providerAttempts: [{ backend: "fake-countryless-chain", code: "unsupported_country_filter", requests: 0 }],
    });
    expect(admission).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(new URL(fetchImpl!.mock.calls[0][0]).searchParams.get("kl")).toBe("pl-pl");
  });
});
