import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateEngineTurnResponse } from "../../execution/pi/run.js";

const ids = ["claude-opus-5-6", "claude-sonnet-5-6"] as const;
const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
afterEach(() => vi.unstubAllGlobals());

// Exercise the real run collection, loop and Anthropic serializer. Only the
// credential and HTTP response are fixtures; no model/registry injection.
async function run(id: typeof ids[number], effort: typeof efforts[number], stopReason = "end_turn") {
  const events = [
    { type: "message_start", message: { id: "fictional", type: "message", role: "assistant", model: id, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fictional answer" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const transport = vi.fn(async (_url: string | URL, _request: RequestInit) => new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  ));
  vi.stubGlobal("fetch", transport);
  const reference = `anthropic:${id}`;
  const result = await generateEngineTurnResponse("Fictional instructions", {
    model: { provider: "anthropic", model: id, reference }, effort, allowedTools: [],
    messages: [{ role: "user", content: "Fictional request" }],
    resolvePiApiKey: async () => "fictional-test-key",
    piMaxRetries: 2, piRequestRetryBudgetMs: 5000,
  });
  expect(transport).toHaveBeenCalledOnce();
  const [url, init] = transport.mock.calls[0]!;
  expect(String(url)).toContain("https://api.anthropic.com/v1/messages");
  const body = JSON.parse(init.body as string);
  expect(body).toMatchObject({ model: id, thinking: { type: "adaptive" }, stream: true });
  expect(body.messages).toContainEqual(expect.objectContaining({ role: "system", output_config: { effort } }));
  return result;
}

describe.each(ids)("native Anthropic %s", (id) => {
  it("uses the native adaptive chat model", () => {
    expect(getBuiltinModel("anthropic", id)).toMatchObject({
      api: "anthropic-messages", input: ["text", "image"], maxTokens: 128_000,
      thinkingLevelMap: { off: null, minimal: null },
    });
  });

  it.each(efforts)("dispatches and reports %s effort", async (effort) => {
    const result = await run(id, effort);
    expect(result.error).toBeNull();
    expect(result).toMatchObject({ sdk: "pi", model: `anthropic:${id}`, effort, effectiveEffort: effort, text: "Fictional answer" });
  });

  it("surfaces a streamed schema failure without retrying it as a provider outage", async () => {
    const result = await run(id, "high", "schema_enforcement_failed");
    expect(result.error).toContain("schema_enforcement_failed");
  });
});
