import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeJsonAtomic } from "../durable-state/private-files.js";
import { SUBAGENT_REGISTRY_MAX_BYTES, SUBAGENT_TERMINAL_MAX_COUNT, createSubagentInstanceRegistry, subagentConversationRoot, subagentInstanceSessionId } from "../subagents/subagent-instances.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const spec = { name: "critic", systemPrompt: "Review", definition: { name: "critic", description: "Reviews", systemPrompt: "Review" } };
async function setup(options = {}) {
  const root = await mkdtemp(resolve(process.cwd(), ".subagent-test-"));
  roots.push(root);
  const retireSession = vi.fn(async () => undefined);
  const registry = createSubagentInstanceRegistry({ root, retireSession, ...options });
  return { root, retireSession, registry, handle: await registry.open("conversation") };
}
describe("persistent subagent registry", () => {
  it("persists records, accumulates turns and usage, and retires closed sessions", async () => {
    const { handle, root, retireSession } = await setup();
    const created = await handle.create(spec);
    expect(created.id).toBe("critic-1");
    expect(created.sessionId).toBe(subagentInstanceSessionId("conversation", created.id));
    await handle.begin(created.id);
    const finished = await handle.finish(created.id, { status: "ok", usage: { input: 4, costUsd: .1 }, answerHead: "x".repeat(400) });
    expect(finished).toMatchObject({ status: "idle", turns: 1, usage: { input: 4, costUsd: .1 } });
    expect(finished.lastAnswerHead).toHaveLength(300);
    const restarted = await createSubagentInstanceRegistry({ root, retireSession }).open("conversation");
    expect(await restarted.get(created.id)).toEqual(finished);
    await restarted.close(created.id);
    expect(retireSession).toHaveBeenCalledWith(created.sessionId, created.sessionsRoot);
    expect((await handle.get(created.id))?.status).toBe("closed");
  });
  it.each(["retained", "unknown", "lost", "wrong-token", "cancelled"])("foreground failure retains only same-turn certified continuity: %s", async (mode) => {
    const { handle, root, retireSession } = await setup();
    const created = await handle.create(spec);
    const begun = await handle.begin(created.id); const token = begun.activeTurn!.token;
    const finished = await handle.finish(created.id, { status: mode === "cancelled" ? "cancelled" : "failed",
      ...(mode === "lost" ? { failureKind: "session_continuity_lost" as const } : {}),
      continuity: { turnToken: mode === "wrong-token" ? randomUUID() : token, state: mode === "unknown" ? "unknown" : "retained" } });
    expect(finished.recovery).toMatchObject({ reason: mode === "lost" ? "session_continuity_lost" : mode === "cancelled" ? "cancelled" : "failed",
      continuity: mode === "retained" ? "retained" : mode === "lost" ? "lost" : "unknown" });
    const reloaded = await createSubagentInstanceRegistry({ root, retireSession }).open("conversation");
    expect((await reloaded.get(created.id))?.recovery).toEqual(finished.recovery);
  });
  it("enforces capacity, duplicate ids, maxTurns, and concurrent turn exclusion across handles", async () => {
    const { registry, handle } = await setup({ maxPerConversation: 1, maxTurns: 1 });
    await expect(handle.create({ ...spec, id: "../bad" })).rejects.toThrow(/id must/u);
    const record = await handle.create({ ...spec, id: "one" });
    await expect(handle.create(spec)).rejects.toMatchObject({ code: "subagent_instance_capacity", occupancy: 1, limit: 1 });
    await handle.begin(record.id);
    const other = await registry.open("conversation");
    expect((await other.get(record.id))?.status).toBe("running");
    await expect(other.begin(record.id)).rejects.toThrow(/busy/u);
    await expect(other.close(record.id)).rejects.toThrow(/busy/u);
    await handle.finish(record.id, { status: "ok" });
    await expect(handle.begin(record.id)).rejects.toThrow(/maxTurns/u);
    await handle.close(record.id);
    expect((await handle.create({ ...spec, id: record.id })).turns).toBe(0);
  });
  it("persists a retarget on the stored definition and keeps it after a failed turn", async () => {
    const { handle, root, retireSession } = await setup();
    const created = await handle.create(spec);
    expect(created.definition.model).toBeUndefined();
    const model = { provider: "openai-codex", model: "gpt-5.6-sol", reference: "openai-codex:gpt-5.6-sol" };
    const begun = await handle.begin(created.id, undefined, undefined, undefined, { model, effort: "high" });
    expect(begun.definition).toMatchObject({ model, effort: "high" });
    // A failed turn keeps the new route: the next continuation inherits what was
    // asked for rather than silently reverting to the old one.
    await handle.finish(created.id, { status: "failed" });
    const reopened = await createSubagentInstanceRegistry({ root, retireSession }).open("conversation");
    expect((await reopened.get(created.id))?.definition).toMatchObject({ model, effort: "high" });
  });
  it("preserves the previous route when a detached start fails before begin", async () => {
    const { handle } = await setup();
    const created = await handle.create(spec);
    const token = randomUUID();
    await handle.reserve(created.id, token, undefined, undefined, { effort: "low" });
    await handle.releaseReservation(created.id, token);
    expect(await handle.get(created.id)).toMatchObject({ status: "idle", definition: spec.definition });
  });
  it("refuses an invalid route and admits no turn", async () => {
    const { handle } = await setup();
    const created = await handle.create(spec);
    await expect(handle.begin(created.id, undefined, undefined, undefined, { effort: "turbo" })).rejects.toThrow(/route effort/u);
    await expect(handle.begin(created.id, undefined, undefined, undefined,
      { model: { provider: "openai-codex", model: "gpt-5.6-sol", reference: "anthropic:claude-fable-5-1" } })).rejects.toThrow(/route model/u);
    expect(await handle.get(created.id)).toMatchObject({ status: "idle", turns: 0 });
    expect((await handle.get(created.id))?.definition).toEqual(spec.definition);
    await handle.begin(created.id);
  });
  it("isolates conversations and rejects duplicate live ids", async () => {
    const { registry, handle } = await setup();
    const first = await handle.create({ ...spec, id: "same" });
    await expect(handle.create({ ...spec, id: "same" })).rejects.toThrow(/Duplicate.*Live ids: same/u);
    const other = await registry.open("other");
    expect(await other.list()).toEqual([]);
    expect((await other.create({ ...spec, id: "same" })).sessionId).not.toBe(first.sessionId);
  });
  it("recovers an orphaned running record and expires idle records without expiring active turns", async () => {
    let now = 100_000;
    const { root, retireSession, handle } = await setup({ now: () => now, idleTtlMs: 60_000 });
    const record = await handle.create(spec);
    const file = resolve(subagentConversationRoot(root, "conversation"), "instances.json");
    const records = JSON.parse(await readFile(file, "utf8"));
    records[0].status = "running";
    await writeFile(file, JSON.stringify(records));
    expect(await handle.get(record.id)).toMatchObject({ status: "idle", lastStatus: "interrupted", recovery: { continuity: "unknown" } });
    await expect(handle.begin(record.id)).rejects.toThrow("subagent_recovery_required");
    await handle.close(record.id);
    await handle.create({ ...spec, id: record.id });
    await handle.begin(record.id);
    now += 100_000;
    expect((await handle.get(record.id))?.status).toBe("running");
    await handle.finish(record.id, { status: "failed" });
    now += 60_001;
    expect((await handle.get(record.id))?.status).toBe("idle");
    expect((await handle.get(record.id))?.recovery).toMatchObject({ reason: "failed", continuity: "unknown" });
    await expect(handle.begin(record.id)).rejects.toThrow("subagent_recovery_required");
    await handle.close(record.id);
    expect(retireSession).toHaveBeenCalled();
    now += 86_400_001;
    expect(await handle.list()).toEqual([]);
  });
  it("G13: upgrades a pre-ownership running registry record without inventing release", async () => {
    const { root, handle } = await setup();
    const created = await handle.create({ ...spec, id: "legacy" });
    const file = resolve(subagentConversationRoot(root, "conversation"), "instances.json");
    const [legacy] = JSON.parse(await readFile(file, "utf8"));
    delete legacy.incarnation; delete legacy.recoveryBinding;
    legacy.status = "running";
    await writeFile(file, JSON.stringify([legacy]));

    expect(await handle.get(created.id)).toMatchObject({ status: "idle", lastStatus: "interrupted", recoveryBlocked: true,
      recovery: { reason: "settlement_unknown", continuity: "unknown" } });
    const [upgraded] = JSON.parse(await readFile(file, "utf8"));
    expect(upgraded).toMatchObject({ id: created.id, status: "idle", recovery: { reason: "settlement_unknown", continuity: "unknown" } });
    expect(upgraded.incarnation).toMatch(/^[a-f0-9-]{36}$/u);
    expect(upgraded).not.toHaveProperty("ownerLink"); expect(upgraded).not.toHaveProperty("ownerReceipt");
    await expect(handle.begin(created.id)).rejects.toThrow("subagent_recovery_required");
    expect(JSON.parse(await readFile(file, "utf8"))[0]).toEqual(upgraded);
  });
  it("recovers a built registry after process exit and excludes a competing process during an active turn", async () => {
    const { root, handle } = await setup();
    await handle.create({ ...spec, id: "process-test" });
    const moduleUrl = new URL("../../dist/subagents/subagent-instances.js", import.meta.url).href;
    const child = (operation: string) => execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { createSubagentInstanceRegistry } from ${JSON.stringify(moduleUrl)};
      const registry = createSubagentInstanceRegistry({ root: ${JSON.stringify(root)}, retireSession: async () => {} });
      const handle = await registry.open("conversation");
      ${operation}
      process.exit(0);
    `], { cwd: root, encoding: "utf8", timeout: 10_000 });
    child('await handle.begin("process-test");');
    expect(await handle.get("process-test")).toMatchObject({ status: "idle", lastStatus: "interrupted", recovery: { reason: "settlement_unknown" } });
    await expect(handle.begin("process-test")).rejects.toThrow("subagent_recovery_required");
    await handle.close("process-test");
    await handle.create({ ...spec, id: "process-test" });
    await handle.begin("process-test");
    expect(child('try { await handle.begin("process-test"); throw new Error("unexpected acquisition"); } catch (error) { if (!error.message.includes("busy")) throw error; console.log("busy"); }')).toContain("busy");
    await handle.finish("process-test", { status: "ok" });
  });

  it.each([1, 2])("releases a finishing turn when registry publication %i fails", async (failureWrite) => {
    let failAt = 0;
    const { root, retireSession, handle } = await setup({ writeRegistry: async (...args: Parameters<typeof writeJsonAtomic>) => {
      if (failAt > 0 && --failAt === 0) throw new Error("injected disk full");
      await writeJsonAtomic(...args);
    } });
    const record = await handle.create(spec);
    await handle.begin(record.id);
    failAt = failureWrite;
    await expect(handle.finish(record.id, { status: "ok" })).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    const reopened = await createSubagentInstanceRegistry({ root, retireSession }).open("conversation");
    expect(await reopened.get(record.id)).toMatchObject({ status: "idle", lastStatus: "interrupted" });
    await expect(reopened.begin(record.id)).rejects.toThrow("subagent_recovery_required");
    await reopened.close(record.id);
    await reopened.create({ ...spec, id: record.id });
    await reopened.begin(record.id);
    await reopened.finish(record.id, { status: "ok" });
  });

  it("bounds same-day terminal churn and prunes by bytes before writing", async () => {
    const { handle, root } = await setup();
    const seed = await handle.create({ ...spec, id: "terminal-template" });
    await handle.close(seed.id);
    const file = resolve(subagentConversationRoot(root, "conversation"), "instances.json");
    const [closed] = JSON.parse(await readFile(file, "utf8"));
    // Put the registry at its count limit in one write, then exercise real
    // same-day create/close churn across it. Each seeded row uses a distinct
    // instance and session identity while preserving the persisted shape.
    await writeJsonAtomic(file, Array.from({ length: SUBAGENT_TERMINAL_MAX_COUNT }, (_, n) => {
      const id = `churn-${n}`;
      return { ...closed, id, incarnation: randomUUID(), sessionId: subagentInstanceSessionId("conversation", id) };
    }));
    for (let n = SUBAGENT_TERMINAL_MAX_COUNT; n < SUBAGENT_TERMINAL_MAX_COUNT + 3; n++) {
      const record = await handle.create({ ...spec, id: `churn-${n}` });
      await handle.close(record.id);
    }
    expect(await handle.list()).toHaveLength(SUBAGENT_TERMINAL_MAX_COUNT);
    const large = "x".repeat(4 * 1024 * 1024);
    const one = await handle.create({ ...spec, id: "large-one", systemPrompt: large, definition: { ...spec.definition, systemPrompt: large } });
    await handle.close(one.id);
    const two = await handle.create({ ...spec, id: "large-two", systemPrompt: large, definition: { ...spec.definition, systemPrompt: large } });
    const bytes = await readFile(file);
    expect(bytes.byteLength).toBeLessThanOrEqual(SUBAGENT_REGISTRY_MAX_BYTES);
    expect(await handle.get(two.id)).toMatchObject({ status: "idle" });
    const oversized = "x".repeat(SUBAGENT_REGISTRY_MAX_BYTES);
    await expect(handle.create({ ...spec, id: "oversized", systemPrompt: oversized, definition: { ...spec.definition, systemPrompt: oversized } })).rejects.toThrow(/16 MiB/u);
    expect(await handle.get(two.id)).toMatchObject({ status: "idle" });
  }, 30_000);

  it.each([
    { pendingQuestion: { question: "" } }, { pendingQuestion: { question: "x".repeat(2001) } },
    { pendingQuestion: { question: "q", extra: true } }, { pendingQuestion: { question: "q", options: ["a", "a"] } },
    { pendingQuestion: { question: "q", options: [" a", "b"] } }, { status: "awaiting_reply" },
    { usage: [] }, { usage: { input: "oops", output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } },
    { usage: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } },
    { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: "free" } },
    { status: ["idle"] }, { createdAt: -1 }, { updatedAt: "now" }, { lastStatus: "invented" },
    { lastAnswerHead: "x".repeat(301) }, { extra: true }, { name: "mismatch" },
    { definition: { ...spec.definition, model: { provider: "openai", model: "a", reference: "openai:b" } } },
    { definition: { ...spec.definition, effort: ["high"] } },
    { definition: { ...spec.definition, allowedTools: [42] } },
    { definition: { ...spec.definition, allowedTools: ["AgentManage"] } },
    { definition: { ...spec.definition, disallowedTools: {} } },
    { definition: { ...spec.definition, mcpServerNames: [{ command: "stale" }] } },
    { definition: { ...spec.definition, mcpServers: { stale: { command: "old" } } } },
    { definition: { ...spec.definition, timeoutMs: -1 } },
    { definition: { ...spec.definition, systemPrompt: "changed" } },
  ])("rejects malformed durable fields before mutation: %j", async (patch) => {
    const { root, handle } = await setup();
    const record = await handle.create(spec);
    const file = resolve(subagentConversationRoot(root, "conversation"), "instances.json");
    const malformed = JSON.stringify([{ ...record, ...patch }]);
    await writeFile(file, malformed);
    await expect(handle.list()).rejects.toThrow(/Invalid/u);
    expect(await readFile(file, "utf8")).toBe(malformed);
  });

  it("fails closed on corrupt registry data", async () => {
    const { root, handle } = await setup();
    await writeFile(resolve(subagentConversationRoot(root, "conversation"), "instances.json"), '{}');
    await expect(handle.list()).rejects.toThrow(/Invalid/u);
  });
});

describe("awaiting child questions", () => {
  const question = { question: "Which?", options: ["A", "B"] };
  it("persists before finish, retains failures, replaces questions, and clears a successful reply", async () => {
    const { handle, root, retireSession } = await setup();
    const { id } = await handle.create(spec);
    await handle.begin(id);
    await handle.markAwaiting(id, question);
    const disk = JSON.parse(await readFile(resolve(subagentConversationRoot(root, "conversation"), "instances.json"), "utf8"));
    expect(disk[0]).toMatchObject({ status: "running", pendingQuestion: question });
    await handle.finish(id, { status: "awaiting_reply", question });
    const reopened = await createSubagentInstanceRegistry({ root, retireSession }).open("conversation");
    expect(await reopened.get(id)).toMatchObject({ status: "awaiting_reply", pendingQuestion: question });
    for (const status of ["failed", "timeout", "cancelled", "empty"]) {
      await reopened.begin(id);
      await reopened.finish(id, { status });
      expect(await reopened.get(id)).toMatchObject({ status: "awaiting_reply", pendingQuestion: question, lastStatus: status, recovery: { continuity: "unknown" } });
      await expect(reopened.begin(id)).rejects.toThrow("subagent_recovery_required");
      await reopened.close(id);
      await reopened.create({ ...spec, id });
      await reopened.begin(id);
      await reopened.finish(id, { status: "awaiting_reply", question });
    }
    await reopened.begin(id);
    const replacement = { question: "Another?" };
    await reopened.markAwaiting(id, replacement);
    await reopened.finish(id, { status: "awaiting_reply", question: replacement });
    expect((await reopened.get(id))?.pendingQuestion).toEqual(replacement);
    await reopened.begin(id);
    await reopened.finish(id, { status: "ok" });
    expect(await reopened.get(id)).toMatchObject({ status: "idle" });
    expect((await reopened.get(id))?.pendingQuestion).toBeUndefined();
  });
  it("recovers a real process exit after durable question publication", async () => {
    const { handle, root } = await setup();
    const { id } = await handle.create(spec);
    const moduleUrl = new URL("../../dist/subagents/subagent-instances.js", import.meta.url).href;
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { createSubagentInstanceRegistry } from ${JSON.stringify(moduleUrl)};
      const handle = await createSubagentInstanceRegistry({ root: ${JSON.stringify(root)}, retireSession: async () => {} }).open("conversation");
      await handle.begin(${JSON.stringify(id)});
      await handle.markAwaiting(${JSON.stringify(id)}, ${JSON.stringify(question)});
      process.exit(0);
    `], { cwd: root, timeout: 10000 });
    expect(await handle.get(id)).toMatchObject({ status: "awaiting_reply", pendingQuestion: question, lastStatus: "interrupted" });
    await handle.close(id);
    expect((await handle.get(id))?.pendingQuestion).toBeUndefined();
  });
  it("counts awaiting instances toward capacity and expires them without interrupting a reply", async () => {
    let now = 100000;
    const { handle } = await setup({ maxPerConversation: 1, idleTtlMs: 60000, now: () => now });
    const { id } = await handle.create(spec);
    await handle.begin(id); await handle.markAwaiting(id, question); await handle.finish(id, { status: "awaiting_reply", question });
    await expect(handle.create(spec)).rejects.toMatchObject({ code: "subagent_instance_capacity", occupancy: 1, limit: 1 });
    await handle.begin(id); now += 60001;
    expect((await handle.get(id))?.status).toBe("running");
    await handle.finish(id, { status: "awaiting_reply", question }); now += 60001;
    expect(await handle.get(id)).toMatchObject({ status: "expired" });
    expect((await handle.get(id))?.pendingQuestion).toBeUndefined();
  });
});

it("persists an unknown lifetime total and preserves later known spend exactly once", async () => {
  const { handle, root, retireSession } = await setup();
  const created = await handle.create(spec);
  await handle.begin(created.id);
  await handle.finish(created.id, { status: "ok", usage: { input: 2, costUsd: null, knownCostUsd: 2 } });
  const restarted = await createSubagentInstanceRegistry({ root, retireSession }).open("conversation");
  expect((await restarted.get(created.id))?.usage).toMatchObject({ input: 2, costUsd: null, knownCostUsd: 2 });
  await restarted.begin(created.id);
  await restarted.finish(created.id, { status: "ok", usage: { costUsd: 3 } });
  expect((await restarted.get(created.id))?.usage).toMatchObject({ input: 2, costUsd: null, knownCostUsd: 5 });
});

import { resolveSubagentChoice, type SubagentChoicePolicy } from "@mono-agent/contracts";
import type { SubagentInstance } from "../subagents/types.js";

describe("private choice generations", () => {
  const policy: SubagentChoicePolicy = { defaultModel: "local", shareWithAntigravity: true, antigravityMode: "read-only", choices: [
    { name: "local", source: "native", model: { model: "gpt-5.5", provider: "openai-codex", reference: "openai-codex:gpt-5.5" } },
    { name: "other", source: "native", model: { model: "gpt-5.4", provider: "openai-codex", reference: "openai-codex:gpt-5.4" } },
    { name: "external", source: "antigravity-cli", model: "sample-model" },
  ] };
  const role = { ...spec, id: "critic", definition: { ...spec.definition, choicePolicy: policy } };
  const pin = { folder: "/fiction/work", device: "12", inode: "34", grant: "a".repeat(64) };
  const claim = { choice: { pin, selected: resolveSubagentChoice(policy) } };
  const next = (record: SubagentInstance, model: string) => {
    const selected = resolveSubagentChoice(policy, { model, active: record.choiceRoute });
    return { choice: { pin, selected, requestedModel: model, expected: { sessionId: record.sessionId, turns: record.turns, incarnation: record.incarnation! },
      ...(selected.source === record.choiceRoute?.source ? {} : { handoff: { from: record.switchStamp!, digest: "b".repeat(64) } }) } };
  };
  it("atomically claims, retains within a source and never reuses a retired session, across restarts", async () => {
    const { handle, registry, retireSession, root } = await setup({ maxTurns: 5, authorizeRecovery: async () => true });
    const first = await handle.create({ ...role, claim });
    expect(first).toMatchObject({ status: "running", turns: 0, choiceFresh: true, choiceRoute: { alias: "local" } });
    expect(first.sessionId).not.toEqual(subagentInstanceSessionId("conversation", first.id));
    await expect(handle.begin(first.id)).rejects.toThrow(/busy/u);
    await handle.armChoice(first.id, first.activeTurn!.token, first.sessionId, "main");
    await expect(handle.armChoice(first.id, first.activeTurn!.token, first.sessionId, "main")).rejects.toThrow();
    const receipt = await handle.finish(first.id, { status: "ok", usage: { input: 5, costUsd: 1 } }, first.activeTurn!.token);
    expect(receipt.switchStamp).toMatch(/^[a-f0-9]{64}$/u);
    const old = next(receipt, "external");
    const same = await handle.begin(first.id, undefined, undefined, undefined, next(receipt, "other"));
    expect(same).toMatchObject({ sessionId: first.sessionId, choiceFresh: false });
    await handle.armChoice(first.id, same.activeTurn!.token, same.sessionId, "main");
    await handle.armChoice(first.id, same.activeTurn!.token, same.sessionId, "wrap_up");
    await expect(handle.markAwaiting(first.id, { question: "Obsolete?" }, first.activeTurn!.token)).rejects.toThrow();
    await expect(handle.finish(first.id, { status: "ok" }, first.activeTurn!.token)).rejects.toThrow();
    await expect(handle.finish(first.id, { status: "ok" })).rejects.toThrow();
    let prior = await handle.finish(first.id, { status: "ok", usage: { input: 2, costUsd: null } }, same.activeTurn!.token);
    await expect(handle.begin(first.id, undefined, undefined, undefined, old)).rejects.toThrow();
    const seen = new Set([same.sessionId]);
    for (const [i, model] of ["external", "local", "external"].entries()) {
      const revived = await registry.open("conversation");
      const inspection = await revived.inspect(first.id);
      expect(inspection.switchStamp).toBe(prior.switchStamp);
      expect(inspection).not.toHaveProperty("choicePin");
      const target = next(prior, model);
      await expect(revived.begin(first.id, undefined, undefined, undefined, { choice: { ...target.choice, handoff: old.choice.handoff! } })).rejects.toThrow();
      const turn = await revived.begin(first.id, undefined, undefined, undefined, target);
      expect(seen.has(turn.sessionId)).toBe(false); seen.add(turn.sessionId);
      expect(turn.choiceFresh).toBe(true);
      const pending = await revived.get(first.id);
      expect(pending!.sessionId).toBe(prior.sessionId);
      expect(pending!.choiceRoute).toEqual(prior.choiceRoute);
      expect(pending).not.toHaveProperty("choice");
      expect((await revived.inspect(first.id)).switchStamp).toBeUndefined();
      expect(retireSession).not.toHaveBeenCalledWith(prior.sessionId, first.sessionsRoot);
      const token = turn.activeTurn!.token;
      if (i === 2) await expect(revived.armChoice(first.id, token, turn.sessionId, "main", "sample-0")).rejects.toThrow();
      await revived.armChoice(first.id, token, turn.sessionId, "main", model === "external" ? `sample-${i}` : undefined);
      await revived.noteChoice(first.id, token, { usage: { input: 4, costUsd: .5 } });
      await expect(revived.noteChoice(first.id, token, { noDelivery: true })).rejects.toThrow();
      const settled = await revived.finish(first.id, { status: "ok" }, token);
      expect(retireSession).toHaveBeenCalledWith(prior.sessionId, first.sessionsRoot);
      expect(settled.sessionId).toBe(turn.sessionId);
      expect(settled.incarnation).toBe(first.incarnation);
      prior = settled;
    }
    expect(prior).toMatchObject({ turns: 5, usage: { input: 19, costUsd: null, knownCostUsd: 2.5 } });
    expect(prior.switchStamp).toBeUndefined();
    const disk = await readFile(resolve(subagentConversationRoot(root, "conversation"), "instances.json"), "utf8");
    expect(disk).not.toContain("sample-0");
    expect(disk).not.toContain(receipt.switchStamp!);
  });
  it("rolls back a proven unsent candidate only, blocks cleanup debt and preserves the dispatch fence", async () => {
    const { handle, retireSession, registry } = await setup();
    const first = await handle.create({ ...role, claim });
    await handle.armChoice(first.id, first.activeTurn!.token, first.sessionId, "main");
    const receipt = await handle.finish(first.id, { status: "ok" }, first.activeTurn!.token);
    const route = next(receipt, "external");
    const token = randomUUID();
    await handle.reserve(first.id, token, undefined, undefined, route);
    await expect(handle.begin(first.id, token, undefined, undefined, next(receipt, "other"))).rejects.toThrow();
    const turn = await handle.begin(first.id, token, undefined, undefined, route);
    await handle.noteChoice(first.id, token, { noDelivery: true });
    retireSession.mockRejectedValue(new Error("unavailable"));
    const restored = await handle.finish(first.id, { status: "failed" }, token);
    expect(restored).toMatchObject({ sessionId: first.sessionId, turns: 1, lastStatus: "ok" });
    expect(restored.switchStamp).toBeUndefined();
    await expect(handle.begin(first.id, undefined, undefined, undefined, route)).rejects.toThrow();
    retireSession.mockResolvedValue(undefined);
    const restarted = await registry.open("conversation");
    expect(retireSession).toHaveBeenCalledWith(turn.sessionId, first.sessionsRoot);
    const retry = await restarted.begin(first.id, undefined, undefined, undefined, route);
    expect(retry.sessionId).not.toBe(turn.sessionId);
    await restarted.armChoice(first.id, retry.activeTurn!.token, retry.sessionId, "main", "sample");
    const uncertain = await restarted.finish(first.id, { status: "failed" }, retry.activeTurn!.token);
    expect(uncertain).toMatchObject({ sessionId: retry.sessionId, turns: 2, recovery: { continuity: "unknown" } });
    await expect(restarted.begin(first.id)).rejects.toThrow();
    await restarted.close(first.id);
    const reused = await restarted.create({ ...role, claim });
    expect(reused.incarnation).not.toBe(first.incarnation);
    expect(reused.sessionId).not.toBe(first.sessionId);
    await restarted.noteChoice(reused.id, reused.activeTurn!.token, { noDelivery: true });
    expect(await restarted.finish(reused.id, { status: "failed" }, reused.activeTurn!.token)).toMatchObject({ status: "closed", turns: 0 });
  });
  it.each(["unsent", "prepared", "armed", "metered", "promoted", "reverse-prepared", "reverse-armed"])("reopens a built foreground switch after process exit: %s", async (phase) => {
    const { handle, root, retireSession, registry } = await setup();
    const reverse = phase.startsWith("reverse-");
    const first = await handle.create({ ...role, claim: reverse ? { choice: { pin, requestedModel: "external", selected: resolveSubagentChoice(policy, { model: "external" }) } } : claim });
    await handle.armChoice(first.id, first.activeTurn!.token, first.sessionId, "main", reverse ? "sample-first" : undefined);
    const receipt = await handle.finish(first.id, { status: "ok", usage: { input: 7, costUsd: .5 } }, first.activeTurn!.token);
    const route = next(receipt, reverse ? "local" : "external");
    retireSession.mockClear(); // exclude the legacy deterministic-handle cleanup at creation
    const moduleUrl = new URL("../../dist/subagents/subagent-instances.js", import.meta.url).href;
    const candidate = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { createSubagentInstanceRegistry } from ${JSON.stringify(moduleUrl)};
      const handle = await createSubagentInstanceRegistry({ root: ${JSON.stringify(root)},
        retireSession: async () => { throw Error("retirement not yet possible"); } }).open("conversation");
      const stage = ${JSON.stringify(phase)};
      const turn = await handle.begin("critic", undefined, undefined, undefined, ${JSON.stringify(route)});
      const token = turn.activeTurn.token;
      if (stage === "unsent") await handle.noteChoice("critic", token, { noDelivery: true });
      if (stage === "reverse-armed") await handle.armChoice("critic", token, turn.sessionId, "main");
      if (["armed", "metered", "promoted"].includes(stage)) await handle.armChoice("critic", token, turn.sessionId, "main", "sample");
      if (["metered", "promoted"].includes(stage)) await handle.noteChoice("critic", token, { usage: { input: 3, costUsd: null, knownCostUsd: .25 } });
      if (stage === "promoted") await handle.finish("critic", { status: "ok" }, token);
      console.log(turn.sessionId);
      process.exit(0);
    `], { cwd: root, encoding: "utf8", timeout: 10_000 }).trim();
    expect(candidate).not.toBe(first.sessionId);
    for (let reopen = 0; reopen < 2; reopen++) {
      const revived = await registry.open("conversation");
      const row = (await revived.get(first.id))!;
      if (phase === "unsent") {
        expect(row).toMatchObject({ turns: 1, sessionId: first.sessionId, usage: receipt.usage, switchStamp: receipt.switchStamp });
        expect(retireSession).toHaveBeenCalledWith(candidate, first.sessionsRoot);
        continue;
      }
      if (phase.endsWith("prepared")) {
        expect(row).toMatchObject({ turns: 1, sessionId: first.sessionId, choiceRoute: receipt.choiceRoute, usage: receipt.usage,
          lastStatus: "interrupted", recovery: { continuity: "unknown" } });
        expect(row.switchStamp).toBeUndefined();
        expect(retireSession).not.toHaveBeenCalled();
        await expect(revived.begin(first.id, undefined, undefined, undefined, route)).rejects.toThrow("subagent_recovery_required");
        await expect(revived.armChoice(first.id, row.recovery!.turnToken, candidate, "main")).rejects.toThrow();
        continue;
      }
      const measured = ["metered", "promoted"].includes(phase);
      expect(row).toMatchObject({ turns: 2, sessionId: candidate, usage: { input: measured ? 10 : 7, costUsd: null, knownCostUsd: measured ? .75 : .5 } });
      expect(retireSession).toHaveBeenCalledWith(first.sessionId, first.sessionsRoot);
      if (phase === "promoted") expect(row.switchStamp).toBeTruthy();
      else {
        expect(row).toMatchObject({ lastStatus: "interrupted", recovery: { continuity: "unknown" } });
        expect(row.switchStamp).toBeUndefined();
        await expect(revived.begin(first.id)).rejects.toThrow("subagent_recovery_required");
      }
    }
  });

  it("fences an interrupted first preparation with no session use, no charge and no stale callback", async () => {
    const { handle, registry, retireSession } = await setup();
    const first = await handle.create({ ...role, claim });
    retireSession.mockClear();
    const token = first.activeTurn!.token;
    await handle.finish(first.id, { status: "failed" }, token);
    for (let reopen = 0; reopen < 2; reopen++) {
      const revived = await registry.open("conversation");
      expect(await revived.get(first.id)).toMatchObject({ turns: 0, usage: first.usage, recovery: { continuity: "unknown" } });
      await expect(revived.armChoice(first.id, token, first.sessionId, "main")).rejects.toThrow();
      await expect(revived.begin(first.id)).rejects.toThrow("subagent_recovery_required");
    }
    expect(retireSession).not.toHaveBeenCalled();
    await handle.close(first.id);
    expect((await handle.create({ ...role, claim })).incarnation).not.toBe(first.incarnation);
  });
  it.each(["held", "orphaned", "released", "metered"])("reconciles an exited detached crossing using the registered job proof: %s", async (mode) => {
    const token = randomUUID(), link = { jobId: token, storeRoot: "/fiction/registered" };
    let receiptPending = true;
    const { root, handle, registry, retireSession } = await setup({ resolveOwner: (identity: unknown) => Promise.resolve({
      state: mode === "metered" ? "released" : mode, identity, sequence: 2, continuity: "unknown", receiptPending,
      ...(mode === "metered" ? { usage: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: .25 } } : {}) }) });
    const first = await handle.create({ ...role, claim });
    await handle.armChoice(first.id, first.activeTurn!.token, first.sessionId, "main");
    const prior = await handle.finish(first.id, { status: "ok", usage: { input: 5, costUsd: .5 } }, first.activeTurn!.token);
    retireSession.mockClear(); // exclude the legacy deterministic-handle cleanup at creation
    const moduleUrl = new URL("../../dist/subagents/subagent-instances.js", import.meta.url).href;
    const candidate = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { createSubagentInstanceRegistry } from ${JSON.stringify(moduleUrl)};
      const h = await createSubagentInstanceRegistry({ root: ${JSON.stringify(root)}, ownerForReservation: () => (${JSON.stringify(link)}), retireSession: async () => {} }).open("conversation");
      const route = ${JSON.stringify(next(prior, "external"))};
      await h.reserve("critic", "${token}", undefined, undefined, route);
      const turn = await h.begin("critic", "${token}", undefined, undefined, route);
      if (${mode === "metered"}) await h.armChoice("critic", "${token}", turn.sessionId, "main", "sample");
      console.log(turn.sessionId);
      process.exit(0);
    `], { cwd: root, encoding: "utf8", timeout: 10_000 }).trim();
    expect(candidate).not.toBe(prior.sessionId);
    for (let reopen = 0; reopen < 3; reopen++) {
      const revived = await registry.open("conversation");
      const row = (await revived.get(first.id))!;
      if (mode === "metered") expect(row).toMatchObject({ turns: 2, sessionId: candidate, usage: { input: 14, output: 1, costUsd: .75 }, recoveryBlocked: true });
      else expect(row).toMatchObject({ turns: 1, sessionId: prior.sessionId, choiceRoute: prior.choiceRoute, usage: prior.usage });
      if (mode === "held") expect(row).toMatchObject({ status: "running", activeTurn: { token } });
      if (mode === "orphaned") expect(row).toMatchObject({ recovery: { continuity: "unknown" } });
      if (mode === "released" && !receiptPending) expect(row.switchStamp).toBe(prior.switchStamp);
      else {
        expect(row.switchStamp).toBeUndefined();
        await expect(revived.begin(first.id, undefined, undefined, undefined, next(prior, "external"))).rejects.toThrow();
      }
      if (receiptPending || mode === "held" || mode === "orphaned") expect(retireSession).not.toHaveBeenCalled();
      else expect(retireSession).toHaveBeenCalledWith(mode === "metered" ? prior.sessionId : candidate, first.sessionsRoot);
      receiptPending = false;
    }
  });

  it("retains the owner hold through publication, rejects stale proof and replaces a late receipt exactly once", async () => {
    const token = randomUUID();
    const link = { jobId: token, storeRoot: "/fiction/registered" };
    const { handle, registry, retireSession } = await setup({ ownerForReservation: () => link });
    const start = await handle.create({ ...role, claim });
    await handle.armChoice(start.id, start.activeTurn!.token, start.sessionId, "main");
    const prior = await handle.finish(start.id, { status: "ok", usage: { costUsd: .5 } }, start.activeTurn!.token);
    const route = next(prior, "external");
    await handle.reserve(start.id, token, undefined, undefined, route);
    const target = await handle.begin(start.id, token, undefined, undefined, route);
    await handle.armChoice(start.id, token, target.sessionId, "main", "sample");
    await expect(handle.markAwaiting(start.id, { question: "Wrong source?" }, token)).rejects.toThrow();
    const identity = { ...link, instanceId: start.id, instanceIncarnation: start.incarnation!, turnToken: token, conversationId: "conversation" };
    const partial = { identity, sequence: 1, released: true, disposition: { status: "cancelled", reason: "cancelled", continuity: "unknown" },
      outcome: { status: "cancelled", usage: { input: 3, costUsd: null, knownCostUsd: .25 } } } as const;
    await expect(handle.publishOwned("intent", { ...partial, identity: { ...identity, turnToken: randomUUID() } })).rejects.toThrow();
    await handle.publishOwned("intent", partial);
    await expect(handle.close(start.id)).rejects.toThrow();
    await handle.publishOwned("confirm", partial);
    const resumed = await registry.open("conversation");
    await resumed.publishOwned("confirm", partial);
    expect(await resumed.get(start.id)).toMatchObject({ turns: 2, usage: { input: 3, costUsd: null, knownCostUsd: .75 }, recoveryBlocked: true });
    expect(retireSession).not.toHaveBeenCalledWith(start.sessionId, start.sessionsRoot);
    const final = { ...partial, sequence: 2, disposition: { ...partial.disposition, continuity: "retained", resumeAfterStop: true },
      outcome: { status: "cancelled", usage: { input: 6, costUsd: .5 } } } as const;
    await expect(resumed.publishOwned("confirm", { ...final, outcome: { status: "cancelled", usage: { input: 1, costUsd: 0 } } })).rejects.toThrow();
    await resumed.publishOwned("intent", final);
    await resumed.publishOwned("confirm", final);
    await resumed.publishOwned("confirm", partial);
    await resumed.publishOwned("confirm", final);
    expect(await resumed.get(start.id)).toMatchObject({ sessionId: target.sessionId, turns: 2, usage: { input: 6, costUsd: 1 }, recoveryBlocked: true });
    await expect(resumed.close(start.id)).rejects.toThrow();
    await expect(resumed.publishOwned("finalize", final)).rejects.toThrow();
  });

  it("rejects corrupted generation, cost, grant and cleanup records before attempting expiration or retirement", async () => {
    let now = 100_000;
    const { root, handle, registry, retireSession } = await setup({ idleTtlMs: 60_000, now: () => now });
    const start = await handle.create({ ...role, claim });
    await handle.armChoice(start.id, start.activeTurn!.token, start.sessionId, "main");
    const receipt = await handle.finish(start.id, { status: "ok", usage: { input: 6, costUsd: .25 } }, start.activeTurn!.token);
    const file = resolve(subagentConversationRoot(root, "conversation"), "instances.json");
    const [row] = JSON.parse(await readFile(file, "utf8"));
    now += 60_001;
    for (const mutated of [
      { ...row, sessionId: subagentInstanceSessionId("conversation", start.id) },
      { ...row, choice: { ...row.choice, fingerprints: ["not-a-digest"] } },
      { ...row, choice: { ...row.choice, retire: [row.choice.generation] } },
      { ...row, choice: { ...row.choice, last: { ...row.choice.last, nonce: "not-a-stamp" } } },
      { ...row, usage: { ...row.usage, input: 0 } },
      { ...row, definition: { ...row.definition, choicePolicy: { ...policy, shareWithAntigravity: false } } },
    ]) {
      await writeFile(file, JSON.stringify([mutated]));
      await expect(registry.open("conversation")).rejects.toThrow(/Invalid subagent instance registry/u);
      expect(retireSession).not.toHaveBeenCalledWith(receipt.sessionId, receipt.sessionsRoot);
    }
    await writeFile(file, JSON.stringify([row]));
    expect(await handle.get(start.id)).toMatchObject({ status: "expired", turns: 1 });
    expect(retireSession).toHaveBeenCalledWith(receipt.sessionId, receipt.sessionsRoot);
  });

});
