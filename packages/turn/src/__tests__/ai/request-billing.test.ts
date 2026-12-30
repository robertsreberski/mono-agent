import { describe, expect, it } from "vitest";
import { addBilling, billingCost, billingFromMessages, billingUsage, incompleteUsage, requestBilling } from "../../execution/pi/billing.js";
import { estimateCost, zeroPricing } from "../../telemetry/cost.js";
import { withSubagentUsage } from "../../execution/pi/result-builder.js";
import { midRunBaselineAdjustment } from "../../execution/pi/compaction/mid-run-compaction.js";

// Public catalog row with a whole-request long-input tier above 272k prompt
// tokens ($8/M input below it, 2x above it).
const tiered = { reference: "openai-codex:gpt-6.2-astra" };
const unpricedModel = { reference: "faux:synthetic-unpriced" };

function request(usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number }, stopReason = "stop") {
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cacheRead = usage.cacheRead ?? 0;
  const cacheWrite = usage.cacheWrite ?? 0;
  return {
    role: "assistant",
    stopReason,
    content: [],
    usage: { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usage.cost ?? 0 } },
  };
}

describe("per-request own cost", () => {
  it("prices each request below its tier instead of the summed run tokens", () => {
    const messages = [request({ input: 150_000 }), request({ input: 150_000 })];
    const billing = billingFromMessages(messages, tiered);
    expect(billingCost(billing).cost).toBeCloseTo(2.4, 10);
    // The defect being fixed: pricing the run's summed tokens crosses a tier
    // no single request crossed.
    expect(estimateCost({ model: tiered.reference, inputTokens: 300_000 })).toBeCloseTo(4.8, 10);
  });

  it("estimates the requests the provider did not price instead of taking one price for the run", () => {
    // The reported $0.50 differs from the $1.20 tariff for those tokens, so the
    // total proves the provider price wins for its own request only.
    const billing = billingFromMessages([request({ input: 150_000, cost: 0.5 }), request({ input: 150_000 })], tiered);
    expect(billingCost(billing).cost).toBeCloseTo(1.7, 10);
    expect(billing).toMatchObject({ input: 300_000, requests: 2, unpriced: 0 });
  });

  it("prices a request that crosses the tier with its own cache categories", () => {
    const usage = { input: 100_000, cacheRead: 150_000, cacheWrite: 30_000, output: 1_000 };
    const expected = estimateCost({ model: tiered.reference, inputTokens: usage.input, cachedTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite, outputTokens: usage.output })!;
    const base = (usage.input * 8 + usage.cacheRead * 0.4 + usage.cacheWrite * 10 + usage.output * 40) / 1_000_000;
    expect(expected).toBeGreaterThan(base);
    expect(billingCost(billingFromMessages([request(usage)], tiered)).cost).toBeCloseTo(expected, 10);
  });

  it("charges Cloudflare GPT-5.4 cache writes and applies the higher tier only above 272K", () => {
    const model = { reference: "cloudflare-ai-gateway:gpt-5.4" };
    const usage = { input: 270_000, cacheRead: 1_000, cacheWrite: 1_000, output: 1_000 };
    expect(billingCost(billingFromMessages([request(usage)], model)).cost)
      .toBeCloseTo((270 * 2.5 + 0.25 + 2.5 + 15) / 1_000, 10);
    expect(billingCost(billingFromMessages([request({ ...usage, input: 270_001 })], model)).cost)
      .toBeCloseTo((270_001 * 5 + 1_000 * (0.5 + 5 + 22.5)) / 1_000_000, 10);
  });

  it("treats an all-zero failure stub as no observation, not a measured $0", () => {
    for (const stopReason of ["error", "aborted"]) {
      expect(requestBilling(request({}, stopReason), tiered)).toBeNull();
      expect(billingCost(billingFromMessages([request({}, stopReason)], tiered)).cost).toBeUndefined();
    }
    // Real usage on a failed request is measured and billed.
    expect(billingCost(billingFromMessages([request({ input: 1_000 }, "error")], tiered)).cost).toBeCloseTo(0.008, 10);
    // A stub beside a measured request contributes nothing.
    expect(billingCost(billingFromMessages([request({ input: 1_000, cost: 0.5 }), request({}, "error")], tiered)))
      .toEqual({ cost: 0.5 });
  });

  it("keeps a request that reported only a token total unknown instead of a measured $0", () => {
    for (const stopReason of ["error", "stop"]) {
      const message = request({}, stopReason);
      message.usage.totalTokens = 1_200;
      expect(requestBilling(message, tiered)).toMatchObject({ requests: 1, unpriced: 1, knownCostUsd: 0 });
      expect(billingCost(billingFromMessages([request({ input: 1_000, cost: 0.5 }), message], tiered)))
        .toEqual({ cost: null, knownCostUsd: 0.5 });
      // A positive provider price on it is still that request's price.
      message.usage.cost.total = 0.25;
      expect(billingCost(billingFromMessages([message], tiered))).toEqual({ cost: 0.25 });
    }
  });

  it("keeps a successful zero-token response and a free model as true zeros", () => {
    expect(billingCost(billingFromMessages([request({})], unpricedModel))).toEqual({ cost: 0 });
    expect(billingCost(billingFromMessages([request({ input: 50_000, output: 2_000 })], { reference: "opencode:hy4-flash-free" })))
      .toEqual({ cost: 0 });
    const local = { reference: "local:synthetic", resolveCustomPricing: () => zeroPricing("local") };
    expect(billingCost(billingFromMessages([request({ input: 50_000, output: 2_000 })], local))).toEqual({ cost: 0 });
  });

  it.each(["opencode-go", "opencode"])("keeps retired %s SubQ usage unknown and prices the paid routes separately", (provider) => {
    const usage = [request({ input: 50_000, output: 2_000, cacheRead: 10_000 })];
    expect(billingCost(billingFromMessages(usage, { reference: `${provider}:subq-savant-1.4-free` }))).toEqual({ cost: null });
    for (const id of ["subq-savant-1.4", "subq-savant-1.5"]) {
      expect(billingCost(billingFromMessages(usage, { reference: `${provider}:${id}` })).cost).toBeCloseTo(0.0061, 10);
    }
  });

  it("keeps a measured request without a tariff explicit unknown and retains the priced part", () => {
    expect(billingCost(billingFromMessages([request({ input: 10 })], unpricedModel))).toEqual({ cost: null });
    expect(billingCost(billingFromMessages([request({ input: 10, cost: 1.2 }), request({ input: 10 })], unpricedModel)))
      .toEqual({ cost: null, knownCostUsd: 1.2 });
  });

  it("does not treat a missing rate for a contributing token class as a zero rate", () => {
    const partial = { reference: "custom:synthetic", resolveCustomPricing: () => ({ input: 1, cacheRead: 1, cacheWrite: 1, output: null, source: "custom", priced: true }) };
    // Input only: every contributing rate is known.
    expect(billingCost(billingFromMessages([request({ input: 1_000_000 })], partial)).cost).toBeCloseTo(1, 10);
    // Output has no rate: that request is unknown, the other stays known.
    expect(billingCost(billingFromMessages([request({ input: 1_000_000 }), request({ input: 1, output: 1 })], partial)))
      .toEqual({ cost: null, knownCostUsd: 1 });
  });

  it("carries summarized requests once across a mid-run compaction", () => {
    const lost = request({ input: 150_000 });
    const retained = request({ input: 150_000 });
    const adjustment = midRunBaselineAdjustment([{ role: "user" }, lost, retained], 0, 1, tiered);
    const total = billingFromMessages([retained], tiered, adjustment.carriedBilling);
    expect(total).toMatchObject({ input: 300_000, requests: 2 });
    expect(billingCost(total).cost).toBeCloseTo(2.4, 10);
    expect(addBilling(null, null)).toEqual(billingFromMessages([], tiered));
  });

  it("exports the same receipt in usage and as an incomplete so-far receipt", () => {
    const billing = billingFromMessages([request({ input: 150_000, cost: 1.2 })], tiered);
    const usage = withSubagentUsage(billingUsage(billing), { costUsd: 0.5, input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });
    expect(usage).toMatchObject({ cost: 1.7, input: 150_001 });
    expect(incompleteUsage(usage)).toMatchObject({ cost: null, knownCostUsd: 1.7 });
    expect(incompleteUsage({ cost: null, knownCostUsd: 2 })).toEqual({ cost: null, knownCostUsd: 2 });
    expect(incompleteUsage({ cost: undefined })).toEqual({ cost: undefined });
  });
});
