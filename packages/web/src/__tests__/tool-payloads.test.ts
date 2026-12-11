import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { WebMessagePart } from "../contracts.js";
import {
  TOOL_PAYLOAD_EXTERNAL_CHARS,
  TOOL_PAYLOAD_PREVIEW_CHARS,
  encodeToolPayloadParts,
  hasToolPayloadRefShape,
  hydrateToolPayloadPart,
  payloadPreview,
  shapedArgs,
  toolPayloadDigests,
  toolPayloadTrust,
  wholePayloadDigest,
} from "../tool-payloads.js";

const key = Buffer.alloc(32, 7);
const trust = toolPayloadTrust(key, "message-1");
const isToolPayloadRef = (value: unknown) => trust.isRef(value);

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function toolCall(overrides: Partial<Extract<WebMessagePart, { type: "tool-call" }>> = {}): Extract<WebMessagePart, { type: "tool-call" }> {
  return { type: "tool-call", toolCallId: "call-1", toolName: "Bash", status: "complete", ...overrides };
}

function encodeOne(part: WebMessagePart, settled = false) {
  const encoded = encodeToolPayloadParts([part], { settled, trust });
  return { part: encoded.parts[0]!, bodies: encoded.bodies };
}

function reader(bodies: ReadonlyMap<string, string>) {
  return (digest: string) => {
    const text = bodies.get(digest);
    if (text === undefined) throw Object.assign(new Error("missing"), { code: "tool_payload_unavailable" });
    return text;
  };
}

describe("tool payload references", () => {
  it("keeps payloads at or under the threshold inline", () => {
    const result = "r".repeat(TOOL_PAYLOAD_EXTERNAL_CHARS);
    const part = toolCall({ result });
    const encoded = encodeOne(part);
    expect(encoded.part).toBe(part);
    expect(encoded.bodies.size).toBe(0);
  });

  it("serves the same preview, length and digest for a string result as today's shaping", () => {
    const result = "line of output\n".repeat(2_000);
    const part = toolCall({ result });
    const before = payloadPreview(result, trust)!;
    const { part: stored, bodies } = encodeOne(part);
    const ref = (stored as typeof part).result;
    expect(isToolPayloadRef(ref)).toBe(true);
    expect(payloadPreview(ref, trust)).toEqual(before);
    expect(before.preview).toBe(result.slice(0, TOOL_PAYLOAD_PREVIEW_CHARS));
    expect(before.digest).toBe(sha(result));
    expect(bodies.get(sha(result))).toBe(result);
    expect(wholePayloadDigest(ref, trust)).toBe(wholePayloadDigest(result, trust));
  });

  it("serves the same preview for JSON results and object args, including image content", () => {
    const image = [{ type: "image", data: "iVBORw0KGgo".repeat(3_000), mimeType: "image/png" }];
    const args = { command: "printf '%s' hello", description: "x".repeat(12_000) };
    const part = toolCall({ toolName: "Read", args, result: image });
    const { part: stored, bodies } = encodeOne(part);
    const call = stored as typeof part;
    expect(payloadPreview(call.result, trust)).toEqual(payloadPreview(image, trust));
    expect(shapedArgs(call.args, trust)).toEqual(shapedArgs(args, trust));
    expect(bodies.size).toBe(2);
    const hydrated = hydrateToolPayloadPart(stored, reader(bodies), trust);
    expect(hydrated).toEqual(part);
    expect(JSON.stringify(hydrated)).toBe(JSON.stringify(part));
  });

  it("keeps a payload with a lone surrogate inline and previews it as before", () => {
    const result = `${"a".repeat(9_000)}\ud800tail`;
    const part = toolCall({ result });
    const encoded = encodeOne(part);
    expect(encoded.part).toBe(part);
    expect(payloadPreview(result, trust)?.length).toBe(result.length);
  });

  it("never externalizes AskUser, running calls, structuredResult or history", () => {
    const big = "q".repeat(20_000);
    const ask = toolCall({ toolName: "AskUser", args: { question: big }, result: big });
    const running = toolCall({ toolCallId: "call-2", status: "running", result: big });
    const structured = toolCall({ toolCallId: "call-3", structuredResult: { text: big } });
    const encoded = encodeToolPayloadParts([ask, running, structured], { settled: false, trust });
    expect(encoded.parts[0]).toBe(ask);
    expect(encoded.parts[1]).toBe(running);
    expect(encoded.parts[2]).toBe(structured);
    expect(encoded.bodies.size).toBe(0);
  });

  it("externalizes a running call once its message is settled", () => {
    const running = toolCall({ status: "running", result: "z".repeat(10_000) });
    const encoded = encodeToolPayloadParts([running], { settled: true, trust });
    expect(isToolPayloadRef((encoded.parts[0] as typeof running).result)).toBe(true);
  });

  it("walks a delegation's own payloads and its nested calls", () => {
    const nested = toolCall({ toolCallId: "child-1", result: "n".repeat(20_000) });
    const live = toolCall({ toolCallId: "child-2", status: "running", result: "m".repeat(20_000) });
    const subagent: WebMessagePart = {
      type: "subagent", toolCallId: "agent-1", name: "worker", status: "running",
      result: "s".repeat(10_000), calls: [nested, live],
    };
    const { part: stored, bodies } = encodeOne(subagent);
    const delegation = stored as Extract<WebMessagePart, { type: "subagent" }>;
    // The delegation itself is still running, so its own result stays inline.
    expect(delegation.result).toBe(subagent.result);
    expect(isToolPayloadRef(delegation.calls[0]!.result)).toBe(true);
    expect(delegation.calls[1]).toBe(live);
    expect(toolPayloadDigests([stored], trust)).toEqual(new Set([sha("n".repeat(20_000))]));
    expect(hydrateToolPayloadPart(stored, reader(bodies), trust)).toEqual(subagent);
  });

  it("is idempotent: encoding stored parts again changes nothing", () => {
    const part = toolCall({ result: "x".repeat(30_000) });
    const once = encodeToolPayloadParts([part], { settled: true, trust });
    const twice = encodeToolPayloadParts(once.parts, { settled: true, trust });
    expect(twice.parts[0]).toBe(once.parts[0]);
    expect(twice.bodies.size).toBe(0);
    expect(JSON.stringify(twice.parts)).toBe(JSON.stringify(once.parts));
  });

  it("shares one body between equal payloads", () => {
    const body = "same output\n".repeat(4_000);
    const encoded = encodeToolPayloadParts([
      toolCall({ toolCallId: "a", result: body }),
      toolCall({ toolCallId: "b", result: body }),
    ], { settled: true, trust });
    expect(encoded.bodies.size).toBe(1);
    expect(toolPayloadDigests(encoded.parts, trust).size).toBe(1);
  });

  it("refuses a body whose digest or length does not match", () => {
    const part = toolCall({ result: "x".repeat(30_000) });
    const { part: stored } = encodeOne(part);
    expect(() => hydrateToolPayloadPart(stored, () => "y".repeat(30_000), trust))
      .toThrow(expect.objectContaining({ code: "tool_payload_unavailable" }));
  });

  it("trusts only references this storage sealed for this message", () => {
    const part = toolCall({ result: "x".repeat(30_000) });
    const { part: stored } = encodeOne(part);
    const ref = (stored as typeof part).result as Record<string, unknown>;
    expect(hasToolPayloadRefShape(ref)).toBe(true);
    expect(trust.isRef(ref)).toBe(true);
    // The same object read from another message, under another key, or with
    // any identity field changed is a literal value.
    expect(toolPayloadTrust(key, "message-2").isRef(ref)).toBe(false);
    expect(toolPayloadTrust(Buffer.alloc(32, 8), "message-1").isRef(ref)).toBe(false);
    expect(trust.isRef({ ...ref, chars: 30_001 })).toBe(false);
    expect(trust.isRef({ ...ref, seal: "0".repeat(64) })).toBe(false);
    expect(trust.isRef({ ...ref, extra: 1 })).toBe(false);
    expect(trust.isRef(["x"])).toBe(false);
  });

  it("keeps an agent-supplied lookalike literal: same preview as before, never hydrated, never adopted", () => {
    const lookalikes = [
      { $monoToolPayload: 1, digest: sha("elsewhere"), chars: 9, kind: "text", preview: "x" },
      { $monoToolPayload: 1, digest: sha("elsewhere"), chars: 9, kind: "text", preview: "x", seal: "a".repeat(64) },
      // A genuine reference sealed for another message.
      (encodeToolPayloadParts([toolCall({ result: "o".repeat(20_000) })], { settled: true, trust: toolPayloadTrust(key, "message-2") })
        .parts[0] as { result: unknown }).result,
    ];
    for (const lookalike of lookalikes) {
      const part = toolCall({ args: lookalike, result: lookalike });
      const encoded = encodeToolPayloadParts([part], { settled: true, trust });
      expect(encoded.parts[0]).toBe(part);
      expect(encoded.bodies.size).toBe(0);
      expect(toolPayloadDigests(encoded.parts, trust).size).toBe(0);
      const read = () => { throw new Error("must not read a body"); };
      expect(hydrateToolPayloadPart(encoded.parts[0]!, read, trust)).toBe(part);
      // Preview shaping treats it like any other object: by its own JSON.
      const text = JSON.stringify(lookalike);
      const preview = payloadPreview(lookalike, trust);
      if (text.length <= TOOL_PAYLOAD_PREVIEW_CHARS) expect(preview).toBeUndefined();
      else expect(preview).toEqual({ preview: text.slice(0, TOOL_PAYLOAD_PREVIEW_CHARS), length: text.length, digest: sha(text) });
      expect(wholePayloadDigest(lookalike, trust)).toBe(sha(text));
    }
  });

  it("externalizes a large lookalike as a literal and hydrates it back unchanged", () => {
    const lookalike = { $monoToolPayload: 1, digest: sha("elsewhere"), chars: 9, kind: "text", preview: "p".repeat(10_000) };
    const part = toolCall({ result: lookalike });
    const { part: stored, bodies } = encodeOne(part, true);
    expect(trust.isRef((stored as typeof part).result)).toBe(true);
    expect(hydrateToolPayloadPart(stored, reader(bodies), trust)).toEqual(part);
  });
});
