import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, lstat, writeFile, rename, mkdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RunSummary, RuntimeResultLike } from "@mono-agent/observability";
import { createMonoRuntime } from "@mono-agent/turn/host";
import { JsonlSessionRepo } from "@mono-agent/turn/engine";
import { createModels, fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";
import type { RuntimeSessionTurnReconciliationResult } from "@mono-agent/turn/host/types";
import type { DurableHistoryStoreOptions } from "../history/canonical/store.js";
import type { ConversationHistoryTurnInspection } from "../history/contracts.js";
import { HistoryOwnerBusyError } from "../history/canonical/claims.js";
import { PendingTurnPayloadStore } from "../history/pending-turn/payloads.js";
import { createPendingTurnPayload, createPendingInitialInput, createPendingLiveInput } from "../history/pending-turn/contract.js";
const fault = vi.hoisted(() => ({ unlinkFence: false, beforePendingSync: undefined as ((path: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args), path = String(args[0]);
    if (path.includes("/.pending-turns/") && path.endsWith(".json.tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await fault.beforePendingSync?.(path); await sync(); };
    }
    return handle;
  }, rm: async (...args: Parameters<typeof actual.rm>) => {
    if (fault.unlinkFence && String(args[0]).endsWith(".dirty.json")) { fault.unlinkFence = false; throw new Error("injected canonical fence cleanup failure"); }
    return await actual.rm(...args);
  } };
});
const { createDurableHistoryStore } = await import("../history/canonical/store.js");
const { createConversationHarness } = await import("../harness/index.js");
const dirs: string[] = [], timestamp = "2026-01-01T00:00:00.000Z", modelKey = "openai:fictional-model", bucket = "fictional-bucket";
function evidence(request: ConversationHistoryTurnInspection, outcome: "completed" | "failed" | "cancelled" | "interrupted" = "completed"): RuntimeSessionTurnReconciliationResult {
  const { descriptor } = request;
  const initial = request.expectedInputs.find((input) => input.placement === "initial");
  return { status: "matched", journalId: "fictional-journal", handleId: descriptor.handleId, turnId: descriptor.turnId,
    baselineTipId: null, tipId: "fictional-tip", currentTipId: "fictional-tip", outcome,
    seal: { version: 1, outcome, result: { text: "Fictional final reply.", error: null, failureKind: null, cancelled: false, stopReason: "stop" } },
    binding: { ...descriptor, version: 1, model: { provider: "openai", id: "fictional-model", api: "openai-responses" } },
    inputs: initial ? [{ ...initial, messageId: "fictional-input-envelope", complete: true }] : [], admittedInputs: [],
    finalOperationId: "fictional-operation", consumedInputIds: initial ? [initial.id] : [],
    operations: [{ operationId: "fictional-operation", type: request.purpose === "execution" ? "prompt" : "compaction", cause: "initial", parentOperationId: null,
      baselineTipId: null, tipId: "fictional-tip", startSeq: 1, endSeq: 2, status: outcome === "cancelled" ? "aborted" : outcome, suspended: false }], interruptionEvidence: [] };
}
async function fixture(limits: Partial<Pick<DurableHistoryStoreOptions, "maxConversations" | "maxStagedBytes" | "maxMessages">> = {}) {
  const root = await mkdtemp(join(tmpdir(), "turn-reconcile-test-")); dirs.push(root);
  const inspect = vi.fn(async (request: ConversationHistoryTurnInspection) => evidence(request));
  const retire = vi.fn(async (_id: string, _key?: string) => undefined);
  const store = createDurableHistoryStore({ root, reconcileProviderSessionTurn: inspect, retireProviderSession: retire, now: () => Date.parse(timestamp), ...limits });
  const key = createHash("sha256").update("mono-agent-history-v1\0").update(bucket).digest("hex");
  const path = join(root, `${key}.history.json`), fencePath = join(root, ".locks", `${key}.dirty.json`);
  const begin = async (purpose: "execution" | "compaction" = "execution") => await store.beginProviderSessionTurn(bucket,
    purpose === "execution" ? "fictional-turn" : "synthetic:manual:fictional-turn", { modelKey,
      reconciliation: { ownerKey: bucket, purpose, ...(purpose === "execution" ? { initial: { persistText: "Fictional redacted input.", timestamp } } : {}) } });
  return { root, store, begin, inspect, retire, path, fencePath, record: async () => JSON.parse(await readFile(path, "utf8")) };
}
afterEach(async () => { fault.unlinkFence = false; fault.beforePendingSync = undefined; await Promise.all(dirs.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

it("durably admits initial/live identities, keeps load read-only, and commits once through explicit recovery", async () => {
  const f = await fixture(); const turn = await f.begin(), descriptor = turn.reconciliation!.descriptor;
  expect(descriptor.reconciliation!.initialInputId).toMatch(/^initial:[a-f0-9]{64}$/u);
  expect((await readFile(f.fencePath)).byteLength).toBeLessThanOrEqual(1024);
  const initial = createPendingInitialInput({ id: descriptor.reconciliation!.initialInputId!, persistText: "Fictional redacted input.", timestamp }, "Fictional native decoration.");
  await turn.reconciliation!.admit(initial);
  const human = createPendingLiveInput({ id: "fictional-live", persistText: "Fictional follow-up.", receivedAt: timestamp }, "Fictional follow-up.", "live");
  const wake = createPendingLiveInput({ id: "fictional-wake", persistText: "", receivedAt: timestamp }, "Fictional private wake body.", "wake");
  await turn.reconciliation!.admit(human); await turn.reconciliation!.admit(wake);
  f.inspect.mockImplementation(async (request) => {
    expect(request.expectedInputs).toEqual([initial, human, wake].map(({ id, requestDigest, placement }) => ({ id, requestDigest, placement })));
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, consumedInputIds: [initial.id, human.id, wake.id], inputs: request.expectedInputs.map((input) => ({ ...input, messageId: `envelope:${input.id}`, complete: true })) };
  });
  expect(await f.store.load(bucket)).toEqual([]); expect(f.inspect).not.toHaveBeenCalled();
  await turn.abort(); await expect(f.store.recoverProviderSessionTurn(bucket)).resolves.toMatchObject({ status: "recovered", outcome: "completed" });
  expect(f.inspect).toHaveBeenCalledOnce(); expect(await f.store.load(bucket)).toEqual([
    { role: "user", content: initial.kind === "initial" ? initial.persistText : "", timestamp, runId: "fictional-turn" },
    { role: "user", content: human.kind === "live" ? human.persistText : "", timestamp, runId: "fictional-turn" },
    { role: "assistant", content: "Fictional final reply.", timestamp, runId: "fictional-turn" },
  ]);
  const record = await f.record(); expect(record.lastCommit).toMatchObject({ turnId: "fictional-turn", committedRevision: 1, journalId: "fictional-journal" });
  expect(JSON.stringify(record)).not.toContain("private wake body"); expect(JSON.stringify(record)).not.toContain("native decoration");
  expect(await f.store.recoverProviderSessionTurn(bucket)).toEqual({ status: "clean" }); expect(f.inspect).toHaveBeenCalledOnce();
  expect(await readdir(join(f.root, ".pending-turns"))).toEqual([]);
});

it.each(["execution", "compaction"] as const)("binds one %s runtime selection before dispatch and hands it to recovery inspection", async (purpose) => {
  const f = await fixture(); const turn = await f.begin(purpose), reconciliation = turn.reconciliation!;
  await reconciliation.bindRuntimeSelection!("custom"); await reconciliation.bindRuntimeSelection!("custom");
  await expect(reconciliation.bindRuntimeSelection!("direct")).rejects.toThrow("Conflicting durable runtime selection");
  await expect(reconciliation.bindRuntimeSelection!("Not valid")).rejects.toThrow();
  if (purpose === "execution") await reconciliation.admit(createPendingInitialInput({ id: reconciliation.descriptor.reconciliation!.initialInputId!, persistText: "Fictional redacted input.", timestamp }, "Fictional native decoration."));
  await reconciliation.claim("failed", purpose === "execution" ? { outcome: "failed", text: null, timestamp, error: "Fictional failure.", failureKind: null } : undefined);
  await expect(reconciliation.bindRuntimeSelection!("custom")).resolves.toBeUndefined();
  await turn.abort();
  await expect(reconciliation.bindRuntimeSelection!("custom")).rejects.toThrow("settled provider turn");
  f.inspect.mockImplementation(async (request) => { expect(request.runtimeSelection).toBe("custom"); return evidence(request); });
  await expect(f.store.recoverProviderSessionTurn(bucket)).resolves.toMatchObject({ status: "recovered" });
  expect(f.inspect).toHaveBeenCalledOnce();
});

it("omits the runtime selection for a pending record that never bound one", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  f.inspect.mockImplementation(async (request) => { expect(request).not.toHaveProperty("runtimeSelection"); return evidence(request); });
  await expect(f.store.recoverProviderSessionTurn(bucket)).resolves.toMatchObject({ status: "recovered", outcome: "completed" });
  expect(f.inspect).toHaveBeenCalledOnce();
});

it.each(["absent", "unbound"])("accounts %s native evidence as one interrupted gap and a cold epoch", async (state) => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  f.inspect.mockResolvedValue(state === "absent" ? { status: "absent" } : { status: "mismatch", reason: "unbound_turn" });
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ status: "interrupted", outcome: "interrupted" });
  const record = await f.record(); expect(record.providerSession.revision).toBe(0); expect(record.lastCommit.journalId).toBeNull();
  expect(record.messages[1].content).toContain("tool outcomes may be unknown");
  expect(f.retire).toHaveBeenCalledWith(turn.providerSessionId, modelKey);
});

it.each(["append", "exclusive", "import", "admission"])("settles a pending native turn before %s captures or mutates canonical history", async (entrance) => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  if (entrance === "append") await f.store.append(bucket, [{ role: "assistant", content: "Fictional delivery." }]);
  else if (entrance === "exclusive") { const exclusive = await f.store.contextImport!.beginExclusiveTurn(bucket); expect(exclusive.history).toHaveLength(2); await exclusive.abort(); }
  else if (entrance === "import") expect((await f.store.contextImport!.prepareImport(bucket, { text: "Fictional context.", idempotencyKey: "fictional-import", timestamp })).result).toEqual({ status: "conflict", reason: "conversation_not_empty" });
  else { const next = await f.store.beginProviderSessionTurn(bucket, "fictional-next-turn", { modelKey }); expect(next.recovery?.status).toBe("recovered"); await next.abort(); }
  expect(f.inspect).toHaveBeenCalledOnce(); expect((await f.record()).lastCommit.turnId).toBe("fictional-turn");
});

it("refuses foreign binding or contradictory whole-operation evidence without canonical success", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort(); const before = await readFile(f.fencePath);
  f.inspect.mockResolvedValueOnce({ status: "mismatch", reason: "ownerKey" });
  await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow("mismatch: ownerKey");
  f.inspect.mockImplementationOnce(async (request) => {
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, operations: [...result.operations, { ...result.operations[0]!, operationId: "fictional-overflow", startSeq: 3, endSeq: 4 }], finalOperationId: "fictional-operation" };
  });
  await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow("final operation mismatch");
  expect(await readFile(f.fencePath)).toEqual(before); expect(await f.store.load(bucket)).toEqual([]); expect(f.retire).not.toHaveBeenCalled();
});

it("durable host cancellation overrides a completed native seal and a late completed claim", async () => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.claim("cancelled", { outcome: "cancelled", text: "Fictional host cancellation.", timestamp, error: null, failureKind: "cancelled" });
  await turn.reconciliation!.claim("completed", { outcome: "completed", text: "Fictional late completion.", timestamp, error: null, failureKind: null });
  await (await turn.prepareCommit([], { providerSessionSynced: false })).commit();
  const record = await f.record(); expect(record.lastCommit.outcome).toBe("cancelled"); expect(record.messages.at(-1).content).toBe("Fictional host cancellation.");
  expect(f.retire).toHaveBeenCalledWith(turn.providerSessionId, modelKey); expect(record.providerSession.revision).toBe(0);
});

it("detached host candidate governs backup success while the primary handle becomes cold", async () => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.claim("detached");
  await turn.reconciliation!.claim("completed", { outcome: "completed", text: "Fictional backup reply.", timestamp, error: null, failureKind: null });
  f.inspect.mockImplementation(async (request) => evidence(request, "failed"));
  await (await turn.prepareCommit([], { providerSessionSynced: false })).commit();
  const record = await f.record(); expect(record.lastCommit.outcome).toBe("completed"); expect(record.messages.at(-1).content).toBe("Fictional backup reply.");
  expect(record.providerSession.revision).toBe(0); expect(f.retire).toHaveBeenCalledWith(turn.providerSessionId, modelKey);
});

it("compaction advances only metadata and never reconstructs user/assistant answers", async () => {
  const f = await fixture(); await f.store.append(bucket, [{ role: "assistant", content: "Fictional prior reply." }]);
  f.retire.mockClear(); const turn = await f.begin("compaction"); await turn.abort();
  await f.store.recoverProviderSessionTurn(bucket); expect(await f.store.load(bucket)).toEqual([{ role: "assistant", content: "Fictional prior reply." }]);
  expect((await f.record()).lastCommit.turnId).toBe("synthetic:manual:fictional-turn");
});

it.each(["failed", "aborted"] as const)("recovers a legacy completed compaction seal over a %s native operation before the next real turn", async (status) => {
  const f = await fixture();
  const prior = [{ role: "assistant" as const, content: "Fictional preserved answer." }];
  await f.store.append(bucket, prior);
  const turn = await f.begin("compaction"), descriptor = turn.reconciliation!.descriptor;
  await turn.reconciliation!.claim("failed"); await turn.abort();
  const sessionsRoot = join(f.root, "native");
  const repo = new JsonlSessionRepo({ sessionsRoot });
  const raw = await repo.create({ id: descriptor.handleId });
  const nativeModel = { provider: "openai", id: "fictional-model", api: "openai-responses" };
  if (status === "failed") {
    await raw.beginTurn("fictional-prior-native-turn", { model: nativeModel }, "synthetic", undefined);
    await raw.appendMessage({ role: "user", content: prior[0]!.content, timestamp: Date.parse(timestamp) });
    await raw.endTurn("fictional-prior-native-turn", "completed");
  }
  // Deliberately reproduce the old writer, not the corrected runtime path.
  await raw.beginTurn(descriptor.turnId, { model: nativeModel }, "synthetic", { ...descriptor, version: 1, model: nativeModel });
  await raw.openOperation("fictional-failed-cut", { model: nativeModel }, "compaction", "manual");
  await raw.closeOperation("fictional-failed-cut", status);
  await raw.endTurn(descriptor.turnId, "completed", { text: "", error: null, failureKind: null, cancelled: false, stopReason: "compaction" });
  await raw.close();
  const runtime = createMonoRuntime({ workspace: f.root });
  f.inspect.mockImplementation(async (request) => runtime.reconcileSessionTurn!({ sessionsRoot, descriptor: request.descriptor,
    purpose: request.purpose, expectedInputs: request.expectedInputs, expectedModel: {
      provider: parseMonoRuntimeModelReference(request.modelKey).provider, id: parseMonoRuntimeModelReference(request.modelKey).model } }));
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ status: "recovered", outcome: "failed" });
  expect(await f.store.load(bucket)).toEqual(prior);
  expect(await readdir(join(f.root, ".pending-turns"))).toEqual([]);
  expect((await f.record()).lastCommit).toMatchObject({ outcome: "failed" });
  // Recovery is storage-only. The following request makes just its normal
  // provider call, without replaying tools or requesting a compaction summary.
  const faux = fauxProvider({ provider: "faux", models: [{ id: "next-turn" }], tokensPerSecond: 1000000 });
  const models = createModels(); models.setProvider(faux.provider);
  let calls = 0;
  faux.setResponses([() => { calls += 1; return fauxAssistantMessage([fauxText("Fictional next answer.")]); }]);
  const identityPath = join(f.root, "IDENTITY.md"); await writeFile(identityPath, "You are a fictional fixture.");
  const harness = createConversationHarness({ identityPath, cwd: f.root, historyStore: f.store,
    model: parseMonoRuntimeModelReference("faux:next-turn"), runtime, sessionsRoot,
    session: { mode: "continuous", idleTimeoutMs: 60_000 },
    runtimeOptions: { piResolvedModel: faux.getModel(), piResolvedModels: models, effort: "none", compaction: { enabled: false } } });
  try {
    expect(calls).toBe(0);
    const next = await harness.run({ conversationId: bucket, userMessage: "Fictional next request.", abortSignal: new AbortController().signal });
    expect(next.failure).toBeUndefined(); expect(next.text).toBe("Fictional next answer."); expect(calls).toBe(1);
    expect((await f.store.load(bucket))[0]).toEqual(prior[0]);
  } finally { await harness.dispose?.(); await runtime.disposeAllSessions?.(); }
});

it.each(["execution", "turn-tip", "current-tip", "operation-tip", "operation-baseline", "prompt", "multiple-operations",
  "no-seal", "failed-seal", "interrupted-operation", "open-operation", "final-operation", "suspended", "foreign-binding", "admitted-input", "consumed-input", "operation-cause", "interruption-evidence"])(
  "does not recover a compaction seal mismatch with %s", async (difference) => {
    const f = await fixture(), turn = await f.begin(difference === "execution" ? "execution" : "compaction"); await turn.abort();
    const before = await readFile(f.fencePath);
    f.inspect.mockImplementation(async (request) => {
      const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
      const operation = { ...result.operations[0]!, cause: "manual", status: "failed" as const, baselineTipId: null, tipId: null };
      const bad = { ...result, baselineTipId: null, tipId: null as string | null, currentTipId: null as string | null, operations: [operation] };
      switch (difference) {
        case "turn-tip": return { ...bad, tipId: "fictional-other-tip" };
        case "current-tip": return { ...bad, currentTipId: "fictional-other-tip" };
        case "operation-tip": return { ...bad, operations: [{ ...operation, tipId: "fictional-other-tip" }] };
        case "operation-baseline": return { ...bad, operations: [{ ...operation, baselineTipId: "fictional-other-tip" }] };
        case "prompt": return { ...bad, operations: [{ ...operation, type: "prompt" }] };
        case "multiple-operations": return { ...bad, operations: [{ ...operation, operationId: "fictional-earlier", startSeq: 0, endSeq: 1 }, { ...operation, startSeq: 2, endSeq: 3 }] };
        case "no-seal": return { ...bad, seal: null };
        case "failed-seal": return { ...bad, seal: { ...result.seal!, outcome: "failed" } };
        case "interrupted-operation": return { ...bad, operations: [{ ...operation, status: "interrupted" }] };
        case "open-operation": return { ...bad, operations: [{ ...operation, status: null, endSeq: null }] };
        case "final-operation": return { ...bad, finalOperationId: "fictional-other-operation" };
        case "suspended": return { ...bad, operations: [{ ...operation, suspended: true }] };
        case "foreign-binding": return { ...bad, binding: { ...bad.binding, ownerKey: "fictional-other-owner" } };
        case "consumed-input": return { ...bad, consumedInputIds: ["fictional-extra-input"] };
        case "operation-cause": return { ...bad, operations: [{ ...operation, cause: "overflow" }] };
        case "interruption-evidence": return { ...bad, interruptionEvidence: [{ cause: "crashed", operationIds: [operation.operationId], calls: [], tipId: null, timestamp: 1 }] };
        case "admitted-input": return { ...bad, admittedInputs: [{ id: "fictional-extra-input", state: "queued", placement: "live", requestDigest: "a".repeat(64) }] };
        default: return bad;
      }
    });
    await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow();
    expect(await readFile(f.fencePath)).toEqual(before); expect(await f.store.load(bucket)).toEqual([]);
    expect(f.retire).not.toHaveBeenCalled();
  });

it.each([
  ["completed", false], ["failed", false], ["aborted", false],
  ["completed", true], ["failed", true], ["aborted", true],
] as const)("settles a prompt enclosing %s compaction with failed host disposition %s", async (childStatus, hostFailed) => {
  const f = await fixture(), prior = [{ role: "assistant" as const, content: "Fictional preserved history." }];
  await f.store.append(bucket, prior);
  const turn = await f.begin(), descriptor = turn.reconciliation!.descriptor;
  const initial = createPendingInitialInput({ id: descriptor.reconciliation!.initialInputId!, persistText: "Fictional request.", timestamp }, "Fictional request.");
  await turn.reconciliation!.admit(initial);
  if (hostFailed) await turn.reconciliation!.claim("failed", {
    outcome: "failed", text: "Fictional host publication failure.", timestamp, error: null, failureKind: "failed",
  });
  await turn.abort();
  const sessionsRoot = join(f.root, "native"), repo = new JsonlSessionRepo({ sessionsRoot });
  const raw = await repo.create({ id: descriptor.handleId });
  const model = { provider: "openai", id: "fictional-model", api: "openai-responses" };
  await raw.beginTurn(descriptor.turnId, { model }, "host", { ...descriptor, version: 1, model });
  await raw.openOperation("parent", { model });
  const nativeInput = { id: initial.id, complete: true, placement: "initial", requestDigest: initial.requestDigest };
  const messageId = await raw.appendMessage({ role: "user", content: "Fictional request." }, undefined, nativeInput);
  await raw.write("input_consumed", { inputId: initial.id, messageId }, { operationId: "parent" });
  for (const id of ["child-one", "child-two"]) {
    await raw.openOperation(id, { model }, "compaction", "threshold"); await raw.closeOperation(id, childStatus);
  }
  await raw.appendMessage({ role: "assistant", content: [{ type: "text", text: "Fictional completed answer." }], stopReason: "stop" });
  await raw.closeOperation("parent", "completed");
  await raw.endTurn(descriptor.turnId, "completed", {
    text: "Fictional completed answer.", error: null, failureKind: null, cancelled: false, stopReason: "stop",
  });
  await raw.close();
  const runtime = createMonoRuntime({ workspace: f.root });
  f.inspect.mockImplementation(async (request) => runtime.reconcileSessionTurn!({
    sessionsRoot, descriptor: request.descriptor, purpose: request.purpose,
    expectedInputs: request.expectedInputs, expectedModel: {
      provider: parseMonoRuntimeModelReference(request.modelKey).provider,
      id: parseMonoRuntimeModelReference(request.modelKey).model,
    },
  }));
  f.retire.mockClear();
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ status: "recovered", outcome: hostFailed ? "failed" : "completed" });
  const recovered = await f.store.load(bucket);
  expect(recovered[0]).toEqual(prior[0]); expect(recovered).toHaveLength(3);
  expect(recovered[2]!.content).toBe(hostFailed ? "Fictional host publication failure." : "Fictional completed answer.");
  expect(await readdir(join(f.root, ".pending-turns"))).toEqual([]);
  expect(await f.store.recoverProviderSessionTurn(bucket)).toEqual({ status: "clean" });
  expect(await f.store.load(bucket)).toEqual(recovered); expect(f.inspect).toHaveBeenCalledOnce();
  expect(f.retire).toHaveBeenCalledTimes(hostFailed ? 1 : 0);
  const faux = fauxProvider({ provider: "faux", models: [{ id: "next-turn" }], tokensPerSecond: 1000000 });
  const models = createModels(); models.setProvider(faux.provider);
  let calls = 0;
  faux.setResponses([() => { calls += 1; return fauxAssistantMessage([fauxText("Fictional next answer.")]); }]);
  const identityPath = join(f.root, "IDENTITY.md"); await writeFile(identityPath, "You are a fictional fixture.");
  const harness = createConversationHarness({ identityPath, cwd: f.root, historyStore: f.store,
    model: parseMonoRuntimeModelReference("faux:next-turn"), runtime, sessionsRoot,
    session: { mode: "continuous", idleTimeoutMs: 60_000 },
    runtimeOptions: { piResolvedModel: faux.getModel(), piResolvedModels: models, effort: "none", compaction: { enabled: false } } });
  try {
    expect(calls).toBe(0);
    const next = await harness.run({ conversationId: bucket, userMessage: "Fictional next request.", abortSignal: new AbortController().signal });
    expect(next.failure).toBeUndefined(); expect(next.text).toBe("Fictional next answer."); expect(calls).toBe(1);
  } finally { await harness.dispose?.(); await runtime.disposeAllSessions?.(); }
});

it.each(["nested", "sequential"])("selects the last closed prompt with %s operation order", async (order) => {
  const f = await fixture(), turn = await f.begin(); await turn.abort();
  f.inspect.mockImplementation(async (request) => {
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    const parent = { ...result.operations[0]!, startSeq: 1, endSeq: 8 };
    const child = { ...parent, operationId: "child", type: "compaction" as const, parentOperationId: parent.operationId, startSeq: 2, endSeq: 3, status: "failed" as const };
    const later = { ...parent, operationId: "later-prompt", startSeq: 9, endSeq: 10 };
    return { ...result, operations: order === "nested" ? [parent, child] : [parent, child, later],
      finalOperationId: order === "nested" ? parent.operationId : later.operationId };
  });
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ outcome: "completed" });
});

it.each(["wrong-final", "duplicate-end", "fractional-end", "missing-parent", "parent-ends-first", "overlapping-roots",
  "overlapping-children", "completed-compaction-final", "failed-prompt", "open-child"])(
  "rejects contradictory nested operation evidence: %s", async (difference) => {
    const f = await fixture(), turn = await f.begin(); await turn.abort();
    const before = await readFile(f.fencePath);
    f.inspect.mockImplementation(async (request) => {
      const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
      const parent = { ...result.operations[0]!, startSeq: 1, endSeq: 8 };
      const child = { ...parent, operationId: "child", type: "compaction" as const, parentOperationId: parent.operationId, startSeq: 2, endSeq: 3 };
      const nested = { ...result, operations: [parent, child] };
      switch (difference) {
        case "wrong-final": return { ...nested, finalOperationId: child.operationId };
        case "duplicate-end": return { ...nested, operations: [parent, { ...child, endSeq: 8 }] };
        case "fractional-end": return { ...nested, operations: [parent, { ...child, endSeq: 3.5 }] };
        case "missing-parent": return { ...nested, operations: [parent, { ...child, parentOperationId: "foreign" }] };
        case "parent-ends-first": return { ...nested, operations: [parent, { ...child, endSeq: 9 }] };
        case "overlapping-roots": return { ...nested, operations: [parent, { ...child, parentOperationId: null }] };
        case "overlapping-children": return { ...nested, operations: [parent, { ...child, endSeq: 6 }, { ...child, operationId: "sibling", startSeq: 4, endSeq: 5 }] };
        case "completed-compaction-final": return { ...nested, operations: [{ ...parent, type: "compaction" }] };
        case "failed-prompt": return { ...nested, operations: [{ ...parent, status: "failed" }, child] };
        case "open-child": return { ...nested, operations: [parent, { ...child, endSeq: null, status: null }] };
        default: throw new Error("fixture");
      }
    });
    await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow();
    expect(await readFile(f.fencePath)).toEqual(before); expect(await f.store.load(bucket)).toEqual([]);
    expect(f.retire).not.toHaveBeenCalled();
  });

it("recognizes the rename receipt after cleanup failure without a second native inspection or duplicate append", async () => {
  const f = await fixture(); const turn = await f.begin(); fault.unlinkFence = true;
  await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
  const before = await f.record(); expect(f.inspect).toHaveBeenCalledOnce();
  expect((await f.store.stats()).lastPostCommitMaintenanceError).toContain("injected canonical fence cleanup");
  await f.store.recoverProviderSessionTurn(bucket); expect(await f.record()).toEqual(before); expect(f.inspect).toHaveBeenCalledOnce();
  await expect(readFile(f.fencePath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("runs native inspection outside root transactions and preserves callback failures", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  f.inspect.mockImplementationOnce(async (request) => { await f.store.stats(); return evidence(request); });
  await f.store.recoverProviderSessionTurn(bucket); expect(f.inspect).toHaveBeenCalledOnce();
}, 5_000);

it("drains one inactive pending owner before capacity-dependent admission, without deleting unsettled evidence", async () => {
  const f = await fixture({ maxConversations: 1 }); const abandoned = await f.begin(); await abandoned.abort();
  const next = await f.store.beginProviderSessionTurn("fictional-other", "fictional-second-turn", { modelKey,
    reconciliation: { purpose: "execution", ownerKey: "fictional-other", initial: { persistText: "Fictional other input.", timestamp } } });
  expect(f.inspect).toHaveBeenCalledOnce(); expect((await f.record()).lastCommit.turnId).toBe("fictional-turn");
  await next.abort();
});

it("never waits for a sibling's logical owner while draining and leaves its payload charged", async () => {
  const f = await fixture();
  const sibling = await f.store.beginProviderSessionTurn(`${bucket}#2026-01-01`, "fictional-sibling-turn", { modelKey,
    reconciliation: { purpose: "execution", ownerKey: bucket, initial: { persistText: "Fictional sibling input.", timestamp } } });
  await sibling.abort();
  // The original physical bucket shares its logical claim with the rollover sibling.
  const active = await f.begin();
  expect(await f.store.drainPendingProviderSessionTurns()).toMatchObject({ settled: 0, busy: 1, unresolved: 0 });
  expect(f.inspect).not.toHaveBeenCalled(); await active.abort();
}, 5_000);

it.each(["native journal", "history owner"] as const)("bounded draining leaves busy %s ownership charged and supports explicit cursor continuation", async (resource) => {
  const f = await fixture(); const first = await f.begin(); await first.abort();
  const second = await f.store.beginProviderSessionTurn("fictional-second", "fictional-second-turn", { modelKey,
    reconciliation: { purpose: "execution", ownerKey: "fictional-second", initial: { persistText: "Fictional second input.", timestamp } } });
  await second.abort();
  f.inspect.mockRejectedValueOnce(resource === "history owner"
    ? new HistoryOwnerBusyError("Fictional history owner busy")
    : Object.assign(new Error("Fictional native owner busy"), { code: "ERR_HARNESS_WRITER_BUSY" }));
  const drained = await f.store.drainPendingProviderSessionTurns({ limit: 1 });
  expect(drained).toMatchObject({ settled: 0, busy: 1, remaining: true }); expect(drained.cursor).toBeDefined();
  expect(await f.store.drainPendingProviderSessionTurns({ limit: 1, cursor: drained.cursor! })).toMatchObject({ settled: 1, busy: 0, remaining: false });
  await expect(readFile(f.fencePath)).resolves.toBeTruthy();
  await expect(f.store.drainPendingProviderSessionTurns({ limit: 33 })).rejects.toThrow("bounded");
});

it("rejects a quota-exceeding live admission before pointer replacement without poisoning a later cancellation claim", async () => {
  const f = await fixture({ maxStagedBytes: 4_000 }); const turn = await f.begin(); const before = await readFile(f.fencePath);
  await expect(turn.reconciliation!.admit(createPendingLiveInput({ id: "fictional-overflow", persistText: "x".repeat(8_000), receivedAt: timestamp }, "x".repeat(8_000), "live"))).rejects.toThrow("staging");
  expect(await readFile(f.fencePath)).toEqual(before);
  await turn.reconciliation!.claim("cancelled", { outcome: "cancelled", text: "Fictional cancellation.", timestamp, error: null, failureKind: "cancelled" });
  await turn.abort(); expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ outcome: "cancelled" });
  expect((await f.record()).messages.at(-1).content).toBe("Fictional cancellation.");
});

it("rejects repeat admission of a committed turn id before dispatch even after all messages are evicted", async () => {
  const f = await fixture({ maxMessages: 0 }); const turn = await f.begin();
  await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
  const before = await f.record(); expect(before.messages).toEqual([]);
  await expect(f.begin()).rejects.toMatchObject({ code: "ERR_HISTORY_TURN_ALREADY_COMMITTED" });
  expect(await f.record()).toEqual(before); expect(f.inspect).toHaveBeenCalledOnce();
});

it.each(["usage_limit", "context_limit"])("adopts a closed %s seal as failed, not an earlier successful operation", async (failureKind) => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  f.inspect.mockImplementationOnce(async (request) => {
    const result = evidence(request, "failed"); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, seal: { version: 1, outcome: "failed", result: { ...result.seal!.result!, failureKind } } };
  });
  await f.store.recoverProviderSessionTurn(bucket); const record = await f.record();
  expect(record.lastCommit.outcome).toBe("failed"); expect(record.messages.at(-1).content).toContain(`Failure category: ${failureKind}`);
  expect(record.messages.at(-1).content).not.toContain("Fictional final reply."); expect(record.providerSession.revision).toBe(1);
});

it("preserves a pending turn and rejects native fsync/ENOSPC uncertainty without canonical publication", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort(); const before = await readFile(f.fencePath);
  f.inspect.mockRejectedValueOnce(Object.assign(new Error("Fictional native fsync ENOSPC"), { code: "ENOSPC" }));
  await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toMatchObject({ code: "ENOSPC" });
  expect(await readFile(f.fencePath)).toEqual(before); expect(await f.store.load(bucket)).toEqual([]); expect(f.retire).not.toHaveBeenCalled();
});

it("retention clears settled victim generations after native retirement and canonical directory durability", async () => {
  const f = await fixture({ maxConversations: 1 }); const old = await f.begin(), descriptor = old.reconciliation!.descriptor;
  await (await old.prepareCommit([], { providerSessionSynced: true })).commit();
  const next = await f.store.beginProviderSessionTurn("fictional-other", "fictional-other-turn", { modelKey,
    reconciliation: { purpose: "execution", ownerKey: "fictional-other", initial: { persistText: "Fictional other input.", timestamp } } });
  // Simulate a charged orphan left behind by an interrupted cleanup for the
  // already-settled victim. No native model/tool is used by this publication.
  const payloads = new PendingTurnPayloadStore(f.root, await lstat(f.root));
  await payloads.publish(createPendingTurnPayload({ purpose: "execution", ownerKey: bucket, historyBucket: bucket,
    turnId: descriptor.turnId, handleId: descriptor.handleId, modelKey, baseRevision: 0,
    fenceDigest: descriptor.reconciliation!.fenceDigest }, [createPendingInitialInput({ id: descriptor.reconciliation!.initialInputId!,
      persistText: "Fictional old input.", timestamp }, "Fictional old input.")], "admitted"),
    { assertOwned: async () => undefined, reserve: async () => undefined });
  await (await next.prepareCommit([], { providerSessionSynced: true })).commit();
  await expect(readFile(f.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(f.retire).toHaveBeenCalledWith(descriptor.handleId, modelKey); expect(await payloads.list()).toEqual([]);
});

it("never promotes a completed primary seal when detachment has no durable final host candidate", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.reconciliation!.claim("detached"); await turn.abort();
  await f.store.recoverProviderSessionTurn(bucket); const record = await f.record();
  expect(record.lastCommit.outcome).toBe("interrupted"); expect(record.providerSession.revision).toBe(0);
  expect(record.messages.at(-1).content).toContain("later attempt outcomes may be unknown");
  expect(record.messages.at(-1).content).not.toContain("Fictional final reply.");
});

it("rejects corrupt canonical authority before inspecting or repairing native evidence", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  await writeFile(f.path, '{"version":', { mode: 0o600 }); const before = await readFile(f.fencePath);
  await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow("not valid JSON");
  expect(f.inspect).not.toHaveBeenCalled(); expect(await readFile(f.fencePath)).toEqual(before);
});

it("revalidates canonical identity after storage-only inspection before candidate publication", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort(); const before = await readFile(f.fencePath);
  f.inspect.mockImplementationOnce(async (request) => {
    await writeFile(f.path, JSON.stringify({ version: 3, conversationId: bucket, messages: [],
      providerSession: { epoch: "f".repeat(64), revision: 0, modelKey } }), { mode: 0o600 });
    return evidence(request);
  });
  await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow("history changed during native inspection");
  expect(await readFile(f.fencePath)).toEqual(before); expect(f.retire).not.toHaveBeenCalled();
});

it("suspended native work stays interrupted even when the host had classified its terminal as failed", async () => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.claim("failed", { outcome: "failed", text: "Fictional host failure.", timestamp, error: null, failureKind: "failed" });
  await turn.abort(); f.inspect.mockImplementationOnce(async (request) => {
    const result = evidence(request, "interrupted"); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, operations: result.operations.map((operation) => ({ ...operation, suspended: true })) };
  });
  await f.store.recoverProviderSessionTurn(bucket); const record = await f.record();
  expect(record.lastCommit.outcome).toBe("interrupted"); expect(record.messages.at(-1).content).toContain("Suspended work was not resumed");
});

it("rejects late detachment acknowledgement after ownership release while late results remain no-ops", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  await expect(turn.reconciliation!.claim("detached")).rejects.toThrow("after history ownership release");
  await turn.reconciliation!.claim("completed", { outcome: "completed", text: "Fictional late reply.", timestamp, error: null, failureKind: null });
  await f.store.recoverProviderSessionTurn(bucket); expect((await f.record()).messages.at(-1).content).toBe("Fictional final reply.");
});

it.each(["execution", "compaction"] as const)("only manual %s may seal completed with no native operation", async (purpose) => {
  const f = await fixture(); const turn = await f.begin(purpose); await turn.abort();
  f.inspect.mockImplementationOnce(async (request) => {
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, operations: [], finalOperationId: null, inputs: [], consumedInputIds: [] };
  });
  if (purpose === "execution") {
    await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow("not sealed");
    expect(await f.store.load(bucket)).toEqual([]); expect(await readFile(f.fencePath)).toBeTruthy();
  } else {
    await expect(f.store.recoverProviderSessionTurn(bucket)).resolves.toMatchObject({ outcome: "completed" });
    expect((await f.record()).messages).toEqual([]); expect((await f.record()).providerSession.revision).toBe(1);
  }
});

it.each(["enriched", "silent"])("live completion persists the host %s candidate and capture timestamp", async (kind) => {
  const f = await fixture(); const turn = await f.begin();
  const capturedAt = "2026-01-01T00:01:00.000Z", text = kind === "silent" ? "[Host: silent completion]" : "Fictional enriched reply.";
  await turn.reconciliation!.claim("completed", { outcome: "completed", text: "Fictional native result.", timestamp,
    error: null, failureKind: null, ...(kind === "silent" ? { silent: "finish_silently" as const } : {}) });
  await (await turn.prepareCommit([{ role: "user", content: "Fictional redacted input.", timestamp: capturedAt, runId: "fictional-turn" },
    { role: "assistant", content: text, timestamp: capturedAt, runId: "fictional-turn" }], { providerSessionSynced: true })).commit();
  expect((await f.record()).messages).toEqual([{ role: "user", content: "Fictional redacted input.", timestamp: capturedAt, runId: "fictional-turn" },
    { role: "assistant", content: text, timestamp: capturedAt, runId: "fictional-turn" }]);
});

it("counts poisoned inactive owners as unresolved and continues draining later healthy owners", async () => {
  const f = await fixture(); const first = await f.begin(); await first.abort();
  const second = await f.store.beginProviderSessionTurn("fictional-later-owner", "fictional-later-turn", { modelKey,
    reconciliation: { purpose: "execution", ownerKey: "fictional-later-owner", initial: { persistText: "Fictional later input.", timestamp } } });
  await second.abort(); f.inspect.mockRejectedValueOnce(new Error("Fictional poisoned native journal"));
  expect(await f.store.drainPendingProviderSessionTurns()).toMatchObject({ settled: 1, unresolved: 1, busy: 0 });
  expect(f.inspect).toHaveBeenCalledTimes(2); expect(await readFile(f.fencePath)).toBeTruthy();
});

it("keeps the host failure category when native evidence is positively absent", async () => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.claim("failed", { outcome: "failed", text: "Fictional authentication failure.", timestamp,
    error: null, failureKind: "auth_required" }); await turn.abort(); f.inspect.mockResolvedValueOnce({ status: "absent" });
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ outcome: "failed" });
  const record = await f.record(); expect(record.lastCommit.outcome).toBe("failed");
  expect(record.messages.at(-1).content).toBe("Fictional authentication failure."); expect(record.providerSession.revision).toBe(0);
});

it("host failure over native completion goes cold and retires outside the global root transaction", async () => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.claim("failed", { outcome: "failed", text: "Fictional host failure.", timestamp, error: null, failureKind: "failed" });
  f.retire.mockImplementationOnce(async () => { await f.store.stats(); });
  await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
  expect((await f.record()).providerSession.revision).toBe(0); expect(f.retire).toHaveBeenCalledOnce();
}, 5_000);

it("draining rejects root identity replacement rather than counting it as a per-owner failure", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  const displaced = `${f.root}-displaced`; dirs.push(displaced);
  f.inspect.mockImplementationOnce(async () => {
    await rename(f.root, displaced); await mkdir(f.root, { mode: 0o700 }); throw new Error("Fictional native failure after replacement");
  });
  await expect(f.store.drainPendingProviderSessionTurns()).rejects.toThrow("changed while it was in use");
  expect(await readdir(f.root)).toEqual([]);
});

it("receipt cleanup retires cold native evidence outside the global root transaction", async () => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.claim("failed", { outcome: "failed", text: "Fictional host failure.", timestamp, error: null, failureKind: "failed" });
  f.retire.mockRejectedValueOnce(new Error("Fictional retirement storage fault"));
  await (await turn.prepareCommit([], { providerSessionSynced: true })).commit(); const committed = await f.record();
  f.retire.mockImplementationOnce(async () => { await f.store.stats(); });
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ outcome: "failed" });
  expect(await f.record()).toEqual(committed); expect(f.inspect).toHaveBeenCalledOnce(); expect(f.retire).toHaveBeenCalledTimes(2);
}, 5_000);

it.each(["interrupted", "failed", "cancelled", "absent", "detached"] as const)("Unconsumed host admission is reported once (%s)", async (state) => {
  const f = await fixture(); const turn = await f.begin();
  for (const id of ["fictional-unconsumed", "fictional-second"]) {
    await turn.reconciliation!.admit(createPendingLiveInput({ id, persistText: "Fictional unconsumed offer.", receivedAt: timestamp }, "Fictional unconsumed offer.", "live"));
  }
  await turn.reconciliation!.admit(createPendingLiveInput({ id: "fictional-wake", persistText: "", receivedAt: timestamp }, "Fictional private wake body.", "wake"));
  if (state === "detached") await turn.reconciliation!.claim("detached", { outcome: "interrupted", text: null, timestamp, error: null, failureKind: "interrupted", consumedInputIds: [] });
  f.inspect.mockImplementation(async (request) => state === "absent" ? { status: "absent" } : evidence(request, state === "detached" ? "completed" : state));
  await turn.abort(); await f.store.recoverProviderSessionTurn(bucket);
  const record = await f.record();
  expect(record.messages.filter((message: { role: string }) => message.role === "user")).toHaveLength(1);
  expect(JSON.stringify(record.messages)).not.toContain("Fictional unconsumed offer.");
  expect(JSON.stringify(record.messages)).not.toContain("private wake body");
  expect(record.messages.filter((message: { content: string }) => message.content.includes("not confirmed as applied"))).toEqual([
    expect.objectContaining({ role: "assistant", content: "Some messages sent during the previous turn (2 total) were not confirmed as applied and were not replayed. Resend them if still needed." }),
  ]);
  expect(await f.store.recoverProviderSessionTurn(bucket)).toEqual({ status: "clean" });
  expect(await f.record()).toEqual(record); expect(f.inspect).toHaveBeenCalledOnce();
});

it.each(["live", "recovered", "detached"] as const)("Completed turn with an unconsumed admitted input gets no recovery notice (%s)", async (state) => {
  const f = await fixture(); const turn = await f.begin();
  const admittedAt = "2000-01-01T00:00:00.000Z";
  await turn.reconciliation!.admit(createPendingLiveInput({ id: "fictional-unconsumed", persistText: "Fictional unconsumed offer.", receivedAt: admittedAt }, "Fictional unconsumed offer.", "live"));
  if (state === "live") {
    // Exercise both projections in normal settlement, including the liveMessages
    // host-candidate replacement. The caller still owns requeue/discard policy.
    await (await turn.prepareCommit([
      { role: "user", content: "Fictional redacted input.", timestamp: admittedAt, runId: "fictional-turn" },
      { role: "assistant", content: "Fictional live final reply.", timestamp: admittedAt, runId: "fictional-turn" },
    ], { providerSessionSynced: true })).commit();
  } else {
    if (state === "detached") await turn.reconciliation!.claim("detached", { outcome: "completed", text: null, timestamp: admittedAt, error: null, failureKind: null, consumedInputIds: [] });
    await turn.abort(); await f.store.recoverProviderSessionTurn(bucket);
  }
  const record = await f.record();
  expect(record.lastCommit.outcome).toBe("completed");
  expect(record.messages.map((message: { content: string }) => message.content)).toEqual([
    "Fictional redacted input.", ...(state === "detached" ? [] : [state === "live" ? "Fictional live final reply." : "Fictional final reply."]),
  ]);
  expect(await f.store.recoverProviderSessionTurn(bucket)).toEqual({ status: "clean" });
  expect(await f.record()).toEqual(record); expect(f.inspect).toHaveBeenCalledOnce();
});

it.each([
  ["interrupted", "AskUser"], ["failed", "mcp__host__ask_user"], ["cancelled", "namespace:AskUser"],
] as const)("Pending AskUser becomes a durable interruption note (%s, %s)", async (outcome, name) => {
  const f = await fixture(); const turn = await f.begin();
  await turn.reconciliation!.admit(createPendingLiveInput({ id: "fictional-unconsumed", persistText: "Fictional follow-up.", receivedAt: "2000-01-01T00:00:00.000Z" }, "Fictional follow-up.", "live"));
  f.inspect.mockImplementation(async (request) => {
    const result = evidence(request, outcome); if (result.status !== "matched") throw new Error("fixture");
    const call = { callId: "fictional-ask", name, operationId: "fictional-operation", messageId: "fictional-assistant", admission: "started", cause: "crashed" };
    return { ...result, interruptionEvidence: [{ cause: "crashed", operationIds: ["fictional-operation"], tipId: "fictional-tip", timestamp: Date.parse("2000-01-01T00:00:00.000Z"), calls: [call, { ...call, callId: "fictional-second-ask" }] }] };
  });
  await turn.abort(); fault.unlinkFence = true;
  await expect(f.store.recoverProviderSessionTurn(bucket)).rejects.toThrow("durability settlement is pending");
  const record = await f.record();
  expect(record.messages.filter((message: { content: string }) => message.content === "The question was interrupted. Answer in a new message; no tool was replayed.")).toEqual([
    expect.objectContaining({ role: "assistant" }),
  ]);
  expect(record.messages.filter((message: { content: string }) => message.content.includes("not confirmed as applied"))).toHaveLength(1);
  await f.store.recoverProviderSessionTurn(bucket); await f.store.recoverProviderSessionTurn(bucket);
  expect(await f.record()).toEqual(record); expect(f.inspect).toHaveBeenCalledOnce();
});

it.each(["completed", "observed_outcome", "skipped", "not-started", "other-tool"])("does not invent an interrupted question for %s evidence", async (kind) => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  f.inspect.mockImplementation(async (request) => {
    const result = evidence(request, kind === "completed" ? "completed" : "interrupted"); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, interruptionEvidence: [{ cause: "crashed", operationIds: ["fictional-operation"], tipId: "fictional-tip", timestamp: Date.parse("2000-01-01T00:00:00.000Z"), calls: [{ callId: "fictional-call", operationId: "fictional-operation", messageId: "fictional-assistant",
      name: kind === "other-tool" ? "Read" : "AskUser", admission: kind === "not-started" ? "admitted" : "started",
      cause: ["observed_outcome", "skipped"].includes(kind) ? kind : "crashed" }] }] };
  });
  await f.store.recoverProviderSessionTurn(bucket);
  expect(JSON.stringify((await f.record()).messages)).not.toContain("The question was interrupted.");
});

it("Duplicate consumption/receipt settles once", async () => {
  const f = await fixture(); const turn = await f.begin();
  const human = createPendingLiveInput({ id: "fictional-consumed", persistText: "Fictional applied offer.", receivedAt: timestamp }, "Fictional applied offer.", "live");
  await turn.reconciliation!.admit(human); await turn.reconciliation!.admit(human);
  f.inspect.mockImplementation(async (request) => {
    expect(request.expectedInputs).toHaveLength(2);
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, consumedInputIds: request.expectedInputs.map((input) => input.id),
      inputs: request.expectedInputs.map((input) => ({ ...input, messageId: `envelope:${input.id}`, complete: true })) };
  });
  fault.unlinkFence = true;
  await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
  const record = await f.record();
  expect(record.messages.map((message: { content: string }) => message.content)).toEqual(["Fictional redacted input.", "Fictional applied offer.", "Fictional final reply."]);
  await f.store.recoverProviderSessionTurn(bucket); await f.store.recoverProviderSessionTurn(bucket);
  expect(await f.record()).toEqual(record); expect(f.inspect).toHaveBeenCalledOnce();
});


it("drains a valid orphan in the same pass when an older torn temp shadows its owner", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  const payloads = new PendingTurnPayloadStore(f.root, await lstat(f.root));
  const [first] = await payloads.list(), { payload } = await payloads.inspect(first!);
  await rm(f.fencePath); // Initial publication crash: owner payloads, no native fence/dispatch.
  const pointer = await payloads.publish(payload, { assertOwned: async () => {}, reserve: async () => {} });
  const next = (await payloads.list()).find((entry) => entry.generation === pointer.generation)!;
  const tornPath = join(f.root, ".pending-turns", `${first!.name}.tmp`);
  await rename(join(f.root, ".pending-turns", first!.name), tornPath);
  await writeFile(tornPath, '{"version":', { mode: 0o600 });
  await utimes(tornPath, 1, 1); await utimes(join(f.root, ".pending-turns", next.name), 2, 2);
  expect(await f.store.drainPendingProviderSessionTurns({ limit: 1 })).toMatchObject({ settled: 1, unresolved: 0, busy: 0, remaining: false });
  expect(await payloads.list()).toEqual([]); expect(f.inspect).not.toHaveBeenCalled(); expect(await f.store.load(bucket)).toEqual([]);
});


it("keeps native accepted acknowledgement behind durable live payload and fence publication", async () => {
  const f = await fixture(), workspace = await mkdtemp(join(tmpdir(), "turn-ack-order-test-")); dirs.push(workspace);
  const identityPath = join(workspace, "IDENTITY.md"); await writeFile(identityPath, "You are Mono.");
  let entered!: () => void, release!: () => void, paused = false;
  const waiting = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fault.beforePendingSync = async (path) => {
    const payload = JSON.parse(await readFile(path, "utf8"));
    if (!paused && payload.inputs.some((input: { id: string }) => input.id === "fictional-ordered-live")) {
      paused = true; entered(); await gate;
    }
  };
  const accepted = vi.fn(), controller = new AbortController();
  f.inspect.mockImplementation(async (request) => {
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, consumedInputIds: request.expectedInputs.map((input) => input.id),
      inputs: request.expectedInputs.map((input) => ({ ...input, messageId: `fictional-envelope:${input.id}`, complete: true })) };
  });
  const harness = createConversationHarness({ identityPath, cwd: workspace, model: parseMonoRuntimeModelReference(modelKey),
    historyStore: f.store, createRunId: () => "fictional-turn", sessionsRoot: join(workspace, "pi"),
    session: { mode: "continuous", idleTimeoutMs: 60_000 }, runtime: {
      sessionTurnReconciliation: "v1", async reconcileSessionTurn() { return { status: "absent" }; },
      async refreshSession() {}, async syncSession() { return true; },
      async run(_prompt, options) {
        const next = await options.liveInput![Symbol.asyncIterator]().next(); if (next.done) throw new Error("Live input unavailable");
        accepted(); next.value.accepted?.(); next.value.acknowledge?.();
        return { text: "Fictional final reply.", providerSessionId: options.sessionTurn!.handleId };
      },
    } });
  const response = harness.run({ conversationId: bucket, userMessage: "Fictional redacted input.", abortSignal: controller.signal,
    onLiveInputOwnership: (event) => {
      if (event.status === "ready") expect(harness.offerLiveInput!({ conversationId: bucket, id: "fictional-ordered-live",
        text: "Fictional ordered follow-up.", receivedAt: timestamp }).status).toBe("accepted");
    } });
  try {
    await waiting; expect(accepted).not.toHaveBeenCalled();
    const fence = JSON.parse(await readFile(f.fencePath, "utf8")), payloads = new PendingTurnPayloadStore(f.root, await lstat(f.root));
    const referenced = (await payloads.inspect({ name: `${fence.conversationKey}.${fence.runIdDigest}.${fence.payload.generation}.json` })).payload;
    expect(referenced.inputs.some((input) => input.id === "fictional-ordered-live")).toBe(false);
    release(); expect(await response).toMatchObject({ text: "Fictional final reply." });
    expect(accepted).toHaveBeenCalledOnce();
    expect((await f.record()).messages[1].content).toBe("Fictional ordered follow-up.");
  } finally {
    release(); fault.beforePendingSync = undefined; controller.abort(); await response.catch(() => {}); await harness.dispose?.();
  }
}, 10_000);

it.each([false, true])("observes cancelled native settlement timeout while the provider is pending (recorder rejects=%s)", async (recorderRejects) => {
  const f = await fixture();
  const identityPath = join(f.root, "IDENTITY.md");
  await writeFile(identityPath, "You are a fictional fixture.");
  const controller = new AbortController();
  let started!: () => void, release!: () => void;
  const providerStarted = new Promise<void>((resolve) => { started = resolve; });
  const providerGate = new Promise<void>((resolve) => { release = resolve; });
  let providerPending = true, runtimeCalls = 0, runIds = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const summary = (runId: string, status: RunSummary["status"]): RunSummary => {
    if (recorderRejects) throw new Error("Fictional recorder export failure");
    return { runId, conversationId: bucket, status, durationMs: 0, eventCount: 0, artifactPaths: [] };
  };
  const finish = vi.fn(async (runId: string, result: RuntimeResultLike) => summary(runId,
    result.cancelled === true ? "cancelled" : result.failureKind || result.error ? "failed" : "succeeded"));
  f.inspect.mockImplementation(async (request) => {
    if (providerPending) throw new Error("Fictional native settlement is still pending");
    return evidence(request);
  });
  const recover = vi.spyOn(f.store, "recoverProviderSessionTurn");
  const harness = createConversationHarness({ identityPath, cwd: f.root, model: parseMonoRuntimeModelReference(modelKey),
    historyStore: f.store, createRunId: () => `fictional-turn-${++runIds}`, sessionsRoot: join(f.root, "native"),
    session: { mode: "continuous", idleTimeoutMs: 60_000, terminalRecoverySettlementMs: 1 },
    recorderFactory: ({ runId }) => ({
      onEvent() {},
      async finish(result) { return await finish(runId, result); },
      async fail() { return summary(runId, "failed"); },
    }),
    runtime: {
      sessionTurnReconciliation: "v1", async reconcileSessionTurn() { return { status: "absent" }; },
      async refreshSession() {}, async syncSession() { return true; },
      async run(_prompt, options) {
        runtimeCalls += 1;
        expect(options.sessionTurn).toBeDefined();
        if (runtimeCalls === 1) { started(); await providerGate; providerPending = false; }
        return { text: "Fictional final reply.", providerSessionId: options.sessionTurn!.handleId };
      },
    } });
  const request = (userMessage: string) => ({ conversationId: bucket, userMessage, abortSignal: new AbortController().signal });
  const first = harness.run({ ...request("Fictional cancelled input."), abortSignal: controller.signal });
  try {
    await providerStarted;
    controller.abort();
    // Finalization starts only after the native publication times out, while
    // the owning run is still awaiting its uncooperative provider.
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(providerPending).toBe(true);
    expect(unhandled).toEqual([]);
    expect(await f.store.load(bucket)).toEqual([]);
    const blocked = await harness.run(request("Fictional blocked input."));
    expect(blocked.failure?.kind).toBe("cancellation_continuity_unavailable");
    expect(recover).toHaveBeenCalled();
    expect(runtimeCalls).toBe(1);
    expect(await f.store.load(bucket)).toEqual([]);
    release();
    const cancelled = await first;
    expect(cancelled.failure?.kind).toBe("cancelled");
    if (recorderRejects) expect(cancelled.metadata.summary).toBeUndefined();
    else expect(cancelled.metadata.summary).toMatchObject({ runId: cancelled.metadata.runId, status: "cancelled" });
    const retry = await harness.run(request("Fictional retry input."));
    expect(retry.failure).toBeUndefined();
    if (recorderRejects) expect(retry.metadata.summary).toBeUndefined();
    else expect(retry.metadata.summary).toMatchObject({ runId: retry.metadata.runId, status: "succeeded" });
    expect(runtimeCalls).toBe(2);
    const history = await f.store.load(bucket);
    expect(history.filter((message) => message.content === "Fictional cancelled input.")).toHaveLength(1);
    expect(history.some((message) => message.content === "Fictional blocked input.")).toBe(false);
    expect(history.some((message) => message.content === "Fictional retry input.")).toBe(true);
    expect(unhandled).toEqual([]);
  } finally {
    release();
    await first.catch(() => undefined);
    await harness.dispose?.();
    process.off("unhandledRejection", onUnhandled);
  }
});

it("admits a reconciled turn and its live inputs without whole-root accounting; retention is enforced at commit", async () => {
  const f = await fixture();
  for (const id of ["fictional-other-a", "fictional-other-b", "fictional-other-c"]) await f.store.append(id, [{ role: "assistant", content: `Fictional ${id} reply.` }]);
  const internals = f.store as unknown as Record<"retentionPlan" | "scanStagedBytes", (...args: unknown[]) => Promise<unknown>>;
  const retention = vi.spyOn(internals, "retentionPlan"), staged = vi.spyOn(internals, "scanStagedBytes");
  const turn = await f.begin();
  await turn.reconciliation!.admit(createPendingLiveInput({ id: "fictional-live", persistText: "Fictional follow-up.", receivedAt: timestamp }, "Fictional follow-up.", "live"));
  expect(retention).not.toHaveBeenCalled(); expect(staged).not.toHaveBeenCalled();
  f.inspect.mockImplementation(async (request) => ({ ...evidence(request), consumedInputIds: request.expectedInputs.map((input) => input.id),
    inputs: request.expectedInputs.map((input) => ({ ...input, messageId: `envelope:${input.id}`, complete: true })) }));
  await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
  // Settlement releases its own payload: retention applies, the staging quota never blocks it.
  expect(retention).toHaveBeenCalled(); expect(staged).not.toHaveBeenCalled();
});

it("settles concurrent admissions whose pending payloads together exceed the staging quota: commit and recovery are never wedged", async () => {
  const f = await fixture({ maxStagedBytes: 6_000 });
  const ids = ["fictional-over-a", "fictional-over-b", "fictional-over-c"];
  const turns = await Promise.all(ids.map(async (id) => await f.store.beginProviderSessionTurn(id, `${id}-turn`, { modelKey,
    reconciliation: { purpose: "execution", ownerKey: id, initial: { persistText: `Fictional ${id} input `.repeat(80), timestamp } } })));
  // Each payload passed its O(1) admission; together they exceed the quota.
  const pending = await readdir(join(f.root, ".pending-turns"));
  const staged = (await Promise.all(pending.map(async (name) => (await lstat(join(f.root, ".pending-turns", name))).size))).reduce((a, b) => a + b, 0);
  expect(pending).toHaveLength(3); expect(staged).toBeGreaterThan(6_000);
  // Two commit through prepareCommit; the third is left for recovery.
  for (const turn of turns.slice(0, 2)) await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
  await turns[2]!.abort();
  expect(await f.store.recoverProviderSessionTurn(ids[2]!)).toMatchObject({ status: "recovered", outcome: "completed" });
  expect(await readdir(join(f.root, ".pending-turns"))).toEqual([]);
  for (const id of ids) expect((await f.store.load(id)).at(-1)).toMatchObject({ role: "assistant", content: "Fictional final reply." });
  // An ordinary append that would grow staging is still quota-checked.
  await expect(createDurableHistoryStore({ root: f.root, maxStagedBytes: 1 }).append("fictional-other", [{ role: "assistant", content: "Fictional" }])).rejects.toThrow("staging quota");
});


it("settles a large sealed answer under a small staging quota without redispatch", async () => {
  const f = await fixture({ maxStagedBytes: 4000 }); const turn = await f.begin();
  await turn.reconciliation!.admit(createPendingInitialInput({ id: turn.reconciliation!.descriptor.reconciliation!.initialInputId!, persistText: "Fictional redacted input.", timestamp }, "Fictional redacted input."));
  await turn.abort();
  f.inspect.mockImplementation(async (request) => {
    const result = evidence(request); if (result.status !== "matched") throw new Error("fixture");
    return { ...result, seal: { version: 1, outcome: "completed", result: { text: "x".repeat(8000), error: null, failureKind: null, cancelled: false, stopReason: "stop" } } };
  });
  expect(await f.store.recoverProviderSessionTurn(bucket)).toMatchObject({ status: "recovered", outcome: "completed" });
  expect((await f.store.load(bucket)).at(-1)?.content).toHaveLength(8000);
  expect(await f.store.recoverProviderSessionTurn(bucket)).toEqual({ status: "clean" }); expect(f.inspect).toHaveBeenCalledOnce();
});

it("drain collects a dead owner's lone torn temp before root authority bootstrap", async () => {
  const f = await fixture(); const turn = await f.begin(); await turn.abort();
  const payloads = new PendingTurnPayloadStore(f.root, await lstat(f.root)); const [entry] = await payloads.list();
  await rm(f.fencePath);
  const path = join(f.root, ".pending-turns", entry!.name); await rename(path, `${path}.tmp`);
  await writeFile(`${path}.tmp`, '{"version":', { mode: 0o600 });
  await f.store.drainPendingProviderSessionTurns(); expect(await payloads.list()).toEqual([]);
  const clean = await f.store.beginProviderSessionTurn(bucket, "fictional-clean", { modelKey });
  await (await clean.prepareCommit([], { providerSessionSynced: true })).commit();
  const lease = await f.store.acquireNativeHistoryAuthority(bucket); expect(lease.status).toBe("owned");
  if (lease.status === "owned") await lease.release(); expect(f.inspect).not.toHaveBeenCalled();
});

it.each([false, true])("cancels pre-publication admission draining (prepared=%s)", async (prepared) => {
  const f = await fixture({ maxConversations: 1 });
  const binding = (id = bucket) => ({ modelKey, reconciliation: { purpose: "execution" as const, ownerKey: id, initial: { persistText: "Fictional input", timestamp } } });
  const prior = await f.store.beginProviderSessionTurn("fictional-prior-owner", "fictional-prior-turn", binding("fictional-prior-owner"));
  await prior.abort();
  const controller = new AbortController(), reason = new Error("Fictional admission cancelled");
  const preparation = prepared ? await f.store.beginProviderSessionPreparation(bucket, "fictional-new-turn", controller.signal) : undefined;
  const target = f.store as unknown as { acquireRootTransaction(identity: import("node:fs").Stats, signal?: AbortSignal): Promise<() => Promise<void>> };
  const original = target.acquireRootTransaction.bind(target);
  let acquisitions = 0, draining = false;
  const drainTarget = f.store as unknown as { drainBeforeAdmission(...args: unknown[]): Promise<void> };
  const drainOriginal = drainTarget.drainBeforeAdmission.bind(drainTarget);
  const drainSpy = vi.spyOn(drainTarget, "drainBeforeAdmission").mockImplementation(async (...args) => { draining = true; return drainOriginal(...args); });
  const spy = vi.spyOn(target, "acquireRootTransaction").mockImplementation(async (identity, signal) => {
    // The first acquisition checks capacity; the second snapshots the drain.
    if (draining && ++acquisitions === 2) {
      expect(signal).toBe(controller.signal); controller.abort(reason);
    }
    return original(identity, signal);
  });
  try {
    const admission = preparation ? preparation.admit(binding()) : f.store.beginProviderSessionTurn(bucket, "fictional-new-turn", binding(), controller.signal);
    await expect(admission).rejects.toBe(reason);
    expect(acquisitions).toBeGreaterThanOrEqual(2);
    expect(f.inspect).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); drainSpy.mockRestore(); await preparation?.abort(); }
});

it.each([["removePendingConversation", undefined], ["settleHeldTurn", undefined], ["removePendingConversation", "ENOENT"], ["settleHeldTurn", "ENOENT"]] as const)("cancelled draining preserves a real %s error (code=%s) rather than replacing it with abort", async (method, code) => {
  const f = await fixture({ maxConversations: 1 }), prior = await f.begin(); await prior.abort();
  if (method === "removePendingConversation") await rm(f.fencePath);
  const controller = new AbortController(), abort = new Error("Fictional cancelled admission"), failure = Object.assign(new Error("Fictional settlement failure"), { code });
  const target = f.store as unknown as Record<typeof method, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method].bind(target);
  const spy = vi.spyOn(target, method).mockImplementation(async (...args) => {
    if (method === "removePendingConversation" || args[0] === bucket) { controller.abort(abort); throw failure; }
    return original(...args);
  });
  try {
    await expect(f.store.beginProviderSessionTurn("fictional-new-owner", "fictional-new-turn", { modelKey,
      reconciliation: { purpose: "execution", ownerKey: "fictional-new-owner", initial: { persistText: "Fictional input", timestamp } } }, controller.signal)).rejects.toBe(failure);
  } finally { spy.mockRestore(); }
});


it.each(["ERR_HARNESS_WRITER_BUSY", "ENOENT"])("cancelled drain reports the abort reason for pre-acquisition %s contention", async (code) => {
  const f = await fixture({ maxConversations: 1 }), prior = await f.begin(); await prior.abort();
  const controller = new AbortController(), reason = new Error("Fictional cancelled admission");
  const target = f.store as unknown as { acquireConversation: (...args: unknown[]) => Promise<unknown> };
  const original = target.acquireConversation.bind(target);
  const spy = vi.spyOn(target, "acquireConversation").mockImplementation(async (...args) => {
    if (args[0] === bucket) {
      expect(args.at(-1)).toBe(controller.signal); controller.abort(reason);
      throw Object.assign(new Error("Fictional owner contention"), { code });
    }
    return original(...args);
  });
  try {
    await expect(f.store.beginProviderSessionTurn("fictional-new-owner", "fictional-new-turn", { modelKey,
      reconciliation: { purpose: "execution", ownerKey: "fictional-new-owner", initial: { persistText: "Fictional input", timestamp } } }, controller.signal)).rejects.toBe(reason);
    expect(controller.signal.aborted).toBe(true);
  } finally { spy.mockRestore(); }
});

it("cancelled busy draining still rejects a replaced root namespace", async () => {
  const f = await fixture({ maxConversations: 1 }), prior = await f.begin(); await prior.abort();
  const controller = new AbortController(), reason = new Error("Fictional cancelled admission");
  const displaced = `${f.root}-displaced`; dirs.push(displaced);
  const target = f.store as unknown as { acquireConversation: (...args: unknown[]) => Promise<unknown> };
  const original = target.acquireConversation.bind(target);
  const spy = vi.spyOn(target, "acquireConversation").mockImplementation(async (...args) => {
    if (args[0] === bucket) {
      await rename(f.root, displaced); await mkdir(f.root, { mode: 0o700 }); controller.abort(reason);
      throw Object.assign(new Error("Fictional owner contention"), { code: "ERR_HARNESS_WRITER_BUSY" });
    }
    return original(...args);
  });
  try {
    await expect(f.store.beginProviderSessionTurn("fictional-new-owner", "fictional-new-turn", { modelKey,
      reconciliation: { purpose: "execution", ownerKey: "fictional-new-owner", initial: { persistText: "Fictional input", timestamp } } }, controller.signal)).rejects.toThrow("changed while it was in use");
    expect(controller.signal.aborted).toBe(true);
    expect(await readdir(f.root)).toEqual([]);
  } finally { spy.mockRestore(); }
});
