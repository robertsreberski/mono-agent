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

import { estimateCost } from "../../telemetry/cost.js";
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
