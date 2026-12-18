import type { RuntimeSubagentRunResult } from "../contracts/runtime.js";

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const count = (value: unknown): value is number => amount(value) && Number.isSafeInteger(value);
const field = (value: unknown): value is string => typeof value === "string" && !!value && value.length <= 256;

function metering(usage: Record<string, unknown>, cost: unknown): RuntimeSubagentRunResult["metering"] {
  const counters = [usage.input_tokens ?? usage.input, usage.output_tokens ?? usage.output,
    usage.cache_read_tokens ?? usage.cacheRead, usage.cache_write_tokens ?? usage.cache_creation_tokens ?? usage.cacheWrite];
  const [input, output, cacheRead, cacheWrite] = counters.map((n) => count(n) ? n : 0);
  const reasoning = usage.reasoning_tokens ?? usage.reasoning;
  const tokens = counters.some(count) ? { input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite!,
    ...(count(reasoning) && reasoning <= output! ? { reasoning } : {}) } : undefined;
  const fallback = record(cost);
  const nested = record(usage.cost);
  for (const [source, key, lower] of [[usage, "cost_usd", "known_cost_usd"], [fallback, "total", "knownCostUsd"],
    [fallback, "totalUsd", "knownCostUsd"], [nested, "total", "knownCostUsd"]] as const) {
    const total = source[key], known = source[lower];
    if (total === undefined) continue;
    return { ...(tokens ? { tokens } : {}), cost: amount(total) ? { kind: "exact", usd: total }
      : amount(known) ? { kind: "lower_bound", knownUsd: known } : { kind: "unknown" } };
  }
  return tokens ? { tokens, cost: { kind: "unknown" } } : undefined;
}

/** Drop provider objects, receipts and diagnostics. Only positive evidence can describe an executed route. */
export function nativeSubagentResult(raw: unknown): RuntimeSubagentRunResult {
  const result = record(raw);
  const numTurns = result.numTurns ?? record(result.diagnostics).turn_count;
  const limited = record(result.diagnostics).max_turns_hit === true || result.failureKind === "usage_limit" && /max turns?/iu.test(String(result.error));
  const failure = limited ? { kind: "usage_limit", message: typeof result.error === "string" && /max turns?/iu.test(result.error) ? result.error : "max turns reached" }
    : result.failureKind || result.error ? { kind: field(result.failureKind) ? result.failureKind : "failed",
      message: typeof result.error === "string" ? result.error : "The native subagent could not finish." } : undefined;
  const executed = {
    ...(field(result.model) ? { model: result.model } : {}), ...(field(result.effort) ? { effort: result.effort } : {}),
    ...(field(result.effectiveEffort) ? { effectiveEffort: result.effectiveEffort } : {}),
  };
  const measured = metering(record(result.usage), result.cost);
  return {
    ...(count(numTurns) ? { numTurns } : {}),
    text: typeof result.text === "string" ? result.text : "", delivery: failure || result.cancelled ? "unknown" : "delivered",
    ...(failure ? { failure } : {}), ...(result.cancelled === true ? { cancelled: true } : {}),
    ...(measured ? { metering: measured } : {}), ...(Object.keys(executed).length ? { executed } : {}),
  };
}
