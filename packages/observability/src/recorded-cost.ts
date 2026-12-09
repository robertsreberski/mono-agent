import { isRecord } from "./artifact-fs.js";

/** An explicit unknown total must not fall through to a lower-priority price. */
export function recordedCost(summary: { readonly cost?: unknown; readonly usage?: unknown }): { total: number | null | undefined; known?: number } {
  const cost = isRecord(summary.cost) ? summary.cost : {};
  const usage = isRecord(summary.usage) ? summary.usage : {};
  for (const field of [
    { record: cost, key: "cumulativeUsd", knownKey: "knownCostUsd" },
    { record: cost, key: "totalUsd", knownKey: "knownUsd" },
    { record: usage, key: "cost_usd", knownKey: "known_cost_usd" },
  ]) {
    if (field.record[field.key] === null) {
      const known = price(field.record[field.knownKey]) ?? price(usage.known_cost_usd);
      return { total: null, ...(known === undefined ? {} : { known }) };
    }
    const total = price(field.record[field.key]);
    if (total !== undefined) return { total };
  }
  return { total: undefined };
}

function price(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The run's own cost receipt recovered from its recorded `cost_accumulated`
 * events, for a terminal summary whose result carried none (a cancellation
 * sealed before the runtime's final receipt, or a thrown failure). The latest
 * priced receipt wins, as for every cumulative consumer. A provisional ("so
 * far") receipt is never certified complete, so it settles as explicit unknown
 * with its amount kept as known; so does a priced receipt that a later receipt
 * without a price followed (the earlier spend stays a floor, never certified
 * and never erased). Without any priced receipt there is no evidence and
 * nothing is returned: absence is not a $0.
 */
export function usageFromRecordedEvents(events: readonly unknown[]): Record<string, number | null> | undefined {
  let unpricedAfter = false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isRecord(event) || event.type !== "cost_accumulated") continue;
    const total = event.cumulativeUsd === null ? null : price(event.cumulativeUsd);
    if (total === undefined) {
      unpricedAfter = true;
      continue;
    }
    const known = total ?? price(event.knownCostUsd);
    const tokens = isRecord(event.tokens) ? event.tokens : {};
    const counters = {
      input_tokens: tokenCount(tokens.input),
      output_tokens: tokenCount(tokens.output),
      cache_read_tokens: tokenCount(tokens.cacheReadTokens),
      cache_write_tokens: tokenCount(tokens.cacheCreationTokens),
    };
    const usage: Record<string, number | null> = {};
    for (const [key, value] of Object.entries(counters)) if (value !== undefined) usage[key] = value;
    if (counters.cache_write_tokens !== undefined) usage.cache_creation_tokens = counters.cache_write_tokens;
    if (event.provisional === true || total === null || unpricedAfter) {
      usage.cost_usd = null;
      if (known !== undefined) usage.known_cost_usd = known;
    } else usage.cost_usd = total;
    return usage;
  }
  return undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Whether a terminal result carries its own recognized cost evidence: a price
 * (zero included) or an explicit unknown, read with the summary reader's
 * precedence. An empty, undefined or malformed placeholder is no evidence.
 */
export function hasRecordedCost(result: { readonly cost?: unknown; readonly usage?: unknown }): boolean {
  return recordedCost(result).total !== undefined;
}

/**
 * Merge a recovered receipt under a result's own usage: reported counters win,
 * nulls never erase evidence, and a cost field overrides only with a
 * recognized price. The two cache-write names are one counter: a result
 * reporting either sets both, once.
 */
export function withRecordedReceipt(usage: unknown, events: readonly unknown[]): unknown {
  const receipt = usageFromRecordedEvents(events);
  if (receipt === undefined) return usage;
  if (!isRecord(usage)) return receipt;
  const cacheWrite = tokenCount(usage.cache_write_tokens) ?? tokenCount(usage.cache_creation_tokens);
  const reported = Object.entries(usage).filter(([key, value]) => value !== null && value !== undefined
    && key !== "cache_write_tokens" && key !== "cache_creation_tokens"
    && ((key !== "cost_usd" && key !== "known_cost_usd") || price(value) !== undefined));
  return { ...receipt, ...Object.fromEntries(reported),
    ...(cacheWrite === undefined ? {} : { cache_write_tokens: cacheWrite, cache_creation_tokens: cacheWrite }) };
}
