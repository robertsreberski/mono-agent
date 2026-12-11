// Offline readers of the web console's state.sqlite see tool payloads as the
// console stores them. From schema 47 a large settled `args`/`result` is a
// reference whose full body lives in tool-payloads.sqlite; these readers never
// open that file, so a genuine reference reads exactly like a browser preview:
// the preview value, flagged truncated, with the original length and digest.
//
// Shape is not trust: a tool value of the same shape is ordinary data. A value
// is a reference only when its seal verifies, under the key the console keeps
// in the same snapshot, for the message it is read from -- the console's rule.
import { createHmac, timingSafeEqual } from "node:crypto";

const REF_KEYS = ["$monoToolPayload", "digest", "chars", "kind", "preview", "seal"];
const HEX64 = /^[0-9a-f]{64}$/u;
const UNTRUSTED = () => false;

export function hasWebToolPayloadRefShape(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === REF_KEYS.length && keys.every((key) => REF_KEYS.includes(key))
    && value.$monoToolPayload === 1 && typeof value.digest === "string" && HEX64.test(value.digest)
    && Number.isSafeInteger(value.chars) && value.chars > 0 && (value.kind === "text" || value.kind === "json")
    && value.preview !== undefined && typeof value.seal === "string" && HEX64.test(value.seal);
}

/** `(messageId) => isRef(value)` for a snapshot; nothing is a reference without the snapshot's key. */
export function webToolPayloadTrust(db) {
  const hasSettings = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get();
  const stored = hasSettings ? db.prepare("SELECT value FROM settings WHERE key='tool_payload_seal_key_v1'").get()?.value : undefined;
  if (typeof stored !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(stored)) return () => UNTRUSTED;
  const key = Buffer.from(stored, "base64url");
  return (messageId) => (value) => {
    if (!hasWebToolPayloadRefShape(value)) return false;
    const expected = createHmac("sha256", key)
      .update(`mono-tool-payload-v1\0${messageId}\0${value.digest}\0${value.kind}\0${String(value.chars)}`, "utf8").digest();
    const actual = Buffer.from(value.seal, "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  };
}

function previewCall(call, isRef) {
  if (call === null || typeof call !== "object" || Array.isArray(call)) return call;
  const args = isRef(call.args) ? call.args : undefined;
  const result = isRef(call.result) ? call.result : undefined;
  if (!args && !result) return call;
  return {
    ...call,
    ...(args ? { args: args.preview, argsTruncated: true, argsBytes: args.chars, argsDigest: args.digest } : {}),
    ...(result ? { result: result.preview, resultTruncated: true, resultBytes: result.chars, resultDigest: result.digest } : {}),
  };
}

/** One stored part with every genuine payload reference read as a truncated preview. */
export function previewWebToolPayloadPart(part, isRef = UNTRUSTED) {
  if (part === null || typeof part !== "object" || Array.isArray(part)) return part;
  if (part.type === "tool-call") return previewCall(part, isRef);
  if (part.type !== "subagent") return part;
  const own = previewCall(part, isRef);
  if (!Array.isArray(part.calls)) return own;
  const calls = part.calls.map((call) => previewCall(call, isRef));
  return calls.some((call, index) => call !== part.calls[index]) ? { ...own, calls } : own;
}
