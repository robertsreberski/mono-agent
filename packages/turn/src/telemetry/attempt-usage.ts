// Logical-run cost across router attempts.
//
// A routed logical run can execute several attempts: same-model retries and
// fallback routes. Every attempt's receipts (its streamed `cost_accumulated`
// events and its result `usage`) are cumulative for that attempt only. Read
// latest-wins, the last attempt's receipt used to replace everything an earlier
// attempt had already spent.
//
// The router therefore keeps one finalized contribution per executed attempt,
// in execution order (never keyed by model name), and adds the contributions of
// the attempts before the current one to every receipt the current attempt
// produces. Each contribution is the attempt's inference spend: its own
// requests plus the synchronous children it settled, without summary
// (compaction) requests. Summary requests are deduplicated across attempts by
// request id in the router's compaction collector and added once.
//
// Synchronous children ride in the attempt that ran them. A child is a tool
// call, and the router never starts another attempt after one that ran a tool,
// so an attempt with child spend is always the logical run's last attempt and
// no child is added twice.
//
// A route that was skipped before dispatch (capability, admission, resolver or
// context-window preflight) never ran, so it has no contribution. An attempt
// without any observation (for example a request rejected before a response
// started) adds nothing; an explicit unknown keeps the logical total unknown
// with every priced part kept as known.

import { createCompactionUsage } from "./compaction-usage.js";

/** One attempt's inference receipt. `cost`: undefined = no observation, null = explicit unknown. */
export type AttemptReceipt = {
  cost: number | null | undefined;
  knownCostUsd?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

type CompactionCollector = ReturnType<typeof createCompactionUsage>;

const price = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const tokens = (value: unknown): number => price(value) ? value : 0;
const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

function emptyReceipt(): AttemptReceipt {
  return { cost: undefined, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/** Whether a receipt carries anything a logical total must keep. */
export function hasAttemptObservation(receipt: AttemptReceipt): boolean {
  return receipt.cost !== undefined || receipt.input > 0 || receipt.output > 0 || receipt.cacheRead > 0 || receipt.cacheWrite > 0;
}

/** A runtime-result `usage` object (snake_case) as a receipt. */
export function receiptFromUsage(usage: unknown): AttemptReceipt {
  if (!isRecord(usage)) return emptyReceipt();
  const cacheWrite = price(usage.cache_write_tokens) ? usage.cache_write_tokens : usage.cache_creation_tokens;
  const counted = { input: tokens(usage.input_tokens), output: tokens(usage.output_tokens),
    cacheRead: tokens(usage.cache_read_tokens), cacheWrite: tokens(cacheWrite) };
  // A partial total is unknown even when a number rides beside the flag.
  if (usage.cost_usd === null || (price(usage.cost_usd) && usage.cost_partial === true)) {
    const known = price(usage.known_cost_usd) ? usage.known_cost_usd : price(usage.cost_usd) ? usage.cost_usd : undefined;
    return { ...counted, cost: null, ...(known === undefined ? {} : { knownCostUsd: known }) };
  }
  return { ...counted, cost: price(usage.cost_usd) ? usage.cost_usd : undefined };
}

/**
 * The attempt's inference spend without the summary requests its usage folds
 * in. A Pi attempt reports that receipt itself as `inferenceUsage` (an attempt
 * whose own requests were never measured stays no observation even when a
 * summary made its folded total unknown). Another runtime's included summary
 * slice is subtracted with the same rule the compaction fold applies.
 */
export function attemptInferenceReceipt(result: { usage?: unknown; inferenceUsage?: unknown } | null | undefined): AttemptReceipt {
  if (isRecord(result?.inferenceUsage)) return receiptFromUsage(result.inferenceUsage);
  const usage = result?.usage;
  const own = receiptFromUsage(usage);
  const included = isRecord(usage) && isRecord(usage.compaction) ? usage.compaction : undefined;
  if (included === undefined) return own;
  const includedKnown = price(included.cost_usd) ? included.cost_usd : price(included.known_cost_usd) ? included.known_cost_usd : 0;
  const counted = {
    input: Math.max(0, own.input - tokens(included.input_tokens)),
    output: Math.max(0, own.output - tokens(included.output_tokens)),
    cacheRead: Math.max(0, own.cacheRead - tokens(included.cache_read_tokens)),
    cacheWrite: Math.max(0, own.cacheWrite - tokens(included.cache_write_tokens)),
  };
  if (own.cost === undefined) return { ...counted, cost: undefined };
  if (own.cost === null) {
    return { ...counted, cost: null, ...(own.knownCostUsd === undefined ? {} : { knownCostUsd: Math.max(0, own.knownCostUsd - includedKnown) }) };
  }
  return { ...counted, cost: Math.max(0, own.cost - includedKnown) };
}

/**
 * Add two receipts. No observation on one side leaves the other unchanged; an
 * explicit unknown on either side makes the sum unknown, with every priced
 * part (a number, or a known part) kept as known.
 */
export function addAttemptReceipts(a: AttemptReceipt, b: AttemptReceipt): AttemptReceipt {
  const counted = { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
  if (a.cost === undefined) return { ...counted, cost: b.cost, ...(b.knownCostUsd === undefined ? {} : { knownCostUsd: b.knownCostUsd }) };
  if (b.cost === undefined) return { ...counted, cost: a.cost, ...(a.knownCostUsd === undefined ? {} : { knownCostUsd: a.knownCostUsd }) };
  if (a.cost !== null && b.cost !== null) return { ...counted, cost: a.cost + b.cost };
  const parts = [a.cost ?? a.knownCostUsd, b.cost ?? b.knownCostUsd].filter(price);
  return { ...counted, cost: null, ...(parts.length ? { knownCostUsd: parts.reduce((sum, part) => sum + part, 0) } : {}) };
}

/** Summary requests as a receipt; a summary that was never dispatched is no spend. */
function compactionReceipt(collector: CompactionCollector): AttemptReceipt {
  const slice = collector.slice();
  if (!slice) return emptyReceipt();
  const counted = { input: tokens(slice.input_tokens), output: tokens(slice.output_tokens),
    cacheRead: tokens(slice.cache_read_tokens), cacheWrite: tokens(slice.cache_write_tokens) };
  if (!slice.requests.some((row) => row.providerInvoked !== false)) return { ...counted, cost: undefined };
  if (price(slice.cost_usd)) return { ...counted, cost: slice.cost_usd };
  return { ...counted, cost: null, ...(price(slice.known_cost_usd) ? { knownCostUsd: slice.known_cost_usd } : {}) };
}

/**
 * A `cost_accumulated` event of the current attempt with what the earlier
 * attempts spent added. A provisional ("so far") receipt stays explicit
 * unknown with the whole known floor. Billing tokens become logical-run
 * cumulative; a final receipt keeps the current attempt's own token count as
 * `contextTokens`, so occupancy readers never count an earlier attempt's work.
 */
export function withPriorAttemptsEvent<T extends Record<string, any>>(event: T, prior: AttemptReceipt): T {
  if (!isRecord(event) || event.type !== "cost_accumulated" || !hasAttemptObservation(prior)) return event;
  const eventTokens: Record<string, unknown> = isRecord(event.tokens) ? event.tokens : {};
  const current: AttemptReceipt = {
    cost: event.cumulativeUsd === null ? null : price(event.cumulativeUsd) ? event.cumulativeUsd : undefined,
    ...(event.cumulativeUsd === null && price(event.knownCostUsd) ? { knownCostUsd: event.knownCostUsd } : {}),
    input: tokens(eventTokens.input), output: tokens(eventTokens.output),
    cacheRead: tokens(eventTokens.cacheReadTokens), cacheWrite: tokens(eventTokens.cacheCreationTokens),
  };
  const total = addAttemptReceipts(prior, current);
  const provisional = event.provisional === true;
  const cost = total.cost === undefined ? undefined : provisional ? null : total.cost;
  const known = provisional ? total.cost ?? total.knownCostUsd : total.knownCostUsd;
  const { cumulativeUsd: _cost, knownCostUsd: _known, ...rest } = event;
  const ownContext = Number.isSafeInteger(event.contextTokens) && event.contextTokens >= 0 ? event.contextTokens
    : isRecord(event.tokens) ? Math.min(Number.MAX_SAFE_INTEGER, current.input + current.output + current.cacheRead + current.cacheWrite) : undefined;
  return {
    ...rest,
    ...(cost === undefined ? {} : { cumulativeUsd: cost }),
    ...(cost === null && known !== undefined ? { knownCostUsd: known } : {}),
    tokens: { ...eventTokens, input: total.input, output: total.output, cacheReadTokens: total.cacheRead, cacheCreationTokens: total.cacheWrite },
    ...(provisional || ownContext === undefined ? {} : { contextTokens: ownContext }),
  } as unknown as T;
}

/**
 * A result `usage` (snake_case) with what the other attempts spent added. The
 * usage's own included summary slice is kept untouched, so the compaction fold
 * that follows still subtracts it and adds the deduplicated union once.
 */
export function withPriorAttemptsUsage(usage: unknown, prior: AttemptReceipt): unknown {
  if (!hasAttemptObservation(prior)) return usage;
  const base: Record<string, any> = isRecord(usage) ? { ...usage } : {};
  const total = addAttemptReceipts(prior, receiptFromUsage(usage));
  const setTokens = (key: string, value: number) => {
    if (value > 0 || price(base[key])) base[key] = value;
  };
  setTokens("input_tokens", total.input);
  setTokens("output_tokens", total.output);
  setTokens("cache_read_tokens", total.cacheRead);
  setTokens("cache_write_tokens", total.cacheWrite);
  setTokens("cache_creation_tokens", total.cacheWrite);
  if (total.cost === undefined) return base;
  base.cost_usd = total.cost;
  if (total.cost === null && total.knownCostUsd !== undefined) base.known_cost_usd = total.knownCostUsd;
  else delete base.known_cost_usd;
  return base;
}

/**
 * The router's per-logical-run attempt ledger. `begin()` returns the event
 * relay for one executed attempt; `settle()` records that attempt's finalized
 * inference receipt; `othersThan()` sums every settled attempt except the one
 * whose result is being returned.
 */
export function createAttemptLedger(compaction: CompactionCollector): {
  begin(): (event: any) => any;
  settle(result: { usage?: unknown; inferenceUsage?: unknown } | null | undefined): void;
  othersThan(usage: unknown): AttemptReceipt;
} {
  const settled: Array<{ usage: unknown; receipt: AttemptReceipt }> = [];
  const sum = (entries: ReadonlyArray<{ receipt: AttemptReceipt }>) => entries.reduce((total, entry) => addAttemptReceipts(total, entry.receipt), emptyReceipt());
  return {
    begin() {
      const prior = sum(settled);
      // Summary requests the current attempt reports itself are already in its
      // receipts; only the earlier attempts' summaries are added.
      const own = new Set<string>();
      const earlierSummaries = () => {
        const slice = compaction.slice();
        const rows = slice?.requests.filter((row) => !own.has(row.requestId)) ?? [];
        if (!rows.length) return emptyReceipt();
        const subset = createCompactionUsage();
        subset.add(rows);
        return compactionReceipt(subset);
      };
      return (event: any) => {
        if (event?.type === "context_compaction" && Array.isArray(event.accounting?.requests)) {
          for (const row of event.accounting.requests) if (typeof row?.requestId === "string") own.add(row.requestId);
        }
        if (event?.type !== "cost_accumulated") return event;
        return withPriorAttemptsEvent(event, addAttemptReceipts(prior, earlierSummaries()));
      };
    },
    settle(result) {
      settled.push({ usage: result?.usage, receipt: attemptInferenceReceipt(result) });
    },
    othersThan(usage) {
      let returned = -1;
      if (usage !== undefined) for (let index = settled.length - 1; index >= 0; index -= 1) {
        if (settled[index]!.usage === usage) { returned = index; break; }
      }
      return sum(settled.filter((_entry, index) => index !== returned));
    },
  };
}

/**
 * The logical run's final receipt, streamed after the router folded every
 * attempt into its result. `contextTokens` is the returned attempt's own work
 * only (no summaries, no earlier attempt), the occupancy legacy readers saw.
 */
export function logicalCostEvent(result: { usage?: unknown; model?: unknown; sdk?: unknown }, returnedAttempt: AttemptReceipt): {
  type: "cost_accumulated"; sdk: string; model?: string; cumulativeUsd: number | null; knownCostUsd?: number; costPartial?: true;
  contextTokens: number; tokens: { input: number; output: number; cacheReadTokens: number; cacheCreationTokens: number };
} | undefined {
  const total = receiptFromUsage(result.usage);
  if (total.cost === undefined) return undefined;
  return {
    type: "cost_accumulated",
    sdk: typeof result.sdk === "string" ? result.sdk : "pi",
    ...(typeof result.model === "string" ? { model: result.model } : {}),
    cumulativeUsd: total.cost,
    ...(total.cost === null && total.knownCostUsd !== undefined ? { knownCostUsd: total.knownCostUsd } : {}),
    ...(isRecord(result.usage) && result.usage.cost_partial === true ? { costPartial: true as const } : {}),
    contextTokens: Math.min(Number.MAX_SAFE_INTEGER, returnedAttempt.input + returnedAttempt.output + returnedAttempt.cacheRead + returnedAttempt.cacheWrite),
    tokens: { input: total.input, output: total.output, cacheReadTokens: total.cacheRead, cacheCreationTokens: total.cacheWrite },
  };
}
