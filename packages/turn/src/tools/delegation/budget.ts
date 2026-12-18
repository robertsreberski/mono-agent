import type { RuntimeSubagentInstance } from "../../contracts/runtime.js";
import { createCountingSemaphore } from "../shared/semaphore.js";
import { costNumber } from "./activity.js";

interface Budget {
  total: number;
  bytes: number;
  warnedQueued: boolean;
  hasKnownCost: boolean;
  usage: RuntimeSubagentInstance["usage"];
  slots?: ReturnType<typeof createCountingSemaphore>;
}

const MAX_TRACKED_RUNS = 32;
const budgets = new WeakMap<object, Map<string, Budget>>();
function lookup(options: unknown) {
  return options && typeof options === "object" ? budgets.get(options) : undefined;
}

export function slotsForOptions(subagents: object, maximum: number, parentRunId: string | undefined) {
  const budget = budgetForRun(subagents, parentRunId);
  if (!budget.slots) budget.slots = createCountingSemaphore(maximum);
  return budget.slots;
}

function numberOrZero(value: unknown) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function emptyUsage(): RuntimeSubagentInstance["usage"] {
  return { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * Per-logical-run call, byte and subagent-usage budget, shared across router
 * attempts. `usage` rides the same entry so delegated spend inherits the
 * existing per-run keying and eviction instead of needing a second store.
 * @param subagents The run-scoped options object, stable across attempts.
 */
export function budgetForRun(subagents: object, parentRunId: string | undefined): Budget {
  const store = budgets.get(subagents) ?? new Map<string, Budget>();
  budgets.set(subagents, store);
  const key = parentRunId ?? "unkeyed";
  const existing = store.get(key);
  if (existing !== undefined) return existing;
  // Oldest-first eviction: Map preserves insertion order.
  while (store.size >= MAX_TRACKED_RUNS) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
  const fresh = { total: 0, bytes: 0, warnedQueued: false, hasKnownCost: false, usage: emptyUsage() };
  store.set(key, fresh);
  return fresh;
}

/**
 * How many subagents this logical run actually spawned.
 *
 * A read-only accessor so a provider can report `subagent_invoked` truthfully
 * without reaching into the run state, which is a deliberately private,
 * weakly keyed implementation detail. Returns 0 when nothing was ever
 * registered — a run with no `Agent` tool never creates a budget entry, and that
 * is indistinguishable from one that had the tool and never used it, which is
 * exactly what "no subagent was invoked" means for this signal.
 * @param subagents The run-scoped options object, or undefined.
 */
export function subagentInvocationCount(subagents: unknown, parentRunId: string | undefined): number {
  const store = lookup(subagents);
  if (!store) return 0;
  const entry = store.get(parentRunId ?? "unkeyed");
  return entry?.total ?? 0;
}

/**
 * What this logical run's synchronous subagents spent, summed across delegations.
 *
 * Providers fold synchronous child usage into parent totals. Detached jobs own
 * independent durable accounting and never mutate this budget after handoff.
 * Like `subagentInvocationCount`, this accessor keeps the run state private and
 * returns zeroes when the run has no synchronous child spend.
 * @param subagents The run-scoped options object, or undefined.
 */
export function subagentUsageForRun(subagents: unknown, parentRunId?: string): RuntimeSubagentInstance["usage"] {
  const store = lookup(subagents);
  const budget = store?.get(parentRunId ?? "unkeyed");
  const usage = budget?.usage;
  return {
    costUsd: usage === undefined ? 0 : costNumber(usage.costUsd),
    ...(usage?.knownCostUsd !== undefined ? { knownCostUsd: usage.knownCostUsd }
      : budget?.hasKnownCost && usage?.costUsd === 0 ? { knownCostUsd: 0 } : {}),
    input: numberOrZero(usage?.input),
    output: numberOrZero(usage?.output),
    cacheRead: numberOrZero(usage?.cacheRead),
    cacheWrite: numberOrZero(usage?.cacheWrite),
  };
}
