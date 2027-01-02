import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryLoadOptions } from "@mono-agent/contracts";
import { createConversationHarness, createInMemoryHistoryStore } from "@mono-agent/conversation";
import type { LlmComplete } from "@mono-agent/memory/bujo";
import { type RuntimeRunOptions } from "@mono-agent/turn/host/types";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import { describe, expect, it, vi } from "vitest";

import { createSharedMemoryRecallRuntimeExtension, MemoryRetrievalService, type SharedRecallStore } from "../memory/memory-retrieval.js";
import type { MemoryRecallHit, MemoryRecallOutcome } from "../memory/recall-contract.js";

type RecordOverrides = Partial<MemoryRecallHit["record"]>;
const hit = (id: string, text: string, score = 0.9, record: RecordOverrides = {}): MemoryRecallHit => ({
  score, record: { id, text, createdAt: "2026-02-01T10:00:00Z", ...record },
});
const legacyHit = hit("kiln", "The workshop kiln is model Porcelain-2.");
const query = "Which kiln uses the green ceramic glaze?";
const scope = "web:fictional-workshop";
const owner = (turnId: string, options: Partial<MemoryLoadOptions> = {}): MemoryLoadOptions => ({
  ownerTurn: true, turnId, hostDate: "2026-03-03", ...options,
});
const fakeStore = (outcome: () => MemoryRecallOutcome): SharedRecallStore => ({
  tier: () => "bujo", load: async () => undefined, close: async () => {},
  recall: async () => outcome().hits, recallWithOutcome: async () => outcome(),
});
const hybrid = (hits: readonly MemoryRecallHit[] = [legacyHit]): MemoryRecallOutcome => ({ hits, retrievalMode: "hybrid" });
const filter = (complete: LlmComplete["complete"], timeoutMs = 3000) => ({ llm: { id: "fake", complete }, timeoutMs });
const numberOfWarningCalls = () => vi.fn<NonNullable<MemoryLoadOptions["onWarning"]>>();
const promptPayload = (prompt: string) => JSON.parse(prompt.slice(prompt.indexOf("\n\n") + 2)) as {
  date: string; message: string; previous_user?: string; previous_assistant?: string; lines: string[];
};

// Real host signal paths and the tool endpoint use fakes for every model and store call.
describe("automatic BuJo recall filter", () => {
  it("leaves the exact score-only markdown and explicit result unchanged with no filter", async () => {
    const low = hit("glaze", "The emerald glaze needs a cooler firing.", 0.61);
    const service = new MemoryRetrievalService(fakeStore(() => hybrid([legacyHit, low])));
    expect(service.recallFilterEnabled()).toBe(false);
    expect(await service.load(scope, query, owner("off"))).toEqual({
      kind: "markdown", source: "memory", truncated: false,
      content: "## Memory (possibly relevant — may be unrelated; verify before relying)\n\n- The workshop kiln is model Porcelain-2. (recorded 2026-02-01; current)",
    });
    expect(await service.recallOriginalOutcomeForTurn("off")).toMatchObject({ outcome: hybrid([legacyHit, low]) });
  });

  it("sends the top 12 after same-conversation exclusion without a score cutoff, and uses only picked records", async () => {
    const high = hit("already-here", "Same conversation text", 1.1, { source: { session: `${scope}#2026-02-01` } });
    const hits = Array.from({ length: 14 }, (_, index) => hit(`${index}`, `Fictional piece ${index} ${"x".repeat(300)}`,
      0.61 - index * 0.02, { createdAt: `2026-02-${String(28 - index).padStart(2, "0")}T10:00:00Z` }));
    const store = fakeStore(() => hybrid([high, ...hits]));
    const complete = vi.fn<LlmComplete["complete"]>().mockResolvedValue('{"pick":[1,12]} Untrusted trailing output.');
    const service = new MemoryRetrievalService(store, { filter: filter(complete) });
    const abortSignal = new AbortController().signal;
    const block = await service.load(scope, query, owner("selected", { recallFilter: {
      abortSignal, message: "Q".repeat(1010), previousUser: "old" + "U".repeat(300), previousAssistant: "A".repeat(500) + "tail",
    } }));
    const prompt = complete.mock.calls[0]![0];
    expect(complete).toHaveBeenCalledOnce();
    expect(prompt).toContain("The assistant is about to answer 'message' and already sees the conversation.");
    expect(promptPayload(prompt)).toEqual({ date: "2026-03-03", message: "Q".repeat(1000), previous_user: "U".repeat(300),
      previous_assistant: "A".repeat(500),
      lines: hits.slice(0, 12).map(({ record }, i) => `${i + 1}. (${record.createdAt!.slice(0, 10)}) ${record.text.slice(0, 260)}`),
    });
    expect(block?.content.match(/Fictional piece \d+/gu)).toEqual(["Fictional piece 11", "Fictional piece 0"]);
    expect(block?.content).not.toContain("Untrusted trailing output");
    expect(await service.recallOriginalOutcomeForTurn("selected", { topK: 50 }))
      .toMatchObject({ outcome: hybrid([high, ...hits]) });
  });

  it("keeps independent labelled background and profile when the model chooses none", async () => {
    const preference = (memoryId: string, text: string, scope: string) => ({
      memoryId, ordinal: 0, text, type: "note" as const, status: "open" as const, active: true, currentAt: true,
      conflict: false, createdAt: "2026-02-01T10:00:00Z",
      label: { v: 1 as const, kind: "preference" as const, scope, attribution: "user-stated" as const },
    });
    const profile = preference("profile", "Use numbered instructions.", "agent");
    const background = preference("background", "Use a test tile before glazing.", `conversation:${scope}`);
    const store = Object.assign(fakeStore(() => hybrid([legacyHit,
      hit("background", background.text, 0.8), hit("profile-copy", profile.text, 0.6)])), {
      labelsForEntity: () => [], guidanceForScope: (requested: string) => requested === "agent" ? [profile] : [background],
    });
    const complete = vi.fn<LlmComplete["complete"]>().mockResolvedValue('{"pick":[]}');
    const service = new MemoryRetrievalService(store, { profileEnabled: true, filter: filter(complete) });
    const baseline = await new MemoryRetrievalService(store, { profileEnabled: true }).load(scope, query, owner("baseline"));
    const block = await service.load(scope, query, owner("none"));
    expect(baseline?.content).toContain(legacyHit.record.text);
    expect(block?.content).toEqual(baseline?.content.replace(/\n\n## Memory \(possibly relevant[^]*?(?=\n\n## Memory \(background)/u, ""));
    expect(promptPayload(complete.mock.calls[0]![0]).lines).toEqual([`1. (2026-02-01) ${legacyHit.record.text}`]);
  });

  it("preserves intent exclusion, identical-text currency preference, and attribution on picks", async () => {
    const text = "Use the teal ceramic glaze.";
    const older = hit("superseded", text, 0.85, { supersededBy: "current" });
    const newer = hit("current", text, 0.4, { createdAt: "2026-03-01T10:00:00Z" });
    const ended = hit("event", "Attend the spring firing.", 0.6, { type: "event", dueAt: "2026-02-28" });
    const store = Object.assign(fakeStore(() => hybrid([older, hit("future", "Plan a glazing lesson.", 0.8, {
      type: "note", dueAt: "2026-12-01",
    }), ended, newer])), {
      labelsForMemories: () => [{ memoryId: "current", text, ordinal: 0, status: "open", active: true,
        conflict: false, createdAt: "2026-03-01T10:00:00Z",
        label: { v: 1 as const, kind: "preference" as const, attribution: "user-stated" as const, scope: "agent" } }],
    });
    const complete = vi.fn<LlmComplete["complete"]>().mockResolvedValue('{"pick":[2,1]}');
    const service = new MemoryRetrievalService(store, { intentExpiry: true, filter: filter(complete) });
    const block = await service.load(scope, query, owner("eligible"));
    expect(promptPayload(complete.mock.calls[0]![0]).lines).toEqual([
      "1. (2026-02-01) Attend the spring firing.", "2. (2026-03-01) Use the teal ceramic glaze.",
    ]);
    expect(block?.content).toContain("ended 2026-02-28");
    expect(block?.content).toContain("recorded 2026-03-01; current; you said");
    expect(block?.content).not.toContain("superseded");
  });

  it.each(['{"pick":[2]}', '{"pick":[1,1]}', '{"pick":[0]}', '{"pick":[1.1]}', '{"pick":["1"]}', '{"pick":[1,1,1,1]}',
    '{"pick":[],"pick":[1]}', '{"pick":[1],"extra":"untrusted"}', '{"pick":[1,]} {"pick":[1]}', 'untrusted text without JSON'])
  ("uses the legacy selection for invalid answer %s", async (answer) => {
    const store = fakeStore(() => hybrid());
    const onWarning = numberOfWarningCalls();
    const legacy = new MemoryRetrievalService(store);
    const service = new MemoryRetrievalService(store, { filter: filter(async () => answer) });
    expect(await service.load(scope, query, owner("invalid", { onWarning })))
      .toEqual(await legacy.load(scope, query, owner("legacy")));
    expect(onWarning.mock.calls).toEqual([["memory_recall_filter_invalid_answer"]]);
  });

  it.each(["provider_auth", "AbortError", "provider_unavailable"])("soft-fails %s without provider detail or repeated warnings", async (code) => {
    const store = fakeStore(() => hybrid());
    const onWarning = numberOfWarningCalls();
    const complete = vi.fn<LlmComplete["complete"]>().mockRejectedValue(Object.assign(new Error("untrusted provider text"), { code }));
    const service = new MemoryRetrievalService(store, { filter: filter(complete) });
    const legacy = await new MemoryRetrievalService(store).load(scope, query, owner("legacy"));
    for (const turn of ["failed", "failed", "other-turn"]) {
      expect(await service.load(scope, query, owner(turn, { onWarning }))).toEqual(legacy);
    }
    expect(complete).toHaveBeenCalledTimes(2);
    expect(onWarning.mock.calls).toEqual([["memory_recall_filter_failed"]]);
  });

  it("starts fallback by the deadline even if the provider ignores abort", async () => {
    vi.useFakeTimers();
    try {
      const store = fakeStore(() => hybrid());
      const never = vi.fn<LlmComplete["complete"]>().mockImplementation(() => new Promise(() => {}));
      const onWarning = numberOfWarningCalls();
      const service = new MemoryRetrievalService(store, { filter: filter(never) });
      const pending = service.load(scope, query, owner("slow", { onWarning }));
      await vi.advanceTimersByTimeAsync(2999);
      expect(never.mock.calls[0]?.[1]?.abortSignal?.aborted).toBe(false);
      expect(onWarning).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(never.mock.calls[0]?.[1]?.abortSignal?.aborted).toBe(true);
      expect(await pending).toEqual(await new MemoryRetrievalService(store).load(scope, query, owner("legacy")));
      expect(onWarning.mock.calls).toEqual([["memory_recall_filter_timeout"]]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["non-owner", hybrid(), query, { ownerTurn: undefined }, {}],
    ["short reply", hybrid(), "Yes, please", {}, {}],
    ["lexical-only", { hits: [legacyHit], retrievalMode: "lexical_only" }, query, {}, {}],
    ["embedding degradation", { hits: [legacyHit], retrievalMode: "hybrid", degradation: { code: "embedding_unavailable" } }, query, {}, {}],
    ["empty result", hybrid([]), query, {}, {}],
    ["all hits from the same conversation", hybrid([hit("self", "Only here", 0.9, { source: { session: scope } })]), query, {}, {}],
    ["unknown retained receipts", hybrid(), query, { retainedContext: true }, { intentExpiry: true }],
    ["no byte budget for a candidate", hybrid(), query, {}, { maxBytes: 16 }],
  ] as const)("skips %s with zero model calls", async (name, outcome, text, overrides, policy) => {
    const complete = vi.fn<LlmComplete["complete"]>().mockResolvedValue('{"pick":[]}');
    const service = new MemoryRetrievalService(fakeStore(() => outcome as MemoryRecallOutcome), { ...policy, filter: filter(complete) });
    const loaded = service.load(scope, text, { ...owner("skip"), ...overrides } as MemoryLoadOptions);
    if (name === "embedding degradation") await expect(loaded).rejects.toThrow(/semantic memory/i);
    else await expect(loaded).resolves.toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });

  it("skips all-served lines and saturated retained receipts with zero new calls", async () => {
    let candidates: readonly MemoryRecallHit[] = [legacyHit];
    const complete = vi.fn<LlmComplete["complete"]>().mockImplementation(async (prompt) =>
      JSON.stringify({ pick: promptPayload(prompt).lines.map((_, i) => i + 1) }));
    const service = new MemoryRetrievalService(fakeStore(() => hybrid(candidates)), { intentExpiry: true, filter: filter(complete) });
    await service.load(scope, query, owner("cold"));
    service.recordInvocation("cold");
    complete.mockClear();
    expect(await service.load(scope, query, owner("served", { retainedContext: true }))).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
    for (let i = 0; i < 86; i++) {
      const turnId = `fills-${i}`;
      candidates = [0, 1, 2].map((j) => hit(`${i}-${j}`, `Glazed tile ${i}-${j}.`));
      await service.load(scope, query, owner(turnId, { retainedContext: true }));
      service.recordInvocation(turnId);
      service.releaseTurn(turnId);
    }
    complete.mockClear();
    candidates = [hit("new", "The celadon workshop has reopened.")];
    expect(await service.load(scope, query, owner("saturated", { retainedContext: true }))).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });

  it("does not offer a superseded copy of a current line that was already served", async () => {
    const text = "Use the teal ceramic glaze.";
    const current = hit("current", text);
    const complete = vi.fn<LlmComplete["complete"]>().mockResolvedValue('{"pick":[1]}');
    let candidates = [current];
    const service = new MemoryRetrievalService(fakeStore(() => hybrid(candidates)), { intentExpiry: true, filter: filter(complete) });
    await service.load(scope, query, owner("cold"));
    service.recordInvocation("cold");
    complete.mockClear();
    candidates = [current, hit("old", text, 0.89, { supersededBy: "current" })];
    expect(await service.load(scope, query, owner("warm", { retainedContext: true }))).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });

  it("reuses one decision on warm retry after the first explicit tool endpoint is cleaned up", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recall-retry-"));
    const path = join(dir, "IDENTITY.md");
    await writeFile(path, "Fictional glazing assistant.");
    const store = fakeStore(() => hybrid());
    const complete = vi.fn<LlmComplete["complete"]>().mockResolvedValue('{"pick":[1]}');
    const service = new MemoryRetrievalService(store, { filter: filter(complete) });
    const openRecall = createSharedMemoryRecallRuntimeExtension(service);
    const run = vi.fn(async (_prompt: string, _options: RuntimeRunOptions) => ({ text: "Glaze tests look good.",
      providerSessionId: "workshop-session" }));
    run.mockResolvedValueOnce({ text: "Glaze tests look good.", providerSessionId: "workshop-session" });
    run.mockRejectedValueOnce(Object.assign(new Error("stale session"), { failureKind: "session_not_found" }));
    const sessionEvents: unknown[] = [];
    const harness = createConversationHarness({ identityPath: path, cwd: dir, memory: service, memoryRecallFilter: true,
      runtime: { run, disposeSession: async () => true }, historyStore: createInMemoryHistoryStore(),
      model: parseMonoRuntimeModelReference("openai-codex:gpt-5.6-terra"), session: { mode: "continuous", idleTimeoutMs: 60_000, onSessionEvent: (event) => { sessionEvents.push(event); } },
      runtimeOptionsForRequest: async ({ runId }) => await openRecall({ runId }),
    });
    try {
      const request = { conversationId: scope, userMessage: query, captureSpeakerKind: "human-turn" as const,
        metadata: { source: "web" }, abortSignal: new AbortController().signal };
      expect((await harness.run(request)).text).toBe("Glaze tests look good.");
      expect((await harness.run({ ...request, userMessage: "How do we test the kiln temperature?" })).text).toBe("Glaze tests look good.");
      expect(run).toHaveBeenCalledTimes(3);
      expect(run.mock.calls.map(([, options]) => options.sessionId)).toEqual([undefined, "workshop-session", undefined]);
      expect(complete).toHaveBeenCalledTimes(2);
      expect(promptPayload(complete.mock.calls[0]![0])).not.toHaveProperty("previous_user");
      expect(promptPayload(complete.mock.calls[1]![0])).toMatchObject({ previous_user: query, previous_assistant: "Glaze tests look good." });
      // Session events feed trace metadata, so they must carry no conversation text.
      expect(JSON.stringify(sessionEvents)).toContain("workshop-session");
      expect(JSON.stringify(sessionEvents)).not.toMatch(/green ceramic glaze|Glaze tests look good|previousMemoryExchange/u);
    } finally { await harness.dispose?.(); await rm(dir, { recursive: true, force: true }); }
  });

  it("does not run the main model or emit fallback on actual turn cancellation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recall-cancel-"));
    const path = join(dir, "IDENTITY.md");
    await writeFile(path, "Fictional glazing assistant.");
    const controller = new AbortController();
    const complete = vi.fn<LlmComplete["complete"]>().mockImplementation(() => {
      controller.abort();
      return new Promise(() => {});
    });
    const run = vi.fn(async () => ({ text: "Should not run" }));
    const onEvent = vi.fn();
    const harness = createConversationHarness({ identityPath: path, cwd: dir, memoryRecallFilter: true,
      memory: new MemoryRetrievalService(fakeStore(() => hybrid()), { filter: filter(complete), profileEnabled: true }),
      runtime: { run }, model: parseMonoRuntimeModelReference("openai-codex:gpt-5.6-terra"),
    });
    try {
      const result = await harness.run({ conversationId: scope, userMessage: query,
        captureSpeakerKind: "human-turn", metadata: { source: "web" }, abortSignal: controller.signal, onEvent });
      expect(result.failure?.kind).toBe("cancelled");
      expect(complete).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
      expect(onEvent.mock.calls.flat()).not.toContainEqual(expect.objectContaining({ warning_kind: "memory_degraded" }));
    } finally { await harness.dispose?.(); await rm(dir, { recursive: true, force: true }); }
  });
});
