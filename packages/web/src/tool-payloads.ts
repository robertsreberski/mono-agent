import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { WebMessagePart, WebToolCall } from "./contracts.js";
import { WebConsoleError } from "./errors.js";
import { isAskUserToolName } from "./run-activity.js";

/**
 * How much of a tool call's `result`/`args` a browser read carries.
 *
 * Measured on a real fleet transcript: a 4-message tool-heavy conversation is
 * 231 KB, of which 211 KB is `tool-call` result bodies (single `Exec`/`ReadSkill`
 * results run 14-21 KB). The rows are collapsed, so what the operator sees of
 * one is its first screenful; the rest is a request away.
 */
export const TOOL_PAYLOAD_PREVIEW_CHARS = 4_096;

/**
 * Above this many serialized characters a settled payload leaves
 * `messages.parts_json` for the payload store, keeping only the preview a
 * browser read would serve anyway. Twice the preview, so an externalized value
 * always saves at least half of itself inline.
 */
export const TOOL_PAYLOAD_EXTERNAL_CHARS = 8_192;

/** The reserved key that marks a stored value as a reference to a body held elsewhere. */
export const TOOL_PAYLOAD_REF_KEY = "$monoToolPayload";

/**
 * What a large `result`/`args` becomes inside `parts_json`.
 *
 * The reference replaces the value IN PLACE rather than sitting beside it, so
 * every store path that copies or merges a call's `result`/`args` by value
 * carries the reference along unchanged. `kind` records whether the body is a
 * string (`text`) or JSON text to parse (`json`); the body itself is only text,
 * so equal text of either kind shares one content-addressed body.
 *
 * SHAPE IS NOT TRUST. Tool arguments and results are arbitrary JSON, so an
 * agent, an operator, or a pre-upgrade row can hold an object of exactly this
 * shape. Only storage can mint `seal`: an HMAC, under a key kept in the
 * database, over the owning message id and the body's identity. A value is a
 * reference only when its seal verifies for the message it is read from;
 * anything else -- including a lookalike copied between messages -- is an
 * ordinary literal value and round-trips exactly as stored.
 */
export interface ToolPayloadRef {
  readonly $monoToolPayload: 1;
  /** Lowercase sha-256 hex of the serialized value: the wire's `resultDigest`/`argsDigest`. */
  readonly digest: string;
  /** Serialized character length: the wire's `resultBytes`/`argsBytes`. */
  readonly chars: number;
  readonly kind: "text" | "json";
  /** Exactly what a browser read serves in place of the value. */
  readonly preview: unknown;
  /** Storage-minted proof that this message owns the reference; see {@link ToolPayloadTrust}. */
  readonly seal: string;
}

const DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
/** In `u` mode a well-formed pair is one astral code point, so only a lone surrogate matches. */
const LONE_SURROGATE = /\p{Cs}/u;
const REF_KEYS = new Set([TOOL_PAYLOAD_REF_KEY, "digest", "chars", "kind", "preview", "seal"]);

/** The stored shape only. Never sufficient on its own: see {@link ToolPayloadTrust}. */
export function hasToolPayloadRefShape(value: unknown): value is ToolPayloadRef {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === REF_KEYS.size
    && keys.every((key) => REF_KEYS.has(key))
    && record[TOOL_PAYLOAD_REF_KEY] === 1
    && typeof record.digest === "string" && DIGEST_PATTERN.test(record.digest)
    && Number.isSafeInteger(record.chars) && (record.chars as number) > 0
    && (record.kind === "text" || record.kind === "json")
    && record.preview !== undefined
    && typeof record.seal === "string" && DIGEST_PATTERN.test(record.seal);
}

/**
 * Decides which stored values are references, for ONE message.
 *
 * `seal` mints the proof for a reference this message is about to store;
 * `isRef` accepts only a value whose proof verifies for this message.
 */
export interface ToolPayloadTrust {
  isRef(value: unknown): value is ToolPayloadRef;
  seal(identity: { readonly digest: string; readonly kind: "text" | "json"; readonly chars: number }): string;
}

/** Trust nothing: every value is literal. What a reader without the key must assume. */
export const UNTRUSTED_TOOL_PAYLOADS: ToolPayloadTrust = {
  isRef: (_value: unknown): _value is ToolPayloadRef => false,
  seal: () => { throw new Error("This reader cannot mint tool payload references."); },
};

/** The HMAC trust for one message under the store's sealing key. */
export function toolPayloadTrust(key: Buffer, messageId: string): ToolPayloadTrust {
  const seal = (identity: { readonly digest: string; readonly kind: "text" | "json"; readonly chars: number }): string =>
    createHmac("sha256", key)
      .update(`mono-tool-payload-v1\0${messageId}\0${identity.digest}\0${identity.kind}\0${String(identity.chars)}`, "utf8")
      .digest("hex");
  return {
    seal,
    isRef(value: unknown): value is ToolPayloadRef {
      if (!hasToolPayloadRefShape(value)) return false;
      const expected = Buffer.from(seal(value), "hex");
      const actual = Buffer.from(value.seal, "hex");
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    },
  };
}

/**
 * What a truncated payload was cut from, so the console can prove a body it is
 * holding is still that payload.
 *
 * The preview says how long the whole body is and what its first characters
 * are, and a repaired body used to be restored on those two facts alone -- so a
 * rewritten result of the same length with the same head put the OLD body back
 * under the NEW preview. The digest closes that: a console restores only what
 * the server names as the same content, and drops the repair otherwise.
 *
 * Over the SERIALIZED text, which is what both sides already have: a string
 * payload as itself, anything else as its JSON. Nothing here is a secret and
 * nothing is keyed -- it is an identity, not a signature.
 */
export function payloadDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** `undefined` for anything JSON cannot express, which is then left as stored. */
export function jsonTextOf(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function serializedPayload(value: unknown): string | undefined {
  return typeof value === "string" ? value : jsonTextOf(value);
}

export interface PayloadPreview {
  readonly preview: unknown;
  readonly length: number;
  readonly digest: string;
}

/**
 * The head of an oversized result, or `undefined` when it is small enough (or
 * cannot be serialized, in which case it is left exactly as stored). A stored
 * reference answers from its own fields without touching the body.
 */
export function payloadPreview(value: unknown, trust: ToolPayloadTrust): PayloadPreview | undefined {
  if (value === undefined) return undefined;
  if (trust.isRef(value)) return refPreview(value);
  const text = serializedPayload(value);
  if (text === undefined || text.length <= TOOL_PAYLOAD_PREVIEW_CHARS) return undefined;
  return { preview: resultPreviewText(text), length: text.length, digest: payloadDigest(text) };
}

function resultPreviewText(text: string): string {
  return text.slice(0, TOOL_PAYLOAD_PREVIEW_CHARS);
}

/** The same name the shaper gives a payload, for a whole one. See {@link payloadDigest}. */
export function wholePayloadDigest(value: unknown, trust: ToolPayloadTrust): string | undefined {
  if (value === undefined) return undefined;
  if (trust.isRef(value)) return value.digest;
  const text = serializedPayload(value);
  return text === undefined ? undefined : payloadDigest(text);
}

function refPreview(ref: ToolPayloadRef): PayloadPreview {
  return { preview: ref.preview, length: ref.chars, digest: ref.digest };
}

/**
 * A tool call's arguments, cut to fit -- serialized ONCE.
 *
 * The size question and the two answers to it all read the same JSON text: the
 * object shaper used to serialize to decide whether it had work, and the
 * whole-value fallback then serialized the same value again to answer the same
 * question. Every under-budget object args paid for both, on every transcript
 * read and now on every streamed delta.
 */
export function shapedArgs(args: unknown, trust: ToolPayloadTrust): PayloadPreview | undefined {
  if (args === undefined) return undefined;
  if (trust.isRef(args)) return refPreview(args);
  const text = serializedPayload(args);
  // Under budget, or nothing JSON can express: left exactly as stored.
  if (text === undefined || text.length <= TOOL_PAYLOAD_PREVIEW_CHARS) return undefined;
  return { ...argsPreviewOf(args, text), digest: payloadDigest(text) };
}

function argsPreviewOf(args: unknown, text: string): { readonly preview: unknown; readonly length: number } {
  return shapedArgsObject(args, text)
    ?? { preview: text.slice(0, TOOL_PAYLOAD_PREVIEW_CHARS), length: text.length };
}

/**
 * An oversized ARGUMENTS OBJECT with its string leaves cut back to fit, rather
 * than replaced by the head of its JSON text.
 *
 * Arguments are not opaque the way a result is: the console reads named keys out
 * of them -- `command`, `file_path`, a delegation's `prompt` -- for the row
 * summary and the Task note, and the head of a JSON text is none of those. It is
 * also what an operator scans, and a mid-object slice reads as garbage. Nothing
 * is added or removed, so the object keeps its shape and every key keeps its
 * place, and the longest string pays first.
 *
 * Termination is the bounded pass count, NOT an assumption that every slice
 * shrinks the serialization: cutting between a surrogate pair leaves a lone
 * surrogate that `JSON.stringify` writes as `\udXXX`, which can make one pass
 * longer than the last. Anything still over budget after eight passes falls
 * back to the whole-value head.
 */
function shapedArgsObject(
  args: unknown,
  original: string,
): { readonly preview: unknown; readonly length: number } | undefined {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  let shaped: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (let pass = 0; pass < 8; pass += 1) {
    const text = jsonTextOf(shaped);
    if (text === undefined) return undefined;
    if (text.length <= TOOL_PAYLOAD_PREVIEW_CHARS) return { preview: shaped, length: original.length };
    const longest = Object.entries(shaped)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 1)
      .sort(([, left], [, right]) => right.length - left.length)[0];
    if (longest === undefined) return undefined;
    const [key, value] = longest;
    const keep = Math.max(1, value.length - (text.length - TOOL_PAYLOAD_PREVIEW_CHARS));
    shaped = { ...shaped, [key]: value.slice(0, keep) };
  }
  // Too many oversized leaves to fit: fall back to the whole-value head rather
  // than serve an object that is still over budget.
  return undefined;
}

/** Bodies an encode pass wants stored, by digest. */
export type ToolPayloadBodies = Map<string, string>;

export interface EncodedToolPayloadParts {
  /** The parts with large settled payloads replaced by references. Unchanged parts keep their identity. */
  readonly parts: WebMessagePart[];
  /** New or reused bodies the references name; store them BEFORE the row that names them commits. */
  readonly bodies: ToolPayloadBodies;
}

export interface EncodeToolPayloadOptions {
  /** A settled message externalizes even calls still marked running (an interrupted call never resumes). */
  readonly settled: boolean;
  /** The owning message's trust: keeps its genuine references, seals new ones. */
  readonly trust: ToolPayloadTrust;
}

/**
 * Replace every large, settled tool payload with a reference.
 *
 * Running calls stay inline so progress snapshots never mint bodies nobody will
 * name. AskUser's arguments and answer ARE the card the console renders, and
 * `structuredResult`/`history` are bounded metadata, so none of them move.
 * A value already holding a reference is left alone, so encoding twice is the
 * same as encoding once.
 */
export function encodeToolPayloadParts(
  parts: readonly WebMessagePart[],
  options: EncodeToolPayloadOptions,
): EncodedToolPayloadParts {
  const bodies: ToolPayloadBodies = new Map();
  const encoded = parts.map((part) => encodeToolPayloadPart(part, options, bodies));
  return { parts: encoded, bodies };
}

export function encodeToolPayloadPart(
  part: WebMessagePart,
  options: EncodeToolPayloadOptions,
  bodies: ToolPayloadBodies,
): WebMessagePart {
  if (part.type === "tool-call") {
    const call = encodeToolCall(part, options, bodies);
    return call === part ? part : { ...call, type: "tool-call" };
  }
  if (part.type !== "subagent") return part;
  const own = part.status !== "running" || options.settled;
  const args = own ? encodeValue(part.args, "args", bodies, options.trust) : part.args;
  const result = own ? encodeValue(part.result, "result", bodies, options.trust) : part.result;
  let callsChanged = false;
  const calls = part.calls.map((call) => {
    const next = encodeToolCall(call, options, bodies);
    if (next !== call) callsChanged = true;
    return next;
  });
  if (args === part.args && result === part.result && !callsChanged) return part;
  return {
    ...part,
    ...(args === undefined ? {} : { args }),
    ...(result === undefined ? {} : { result }),
    calls: callsChanged ? calls : part.calls,
  };
}

function encodeToolCall<T extends WebToolCall>(call: T, options: EncodeToolPayloadOptions, bodies: ToolPayloadBodies): T {
  if (isAskUserToolName(call.toolName)) return call;
  if (call.status === "running" && !options.settled) return call;
  const args = encodeValue(call.args, "args", bodies, options.trust);
  const result = encodeValue(call.result, "result", bodies, options.trust);
  if (args === call.args && result === call.result) return call;
  return {
    ...call,
    ...(args === undefined ? {} : { args }),
    ...(result === undefined ? {} : { result }),
  };
}

function encodeValue(value: unknown, role: "args" | "result", bodies: ToolPayloadBodies, trust: ToolPayloadTrust): unknown {
  // A genuine reference stays; a lookalike is a literal value like any other.
  if (value === undefined || trust.isRef(value)) return value;
  const kind = typeof value === "string" ? "text" : "json";
  const text = serializedPayload(value);
  if (text === undefined || text.length <= TOOL_PAYLOAD_EXTERNAL_CHARS) return value;
  // A string with a lone surrogate cannot round-trip through UTF-8, and its
  // digest is shared with the U+FFFD text it would decode to. Keep it inline.
  if (LONE_SURROGATE.test(text)) return value;
  const digest = payloadDigest(text);
  const preview = role === "result" ? resultPreviewText(text) : argsPreviewOf(value, text).preview;
  bodies.set(digest, text);
  const ref: ToolPayloadRef = {
    $monoToolPayload: 1, digest, chars: text.length, kind, preview,
    seal: trust.seal({ digest, kind, chars: text.length }),
  };
  return ref;
}

/** Every body the parts' genuine references name, so the message's reference rows can be synced to it. */
export function toolPayloadDigests(parts: readonly WebMessagePart[], trust: ToolPayloadTrust): Set<string> {
  const digests = new Set<string>();
  const visit = (value: unknown): void => {
    if (trust.isRef(value)) digests.add(value.digest);
  };
  for (const part of parts) {
    if (part.type === "tool-call") {
      visit(part.args);
      visit(part.result);
    } else if (part.type === "subagent") {
      visit(part.args);
      visit(part.result);
      for (const call of part.calls) {
        visit(call.args);
        visit(call.result);
      }
    }
  }
  return digests;
}

export function toolPayloadUnavailable(): WebConsoleError {
  return new WebConsoleError(
    "tool_payload_unavailable",
    "The stored tool payload is missing or damaged.",
    500,
  );
}

/** Reads a body by digest; must verify it and throw {@link toolPayloadUnavailable} otherwise. */
export type ToolPayloadReader = (digest: string) => string;

/** The original value a genuine reference stands for, verified against its digest and length; anything else as is. */
export function hydrateToolPayloadValue(value: unknown, read: ToolPayloadReader, trust: ToolPayloadTrust): unknown {
  if (!trust.isRef(value)) return value;
  const text = read(value.digest);
  if (text.length !== value.chars || payloadDigest(text) !== value.digest) throw toolPayloadUnavailable();
  if (value.kind === "text") return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw toolPayloadUnavailable();
  }
}

function hydrateToolCall<T extends WebToolCall>(call: T, read: ToolPayloadReader, trust: ToolPayloadTrust): T {
  if (!trust.isRef(call.args) && !trust.isRef(call.result)) return call;
  const args = hydrateToolPayloadValue(call.args, read, trust);
  const result = hydrateToolPayloadValue(call.result, read, trust);
  return { ...call, ...(args === undefined ? {} : { args }), ...(result === undefined ? {} : { result }) };
}

/** One part with every genuine reference replaced by its whole body. */
export function hydrateToolPayloadPart<T extends WebMessagePart>(part: T, read: ToolPayloadReader, trust: ToolPayloadTrust): T {
  if (part.type === "tool-call") return hydrateToolCall(part as Extract<WebMessagePart, { type: "tool-call" }>, read, trust) as T;
  if (part.type !== "subagent") return part;
  const subagent = part as Extract<WebMessagePart, { type: "subagent" }>;
  if (toolPayloadDigests([subagent], trust).size === 0) return part;
  const args = hydrateToolPayloadValue(subagent.args, read, trust);
  const result = hydrateToolPayloadValue(subagent.result, read, trust);
  return {
    ...subagent,
    ...(args === undefined ? {} : { args }),
    ...(result === undefined ? {} : { result }),
    calls: subagent.calls.map((call) => hydrateToolCall(call, read, trust)),
  } as unknown as T;
}
