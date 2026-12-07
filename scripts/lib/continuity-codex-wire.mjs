// Shared Pi 1.8.0 Codex wire validation. No authority, transport, or pricing.
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const exactKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function validCodexOutputLimit(body, outputMax) {
  // The field is optional (not every model supports it). This is a wire
  // bound only: admission and settlement still use their existing worst case.
  const cap = body.max_output_tokens;
  return !Object.hasOwn(body, "max_output_tokens")
    || Number.isSafeInteger(cap) && cap >= 16 && cap <= outputMax;
}

export function validCodexReasoning(body, expectedEffort) {
  const items = body.input;
  if (!Array.isArray(items)) return false;
  let effective = body.reasoning?.effort;
  if (effective !== undefined && !EFFORTS.has(effective)) return false;
  for (const [index, item] of items.entries()) {
    if (item?.type !== "configuration_update") continue;
    if (!exactKeys(item, ["type", "reasoning"]) || !exactKeys(item.reasoning, ["effort"])
      || effective === undefined || !EFFORTS.has(item.reasoning.effort) || effective === item.reasoning.effort) return false;
    // Historical updates prefix replayed assistant output. The last update
    // stays in force even if the request does not need a terminal update.
    if (index < items.length - 1) {
      const next = items[index + 1];
      if (!(next?.type === "reasoning" || next?.type === "function_call" || next?.type === "message" && next.role === "assistant")) return false;
    }
    effective = item.reasoning.effort;
  }
  if (expectedEffort === undefined) return true;
  return expectedEffort === "off" ? effective === undefined || effective === "none" : effective === expectedEffort;
}
