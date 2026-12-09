// Logical-run cost across router attempts.
//
// A routed logical run can execute several attempts: same-model retries and
// fallback routes. Every attempt's receipts (its streamed `cost_accumulated`
// events and its result `usage`) are cumulative for that attempt only. Read
// latest-wins, the last attempt's receipt used to replace everything an earlier
// attempt had already spent.
//
// The router therefore keeps one finalized contribution per executed attempt,
// by execution ordinal (never keyed by model name). Each contribution is the
// attempt's inference spend: its own requests plus the synchronous children it
// settled, without summary (compaction) requests. Summary requests are
// deduplicated across attempts by request id and added once. Once an earlier
// attempt contributed anything, every receipt of a later attempt is published
// as: earlier contributions + this receipt's inference part + every summary
// request seen so far. A Pi receipt records its inference part and the
// summaries it folds in (see `withReceiptParts`), so no receipt drops a summary
// or adds one twice.
//
// An attempt whose result carries no cost of its own (it threw, or a cancelled
// provider returned without usage) is settled from the latest receipt it
// streamed, as an explicit unknown that keeps everything it priced as known: a
// "so far" amount is never certified as an exact total. A streamed receipt
// with tokens but no cost field comes from a runtime that does not report
// cost; its tokens are kept with no cost observation, exactly as that
// runtime's returned result would settle. (Pi's own unpriced work is already
// explicit: its receipts carry `cumulativeUsd: null`, see execution/pi/billing.ts.)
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

import { createCompactionUsage, eventInference, receiptParts } from "./compaction-usage.js";
import type { ReceiptInference } from "./compaction-usage.js";

/** One attempt's inference receipt. `cost`: undefined = no observation, null = explicit unknown. */
export type AttemptReceipt = ReceiptInference;

type CompactionCollector = ReturnType<typeof createCompactionUsage>;
type SummaryRow = NonNullable<ReturnType<CompactionCollector["slice"]>>["requests"][number];

const price = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const tokens = (value: unknown): number => price(value) ? value : 0;
const isRecord = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

function emptyReceipt(): AttemptReceipt {
  return { cost: undefined, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

const tokenSum = (receipt: AttemptReceipt) => Math.min(Number.MAX_SAFE_INTEGER, receipt.input + receipt.output + receipt.cacheRead + receipt.cacheWrite);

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
 * Whether a result accounts for its own cost: a price, an explicit unknown, or
 * Pi's explicit receipt without summaries (where no cost means no measured
 * request).
 */
function reportsCost(result: { usage?: unknown; inferenceUsage?: unknown } | null | undefined): boolean {
  if (isRecord(result?.inferenceUsage)) return true;
  const usage = result?.usage;
  return isRecord(usage) && (usage.cost_usd === null || price(usage.cost_usd));
}

/** Remove summary spend from a receipt that folds it in. */
function withoutSummaries(receipt: AttemptReceipt, summaries: AttemptReceipt): AttemptReceipt {
  const summaryKnown = summaries.cost ?? summaries.knownCostUsd ?? 0;
  const counted = {
    input: Math.max(0, receipt.input - summaries.input), output: Math.max(0, receipt.output - summaries.output),
    cacheRead: Math.max(0, receipt.cacheRead - summaries.cacheRead), cacheWrite: Math.max(0, receipt.cacheWrite - summaries.cacheWrite),
  };
  if (receipt.cost === undefined) return { ...counted, cost: undefined };
  if (receipt.cost === null) {
    return { ...counted, cost: null, ...(receipt.knownCostUsd === undefined ? {} : { knownCostUsd: Math.max(0, receipt.knownCostUsd - summaryKnown) }) };
  }
  return { ...counted, cost: Math.max(0, receipt.cost - summaryKnown) };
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
  return withoutSummaries(own, {
    cost: price(included.cost_usd) ? included.cost_usd : null,
    ...(price(included.known_cost_usd) ? { knownCostUsd: included.known_cost_usd } : {}),
    input: tokens(included.input_tokens), output: tokens(included.output_tokens),
    cacheRead: tokens(included.cache_read_tokens), cacheWrite: tokens(included.cache_write_tokens),
  });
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

/** An incomplete receipt: never certified, everything priced kept as known. */
function incomplete(receipt: AttemptReceipt): AttemptReceipt {
  if (receipt.cost === undefined || receipt.cost === null) return receipt;
  const { cost, ...rest } = receipt;
  return { ...rest, cost: null, knownCostUsd: cost };
}

/** Summary requests as a receipt (deduplicated by id); a summary that was never dispatched is no spend. */
function summaryReceipt(rows: readonly SummaryRow[]): AttemptReceipt {
  if (!rows.length) return emptyReceipt();
  const collector = createCompactionUsage();
  collector.add([...rows]);
  const slice = collector.slice();
  if (!slice) return emptyReceipt();
  const counted = { input: tokens(slice.input_tokens), output: tokens(slice.output_tokens),
    cacheRead: tokens(slice.cache_read_tokens), cacheWrite: tokens(slice.cache_write_tokens) };
  if (!slice.requests.some((row) => row.providerInvoked !== false)) return { ...counted, cost: undefined };
  if (price(slice.cost_usd)) return { ...counted, cost: slice.cost_usd };
  return { ...counted, cost: null, ...(price(slice.known_cost_usd) ? { knownCostUsd: slice.known_cost_usd } : {}) };
}

/**
 * Publish one `cost_accumulated` receipt with a logical-run total. A
 * provisional ("so far") receipt stays explicit unknown with the whole known
 * floor. Token counters are logical-run billing totals, but only on a receipt
 * that carried tokens itself: a cost-only receipt stays cost-only. A final
 * receipt's `contextTokens` stays the current attempt's own work (its explicit
 * value, else its own token counters), so occupancy readers never count an
 * earlier attempt's work.
 */
export function withLogicalTotal<T extends Record<string, any>>(event: T, total: AttemptReceipt): T {
  if (!isRecord(event) || event.type !== "cost_accumulated") return event;
  const provisional = event.provisional === true;
  const cost = total.cost === undefined ? undefined : provisional ? null : total.cost;
  const known = provisional ? total.cost ?? total.knownCostUsd : total.knownCostUsd;
  const { cumulativeUsd: _cost, knownCostUsd: _known, tokens: ownTokens, contextTokens: ownContext, ...rest } = event;
  const context = Number.isSafeInteger(ownContext) && ownContext >= 0 ? ownContext
    : isRecord(ownTokens) ? tokenSum(eventInference(event)) : undefined;
  return {
    ...rest,
    ...(cost === undefined ? {} : { cumulativeUsd: cost }),
    ...(cost === null && known !== undefined ? { knownCostUsd: known } : {}),
    ...(isRecord(ownTokens) ? { tokens: { ...ownTokens, input: total.input, output: total.output, cacheReadTokens: total.cacheRead, cacheCreationTokens: total.cacheWrite } } : {}),
    ...(provisional || context === undefined ? {} : { contextTokens: context }),
  } as unknown as T;
}

/**
 * A result `usage` (snake_case) whose cost and token counters are the given
 * logical total. Summary fields are dropped: the compaction fold that follows
 * adds the deduplicated union once. An unknown logical total is marked
 * `cost_partial`, the folded-usage convention for unknown billing.
 */
export function usageWithTotal(usage: unknown, total: AttemptReceipt): Record<string, unknown> {
  const { compaction: _summaries, cost_usd: _cost, known_cost_usd: _known, cost_partial: _partial, ...base }: Record<string, any> = isRecord(usage) ? usage : {};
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
  if (total.cost === null) {
    if (total.knownCostUsd !== undefined) base.known_cost_usd = total.knownCostUsd;
    base.cost_partial = true;
  }
  return base;
}

type SettledAttempt = { receipt: AttemptReceipt; contextTokens?: number };

/**
 * The router's per-logical-run attempt ledger, by execution ordinal.
 * `begin()` opens the event relay of the next executed attempt; `settle()`
 * finalizes that attempt and returns its ordinal; `othersThan()` sums every
 * settled attempt except one; `attempt()` reads one settled attempt.
 */
export function createAttemptLedger(compaction: CompactionCollector): {
  begin(): (event: any) => any;
  settle(result: { usage?: unknown; inferenceUsage?: unknown } | null | undefined): number;
  othersThan(ordinal: number | undefined): AttemptReceipt;
  attempt(ordinal: number | undefined): SettledAttempt | undefined;
} {
  const settled: SettledAttempt[] = [];
  let open: { evidence?: AttemptReceipt; contextTokens?: number } | undefined;
  const sum = (entries: ReadonlyArray<SettledAttempt>) => entries.reduce((total, entry) => addAttemptReceipts(total, entry.receipt), emptyReceipt());
  return {
    begin() {
      const prior = sum(settled);
      const earlierSummaries = summaryReceipt(compaction.slice()?.requests ?? []);
      const carries = hasAttemptObservation(prior) || hasAttemptObservation(earlierSummaries);
      // Summary ids this attempt reported in lifecycle events. A receipt that
      // does not record its parts (another runtime's) is taken to fold exactly
      // those in.
      const reported = new Set<string>();
      const state: { evidence?: AttemptReceipt; contextTokens?: number } = {};
      open = state;
      return (event: any) => {
        if (event?.type === "context_compaction" && Array.isArray(event.accounting?.requests)) {
          for (const row of event.accounting.requests) if (typeof row?.requestId === "string") reported.add(row.requestId);
        }
        if (event?.type !== "cost_accumulated") return event;
        const parts = receiptParts(event);
        const included: SummaryRow[] = parts?.summaries
          ?? (compaction.slice()?.requests ?? []).filter((row) => reported.has(row.requestId));
        const inference = parts?.inference ?? withoutSummaries(eventInference(event), summaryReceipt(included));
        state.evidence = inference;
        if (event.provisional !== true) {
          state.contextTokens = Number.isSafeInteger(event.contextTokens) && event.contextTokens >= 0 ? event.contextTokens
            : isRecord(event.tokens) ? tokenSum(eventInference(event)) : state.contextTokens;
        }
        if (!carries) return event;
        const summaries = summaryReceipt([...(compaction.slice()?.requests ?? []), ...included]);
        return withLogicalTotal(event, addAttemptReceipts(addAttemptReceipts(prior, inference), summaries));
      };
    },
    settle(result) {
      const state = open ?? {};
      open = undefined;
      const fromResult = attemptInferenceReceipt(result);
      // A result without a cost of its own keeps what the attempt streamed, as
      // an explicit unknown: it was never certified complete. A streamed
      // receipt without any cost field (a runtime that reports tokens only) is
      // kept as tokens with no cost observation, the way the same runtime's
      // returned result settles; a result's own tokens take precedence over it.
      const evidence = state.evidence;
      const receipt = evidence !== undefined && !reportsCost(result) && hasAttemptObservation(evidence)
        && (evidence.cost !== undefined || !hasAttemptObservation(fromResult)) ? incomplete(evidence) : fromResult;
      settled.push({ receipt, ...(state.contextTokens === undefined ? {} : { contextTokens: state.contextTokens }) });
      return settled.length - 1;
    },
    othersThan(ordinal) {
      return sum(settled.filter((_entry, index) => index !== ordinal));
    },
    attempt(ordinal) {
      return ordinal === undefined ? undefined : settled[ordinal];
    },
  };
}

/**
 * The logical run's final receipt, streamed after the router folded every
 * attempt into its result. `contextTokens` is the returned attempt's own
 * occupancy: its last explicit value, else its own inference tokens.
 */
export function logicalCostEvent(result: { usage?: unknown; model?: unknown; sdk?: unknown }, returnedAttempt: SettledAttempt | undefined): {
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
    contextTokens: returnedAttempt?.contextTokens ?? (returnedAttempt ? tokenSum(returnedAttempt.receipt) : 0),
    tokens: { input: total.input, output: total.output, cacheReadTokens: total.cacheRead, cacheCreationTokens: total.cacheWrite },
  };
}
