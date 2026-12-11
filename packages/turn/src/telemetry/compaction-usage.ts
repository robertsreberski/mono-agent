const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const fields = { input_tokens: "input", output_tokens: "output", cache_read_tokens: "cacheRead", cache_write_tokens: "cacheWrite", cost_usd: "costUsd" } as const;

/** Upsert snapshots of actual summary requests. No text or error bodies retained. */
export function createCompactionUsage(): {
  add: (rows?: CompactionRequest[]) => void;
  observe(event: {
    type?: string;
    accounting?: {
      requests?: CompactionRequest[];
    };
  } | null | undefined): void;
  slice(): CompactionSlice | undefined;
} {
  const requests = new Map<string, CompactionRequest>();
  const add = (rows: CompactionRequest[] = []) => {
    for (const row of rows) {
      if (typeof row?.requestId !== "string") continue;
      const before: Partial<CompactionRequest> = requests.get(row.requestId) ?? {};
      const next: CompactionRequest = { requestId: row.requestId, model: row.model ?? before.model, status: row.status ?? before.status,
        ...(typeof (row.providerInvoked ?? before.providerInvoked) === "boolean" ? { providerInvoked: row.providerInvoked ?? before.providerInvoked } : {}) };
      for (const [key, raw] of (Object.entries(fields) as Array<[UsageKey, RawUsageKey]>)) next[key] = finite(row[key] ?? row[raw]) ? row[key]! ?? row[raw]! : before[key] ?? null;
      requests.set(row.requestId, next);
    }
  };
  return {
    add,
    observe(event: { type?: string; accounting?: { requests?: CompactionRequest[] } } | null | undefined) { if (event?.type === "context_compaction") add(event.accounting?.requests); },
    slice(): CompactionSlice | undefined {
      if (!requests.size) return undefined;
      const rows = [...requests.values()];
      const costRows = rows.filter((row) => row.providerInvoked !== false);
      const slice: CompactionSlice = { version: 1, requests: rows };
      for (const key of (Object.keys(fields) as UsageKey[])) {
        const contributing = key === "cost_usd" ? costRows : rows;
        const known = contributing.filter((row) => finite(row[key]));
        slice[key] = known.length ? known.reduce((sum, row) => sum + (row[key] ?? 0), 0)
          : key === "cost_usd" && !costRows.length ? 0 : null;
      }
      if (costRows.some((row) => !finite(row.cost_usd))) {
        slice.cost_partial = true;
        if (finite(slice.cost_usd)) slice.known_cost_usd = slice.cost_usd;
        slice.cost_usd = null;
      }
      return slice;
    },
  };
}

/** Fold a deduped union, subtracting the subset already in this attempt. */
export function withCompactionUsage(result: any, collector: any): any;
/** Fold a deduped union, subtracting the subset already in this attempt. */
export function withCompactionUsage(result: import("../contracts/runtime.js").RuntimeAttemptResult & { manualCompaction?: { accounting?: unknown; status?: string; trigger?: string; operationId?: string; reason?: string } }, collector: ReturnType<typeof createCompactionUsage>): Omit<import("../contracts/runtime.js").RuntimeResult, "events" | "runtimeWarnings" | "sdk"> & {
  events?: ReadonlyArray<import("../contracts/events.js").RuntimeEventLike>;
  runtimeWarnings?: unknown;
  sdk?: string;
} & {
  manualCompaction?: {
    accounting?: unknown;
    status?: string;
    trigger?: string;
    operationId?: string;
    reason?: string;
  };
} {
  collector.add(result.usage?.compaction?.requests);
  const compaction = collector.slice();
  if (!compaction) return result;
  const usage = { ...(result.usage ?? {}) };
  const included = usage.compaction;
  const ownCost = finite(usage.cost_usd) && !usage.cost_partial ? usage.cost_usd : null;
  const ownKnown = ownCost ?? (finite(usage.known_cost_usd) ? usage.known_cost_usd : finite(usage.cost_usd) ? usage.cost_usd : undefined);
  const oldKnown = finite(included?.cost_usd) ? included.cost_usd : included?.known_cost_usd ?? 0;
  const summaryKnown = compaction.requests.some((row) => row.providerInvoked !== false)
    ? finite(compaction.cost_usd) ? compaction.cost_usd : compaction.known_cost_usd : undefined;
  for (const key of (Object.keys(fields) as UsageKey[])) {
    if (key === "cost_usd") continue;
    const own = finite(usage[key]) ? usage[key] : null;
    const old = finite(included?.[key]) ? included[key] : 0;
    usage[key] = own === null && compaction[key] === null ? null : Math.max(0, (own ?? 0) - old) + (compaction[key] ?? 0);
  }
  usage.cost_usd = ownCost === null || !finite(compaction.cost_usd) ? null : Math.max(0, ownCost - oldKnown) + compaction.cost_usd;
  if (usage.cost_usd === null && (ownKnown !== undefined || summaryKnown !== undefined)) {
    usage.known_cost_usd = Math.max(0, (ownKnown ?? 0) - oldKnown) + (summaryKnown ?? 0);
  } else delete usage.known_cost_usd;
  usage.cache_creation_tokens = usage.cache_write_tokens;
  usage.compaction = compaction;
  if (compaction.cost_partial || !finite(result.usage?.cost_usd)) usage.cost_partial = true;
  return { ...result, usage };
}

/** Same totals as the run summary, including zeros but never invented costs. */
export function compactionCostEvent(result: { usage?: import("../contracts/runtime.js").RuntimeResult["usage"]; model?: unknown }): {
  contextTokens: number;
  tokens: {
    input: any;
    output: any;
    cacheReadTokens: any;
    cacheCreationTokens: any;
  };
  costPartial?: boolean;
  cumulativeUsd: number | null;
  knownCostUsd?: number;
  type: string;
  sdk: string;
  model: unknown;
} {
  const usage = result.usage ?? {};
  return { type: "cost_accumulated", sdk: "pi", model: result.model,
    cumulativeUsd: finite(usage.cost_usd) ? usage.cost_usd : null,
    ...(finite(usage.known_cost_usd) ? { knownCostUsd: usage.known_cost_usd } : {}),
    ...(usage.cost_partial ? { costPartial: true } : {}),
    // Billing totals remain inclusive; occupancy consumers must not count summaries.
    contextTokens: Math.min(Number.MAX_SAFE_INTEGER, (Object.keys(fields) as UsageKey[]).filter((key) => key !== "cost_usd")
      .reduce((sum, key) => sum + Math.max(0, (usage[key] ?? 0) - (usage.compaction?.[key] ?? 0)), 0)),
    tokens: { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cache_read_tokens ?? 0, cacheCreationTokens: usage.cache_write_tokens ?? 0 } };
}

/**
 * Fold summary requests observed so far into a provisional ("so far") run
 * receipt. Fully priced spend on both sides stays a number; an unknown on
 * either side (the receipt's own, or a dispatched summary request without a
 * price) makes the so-far amount explicit unknown with every priced part kept
 * as known. A known amount is reported only when the receipt or a dispatched
 * summary observed a price (a measured zero included); a never-dispatched
 * summary is no spend. The marker stays: the result is still only "so far".
 */
export function withProvisionalCompaction<T extends { provisional?: unknown; cumulativeUsd?: unknown; knownCostUsd?: unknown; tokens?: Record<string, unknown> }>(event: T, collector: ReturnType<typeof createCompactionUsage>): T {
  if (event?.provisional !== true) return event;
  const slice = collector.slice();
  if (!slice) return event;
  const dispatched = slice.requests.some((row) => row.providerInvoked !== false);
  const summaryCost = !dispatched ? undefined : finite(slice.cost_usd) ? slice.cost_usd : null;
  const summaryKnown = !dispatched ? undefined
    : finite(slice.cost_usd) ? slice.cost_usd : finite(slice.known_cost_usd) ? slice.known_cost_usd : undefined;
  const ownCost = event.cumulativeUsd === null ? null : finite(event.cumulativeUsd) ? event.cumulativeUsd : undefined;
  const ownKnown = ownCost ?? (finite(event.knownCostUsd) ? event.knownCostUsd : undefined);
  const { knownCostUsd: _ownKnown, cumulativeUsd: _ownCost, ...rest } = event;
  const tokens = event.tokens ?? {};
  const add = (value: unknown, extra: number | null | undefined) => (finite(value) ? value : 0) + (finite(extra) ? extra : 0);
  const unknown = ownCost === null || summaryCost === null;
  const cost = unknown ? {
    cumulativeUsd: null,
    ...(ownKnown === undefined && summaryKnown === undefined ? {} : { knownCostUsd: (ownKnown ?? 0) + (summaryKnown ?? 0) }),
  } : ownCost === undefined && summaryCost === undefined ? {} : { cumulativeUsd: (ownCost ?? 0) + (summaryCost ?? 0) };
  return { ...rest, ...cost,
    tokens: { ...tokens, input: add(tokens.input, slice.input_tokens), output: add(tokens.output, slice.output_tokens),
      cacheReadTokens: add(tokens.cacheReadTokens, slice.cache_read_tokens), cacheCreationTokens: add(tokens.cacheCreationTokens, slice.cache_write_tokens) } } as unknown as T;
}

/** One receipt's inference part: `cost` undefined = no observation, null = explicit unknown. */
export type ReceiptInference = { cost: number | null | undefined; knownCostUsd?: number; input: number; output: number; cacheRead: number; cacheWrite: number };
/** What one `cost_accumulated` receipt contains: its inference part and the summary requests folded in. */
export type ReceiptParts = { inference: ReceiptInference; summaries: CompactionRequest[] };

// Non-enumerable and symbol-keyed: never serialized, compared or forwarded.
const RECEIPT_PARTS = Symbol("mono-agent.cost-receipt-parts");

/**
 * Record, on the receipt object itself, which summary requests it includes and
 * what it reports without them. A router adding attempts reads it to publish
 * the inference part plus the deduplicated summaries of the whole logical run,
 * instead of guessing which summaries a given receipt already contains.
 */
export function withReceiptParts<T extends object>(event: T, parts: ReceiptParts): T {
  if (event !== null && typeof event === "object" && Object.isExtensible(event)) {
    Object.defineProperty(event, RECEIPT_PARTS, { value: parts, enumerable: false, configurable: true });
  }
  return event;
}

export function receiptParts(event: unknown): ReceiptParts | undefined {
  if (event === null || typeof event !== "object") return undefined;
  const parts = (event as Record<symbol, unknown>)[RECEIPT_PARTS] as ReceiptParts | undefined;
  return parts && typeof parts === "object" && parts.inference && Array.isArray(parts.summaries) ? parts : undefined;
}

/** A `cost_accumulated` event's own figures as an inference receipt. */
export function eventInference(event: { cumulativeUsd?: unknown; knownCostUsd?: unknown; tokens?: unknown } | null | undefined): ReceiptInference {
  const tokens = event?.tokens !== null && typeof event?.tokens === "object" ? event.tokens as Record<string, unknown> : {};
  const count = (value: unknown) => finite(value) ? value : 0;
  const cost = event?.cumulativeUsd === null ? null : finite(event?.cumulativeUsd) ? event.cumulativeUsd : undefined;
  return { cost, ...(cost === null && finite(event?.knownCostUsd) ? { knownCostUsd: event.knownCostUsd } : {}),
    input: count(tokens.input), output: count(tokens.output), cacheRead: count(tokens.cacheReadTokens), cacheWrite: count(tokens.cacheCreationTokens) };
}

const NO_INFERENCE: ReceiptInference = { cost: undefined, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * The run's live event sink with summary spend folded into its "so far"
 * receipts. Each provisional receipt is forwarded with the summaries observed
 * so far; when a lifecycle event changes the deduplicated summary evidence, the
 * latest receipt is published again with it (or a summary-only receipt before
 * the first request), so a cancellation that seals the turn before the next
 * request keeps a paid summary. Nothing provisional follows the run's final
 * receipt.
 */
export function provisionalCompactionRelay(collector: ReturnType<typeof createCompactionUsage>, sink: ((event: any) => void) | undefined, model: unknown): (event: any) => void {
  let base: any = null;
  let folded: string | undefined;
  let settled = false;
  const evidence = () => {
    const slice = collector.slice();
    if (!slice?.requests.some((row) => row.providerInvoked !== false)) return undefined;
    return JSON.stringify([slice.input_tokens, slice.output_tokens, slice.cache_read_tokens, slice.cache_write_tokens, slice.cost_usd, slice.known_cost_usd ?? null]);
  };
  const summaries = () => [...(collector.slice()?.requests ?? [])];
  return (event: any) => {
    collector.observe(event);
    if (event?.type === "cost_accumulated") {
      if (event.provisional === true) {
        base = event;
        folded = evidence();
        sink?.(withReceiptParts(withProvisionalCompaction(event, collector), { inference: eventInference(event), summaries: summaries() }));
        return;
      }
      settled = true;
      // A final receipt from the run itself folds no summary in.
      if (!receiptParts(event)) withReceiptParts(event, { inference: eventInference(event), summaries: [] });
    }
    sink?.(event);
    if (settled || event?.type !== "context_compaction") return;
    const now = evidence();
    if (now === undefined || now === folded) return;
    folded = now;
    // Before the first request a summary-only receipt has no own observation.
    sink?.(withReceiptParts(withProvisionalCompaction(base ?? { type: "cost_accumulated", sdk: "pi", model, provisional: true,
      tokens: { input: 0, output: 0, cacheReadTokens: 0, cacheCreationTokens: 0 } }, collector),
    { inference: base ? eventInference(base) : { ...NO_INFERENCE }, summaries: summaries() }));
  };
}

/** Only a bounded billing projection crosses the manual operator boundary. */
export function manualCompactionAccounting(slice: CompactionSlice | null | undefined): {
  version: number;
  usageIncluded: boolean;
  requests: {
    status: string | undefined;
    input: number | null | undefined;
    output: number | null | undefined;
    cacheRead: number | null | undefined;
    cacheWrite: number | null | undefined;
    costUsd: number | null | undefined;
    model?: string;
    providerInvoked?: boolean;
    requestId: string;
  }[];
} | undefined {
  if (!slice) return undefined;
  return { version: 2, usageIncluded: false, requests: slice.requests.slice(0, 2).map((row) => ({
    requestId: row.requestId, ...(typeof row.providerInvoked === "boolean" ? { providerInvoked: row.providerInvoked } : {}), ...(row.model ? { model: row.model } : {}), status: row.status,
    input: row.input_tokens, output: row.output_tokens, cacheRead: row.cache_read_tokens,
    cacheWrite: row.cache_write_tokens, costUsd: row.cost_usd,
  })) };
}

type UsageKey = "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "cost_usd";
type RawUsageKey = "input" | "output" | "cacheRead" | "cacheWrite" | "costUsd";
type CompactionRequest = Partial<Record<UsageKey | RawUsageKey, number | null>> & { requestId: string; model?: string | null | undefined; status?: string | undefined; providerInvoked?: boolean | undefined };
type CompactionSlice = Partial<Record<UsageKey, number | null>> & { version: number; requests: CompactionRequest[]; cost_partial?: boolean; known_cost_usd?: number };
