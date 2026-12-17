// Per-request own-cost accounting for the pi-native bridge.
//
// A provider prices (or tariffs apply to) one request at a time: long-input
// tiers, cache categories and "did the provider report a price" are all
// properties of a single request. Summing a run's tokens first and pricing the
// sum afterwards crosses tier thresholds no single request crossed, and a
// positive measured price on one request says nothing about another request
// that reported none. So every assistant request is priced on its own and only
// the resulting amounts are added.
//
// Each request is one of:
//   - priced:   a valid provider price, else a tariff estimate on that
//               request's own tokens and the run's model (a free model is a
//               true zero);
//   - unpriced: billable usage was measured but neither a provider price nor
//               a tariff exists — the run total becomes explicit unknown while
//               the priced part stays known;
//   - no observation: Pi's all-zero failure stub (an error/aborted message
//               without any provider telemetry). It is neither a measured $0 nor
//               an unknown price; it contributes nothing.

import { estimateCost, parseReference } from "../../telemetry/cost.js";
import { getPiCatalogModel, listPiCatalogProviders } from "../../providers/pi/builtin-models.js";
import type { NormalizedPricing, ParsedModelReference } from "../../telemetry/cost.js";

export type RunBilling = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Requests with measured provider usage. */
  requests: number;
  /** Measured requests that could be neither price-observed nor estimated. */
  unpriced: number;
  /** Sum of every priced request (measured price or per-request estimate). */
  knownCostUsd: number;
};

export type BillingPricing = {
  reference: string;
  resolveCustomPricing?: ((parsed: ParsedModelReference) => (NormalizedPricing | null)) | undefined;
};

/** Own run cost: undefined = no observation, null = explicit unknown. */
export type OwnCost = { cost: number | null | undefined; knownCostUsd?: number };

export function emptyBilling(): RunBilling {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, unpriced: 0, knownCostUsd: 0 };
}

function count(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function validPrice(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Whether this assistant message carries real provider usage. Pi initializes a
 * failed/aborted message with an all-zero usage object before any provider
 * telemetry arrives; only a successful response makes those zeros measured.
 */
export function isMeasuredAssistantUsage(message: any): boolean {
  if (message?.role !== "assistant" || !message.usage) return false;
  if (message.stopReason !== "error" && message.stopReason !== "aborted") return true;
  const usage = message.usage;
  return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens,
    usage.cost?.input, usage.cost?.output, usage.cost?.cacheRead,
    usage.cost?.cacheWrite, usage.cost?.total]
    .some((value: any) => Number.isFinite(Number(value)) && Number(value) > 0);
}

/**
 * Price one assistant request. Returns null for anything that is not a
 * measured provider request (no observation).
 */
export function requestBilling(message: any, pricing: BillingPricing): RunBilling | null {
  if (!isMeasuredAssistantUsage(message)) return null;
  const usage = message.usage;
  const tokens = {
    input: count(usage.input),
    output: count(usage.output),
    cacheRead: count(usage.cacheRead),
    cacheWrite: count(usage.cacheWrite),
  };
  const measured = validPrice(usage.cost?.total);
  let cost: number | null;
  if (measured !== null && measured > 0) cost = measured;
  else if (tokens.input === 0 && tokens.output === 0 && tokens.cacheRead === 0 && tokens.cacheWrite === 0) {
    // A token total without billable categories is measured work that no
    // tariff can price: unknown, not a measured $0.
    cost = count(usage.totalTokens) > 0 ? null : 0;
  } else {
    // A zero or absent provider price on real tokens is what subscription
    // auth reports. The tariff for this request's own tokens is the
    // API-equivalent price; a free model's tariff is a true zero.
    const estimated = estimateCost({
      resolveCustomPricing: pricing.resolveCustomPricing,
      model: pricing.reference,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      cachedTokens: tokens.cacheRead,
      cacheWriteTokens: tokens.cacheWrite,
    });
    cost = validPrice(estimated);
  }
  return {
    ...tokens,
    requests: 1,
    unpriced: cost === null ? 1 : 0,
    knownCostUsd: cost ?? 0,
  };
}

export function addBilling(target: RunBilling | null | undefined, addition: RunBilling | null | undefined): RunBilling {
  const base = target ?? emptyBilling();
  if (!addition) return { ...base };
  return {
    input: base.input + addition.input,
    output: base.output + addition.output,
    cacheRead: base.cacheRead + addition.cacheRead,
    cacheWrite: base.cacheWrite + addition.cacheWrite,
    requests: base.requests + addition.requests,
    unpriced: base.unpriced + addition.unpriced,
    knownCostUsd: base.knownCostUsd + addition.knownCostUsd,
  };
}

/** Price every assistant request of a transcript slice, seeded by carried billing. */
export function billingFromMessages(messages: Array<any> = [], pricing: BillingPricing, carried: RunBilling | null = null): RunBilling {
  let total = addBilling(null, carried);
  for (const message of messages) total = addBilling(total, requestBilling(message, pricing));
  return total;
}

/** The run's own cost: undefined without any measured request. */
export function billingCost(billing: RunBilling): OwnCost {
  if (billing.requests === 0) return { cost: undefined };
  if (billing.unpriced === 0) return { cost: billing.knownCostUsd };
  return billing.unpriced < billing.requests
    ? { cost: null, knownCostUsd: billing.knownCostUsd }
    : { cost: null };
}

/** Own usage in the shape `withSubagentUsage` and the result builder consume. */
export function billingUsage(billing: RunBilling): {
  input: number; output: number; cacheRead: number; cacheWrite: number; cost: number | null | undefined; knownCostUsd?: number;
} {
  const own = billingCost(billing);
  return { input: billing.input, output: billing.output, cacheRead: billing.cacheRead, cacheWrite: billing.cacheWrite,
    cost: own.cost, ...(own.knownCostUsd === undefined ? {} : { knownCostUsd: own.knownCostUsd }) };
}

/**
 * A receipt whose completion cannot be certified — the run was cancelled or
 * threw before its final receipt — is explicit unknown with everything already
 * priced kept as known. No observation stays none. (A run still working reports
 * a `provisional` so-far receipt instead; see events.ts.)
 */
export function incompleteUsage<T extends { cost: number | null | undefined; knownCostUsd?: number }>(usage: T): T {
  if (usage.cost === undefined || usage.cost === null) return usage;
  return { ...usage, cost: null, knownCostUsd: usage.cost };
}

/** One child run's aggregate usage from an external CLI that reports no per-request rows. */
export type AggregateUsageSample = {
  input: number;
  output: number;
  cacheRead: number;
  /** False when the source has no cache-write category at all (unknown, not zero). */
  cacheWriteReported: boolean;
  cacheWrite?: number;
  /** A provider-reported price for the run, when the source reports one. */
  reportedCostUsd?: number | null;
  /**
   * "request" when the sample is one model request (request-size tiers then
   * apply exactly as for a Pi request); default "run", an aggregate of several.
   */
  granularity?: "request" | "run";
};

export type AggregateBillingPricing = {
  /** Model reference whose published rates apply; absent means no applicable rates. */
  reference?: string | undefined;
  resolveCustomPricing?: ((parsed: ParsedModelReference) => (NormalizedPricing | null)) | undefined;
};

/** Own cost of one aggregate sample, with the rates that priced it when estimated. */
export type AggregateBillingCost = OwnCost & { pricedAs?: string };

/**
 * Price a whole child run the way `requestBilling` prices one request: a
 * positive reported price wins; otherwise the measured tokens are priced at
 * the applicable model's rates (a subscription's absent price is not a $0),
 * and a free tariff is a true zero. Aggregates only allow what per-request
 * pricing would give the same answer for: a tariff with request-size tiers
 * cannot be applied to a run total, and a tariff that charges cache writes
 * cannot be completed when the source never reports them (the priced rest
 * stays known). Anything else is explicit unknown.
 */
export function aggregateBilling(sample: AggregateUsageSample, pricing: AggregateBillingPricing): AggregateBillingCost {
  const reported = validPrice(sample.reportedCostUsd);
  if (reported !== null && reported > 0) return { cost: reported };
  const tokens = { input: count(sample.input), output: count(sample.output), cacheRead: count(sample.cacheRead), cacheWrite: count(sample.cacheWrite) };
  if (tokens.input === 0 && tokens.output === 0 && tokens.cacheRead === 0 && tokens.cacheWrite === 0) return { cost: 0 };
  if (pricing.reference === undefined) return { cost: null };
  const rates = applicableRates(pricing.reference, pricing.resolveCustomPricing);
  if (rates === null || (rates.tiered && sample.granularity !== "request")) return { cost: null };
  const estimated = validPrice(estimateCost({
    resolveCustomPricing: pricing.resolveCustomPricing,
    model: pricing.reference,
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    cachedTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
  }));
  if (estimated === null) return { cost: null };
  if (!sample.cacheWriteReported && rates.chargesCacheWrite) return { cost: null, knownCostUsd: estimated, pricedAs: pricing.reference };
  return { cost: estimated, pricedAs: pricing.reference };
}

function applicableRates(reference: string, resolveCustomPricing: AggregateBillingPricing["resolveCustomPricing"]): { tiered: boolean; chargesCacheWrite: boolean } | null {
  const parsed = parseReference(reference);
  if (!parsed) return null;
  const custom = typeof resolveCustomPricing === "function" ? resolveCustomPricing(parsed) : null;
  if (custom) return custom.priced ? { tiered: false, chargesCacheWrite: (finiteRate(custom.cacheWrite) ?? 1) > 0 } : null;
  const model = getPiCatalogModel(parsed.provider, parsed.model);
  const cost = model?.cost as { cacheWrite?: unknown; tiers?: readonly unknown[] } | undefined;
  if (!cost) return null;
  return { tiered: Array.isArray(cost.tiers) && cost.tiers.length > 0, chargesCacheWrite: (finiteRate(cost.cacheWrite) ?? 1) > 0 };
}

function finiteRate(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The built-in catalog reference whose rates apply to an external model ID,
 * only when that exact ID is listed and every listing charges the same rates.
 * No prefix, suffix or fuzzy matching: an ambiguous or missing ID has none.
 */
export function exactCatalogRatesReference(modelId: string): string | undefined {
  const matches: { reference: string; cost: string }[] = [];
  for (const provider of listPiCatalogProviders()) {
    const model = getPiCatalogModel(provider, modelId);
    if (model?.id === modelId && model.cost) matches.push({ reference: `${provider}:${modelId}`, cost: JSON.stringify(model.cost) });
  }
  if (matches.length === 0 || new Set(matches.map((match) => match.cost)).size !== 1) return undefined;
  return matches.sort((a, b) => a.reference < b.reference ? -1 : 1)[0]!.reference;
}
