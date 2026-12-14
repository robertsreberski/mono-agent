import { expect, it } from "vitest";
import { isAgentContextForkRequest, isAgentContextForkResult } from "../index.js";

it("validates exclusive fork boundaries, opaque keys and byte-bounded extras", () => {
  const request = { childConversationId: "child", boundary: { kind: "before", at: "2026-03-01T00:00:00.000Z" }, idempotencyKey: "k" };
  expect(isAgentContextForkRequest("parent", { ...request, extra: { ownerText: "é".repeat(2048), brief: "x".repeat(4096) } })).toBe(true);
  for (const patch of [{ childConversationId: "parent " }, { idempotencyKey: "é".repeat(257) }, { extra: { ownerText: "é".repeat(2049) } },
    { extra: { brief: "x".repeat(4097) } }, { extra: { tools: [] } }, { boundary: { kind: "all", at: request.boundary.at } },
    { boundary: { kind: "before", at: "2026-02-31T00:00:00.000Z" } }, { model: " " }, { effort: "invalid" }, { other: true }]) {
    expect(isAgentContextForkRequest("parent", { ...request, ...patch })).toBe(false);
  }
});

it("rejects malformed or content-bearing fork receipts", () => {
  const result = { status: "committed", bytes: 42, sha256: "a".repeat(64),
    accounting: { input: 2, output: 1, cacheRead: null, cacheWrite: null, costUsd: 0.1 } };
  expect(isAgentContextForkResult(result)).toBe(true);
  for (const patch of [{ bytes: 32769 }, { sha256: "a" }, { accounting: null }, { text: "private" },
    { accounting: { ...result.accounting, input: -1 } }, { accounting: { ...result.accounting, prompt: "private" } }]) {
    expect(isAgentContextForkResult({ ...result, ...patch })).toBe(false);
  }
  expect(isAgentContextForkResult({ status: "failed", reason: "provider details" })).toBe(false);
});
