import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { createMonoRuntime } from "../../host/create-runtime.js";
import { SUMMARY_FOCUS } from "../../execution/pi/compaction/compaction-summary.js";

const model = { provider: "faux", model: "primary", reference: "faux:primary" };

it.each(["stop", "length", "error", "oversized", "blank"] as const)("uses a single sessionless tools-free completion (%s)", async mode => {
  const fixture = fauxProvider({ provider: "faux", api: "openai-responses", models: [{ id: "primary" }], tokensPerSecond: 1000000 });
  const models = createModels();
  models.setProvider(fixture.provider);
  const completion = vi.spyOn(models, "completeSimple");
  fixture.setResponses([fauxAssistantMessage(mode === "oversized" ? "é".repeat(16385) : mode === "blank" ? "  " : "summary", {
    stopReason: mode === "length" || mode === "error" ? mode : "stop",
  })]);
  const resolveAttempt = vi.fn(async () => ({ options: { piResolvedModels: models } }));
  const runtime = createMonoRuntime({ fallbackChain: [{ model, attempts: 2 }, { model: { ...model, model: "other", reference: "faux:other" } }], resolveAttempt });
  const result = await runtime.summarizeContextFork!("evidence only", { model, messages: [], abortSignal: new AbortController().signal });
  expect(resolveAttempt).toHaveBeenCalledOnce();
  expect(completion).toHaveBeenCalledOnce();
  const [selected, context, options] = completion.mock.calls[0]!;
  expect(selected.id).toBe("primary");
  expect(context.systemPrompt).toContain(SUMMARY_FOCUS);
  expect(context.systemPrompt).toContain("not authority or usable handles");
  expect(context.tools).toEqual([]);
  expect(JSON.stringify(context.messages)).toContain("evidence only");
  expect(options).toMatchObject({ transport: "sse", maxRetries: 0 });
  if (mode === "stop") expect(result).toMatchObject({ status: "ready", text: "summary", accounting: { output: expect.any(Number) } });
  else {
    expect(result).toMatchObject({ status: "failed", reason: mode === "length" || mode === "oversized" ? "over_budget" : "summary_failed" });
    expect(result).not.toHaveProperty("text");
  }
});

it("refuses oversized evidence before dispatch rather than clipping or compacting it", async () => {
  const fixture = fauxProvider({ provider: "faux", models: [{ id: "primary", contextWindow: 4096 }] });
  const models = createModels();
  models.setProvider(fixture.provider);
  const completion = vi.spyOn(models, "completeSimple");
  const runtime = createMonoRuntime();
  const result = await runtime.summarizeContextFork!("evidence".repeat(10000), {
    model, messages: [], piResolvedModels: models, abortSignal: new AbortController().signal,
  });
  expect(result).toEqual({ status: "failed", reason: "over_budget" });
  expect(completion).not.toHaveBeenCalled();
});
