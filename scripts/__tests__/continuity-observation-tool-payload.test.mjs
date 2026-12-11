import { expect, it } from "vitest";
import { parseParts } from "../lib/continuity-observation-events.mjs";
import { isWebToolPayloadRef, previewWebToolPayloadPart } from "../lib/continuity-observation-tool-payload.mjs";

const ref = (preview, chars = 9_000) => ({ $monoToolPayload: 1, digest: "b".repeat(64), chars, kind: "json", preview });

it("recognises only the exact stored reference shape", () => {
  expect(isWebToolPayloadRef(ref("x"))).toBe(true);
  expect(isWebToolPayloadRef({ ...ref("x"), extra: true })).toBe(false);
  expect(isWebToolPayloadRef({ ...ref("x"), digest: "short" })).toBe(false);
  expect(isWebToolPayloadRef("x")).toBe(false);
});

it("reads tool, delegation and nested-call references as truncated previews", () => {
  const part = {
    type: "subagent", toolCallId: "agent", name: "worker", status: "complete", result: ref("Fictional report"),
    calls: [{ toolCallId: "child", toolName: "Bash", status: "complete", args: ref({ command: "ls" }, 9_100), result: "small" }],
  };
  expect(previewWebToolPayloadPart(part)).toEqual({
    ...part,
    result: "Fictional report", resultTruncated: true, resultBytes: 9_000, resultDigest: "b".repeat(64),
    calls: [{ ...part.calls[0], args: { command: "ls" }, argsTruncated: true, argsBytes: 9_100, argsDigest: "b".repeat(64) }],
  });
  const inline = { type: "tool-call", toolCallId: "t", toolName: "Read", status: "complete", result: "inline" };
  expect(previewWebToolPayloadPart(inline)).toBe(inline);
});

it("hands the observation reader previews, never references", () => {
  const stored = [{ type: "tool-call", toolCallId: "h", toolName: "ConversationHistory", status: "complete", result: ref("Fictional page") }];
  const { parts, invalid } = parseParts({ parts_json: JSON.stringify(stored), oversized: 0 });
  expect(invalid).toBe(0);
  expect(parts[0]).toMatchObject({ result: "Fictional page", resultTruncated: true });
});
