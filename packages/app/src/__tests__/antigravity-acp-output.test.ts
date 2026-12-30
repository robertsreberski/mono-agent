import { describe, expect, it, vi } from "vitest";
import { AntigravityAcp } from "../subagents/antigravity-acp.js";

const MIB = 1024 * 1024;
const sessionId = "fictional-session";
// Exercise the parser at its post-prompt edge. The fake CLI integration tests
// separately drive the negotiation, dispatch and settlement around this edge.
function task(onEvent: (event: unknown) => void = () => {}) {
  const client = new AntigravityAcp({ mode: "auto", text: "Check.", onEvent });
  client.sessionId = sessionId;
  client.sent = true;
  return client;
}
function update(sessionUpdate: string, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
}
function padded(length: number): Buffer {
  const body = update("session_info_update", { title: "" });
  const end = body.lastIndexOf('"');
  const frame = Buffer.alloc(length + 1, "x");
  frame.write(body.slice(0, end));
  frame.write(body.slice(end) + "\n", length - (body.length - end));
  return frame;
}

const malformed = "its ACP output stream was malformed";

describe("Antigravity ACP output budgets", () => {
  it("accepts 16 MiB excluding LF across tiny fragments, and rejects one more byte with or without LF", () => {
    const line = padded(16 * MIB);
    const accepted = task();
    const body = line.subarray(0, -1);
    for (let i = 0; i < body.length; i += 257) accepted.push(body.subarray(i, i + 257));
    expect(accepted.error).toBeUndefined();
    accepted.push(Buffer.from("\n" + update("agent_message_chunk", { content: { type: "text", text: "OK" } }) + "\n"));
    expect(accepted.answer).toBe("OK");
    const whole = task();
    whole.push(line);
    expect(whole.error).toBeUndefined();
    const fragmented = task();
    fragmented.push(body);
    fragmented.push(Buffer.from(" "));
    const complete = task();
    complete.push(padded(16 * MIB + 1));
    for (const client of [fragmented, complete]) {
      client.end();
      expect(client.error).toContain("ACP frame exceeded its limit (16777217 bytes observed, maximum 16777216 bytes)");
      expect(client.error).toContain("Work may be partial");
    }
  }, 15_000);

  it("counts LF in 128 MiB of task stdout without retaining the stream or losing the last complete usage update", () => {
    const blockSize = MIB / 4;
    const block = padded(blockSize - 1);
    const client = task();
    const coalesced = task();
    for (let i = 1; i < 128 * MIB / blockSize; i++) {
      client.push(block);
      coalesced.push(block);
    }
    const usage = Buffer.from(update("usage_update", { _meta: { antigravity: { turnUsage: { inputTokens: 7, opaque: "hidden" } } } }) + "\n");
    const prefix = padded(blockSize - usage.length - 1);
    client.push(prefix);
    client.push(usage);
    expect(client.error).toBeUndefined();
    client.push(Buffer.from("x"));
    coalesced.push(Buffer.concat([prefix, usage, Buffer.from("x")]));
    for (const stream of [client, coalesced]) {
      expect(stream.lastTurnUsage).toMatchObject({ inputTokens: 7 });
      expect(stream.lastTurnUsage).not.toHaveProperty("opaque");
      expect(stream.error).toContain("ACP task stdout exceeded its limit (134217729 bytes observed, maximum 134217728 bytes)");
    }
  }, 15_000);

  it("admits long token streams and stops on frame 131073 even in a coalesced chunk", () => {
    const client = task();
    const line = update("agent_message_chunk", { content: { type: "text", text: "a" } }) + "\n";
    const batch = Buffer.from(line.repeat(512));
    for (let i = 0; i < 256; i++) client.push(batch);
    expect(client.error).toBeUndefined();
    expect(client.answer.length).toBe(131_072);
    client.push(Buffer.from(line.repeat(2)));
    expect(client.error).toContain("ACP frame count exceeded its limit (131073 frames observed, maximum 131072 frames)");
    expect(client.answer.length).toBe(131_072);
  });

  it("measures the assembled answer in UTF-8 bytes, including pairs split across updates and unpaired surrogates", () => {
    const client = task();
    const add = (text: string) => client.push(Buffer.from(update("agent_message_chunk", { content: { type: "text", text } }) + "\n"));
    add("é".repeat(2 * MIB - 5));
    add("\udc00\ud800"); // unpaired low and high, three bytes each
    add("\ud83c");
    add("");
    add("\udf31"); // one four-byte character
    expect(client.error).toBeUndefined();
    expect(Buffer.byteLength(client.answer)).toBe(4 * MIB);
    expect(client.answer.endsWith("🌱")).toBe(true);
    add("x");
    expect(client.error).toContain("ACP final answer exceeded its limit (4194305 UTF-8 bytes observed, maximum 4194304 UTF-8 bytes)");
    expect(Buffer.byteLength(client.answer)).toBe(4 * MIB);
  });

  it("counts tool identities, not updates, without reporting the rejected ID", () => {
    const progress = vi.fn();
    const client = task(progress);
    const add = (toolCallId: string) => client.push(Buffer.from(update("tool_call_update", { toolCallId, status: "completed" }) + "\n"));
    for (let i = 0; i < 1024; i++) add(`private-${i}`);
    add("private-0");
    expect(client.error).toBeUndefined();
    add("private-1024");
    expect(client.error).toContain("ACP distinct tools exceeded its limit (1025 calls observed, maximum 1024 calls)");
    expect(client.error).not.toContain("private-");
    expect(progress).toHaveBeenCalledTimes(2048);
  });

  it("enforces bounded selectors while preserving the invalid-route fence", () => {
    const send = (count: number, size: number) => {
      const client = task();
      const options = Array.from({ length: size }, (_, i) => ({ value: `option-${i}` }));
      const configOptions = Array.from({ length: count }, (_, i) => ({ type: "select", id: `selector-${i}`, currentValue: "option-0", options }));
      client.push(Buffer.from(update("config_option_update", { configOptions }) + "\n"));
      return client;
    };
    expect(send(32, 128).error).toBeUndefined();
    expect(send(33, 1).error).toContain("33 selectors observed, maximum 32 selectors");
    const tooMany = send(1, 129);
    expect(tooMany.error).toContain("129 options observed, maximum 128 options");
    expect(tooMany.invalidRoute).toBe(true);
  });

  it("keeps independent diagnostic and discovery ceilings without echoing any content", () => {
    for (const [client, stream, maximum, resource] of [
      [new AntigravityAcp(), "push", 64 * 1024, "discovery stdout"],
      [new AntigravityAcp(), "stderr", 256 * 1024, "discovery stderr"],
      [task(), "stderr", 4 * MIB, "task stderr"],
    ] as const) {
      client[stream](Buffer.alloc(maximum, "private-text"));
      expect(client.error).toBeUndefined();
      client[stream](Buffer.from("!"));
      expect(client.error).toContain(`ACP ${resource} exceeded its limit (${maximum + 1} bytes observed, maximum ${maximum} bytes)`);
      expect(client.error).not.toContain("private-text");
      if (!client.sent) expect(client.error).not.toContain("partial");
    }
  });

  it("refuses malformed, truncated and invalid UTF-8 frames, including a decoded duplicate below a very long key", () => {
    const key = "private".repeat(80_000);
    const duplicate = `{"${key}":[{"escaped\\u0022key" : 1, "escaped\\\\key":2, "escaped\\"key":3}]}`;
    const prefix = update("session_info_update").slice(0, -1) + ',"extra":';
    expect(() => JSON.parse(`${prefix}${duplicate}}`)).not.toThrow();
    for (const bad of [Buffer.from(`${prefix}${duplicate}}\n`), Buffer.from(`${prefix}true,}\n`),
      Buffer.from(`${prefix}false}`), Buffer.concat([Buffer.from(`${prefix}"`), Buffer.from([0xff]), Buffer.from('"}\n')])]) {
      const client = task();
      client.push(bad);
      client.end();
      expect(client.error).toBe(malformed);
    }
    const valid = task();
    valid.push(Buffer.from(update("session_info_update", { info: [{ a: "\\\"[{}]" }, { a: 2 }] }) + "\n"));
    expect(valid.error).toBeUndefined();
  });

  it("bounds structural work before materializing deeply nested or wide frames, ignoring punctuation in strings", () => {
    const send = (extra: string) => {
      const client = task();
      client.push(Buffer.from(`${update("session_info_update").slice(0, -1)},"extra":${extra}}\n`));
      return client.error;
    };
    const array = (depth: number) => "[".repeat(depth) + '"{}:,[]"' + "]".repeat(depth);
    expect(send(array(63))).toBeUndefined();
    expect(send(array(64))).toContain("65 levels observed, maximum 64 levels");
    const envelope = update("session_info_update").match(/[{}\[\]:,]/gu)!.length + 4; // comma, colon and array brackets
    expect(send(`[${"0,".repeat(131_072 - envelope)}0]`)).toBeUndefined();
    expect(send(`[${"0,".repeat(131_073 - envelope)}0]`)).toContain("131073 delimiters observed, maximum 131072 delimiters");
  });
});

it("relays user-visible thoughts without turning them into the answer or replaying hidden blocks", () => {
  const events: unknown[] = [];
  const client = task((event) => events.push(event));
  const hidden = { annotations: { audience: ["assistant"] } };
  const content = { type: "text", text: "private" };
  for (const fields of [{ ...hidden, content }, { content: { ...content, ...hidden } }, { content: { type: "image" } },
    { content: { type: "text", text: "checking " } }]) client.push(Buffer.from(update("agent_thought_chunk", fields) + "\n"));
  client.push(Buffer.from(update("agent_message_chunk", { content: { type: "text", text: "Report" } }) + "\n"));
  expect(client.answer).toBe("Report");
  expect(events).toEqual([{ type: "assistant", message: { content: [{ type: "thinking", text: "checking " }] } },
    { type: "assistant_message_boundary" }]);
});
