import type { Context, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";

const context: Context = { systemPrompt: "test", messages: [{ role: "user", content: "hello", timestamp: 1 }] };

async function capturedRequest(model: Model<string> | undefined, apiKey: string) {
  let captured: { headers: Headers; body: { model: string } } | undefined;
  const result = await builtinModels().streamSimple(model!, context, {
    apiKey,
    maxRetries: 0,
    fetch: async (_url, init) => {
      captured = { headers: new Headers(init!.headers), body: JSON.parse(init!.body as string) };
      // Intercept Pi's real transport before network; synthetic credentials only.
      return new Response(JSON.stringify({ error: { type: "test_error", message: "intercepted" } }),
        { status: 400, headers: { "content-type": "application/json" } });
    },
  }).result();
  expect(result.stopReason).toBe("error");
  expect(captured).toBeDefined();
  return captured!;
}

describe("Pi 1.11.0 Anthropic OAuth transport", () => {
  it.each(["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"])("sends the upstream Claude Code 2.1.322 identity for native %s", async (id) => {
    const model = builtinModels().getModel("anthropic", id);
    expect(model).toBeDefined();
    const sent = await capturedRequest(model, "sk-ant-oat-synthetic-test-only");
    expect(sent.body.model).toBe(id);
    expect(sent.headers.get("user-agent")).toBe("claude-cli/2.1.322");
    expect(sent.headers.get("x-app")).toBe("cli");
  });

  it("does not apply OAuth identity to an API-key request", async () => {
    const model = builtinModels().getModel("anthropic", "claude-opus-5-5");
    const sent = await capturedRequest(model, "sk-ant-api03-synthetic-test-only");
    expect(sent.headers.get("user-agent")).not.toBe("claude-cli/2.1.322");
  });
});
