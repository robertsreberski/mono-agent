import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import type { WebMessagePart } from "../contracts.js";
import {
  TOOL_PAYLOAD_EXTERNAL_CHARS,
  TOOL_PAYLOAD_PREVIEW_CHARS,
  encodeToolPayloadParts,
  hydrateToolPayloadPart,
  isToolPayloadRef,
  payloadPreview,
  shapedArgs,
  toolPayloadDigests,
  wholePayloadDigest,
} from "../tool-payloads.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function toolCall(overrides: Partial<Extract<WebMessagePart, { type: "tool-call" }>> = {}): Extract<WebMessagePart, { type: "tool-call" }> {
  return { type: "tool-call", toolCallId: "call-1", toolName: "Bash", status: "complete", ...overrides };
}

function encodeOne(part: WebMessagePart, settled = false) {
  const encoded = encodeToolPayloadParts([part], { settled });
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
    const before = payloadPreview(result)!;
    const { part: stored, bodies } = encodeOne(part);
    const ref = (stored as typeof part).result;
    expect(isToolPayloadRef(ref)).toBe(true);
    expect(payloadPreview(ref)).toEqual(before);
    expect(before.preview).toBe(result.slice(0, TOOL_PAYLOAD_PREVIEW_CHARS));
    expect(before.digest).toBe(sha(result));
    expect(bodies.get(sha(result))).toBe(result);
    expect(wholePayloadDigest(ref)).toBe(wholePayloadDigest(result));
  });

  it("serves the same preview for JSON results and object args, including image content", () => {
    const image = [{ type: "image", data: "iVBORw0KGgo".repeat(3_000), mimeType: "image/png" }];
    const args = { command: "printf '%s' hello", description: "x".repeat(12_000) };
    const part = toolCall({ toolName: "Read", args, result: image });
    const { part: stored, bodies } = encodeOne(part);
    const call = stored as typeof part;
    expect(payloadPreview(call.result)).toEqual(payloadPreview(image));
    expect(shapedArgs(call.args)).toEqual(shapedArgs(args));
    expect(bodies.size).toBe(2);
    const hydrated = hydrateToolPayloadPart(stored, reader(bodies));
    expect(hydrated).toEqual(part);
    expect(JSON.stringify(hydrated)).toBe(JSON.stringify(part));
  });

  it("keeps a payload with a lone surrogate inline and previews it as before", () => {
    const result = `${"a".repeat(9_000)}\ud800tail`;
    const part = toolCall({ result });
    const encoded = encodeOne(part);
    expect(encoded.part).toBe(part);
    expect(payloadPreview(result)?.length).toBe(result.length);
  });

  it("never externalizes AskUser, running calls, structuredResult or history", () => {
    const big = "q".repeat(20_000);
    const ask = toolCall({ toolName: "AskUser", args: { question: big }, result: big });
    const running = toolCall({ toolCallId: "call-2", status: "running", result: big });
    const structured = toolCall({ toolCallId: "call-3", structuredResult: { text: big } });
    const encoded = encodeToolPayloadParts([ask, running, structured], { settled: false });
    expect(encoded.parts[0]).toBe(ask);
    expect(encoded.parts[1]).toBe(running);
    expect(encoded.parts[2]).toBe(structured);
    expect(encoded.bodies.size).toBe(0);
  });

  it("externalizes a running call once its message is settled", () => {
    const running = toolCall({ status: "running", result: "z".repeat(10_000) });
    const encoded = encodeToolPayloadParts([running], { settled: true });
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
    expect(toolPayloadDigests([stored])).toEqual(new Set([sha("n".repeat(20_000))]));
    expect(hydrateToolPayloadPart(stored, reader(bodies))).toEqual(subagent);
  });

  it("is idempotent: encoding stored parts again changes nothing", () => {
    const part = toolCall({ result: "x".repeat(30_000) });
    const once = encodeToolPayloadParts([part], { settled: true });
    const twice = encodeToolPayloadParts(once.parts, { settled: true });
    expect(twice.parts[0]).toBe(once.parts[0]);
    expect(twice.bodies.size).toBe(0);
    expect(JSON.stringify(twice.parts)).toBe(JSON.stringify(once.parts));
  });

  it("shares one body between equal payloads", () => {
    const body = "same output\n".repeat(4_000);
    const encoded = encodeToolPayloadParts([
      toolCall({ toolCallId: "a", result: body }),
      toolCall({ toolCallId: "b", result: body }),
    ], { settled: true });
    expect(encoded.bodies.size).toBe(1);
    expect(toolPayloadDigests(encoded.parts).size).toBe(1);
  });

  it("refuses a body whose digest or length does not match", () => {
    const part = toolCall({ result: "x".repeat(30_000) });
    const { part: stored } = encodeOne(part);
    expect(() => hydrateToolPayloadPart(stored, () => "y".repeat(30_000)))
      .toThrow(expect.objectContaining({ code: "tool_payload_unavailable" }));
  });

  it("recognises only the exact reference shape", () => {
    expect(isToolPayloadRef({ $monoToolPayload: 1, digest: "0".repeat(64), chars: 9, kind: "text", preview: "x" })).toBe(true);
    expect(isToolPayloadRef({ $monoToolPayload: 1, digest: "0".repeat(64), chars: 9, kind: "text", preview: "x", extra: 1 })).toBe(false);
    expect(isToolPayloadRef({ $monoToolPayload: 2, digest: "0".repeat(64), chars: 9, kind: "text", preview: "x" })).toBe(false);
    expect(isToolPayloadRef({ $monoToolPayload: 1, digest: "Z".repeat(64), chars: 9, kind: "text", preview: "x" })).toBe(false);
    expect(isToolPayloadRef(["x"])).toBe(false);
  });
});
