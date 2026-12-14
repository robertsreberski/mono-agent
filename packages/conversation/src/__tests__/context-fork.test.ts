import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE } from "@mono-agent/contracts";
import type { MonoRuntimeLike, RuntimeRunOptions } from "@mono-agent/turn/host/types";
import { createConversationHarness, createConversationResponder, createDurableHistoryStore } from "../index.js";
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
    expect(await responder.forkContext!(parent, { ...request, context1M: true, effort: "low", extra: { ownerText: "Fictional intent", brief: "Short" } }))
      .toEqual({ status: "committed", ...digest, accounting });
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
      expect.objectContaining({ role: "assistant", content: text, idempotencyKey: request.idempotencyKey }),
    ]);
    expect(await responder.forkContext!(parent, request)).toEqual({ status: "duplicate", ...digest, accounting: null });
    expect(await responder.forkContext!(parent, { ...request, idempotencyKey: "different" })).toEqual({ status: "failed", reason: "conflict_not_empty" });
    expect(summarize).toHaveBeenCalledOnce();
  } finally { finish(); await active; }
  expect((await store.load(parent)).at(-1)?.content).toBe("Later answer");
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
  await harness.dispose!();
  const cold = createConversationHarness(options);
  cleanups.push(() => cold.dispose!());
  expect((await cold.run(turn(child, "after restart"))).failure).toBeUndefined();
  const replay = JSON.stringify(run.mock.calls.at(-1)![1].messages);
  expect(replay).toContain(AGENT_CONTEXT_FORK_SYSTEM_PROVENANCE);
  expect(replay).toContain(text);
  expect((await cold.forkContext!(parent, request)).status).toBe("duplicate");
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

it("returns the winning digest in a duplicate race and refuses unsupported stores and runtimes", async () => {
  const { options, store, harness, summarize } = await fixture();
  expect(createConversationHarness({ ...options, runtime: { run: options.runtime.run } }).forkContext).toBeUndefined();
  expect(createConversationHarness({ ...options, historyStore: createDurableHistoryStore({ root: join(options.sessionsRoot, "small"), maxMessages: 2 }) }).forkContext).toBeUndefined();
  await store.append(parent, [{ role: "user", content: "Example" }]);
  summarize.mockImplementationOnce(async () => {
    const staged = await store.contextImport!.fork!.prepare(parent, child, { idempotencyKey: request.idempotencyKey, text, timestamp: new Date().toISOString() });
    await staged.append!.commit();
    return { ...ready, text: "Different generated words" };
  });
  expect(await harness.forkContext!(parent, request)).toEqual({ status: "duplicate", ...digest, accounting });
  expect(await store.load(child)).toHaveLength(2);
});
