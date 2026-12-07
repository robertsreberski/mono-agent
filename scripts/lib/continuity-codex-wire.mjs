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

function isReplayedAssistantOutput(item) {
  return item?.type === "reasoning" || item?.type === "function_call"
    || item?.type === "message" && item.role === "assistant";
}

export function validCodexReasoning(body, expectedEffort) {
  const items = body.input;
  if (!Array.isArray(items)) return false;
  let effective = body.reasoning?.effort;
  if (effective !== undefined && !EFFORTS.has(effective)) return false;
  let replayedAssistantOutput = false;
  for (const [index, item] of items.entries()) {
    if (item?.type !== "configuration_update") {
      if (isReplayedAssistantOutput(item)) replayedAssistantOutput = true;
      continue;
    }
    // Pi puts the first effort at the top level, never in an update before
    // replayed assistant output has established a baseline.
    if (!replayedAssistantOutput || !exactKeys(item, ["type", "reasoning"]) || !exactKeys(item.reasoning, ["effort"])
      || effective === undefined || !EFFORTS.has(item.reasoning.effort) || effective === item.reasoning.effort) return false;
    // Historical updates prefix replayed assistant output. The last update
    // stays in force even if the request does not need a terminal update.
    if (index < items.length - 1 && !isReplayedAssistantOutput(items[index + 1])) return false;
    effective = item.reasoning.effort;
  }
  if (expectedEffort === undefined) return true;
  return expectedEffort === "off" ? effective === undefined || effective === "none" : effective === expectedEffort;
}
