import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE, AGENT_CONTINUATION_ORIGIN_CONTEXT_MAX_MESSAGES, assertAgentContinuationOriginContext } from "@mono-agent/contracts";
import type { MonoRuntimeLike, RuntimeRunOptions } from "@mono-agent/turn/host/types";
import { createConversationHarness, createConversationResponder, createDurableHistoryStore } from "../index.js";
import { buildContinuationOriginContext } from "../harness/mcp-context.js";
import { historyKey } from "../history/canonical/identity.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const model = { provider: "faux", model: "primary", reference: "faux:primary" };
const parent = "web:parent", child = "web:child";
const request = { childConversationId: child, boundary: { kind: "all" }, idempotencyKey: "fork:1" } as const;
const accounting = { input: 12, output: 4, cacheRead: 0, cacheWrite: 0, costUsd: null };
const text = "Morgan requested a blue cover. Approval pending. 東京";
const ready = { status: "ready", text, accounting } as const;
const digest = { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
const turn = (conversationId: string, userMessage: string) => ({ conversationId, userMessage, abortSignal: new AbortController().signal });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "context-fork-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const identityPath = join(dir, "IDENTITY.md"), root = join(dir, "history");
  await writeFile(identityPath, "Fictional identity");
  const retire = vi.fn(async () => {});
  const store = createDurableHistoryStore({ root, maxMessages: 4, retireProviderSession: retire });
  const summarize = vi.fn<NonNullable<MonoRuntimeLike["summarizeContextFork"]>>(async () => ready);
  const run = vi.fn<MonoRuntimeLike["run"]>(async (_prompt, options) => ({ text: "A fictional answer", providerSessionId: options.sessionId as string }));
  const runtime = { run, summarizeContextFork: summarize, refreshSession: vi.fn(async () => {}),
    syncSession: vi.fn(async () => true), disposeSession: vi.fn(async () => true), retireDurableSession: retire };
  const endpoint = vi.fn(async (_key: string, _context1M?: boolean) => ({ context1MModels: { "faux:primary": true } }));
  const options = { identityPath, runtime, model, historyStore: store, sessionsRoot: join(dir, "sessions"),
    session: { mode: "continuous" as const, supportsResume: true, idleTimeoutMs: 60000 }, runtimeOptionsForManualCompaction: endpoint };
  const harness = createConversationHarness(options);
  cleanups.push(() => harness.dispose!());
  const source = async () => ({ record: await readFile(join(root, `${historyKey(parent)}.history.json`)), binding: await store.readProviderSessionBinding(parent) });
  return { harness, options, store, run, runtime, summarize, source, endpoint, root };
}

it("forks only committed history during a live parent turn, without joining its queue or touching its session", async () => {
  const { harness, store, source, runtime, summarize, endpoint, root } = await fixture();
  const responder = createConversationResponder({ harness });
  const send = (message: string) => responder.respond({ conversationId: parent, text: message, abortSignal: new AbortController().signal }, { append: async () => {} });
  await send("Earlier evidence");
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const finished = new Promise<void>(resolve => { finish = resolve; });
  runtime.run.mockImplementationOnce(async (_prompt, options) => {
    enter(); await finished;
    return { text: "Later answer", providerSessionId: options.sessionId as string };
  });
  const active = send("In flight");
  try {
    await entered;
    const before = await source();
    const fence = join(root, ".locks", `${historyKey(parent)}.dirty.json`);
    const dirty = await readFile(fence);
    const refreshCount = runtime.refreshSession.mock.calls.length;
    const extra = { ownerText: "Fictional intent", brief: "Short" };
    expect(await responder.forkContext!(parent, { ...request, context1M: true, effort: "low", extra }))
      .toEqual({ status: "committed", text, ...digest, accounting });
    expect(await source()).toEqual(before);
    expect(await readFile(fence)).toEqual(dirty);
    expect(runtime.run).toHaveBeenCalledTimes(2);
    expect(runtime.refreshSession).toHaveBeenCalledTimes(refreshCount);
    expect(runtime.disposeSession).not.toHaveBeenCalled();
    expect(runtime.retireDurableSession).not.toHaveBeenCalled();
    const [evidence, options] = summarize.mock.calls[0]!;
    expect(evidence).toContain("Earlier evidence");
    expect(evidence).not.toContain("In flight");
    expect(JSON.parse(evidence).extra).toEqual({ ownerText: "Fictional intent", brief: "Short" });
    expect(options).toMatchObject({ allowedTools: [], disallowedTools: ["*"], mcpServers: {}, model, effort: "low" });
    expect(options.sessionId).toBeUndefined();
    expect(endpoint).toHaveBeenCalledWith(model.reference, true);
    expect(await store.load(child)).toEqual([
      expect.objectContaining({ role: "system", content: AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE }),
      expect.objectContaining({ role: "assistant", content: text, idempotencyKey: expect.stringMatching(/^fork:v1:[0-9a-f]{64}$/u) }),
    ]);
    expect(await responder.forkContext!(parent, { ...request, extra: { brief: extra.brief, ownerText: extra.ownerText } }))
      .toEqual({ status: "duplicate", text, ...digest, accounting: null });
    expect(await responder.forkContext!(parent, { ...request, idempotencyKey: "different" })).toEqual({ status: "failed", reason: "conflict_not_empty" });
    expect(summarize).toHaveBeenCalledOnce();
  } finally { finish(); await active; }
  expect((await store.load(parent)).at(-1)?.content).toBe("Later answer");
});

it("commits and recovers a lone-surrogate summary by receipt without changing the saved text", async () => {
  const { harness, store, summarize } = await fixture();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  const original = "Fictional summary \ud800";
  const receipt = { bytes: Buffer.byteLength(original), sha256: createHash("sha256").update(original).digest("hex") };
  summarize.mockResolvedValueOnce({ ...ready, text: original });
  expect(await harness.forkContext!(parent, request)).toStrictEqual({ status: "committed", ...receipt, accounting });
  expect(await harness.forkContext!(parent, request)).toStrictEqual({ status: "duplicate", ...receipt, accounting: null });
  expect((await store.load(child)).map(message => message.content)).toEqual([AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE, original]);
  expect(summarize).toHaveBeenCalledOnce();
});

it("preserves the fork pair through retention, manual compaction and cold replay", async () => {
  const { harness, store, run, options, source } = await fixture();
  await harness.run(turn(parent, "Earlier evidence"));
  const before = await source();
  expect((await harness.forkContext!(parent, request)).status).toBe("committed");
  expect(await source()).toEqual(before);
  const pair = await store.load(child);
  for (const message of ["first", "second", "third"]) expect((await harness.run(turn(child, message))).failure).toBeUndefined();
  expect((await store.load(child)).map(message => message.content)).toEqual([AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE, text, "third", "A fictional answer"]);
  run.mockImplementationOnce(async (_prompt, opts: RuntimeRunOptions) => ({ providerSessionId: opts.sessionId as string,
    manualCompaction: { status: "succeeded", trigger: "manual", operationId: "compact" } }));
  expect((await harness.compactConversation!(child)).status).toBe("succeeded");
  expect((await store.load(child)).slice(0, 2)).toEqual(pair);
  expect((await store.contextImport!.fork!.read(child)).truncatedAfterPin).toBe(true);
  await harness.dispose!();
  const cold = createConversationHarness(options);
  cleanups.push(() => cold.dispose!());
  expect((await cold.run(turn(child, "after restart"))).failure).toBeUndefined();
  const replay = JSON.stringify(run.mock.calls.at(-1)![1].messages);
  expect(replay).toContain(AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE);
  expect(replay.split(text)).toHaveLength(2); // One pinned summary; the console copy is never replayed.
  expect((await cold.forkContext!(parent, request)).status).toBe("duplicate");
});

it("keeps retention metadata private and continuation summaries paired with their provenance", async () => {
  const { harness, store, root } = await fixture();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  expect((await harness.forkContext!(parent, request)).status).toBe("committed");
  const pair = await store.load(child);
  const capturedAt = "2026-03-01T00:00:00.000Z";
  const completedTurn = [
    { role: "user", content: "Question", timestamp: capturedAt, runId: "origin" },
    { role: "assistant", content: "Answer", timestamp: capturedAt, runId: "origin" },
  ] as const;
  await store.append(child, [{ role: "user", content: "evicted" }, ...completedTurn]);
  const stored = JSON.parse(await readFile(join(root, `${historyKey(child)}.history.json`), "utf8"));
  expect(stored.messages[0].forkRetentionGap).toBe(true);
  const expected = [...pair, ...completedTurn];
  expect(await store.load(child)).toEqual(expected);
  expect(await store.contextImport!.fork!.read(child)).toEqual({ messages: expected, truncatedAfterPin: true });
  const exclusive = await store.contextImport!.beginExclusiveTurn(child);
  try { expect(exclusive.history).toEqual(expected); } finally { await exclusive.abort(); }
  const preparation = await store.beginProviderSessionPreparation(child, "next");
  try { expect((await preparation.read()).history).toEqual(expected); } finally { await preparation.abort(); }

  // Even when supplied unprojected rows, the MCP boundary must not drop just the marker.
  const origin = { conversationId: child, runId: "origin", capturedAt, completedTurn };
  const snapshot = buildContinuationOriginContext({ ...origin, priorHistory: stored.messages.slice(0, 2) });
  assertAgentContinuationOriginContext(snapshot);
  expect(snapshot.messages).toEqual(expected);
  // With only one slot remaining, omit the pair as a unit rather than orphaning the summary.
  const filler = Array.from({ length: AGENT_CONTINUATION_ORIGIN_CONTEXT_MAX_MESSAGES - 3 }, () => ({ role: "system" as const, content: "prior" }));
  const bounded = buildContinuationOriginContext({ ...origin, priorHistory: [...pair, ...filler] });
  expect(bounded.messages).toEqual([...filler, ...completedTurn]);
});

it("distinguishes a real pair-only prefix from a retention gap when forking a fork", async () => {
  const { harness, options, store, root, summarize } = await fixture();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  expect((await harness.forkContext!(parent, request)).status).toBe("committed");
  const start = Date.parse((await store.load(child))[0]!.timestamp!);
  const at = (offset: number) => new Date(start + offset).toISOString();
  const exchange = (offset: number) => [
    { role: "user", content: "Question", timestamp: at(offset) },
    { role: "assistant", content: "Answer", timestamp: at(offset) },
  ] as const;
  const before = (offset: number) => ({ ...request, childConversationId: `grandchild:${offset}`, boundary: { kind: "before" as const, at: at(offset) } });
  await store.append(child, exchange(10));
  expect((await harness.forkContext!(child, before(10))).status).toBe("committed");
  await store.append(child, exchange(30));
  // Reopen with more room: the prior eviction must be proved on disk, not inferred from window size.
  const coldStore = createDurableHistoryStore({ root, maxMessages: 8, retireProviderSession: async () => {} });
  const cold = createConversationHarness({ ...options, historyStore: coldStore });
  cleanups.push(() => cold.dispose!());
  for (const offset of [20, 30]) {
    expect(await cold.forkContext!(child, before(offset))).toEqual({ status: "failed", reason: "anchor_compacted" });
    expect(await coldStore.load(before(offset).childConversationId)).toEqual([]);
  }
  expect(summarize).toHaveBeenCalledTimes(2);
  expect((await cold.forkContext!(child, before(40))).status).toBe("committed");
});

it("binds a child retry to the logical parent, exclusive boundary and exact extra text", async () => {
  const { harness, store, summarize } = await fixture();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  const seeded = { ...request, extra: { ownerText: "blue", brief: "green" } };
  expect((await harness.forkContext!(parent, seeded)).status).toBe("committed");
  const conflict = { status: "failed", reason: "conflict_not_empty" };
  expect(await harness.forkContext!("web:other", seeded)).toEqual(conflict);
  expect(await harness.forkContext!(parent, { ...seeded, boundary: { kind: "before", at: "2026-03-01T00:00:00.000Z" } })).toEqual(conflict);
  expect(await harness.forkContext!(parent, { ...seeded, extra: { ...seeded.extra, ownerText: "Blue" } })).toEqual(conflict);
  expect(await harness.forkContext!(parent, { ...seeded, extra: { ...seeded.extra, brief: "green " } })).toEqual(conflict);
  expect(await harness.forkContext!(parent, request)).toEqual(conflict);
  expect(await harness.forkContext!(`${parent}#2026-03-01`, seeded)).toMatchObject({ status: "duplicate", ...digest });
  expect(summarize).toHaveBeenCalledOnce();
});

it("excludes whole runs crossing a dispatch timestamp and refuses unavailable anchors", async () => {
  const { harness, store, summarize } = await fixture();
  const date = (n: number) => `2026-03-01T00:00:0${n}.000Z`;
  const before = (n: number) => ({ kind: "before" as const, at: date(n) });
  expect(await harness.forkContext!(parent, request)).toMatchObject({ reason: "nothing_to_fork" });
  await store.append(parent, [
    { role: "user", content: "keep", timestamp: date(1), runId: "a" }, { role: "assistant", content: "keep", timestamp: date(2), runId: "a" },
    { role: "user", content: "omit", timestamp: date(3), runId: "b" }, { role: "assistant", content: "omit", timestamp: date(4), runId: "b" },
  ]);
  expect(await harness.forkContext!(parent, { ...request, boundary: before(1) })).toMatchObject({ reason: "anchor_compacted" });
  expect(await harness.forkContext!(parent, { ...request, boundary: before(4) })).toMatchObject({ status: "committed" });
  expect(summarize).toHaveBeenCalledOnce();
  expect(summarize.mock.calls[0]![0]).toContain("keep");
  expect(summarize.mock.calls[0]![0]).not.toContain("omit");
});

it("steps back over an unanswered legacy user when the cutoff excludes the reply", async () => {
  const { harness, store, summarize } = await fixture();
  const at = (n: number) => `2026-03-01T00:00:0${n}.000Z`;
  await store.append(parent, [
    { role: "user", content: "keep", timestamp: at(1) }, { role: "assistant", content: "keep", timestamp: at(2) },
    { role: "user", content: "omit", timestamp: at(3) }, { role: "assistant", content: "omit", timestamp: at(5) },
  ]);
  const fork = (n: number) => harness.forkContext!(parent, { ...request, boundary: { kind: "before", at: at(n) } });
  expect(await fork(2)).toMatchObject({ reason: "anchor_compacted" });
  expect(await fork(4)).toMatchObject({ status: "committed" });
  expect(summarize.mock.calls[0]![0]).toContain("keep");
  expect(summarize.mock.calls[0]![0]).not.toContain("omit");
});

it("refuses cancelled or disposed forks before admission", async () => {
  const { harness, summarize } = await fixture();
  const cancelled = { status: "failed", reason: "cancelled" };
  expect(await harness.forkContext!(parent, request, AbortSignal.abort())).toEqual(cancelled);
  await harness.dispose!();
  expect(await harness.forkContext!(parent, request)).toEqual(cancelled);
  expect(summarize).not.toHaveBeenCalled();
});

it("does not clip, silently substitute, or overwrite a racing child", async () => {
  const { harness, store, summarize } = await fixture();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  summarize.mockResolvedValueOnce({ ...ready, text: "é".repeat(16385) });
  expect(await harness.forkContext!(parent, request)).toMatchObject({ reason: "over_budget" });
  summarize.mockRejectedValueOnce(new Error("untrusted details"));
  expect(await harness.forkContext!(parent, request)).toEqual({ status: "failed", reason: "summary_failed" });
  const controller = new AbortController();
  summarize.mockImplementationOnce(async () => { controller.abort(); return ready; });
  expect(await harness.forkContext!(parent, request, controller.signal)).toMatchObject({ reason: "cancelled" });
  expect(await store.load(child)).toEqual([]);
  summarize.mockImplementationOnce(async () => {
    await store.append(child, [{ role: "user", content: "First" }]);
    return ready;
  });
  expect(await harness.forkContext!(parent, request)).toMatchObject({ reason: "conflict_not_empty" });
  expect(await store.load(child)).toEqual([{ role: "user", content: "First" }]);
});

it("does not evict the parent as an inactive LRU victim while committing the child", async () => {
  const { root, options, source } = await fixture();
  const store = createDurableHistoryStore({ root, maxAgeMs: 0, now: () => Date.now() + 10000, retireProviderSession: async () => {} });
  await store.append(parent, [{ role: "user", content: "Example" }]);
  const before = await source();
  const harness = createConversationHarness({ ...options, historyStore: store });
  cleanups.push(() => harness.dispose!());
  expect((await harness.forkContext!(parent, request)).status).toBe("committed");
  expect(await source()).toEqual(before);
});

it("resolves the source's bound model without a turn extension or fallback", async () => {
  const { options, source, summarize, endpoint } = await fixture();
  const other = { ...model, model: "other", reference: "faux:other" };
  const selected = vi.fn<NonNullable<MonoRuntimeLike["summarizeContextFork"]>>(async () => ready);
  const extension = vi.fn(() => ({ runtimeOptions: { model: other } }));
  const harness = createConversationHarness({ ...options, runtimeOptionsForRequest: extension,
    runtimeForModel: () => ({ ...options.runtime, summarizeContextFork: selected }) });
  cleanups.push(() => harness.dispose!());
  expect((await harness.run({ ...turn(parent, "Example"), metadata: { web: { model: other.reference } } })).failure).toBeUndefined();
  const before = await source();
  expect(before.binding?.modelKey).toBe(other.reference);
  expect((await harness.forkContext!(parent, request)).status).toBe("committed");
  expect(extension).toHaveBeenCalledOnce();
  expect(endpoint).toHaveBeenCalledWith(other.reference, undefined);
  expect(selected.mock.calls[0]![1].model).toMatchObject(other);
  expect(summarize).not.toHaveBeenCalled();
  expect(await source()).toEqual(before);
});

it.each([true, false])("rechecks the winning fork identity under claim (same source: %s)", async sameSource => {
  const { options, store, harness, summarize } = await fixture();
  expect(createConversationHarness({ ...options, runtime: { run: options.runtime.run } }).forkContext).toBeUndefined();
  expect(createConversationHarness({ ...options, historyStore: createDurableHistoryStore({ root: join(options.sessionsRoot, "small"), maxMessages: 2 }) }).forkContext).toBeUndefined();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  const winner = createConversationHarness(options);
  cleanups.push(() => winner.dispose!());
  summarize.mockImplementationOnce(async () => {
    expect((await winner.forkContext!(parent, sameSource ? request : { ...request, extra: { brief: "different" } })).status).toBe("committed");
    return { ...ready, text: "Different generated words" };
  });
  expect(await harness.forkContext!(parent, request)).toEqual(sameSource
    ? { status: "duplicate", text, ...digest, accounting }
    : { status: "failed", reason: "conflict_not_empty", accounting });
  expect(await store.load(child)).toHaveLength(2);
});
