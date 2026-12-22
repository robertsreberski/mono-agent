import { describe, expect, it } from "vitest";
import { aggregateBilling, exactCatalogRatesReference } from "../../execution/pi/billing.js";
import { estimateCost } from "../../telemetry/cost.js";

// Linear public catalog rows (no request-size tiers, no cache-write charge).
const linear = "google:gemini-2.5-flash";
const sample = { input: 600, output: 300, cacheRead: 400, cacheWriteReported: false };

describe("aggregateBilling: one external CLI run priced like a request", () => {
  it("prices measured usage at the applicable linear rates instead of a subscription's absent price", () => {
    const priced = aggregateBilling(sample, { reference: linear });
    expect(priced).toEqual({ cost: estimateCost({ model: linear, inputTokens: 600, outputTokens: 300, cachedTokens: 400 }), pricedAs: linear });
    expect(priced.cost).toBeGreaterThan(0);
  });

  it("lets a positive reported price win and keeps a measured zero-token run at $0", () => {
    expect(aggregateBilling({ ...sample, reportedCostUsd: 0.5 }, { reference: linear })).toEqual({ cost: 0.5 });
    expect(aggregateBilling({ input: 0, output: 0, cacheRead: 0, cacheWriteReported: false }, {})).toEqual({ cost: 0 });
  });

  it("is unknown without rates, with request-size tiers, or with an unpriced reference", () => {
    expect(aggregateBilling(sample, {})).toEqual({ cost: null });
    expect(aggregateBilling(sample, { reference: "google:gemini-3.1-pro-preview" })).toEqual({ cost: null });
    expect(aggregateBilling(sample, { reference: "faux:synthetic-unpriced" })).toEqual({ cost: null });
    // One request at a time, a tiered tariff applies exactly as it does for a Pi request.
    const request = aggregateBilling({ ...sample, granularity: "request" }, { reference: "google:gemini-3.1-pro-preview" });
    expect(request.cost).toBe(estimateCost({ model: "google:gemini-3.1-pro-preview", inputTokens: 600, outputTokens: 300, cachedTokens: 400 }));
  });

  it("keeps the priced part known but the total unknown when unreported cache writes are charged", () => {
    // Pi 1.11 retired the gateway's Sonnet 4.5 row; never substitute a sibling's rates.
    expect(aggregateBilling(sample, { reference: "cloudflare-ai-gateway:claude-sonnet-4-5" })).toEqual({ cost: null });
    const reference = "cloudflare-ai-gateway:claude-sonnet-4-6";
    const priced = aggregateBilling(sample, { reference });
    expect(priced.cost).toBeNull();
    expect(priced.knownCostUsd).toBeCloseTo((600 * 3 + 300 * 15 + 400 * 0.3) / 1_000_000, 10);
    expect(priced.pricedAs).toBe(reference);
  });

  it("matches only exact, unambiguous catalog IDs", () => {
    expect(exactCatalogRatesReference("gemini-2.5-flash")).toBe("google:gemini-2.5-flash");
    // Listed by two providers at different rates: ambiguous, never guessed.
    expect(exactCatalogRatesReference("gemini-3.1-pro-preview")).toBeUndefined();
    expect(exactCatalogRatesReference("gemini-2.5")).toBeUndefined();
    expect(exactCatalogRatesReference("example-model-1")).toBeUndefined();
  });
});
