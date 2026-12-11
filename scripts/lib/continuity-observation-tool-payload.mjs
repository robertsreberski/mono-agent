// Offline readers of the web console's state.sqlite see tool payloads as the
// console stores them. From schema 47 a large settled `args`/`result` is a
// reference whose full body lives in tool-payloads.sqlite; these readers never
// open that file, so a reference reads exactly like a browser preview: the
// preview value, flagged truncated, with the original length and digest.
const REF_KEYS = ["$monoToolPayload", "digest", "chars", "kind", "preview"];

export function isWebToolPayloadRef(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === REF_KEYS.length && keys.every((key) => REF_KEYS.includes(key))
    && value.$monoToolPayload === 1 && typeof value.digest === "string" && /^[0-9a-f]{64}$/u.test(value.digest)
    && Number.isSafeInteger(value.chars) && value.chars > 0 && (value.kind === "text" || value.kind === "json")
    && value.preview !== undefined;
}

function previewCall(call) {
  if (call === null || typeof call !== "object" || Array.isArray(call)) return call;
  const args = isWebToolPayloadRef(call.args) ? call.args : undefined;
  const result = isWebToolPayloadRef(call.result) ? call.result : undefined;
  if (!args && !result) return call;
  return {
    ...call,
    ...(args ? { args: args.preview, argsTruncated: true, argsBytes: args.chars, argsDigest: args.digest } : {}),
    ...(result ? { result: result.preview, resultTruncated: true, resultBytes: result.chars, resultDigest: result.digest } : {}),
  };
}

/** One stored part with every payload reference read as a truncated preview. */
export function previewWebToolPayloadPart(part) {
  if (part === null || typeof part !== "object" || Array.isArray(part)) return part;
  if (part.type === "tool-call") return previewCall(part);
  if (part.type !== "subagent") return part;
  const own = previewCall(part);
  if (!Array.isArray(part.calls)) return own;
  const calls = part.calls.map(previewCall);
  return calls.some((call, index) => call !== part.calls[index]) ? { ...own, calls } : own;
}
