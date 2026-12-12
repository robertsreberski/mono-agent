import type { Model } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { summaryRequestOptions, summaryThinkingLevel } from "../../execution/pi/compaction/summary-policy.js";
import { summaryModels } from "../../execution/pi/compaction/compaction-summary.js";
import { compact } from "../../engine/compaction-kit/compaction.js";
import { ENGINE_CONTEXT } from "../../engine/context.js";

const model = { id: "fictional-adaptive", provider: "faux", api: "anthropic-messages", reasoning: true,
  contextWindow: 1000000, maxTokens: 128000, thinkingLevelMap: { off: null, minimal: null, max: "max" },
  compat: { forceAdaptiveThinking: true } };

it("chooses off when possible, low for mandatory thinking and clamps explicit effort", () => {
  expect(summaryThinkingLevel({ ...model, reasoning: false })).toBe("off");
  expect(summaryThinkingLevel({ ...model, thinkingLevelMap: {} })).toBe("off");
  expect(summaryThinkingLevel(model)).toBe("low");
  expect(summaryThinkingLevel(model, "none")).toBe("low");
  expect(summaryThinkingLevel(model, "max")).toBe("max");
});
it.each([12000, 64000, 7384])("reserves adaptive reasoning beyond text target %i without changing legacy behavior", (target) => {
  const context = { messages: [] };
  const { options, metadata } = summaryRequestOptions(model, context, { maxTokens: target });
  expect(options.reasoning).toBe("low");
  expect(options.maxTokens).toBe(target + Math.min(8192, Math.max(2048, Math.ceil(target / 2))));
  expect(metadata.textTargetTokens).toBe(target);
  expect(summaryRequestOptions({ ...model, compat: {} }, context, { maxTokens: target }).options.maxTokens).toBe(target);
  expect(summaryRequestOptions({ ...model, maxTokens: target }, context, { maxTokens: target }).options.maxTokens).toBe(target);
});
it.each([false, true])("real compact path survives fake adaptive thinking-only truncation (split %s)", async (split) => {
  const requests: Array<{ effectiveEffort: string; status: string; costUsd: number }> = [];
  const fake = { completeSimple: async (_model: unknown, _context: unknown, options: { reasoning: string; maxTokens: number }) => ({ role: "assistant", timestamp: 0,
    stopReason: options.reasoning === "low" && options.maxTokens > 12000 / (split ? 1.3 : 1) * (split ? 0.5 : 0.8) ? "stop" : "length",
    content: options.reasoning === "low" ? [{ type: "text", text: "Morgan: finish the pending tests. No deployment approved." }] : [],
    usage: { input: 500000, output: 12000, cost: { total: 2.5 } } }) };
  const preparation = { messagesToSummarize: [{ role: "user", content: "Fictional work", timestamp: 0 }],
    turnPrefixMessages: split ? [{ role: "user", content: "Pending turn", timestamp: 0 }] : [],
    retainedTail: [], isSplitTurn: split, tokensBefore: 500000, fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { reserveTokens: split ? 9231 : 15000, keepRecentTokens: 4000 } };
  const facade = summaryModels(fake, { operationId: "fake-adaptive", focus: "Summarize.", requests });
  const outcome = await compact(preparation, facade, model, undefined, "max", undefined, undefined, ENGINE_CONTEXT);
  expect(outcome.ok).toBe(true);
  expect(requests).toHaveLength(split ? 2 : 1);
  expect(requests.every((row) => row.effectiveEffort === "low" && row.status === "succeeded" && row.costUsd === 2.5)).toBe(true);
});
it("bounds shared Google thinking budgets instead of inheriting conversation reasoning", () => {
  const context = { messages: [] };
  const { options } = summaryRequestOptions({ ...model, api: "google-generative-ai" }, context, { maxTokens: 2000 }, "low");
  expect(options.thinkingBudgets.low).toBe(976);
  expect(options.maxTokens).toBe(2000);
  expect(summaryRequestOptions({ ...model, api: "google-generative-ai" }, context, { maxTokens: 1000 }, "low").options.thinkingBudgets.low).toBe(128);
});
it.each([1, 512, 1000])("refuses a model-clamped %i-token answer below the useful minimum", (maxTokens) => {
  const policy = summaryRequestOptions({ ...model, reasoning: false, maxTokens }, { messages: [] }, { maxTokens: 2000 });
  expect(policy.canDispatch).toBe(false);
  expect(policy.metadata.minimumAnswerTokens).toBe(1024);
});
it("refuses adaptive thinking when its allowance leaves no useful answer", () => {
  expect(summaryRequestOptions({ ...model, maxTokens: 2048 }, { messages: [] }, { maxTokens: 12000 }).canDispatch).toBe(false);
});
it("fits legacy thinking once inside the actual available context", () => {
  const policy = summaryRequestOptions({ ...model, compat: {}, contextWindow: 14000 }, { messages: [] }, { maxTokens: 12000 });
  expect(policy.canDispatch).toBe(true);
  expect(policy.metadata.providerMaxTokens).toBeLessThanOrEqual(policy.metadata.availableProviderTokens);
  expect(policy.metadata.providerMaxTokens - policy.options.maxTokens).toBe(2048);
});
it("preserves intentional small split-summary targets when they fit", () => {
  const policy = summaryRequestOptions({ ...model, reasoning: false }, { messages: [] }, { maxTokens: 384 });
  expect(policy.canDispatch).toBe(true);
  expect(policy.options.maxTokens).toBe(384);
  expect(policy.metadata.minimumAnswerTokens).toBe(384);
});
it("gives level-based Gemini bounded answer headroom and no ignored budget controls", () => {
  const gemini = { ...model, api: "google-generative-ai", id: "gemini-3.1-pro-preview" };
  const policy = summaryRequestOptions(gemini, { messages: [] }, { maxTokens: 12000 });
  expect(policy.options.reasoning).toBe("low");
  expect(policy.options.thinkingBudgets).toBeUndefined();
  expect(policy.options.maxTokens).toBe(18000);
  expect(policy.metadata.reasoningAllowance).toBe(6000);
  expect(policy.canDispatch).toBe(true);
  expect(summaryRequestOptions({ ...gemini, maxTokens: 6000 }, { messages: [] }, { maxTokens: 12000 }).canDispatch).toBe(false);
});
it("sends the enlarged cap with Gemini thinkingLevel, not an ignored thinkingBudget", async () => {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/google-generative-ai");
  const gemini: Model<"google-generative-ai"> = { id: "gemini-3.1-pro-preview", name: "Fictional Gemini",
    provider: "google", api: "google-generative-ai", baseUrl: "https://example.invalid", input: ["text"], reasoning: true,
    contextWindow: model.contextWindow, maxTokens: model.maxTokens, thinkingLevelMap: model.thinkingLevelMap,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const policy = summaryRequestOptions(gemini, { messages: [] }, { maxTokens: 12000 });
  let payload: { config: { maxOutputTokens: number; thinkingConfig: { thinkingLevel: string; thinkingBudget?: number } } };
  const stream = streamSimple(gemini, { messages: [{ role: "user", content: "Fictional summary", timestamp: 0 }] } as Parameters<typeof streamSimple>[1], {
    ...policy.options, apiKey: "fictional-test-key", onPayload: (value) => { payload = value as typeof payload; throw new Error("Captured before network"); } });
  expect((await stream.result()).errorMessage).toContain("Captured before network");
  expect(payload!.config.maxOutputTokens).toBe(18000);
  expect(payload!.config.thinkingConfig.thinkingLevel).toBe("LOW");
  expect(payload!.config.thinkingConfig.thinkingBudget).toBeUndefined();
});

it("reserves shared-cap reasoning room for other always-on reasoning families", () => {
  const policy = summaryRequestOptions({ ...model, api: "openai-responses" }, { messages: [] }, { maxTokens: 12000 });
  expect(policy.options.maxTokens).toBe(18000);
  expect(policy.metadata.reasoningAllowance).toBe(6000);
  expect(policy.canDispatch).toBe(true);
});

it.each([
  { protectionActive: true, supportsMaxOutputTokens: true },
  { protectionActive: false, supportsMaxOutputTokens: true },
  { protectionActive: false, supportsMaxOutputTokens: false },
])("guides Codex visible text independently of protection and wire-cap support (%j)", async ({ protectionActive, supportsMaxOutputTokens }) => {
  const { normalizeContext } = await import("@earendil-works/pi-ai");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-codex-responses");
  const codex = { ...model, provider: "openai-codex", api: "openai-codex-responses", id: "fictional-codex", name: "Fictional Codex", input: ["text"],
    baseUrl: "https://fixture.invalid/v1", compat: { supportsMaxOutputTokens }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<"openai-codex-responses">;
  const apiKey = `fictional.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fictional-account" } })).toString("base64url")}.fictional`;
  const requests: any[] = [], payload = vi.fn((_body: any) => { throw new Error("Captured before network"); });
  const network = vi.fn(() => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", network);
  try {
    const facade = summaryModels({ completeSimple: (selected: typeof codex, context: any, options: any) =>
      streamSimple(selected, normalizeContext(context), { ...options, apiKey, onPayload: payload }).result() }, {
      operationId: "fictional-wire-cap", focus: "", requests, effort: "low", guideVisibleSize: true,
      unprotected: { preservation: { protectionActive, protectedTupleCount: protectionActive ? 1 : 0 }, targets: [12_000], minimumAnswerTokens: 1024 },
    });
    await facade.completeSimple(codex, { systemPrompt: "Summarize fictional records.", messages: [] }, { maxTokens: 5763 });
    expect(requests[0]).toMatchObject({ providerMaxTokens: 8645, textTargetTokens: 5763, reasoningAllowance: 2882 });
    expect(payload).toHaveBeenCalledTimes(1);
    const body = payload.mock.calls[0]![0];
    expect(body.reasoning.effort).toBe("low");
    if (supportsMaxOutputTokens) expect(body.max_output_tokens).toBe(8645);
    else expect(body).not.toHaveProperty("max_output_tokens");
    expect(body.input[0]).toMatchObject({ role: "developer", content: expect.stringContaining(`${Math.floor(5763 * 0.8) * 4} UTF-16 characters`) });
    expect(body).not.toHaveProperty("instructions");
    expect(network).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("does not give up a fitting summary request to install visible guidance", async () => {
  const { estimateContextTokens } = await import("@earendil-works/pi-ai/utils/estimate");
  const { normalizeContext } = await import("@earendil-works/pi-ai");
  const context = { systemPrompt: "Fictional prompt.", messages: [] };
  const input = estimateContextTokens(normalizeContext({ ...context, systemPrompt: `${context.systemPrompt}\n\n` })).tokens;
  const codex = { ...model, api: "openai-codex-responses", contextWindow: input + 4096 + 3072 };
  const completeSimple = vi.fn(async (_selected, _context, _options) => ({
    role: "assistant", content: [{ type: "text", text: "Fictional summary." }], stopReason: "stop",
  }));
  const requests: any[] = [];
  await summaryModels({ completeSimple }, { operationId: "fictional-exact-fit", focus: "", requests, guideVisibleSize: true })
    .completeSimple(codex, context, { maxTokens: 2000 });
  expect(completeSimple).toHaveBeenCalledOnce();
  expect(completeSimple.mock.calls[0]![1].systemPrompt).not.toContain("Visible summary target");
  expect(requests[0]).toMatchObject({ providerInvoked: true, providerMaxTokens: 3072, minimumAnswerTokens: 1024, reasoningAllowance: 2048 });
});
