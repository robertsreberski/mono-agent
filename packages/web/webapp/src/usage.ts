import type { ThreadDetail, WebMessage } from "./types";
import {
  childRecord,
  dataLayers,
  isCompactionTelemetry,
  isContextTelemetry,
  normalizeUsage,
  numericValue,
  stringValue,
} from "../../src/message-cost.js";
import { messageUsageRollup } from "../../src/message-cost.js";
import { sumThreadUsage } from "../../src/thread-usage.js";
import type { WebThreadUsage, WebUsageSlice } from "../../src/contracts.js";

export interface ConsoleTokenUsage {
  readonly input?: number;
  readonly cachedInput?: number;
  readonly cacheCreation?: number;
  readonly output?: number;
  readonly reasoning?: number;
  readonly model?: string;
  readonly cacheHitRatio?: number;
}

export interface ConsoleContextUsage extends ConsoleTokenUsage {
  readonly total: number;
  readonly contextWindow?: number;
  /** The measured request ran with the 1M selection; its window may still be capped. */
  readonly context1M?: boolean;
}

/** Pi's opt-in long-context window; a measurement at or above it ran on 1M. */
export const CONTEXT_1M_TOKENS = 1_000_000;

export type ConsoleContextStatus =
  | "current"
  | "updating"
  | "awaiting_measurement"
  | "last_measured"
  | "unavailable";

export interface ConsoleContextProjection {
  readonly status: ConsoleContextStatus;
  readonly usage?: ConsoleContextUsage;
  readonly measuredModel?: string;
  readonly reason?: string;
  /** Structured rendering facts; wording never has to be parsed from reason. */
  readonly nextModel?: string;
  /** Same model, different context-window selection for the next turn. */
  readonly nextContext1M?: boolean;
  readonly lastTurnFailed?: boolean;
  readonly noContextRuntime?: "claude";
  readonly compaction?: { readonly tokensBefore?: number; readonly tokensAfter?: number; readonly tokenCountsExact?: boolean; readonly running: boolean };
}

export interface ConsoleUsage {
  readonly context: ConsoleContextProjection;
}

export interface ConsoleUsageOptions {
  readonly selectedModel?: string;
  /**
   * The next turn's context-window selection, when the selected model offers
   * one. A selection is intent, never a measurement: it only decides whether
   * the latest measurement still describes what the next turn will run on.
   */
  readonly selectedContext1M?: boolean;
}

/**
 * One rendering of a dollar figure for the whole console, so a delegation's own
 * cost and the conversation total that contains it read the same. Sub-cent
 * amounts keep four places, because most single turns are sub-cent and `$0.00`
 * says nothing.
 */
export const formatUsd = (cost: number): string =>
  `$${cost.toFixed(cost > 0 && cost < 0.01 ? 4 : 2)}`;

export const formatTokenCount = (tokens: number): string => {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/u, "")}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/u, "")}k`;
  return String(tokens);
};

/** Token-weighted share of prompt tokens served from cache, including reported child work. */
export const conversationCacheHitPercent = (total: WebUsageSlice | undefined): string | undefined => {
  const tokens = total?.tokens;
  if (tokens === undefined) return undefined;
  // Input includes writes, so the denominator is the two dialog columns together.
  const prompt = tokens.input + tokens.cacheWrite + tokens.cacheRead;
  if (!Number.isFinite(prompt) || prompt <= 0 || !Number.isFinite(tokens.cacheRead)) return undefined;
  const percent = tokens.cacheRead / prompt * 100;
  return percent > 0 && percent < 0.5 ? "<1%" : `${Math.round(percent)}%`;
};

export const contextLevel = (percent: number | undefined): "normal" | "warning" | "danger" =>
  percent !== undefined && percent >= 95 ? "danger" : percent !== undefined && percent >= 80 ? "warning" : "normal";

export function windowUsage(detail: ThreadDetail): WebThreadUsage {
  const rollups = detail.messages.filter((message) => message.role === "assistant").map(messageUsageRollup);
  const settled = detail.messages.filter((message) => message.role === "assistant"
    && message.turnId !== undefined && message.status !== "running").length;
  const usage = sumThreadUsage(rollups, new Date().toISOString(), settled);
  if (detail.messagesNextCursor === undefined) return usage;
  // Unseen pages may contain settled turns even when this window has none.
  const { settledAssistantTurns: _windowOnly, ...partial } = usage;
  let partialSubagents: WebThreadUsage["subagents"];
  if (usage.subagents !== undefined) {
    const { runsWithTokens: _windowRuns, ...windowSubagents } = usage.subagents;
    partialSubagents = { ...windowSubagents, ...partialCost(windowSubagents), tokensPartial: true, costPartial: true };
  }
  return {
    ...partial,
    total: { ...usage.total, ...partialCost(usage.total), tokensPartial: true, costPartial: true },
    ...(usage.upkeep ? { upkeep: { ...usage.upkeep, ...partialCost(usage.upkeep), tokensPartial: true, costPartial: true } } : {}),
    ...(usage.compaction ? { compaction: { ...usage.compaction, ...partialCost(usage.compaction), tokensPartial: true, costPartial: true } } : {}),
    byModel: usage.byModel.map((model) => ({ ...model, ...partialCost(model), costPartial: true, tokensPartial: true })),
    ...(partialSubagents === undefined ? {} : { subagents: partialSubagents }),
  };
}

interface OrderedObservation {
  readonly order: number;
  readonly timestamp?: number;
}

interface ContextObservation extends OrderedObservation {
  readonly usage: ConsoleContextUsage;
  readonly messageStatus: WebMessage["status"];
}

interface CompactionObservation extends OrderedObservation {
  readonly status: "running" | "succeeded";
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly tokenCountsExact?: boolean;
}

const contextUsage = (data: unknown): ConsoleContextUsage | undefined => {
  const usage = normalizeUsage(data);
  // ACP reports its exact snapshot as `context: { used, window }` rather than
  // the token object emitted by Pi/Codex/OpenCode. Keep this fallback confined
  // to context telemetry: aggregate billing events must never become an
  // inferred occupancy measurement.
  const contextRecords = dataLayers(data).flatMap((layer) => {
    const context = childRecord(layer, "context");
    return context === undefined ? [] : [context];
  });
  const total = usage?.total ?? numericValue(contextRecords, ["used"]);
  const contextWindow = usage?.contextWindow ?? numericValue(contextRecords, ["window"]);
  if (total === undefined || total < 0) return undefined;
  const context1M = [...dataLayers(data)].reverse().find((layer) => typeof layer.context1M === "boolean")?.context1M;
  return {
    total,
    ...(usage?.input === undefined ? {} : { input: usage.input }),
    ...(usage?.cachedInput === undefined ? {} : { cachedInput: usage.cachedInput }),
    ...(usage?.cacheCreation === undefined ? {} : { cacheCreation: usage.cacheCreation }),
    ...(usage?.output === undefined ? {} : { output: usage.output }),
    ...(usage?.reasoning === undefined ? {} : { reasoning: usage.reasoning }),
    ...(usage?.model === undefined ? {} : { model: usage.model }),
    ...(usage?.cacheHitRatio === undefined ? {} : { cacheHitRatio: usage.cacheHitRatio }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(context1M === true ? { context1M: true } : {}),
  };
};

/**
 * Whether a measurement ran on the 1M selection. Older agents did not label
 * it, but their uncapped 1M runs still report the 1M window.
 */
const measuredOn1M = (usage: ConsoleContextUsage): boolean =>
  usage.context1M === true || (usage.contextWindow ?? 0) >= CONTEXT_1M_TOKENS;

const occursAfter = (candidate: OrderedObservation, reference: OrderedObservation): boolean => {
  if (
    candidate.timestamp !== undefined &&
    reference.timestamp !== undefined &&
    candidate.timestamp !== reference.timestamp
  ) {
    return candidate.timestamp > reference.timestamp;
  }
  return candidate.order > reference.order;
};

const latestObservation = <T extends OrderedObservation>(values: readonly T[]): T | undefined =>
  values.reduce<T | undefined>(
    (latest, candidate) => latest === undefined || occursAfter(candidate, latest) ? candidate : latest,
    undefined,
  );

const contextProjection = (
  detail: ThreadDetail,
  selectedModel: string | undefined,
  selectedContext1M: boolean | undefined,
): ConsoleContextProjection => {
  const contexts: ContextObservation[] = [];
  const compactions: CompactionObservation[] = [];
  let order = 0;

  for (const message of detail.messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.type !== "telemetry") continue;
      order += 1;
      const layers = dataLayers(part.data);
      const innerToOuter = [...layers].reverse();
      const timestamp = numericValue(innerToOuter, ["timestamp"]);
      if (isContextTelemetry(part.event, layers)) {
        const usage = contextUsage(part.data);
        if (usage !== undefined) {
          contexts.push({
            usage,
            messageStatus: message.status,
            order,
            ...(timestamp === undefined ? {} : { timestamp }),
          });
        }
      }
      if (isCompactionTelemetry(part.event, layers)) {
        const status = stringValue(innerToOuter, ["status"]);
        if (status === "running" || status === "succeeded") {
          compactions.push({
            status,
            order,
            ...(numericValue(innerToOuter, ["tokensBefore"]) === undefined ? {} : { tokensBefore: numericValue(innerToOuter, ["tokensBefore"]) }),
            ...(numericValue(innerToOuter, ["tokensAfter"]) === undefined ? {} : { tokensAfter: numericValue(innerToOuter, ["tokensAfter"]) }),
            ...(innerToOuter.find((layer) => typeof layer.tokenCountsExact === "boolean")?.tokenCountsExact === undefined
              ? {} : { tokenCountsExact: innerToOuter.find((layer) => typeof layer.tokenCountsExact === "boolean")?.tokenCountsExact as boolean }),
            ...(timestamp === undefined ? {} : { timestamp }),
          });
        }
      }
    }
  }

  // A failed/cancelled/interrupted turn can report usage for a request that was
  // never committed to the conversation. Exact snapshots from those messages
  // are deliberately excluded; completed and currently-running turns remain.
  const latestExact = latestObservation(contexts.filter(
    (observation) => observation.messageStatus === "complete" || observation.messageStatus === "running",
  ));
  const latestInvalidation = latestObservation(compactions);
  const invalidated = latestInvalidation !== undefined &&
    (latestExact === undefined || occursAfter(latestInvalidation, latestExact));
  const nextModel = selectedModel?.trim() || undefined;
  // A changed window on the SAME model: the measured denominator is not the
  // one the next turn will run against. A model change is reported instead.
  const windowChanged = latestExact !== undefined && selectedContext1M !== undefined
    && (nextModel === undefined || latestExact.usage.model === nextModel)
    && measuredOn1M(latestExact.usage) !== selectedContext1M;

  if (invalidated && latestInvalidation !== undefined) {
    const after = latestInvalidation.tokensAfter;
    return {
      status: "awaiting_measurement",
      ...(latestInvalidation.status === "running" && latestExact !== undefined ? { usage: latestExact.usage }
        : after === undefined || after < 0 ? {} : { usage: {
          total: after,
          ...(latestExact?.usage.contextWindow === undefined || windowChanged ? {} : { contextWindow: latestExact.usage.contextWindow }),
        } }),
      ...(windowChanged ? { nextContext1M: selectedContext1M } : {}),
      compaction: {
        running: latestInvalidation.status === "running",
        ...(latestInvalidation.tokensBefore === undefined ? {} : { tokensBefore: latestInvalidation.tokensBefore }),
        ...(after === undefined ? {} : { tokensAfter: after }),
        ...(latestInvalidation.tokenCountsExact === undefined ? {} : { tokenCountsExact: latestInvalidation.tokenCountsExact }),
      },
      reason: after === undefined ? "Compaction changed the context. It's measured again on the next turn."
        : "Estimated after compaction. Measured exactly on the next turn.",
    };
  }

  const runStatus = detail.thread.runState.status;
  const running = runStatus === "running" || detail.messages.some((message) => message.status === "running");
  if (running) {
    if (latestExact === undefined) {
      return {
        status: "updating",
        reason: "The current turn has not reported an exact provider measurement yet.",
      };
    }
    return {
      status: "updating",
      usage: latestExact.usage,
      ...(latestExact.usage.model === undefined ? {} : { measuredModel: latestExact.usage.model }),
      reason: "The provider measurement is exact, but the current turn is still updating context.",
    };
  }

  if (latestExact !== undefined) {
    const measuredModel = latestExact.usage.model;
    const modelMismatch = nextModel !== undefined && measuredModel !== nextModel;
    const failedTurn = runStatus === "failed" || runStatus === "cancelled" || runStatus === "interrupted";
    if (failedTurn || modelMismatch || windowChanged) {
      return {
        status: "last_measured",
        usage: latestExact.usage,
        ...(measuredModel === undefined ? {} : { measuredModel }),
        ...(modelMismatch ? { nextModel } : windowChanged ? { nextContext1M: selectedContext1M } : { lastTurnFailed: true }),
        reason: modelMismatch
          ? measuredModel === undefined
            ? `The exact measurement did not identify its model; the next turn is set to ${nextModel}.`
            : `This measurement belongs to ${measuredModel}; the next turn is set to ${nextModel}.`
          : windowChanged
            ? selectedContext1M
              ? "This measurement used the standard context window; the next turn requests 1M."
              : "This measurement used the 1M context window; the next turn uses the standard window."
            : "The latest turn did not complete, so this is the last successful provider measurement.",
      };
    }
    return {
      status: "current",
      usage: latestExact.usage,
      ...(measuredModel === undefined ? {} : { measuredModel }),
    };
  }

  return {
    status: "unavailable",
    ...(nextModel?.startsWith("claude:") ? { noContextRuntime: "claude" as const } : {}),
    reason: nextModel?.startsWith("claude:")
      ? "This Claude runtime does not expose exact context measurements."
      : "Exact context usage has not been reported for this conversation.",
  };
};

export const conversationConsoleUsage = (
  detail: ThreadDetail | null,
  options: ConsoleUsageOptions = {},
): ConsoleUsage | null => {
  if (detail === null) return null;

  return { context: contextProjection(detail, options.selectedModel, options.selectedContext1M) };
};

function partialCost(slice: WebUsageSlice): WebUsageSlice {
  const known = slice.costUsd ?? slice.knownCostUsd;
  return { costUsd: null, ...(known === undefined ? {} : { knownCostUsd: known }) };
}

/**
 * A cost as drawn and as announced. A floor is drawn `$2.48+`; screen readers
 * would read that `+` as "plus", so the spoken form says "at least" instead.
 */
export interface CostText {
  readonly text: string;
  readonly spoken: string;
}

export interface CostTextOptions {
  /** Separately priced spend inside an unknown total (`knownCostUsd`/`monthKnownUsd`). */
  readonly knownCostUsd?: number | undefined;
  /** The amount is a floor because some of its observations are not loaded. */
  readonly partial?: boolean | undefined;
  /** Words for an unknown total with nothing priced; defaults to "cost unknown". */
  readonly unknown?: string | undefined;
  /** Qualifier after every form, such as "so far", "total" or "this month". */
  readonly suffix?: string | undefined;
}

const plainCost = (text: string): CostText => ({ text, spoken: text });

/**
 * The console's one rendering of a total that may contain unpriced work.
 *
 * Fully priced: `$2.48`. Unknown with a priced part: `$2.48+`, the priced part
 * as a floor of the total rather than a second, competing figure. Unknown with
 * nothing priced (a zero priced part included): the caller's unknown words. A
 * partial-coverage floor uses the same `$2.48+`. Presentation only: the wire
 * still carries an unknown total and its separate known amount.
 */
export function costText(costUsd: number | null, options: CostTextOptions = {}): CostText {
  const tail = options.suffix === undefined ? "" : ` ${options.suffix}`;
  if (costUsd === null) {
    const known = options.knownCostUsd;
    if (known === undefined || !(known > 0)) return plainCost(`${options.unknown ?? "cost unknown"}${tail}`);
    return { text: `${formatUsd(known)}+${tail}`, spoken: `at least ${formatUsd(known)}${tail}, some cost unknown` };
  }
  if (options.partial === true) return { text: `${formatUsd(costUsd)}+${tail}`, spoken: `at least ${formatUsd(costUsd)}${tail}` };
  return plainCost(`${formatUsd(costUsd)}${tail}`);
}

/** A usage slice's cost, without inventing a free unknown request. */
export const usageCostText = (slice: WebUsageSlice): CostText => slice.pending ? plainCost("pending")
  : slice.costUsd === undefined ? plainCost("—")
  : costText(slice.costUsd, { knownCostUsd: slice.knownCostUsd, partial: slice.costPartial === true, unknown: "unknown" });

export const formatUsageCost = (slice: WebUsageSlice): string => usageCostText(slice).text;
