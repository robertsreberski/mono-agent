import { arm, nativeSpec, start } from "./fixtures/native-child.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSubagentInstanceRegistry, subagentConversationRoot } from "../subagents/subagent-instances.js";
import { writeJsonAtomic } from "../durable-state/private-files.js";
import { isSubagentRecoveryFence, type SubagentOwnerIdentity, type SubagentOwnerResolution } from "../subagents/subagent-registry-ownership.js";

it("loads old recovery fences and restricts new timeout certificates to retained timeout", () => {
  const legacy = { turnToken: randomUUID(), sequence: 1, reason: "timeout", continuity: "unknown" };
  expect(isSubagentRecoveryFence(legacy)).toBe(true);
  expect(isSubagentRecoveryFence({ ...legacy, continuity: "retained", certifiedTimeout: true })).toBe(true);
  for (const bad of [{ reason: "failed", continuity: "retained" }, { reason: "timeout", continuity: "unknown" }, { reason: "timeout", continuity: "lost" }]) {
    expect(isSubagentRecoveryFence({ ...legacy, ...bad, certifiedTimeout: true })).toBe(false);
  }
  expect(isSubagentRecoveryFence({ ...legacy, certifiedTimeout: false })).toBe(false);
});

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const spec = nativeSpec("review", "child");
async function crashedLinkedTurn() {
  const root = await mkdtemp(resolve(process.cwd(), ".registry-ownership-")); roots.push(root);
  const storeRoot = resolve(root, "registered-jobs");
  const jobId = randomUUID();
  const moduleUrl = new URL("../../dist/subagents/subagent-instances.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { createSubagentInstanceRegistry } from ${JSON.stringify(moduleUrl)};
    const handle = await createSubagentInstanceRegistry({ root: ${JSON.stringify(root)}, retireSession: async () => {},
      ownerForReservation: (jobId) => ({ jobId, storeRoot: ${JSON.stringify(storeRoot)} }) }).open("conversation");
    const spec = ${JSON.stringify(spec)};
    const token = ${JSON.stringify(jobId)};
    await handle.create({ ...spec, claim: { ...spec.claim, reservation: token } });
    const row = await handle.begin("child", token, undefined, undefined, spec.claim);
    await handle.armChoice("child", token, row.sessionId, "main");
    process.exit(0);
  `], { cwd: root, timeout: 10_000 });
  const disk = JSON.parse(await readFile(resolve(subagentConversationRoot(root, "conversation"), "instances.json"), "utf8")).records[0];
  const identity: SubagentOwnerIdentity = { conversationId: "conversation", instanceId: "child", instanceIncarnation: disk.incarnation,
    turnToken: disk.activeTurn.token, jobId, storeRoot };
  return { root, identity, disk };
}

describe("registry ownership fences independent of process-job service availability", () => {
  it.each(["missing", "held", "unavailable", "throws"])("never unblocks a physically abandoned linked turn with owner %s", async (state) => {
    const { root, identity } = await crashedLinkedTurn();
    const resolver = state === "missing" ? undefined : vi.fn(async (): Promise<SubagentOwnerResolution> => {
      if (state === "throws") throw new Error("private path must not escape");
      return { state: state === "held" ? "held" : "unavailable" };
    });
    const handle = await createSubagentInstanceRegistry({ root, retireSession: async () => {}, ...(resolver ? { resolveOwner: resolver } : {}) }).open("conversation");
    const record = await handle.get("child");
    expect(record).toMatchObject({ status: "running", incarnation: identity.instanceIncarnation, activeTurn: { token: identity.turnToken } });
    expect(JSON.stringify(await handle.list())).not.toContain(identity.storeRoot);
    expect(record).not.toHaveProperty("ownerLink");
    await expect(handle.begin("child")).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    await expect(handle.reserve("child", randomUUID())).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    await expect(handle.close("child")).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    await expect(handle.create({ ...spec, id: "replacement" })).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
  });
  it("requires exact incarnation/turn/root and keeps the failure fence after released proof", async () => {
    const { root, identity } = await crashedLinkedTurn();
    let returnedIdentity: SubagentOwnerIdentity = { ...identity, instanceIncarnation: randomUUID() };
    const resolver = async (): Promise<SubagentOwnerResolution> => ({ state: "released", identity: returnedIdentity,
      sequence: 2, continuity: "unknown", reason: "timeout" });
    const handle = await createSubagentInstanceRegistry({ root, retireSession: async () => {}, ...(resolver ? { resolveOwner: resolver } : {}) }).open("conversation");
    await expect(handle.begin("child")).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    returnedIdentity = identity;
    const released = await handle.get("child");
    expect(released).toMatchObject({ status: "idle", recovery: { turnToken: identity.turnToken, reason: "timeout", continuity: "unknown", sequence: 2 } });
    expect(released).not.toHaveProperty("activeTurn");
    await expect(handle.begin("child")).rejects.toMatchObject({ code: "subagent_recovery_required" });
    await handle.close("child");
    const recreated = await handle.create(spec);
    expect(recreated.incarnation).not.toBe(identity.instanceIncarnation);
    await handle.finish("child", { status: "ok" }, await arm(handle, recreated));
    expect((await handle.get("child"))?.recovery).toBeUndefined();
  });
  it("requires exact orphan identity and retains unknown continuity without pre-provider rollback", async () => {
    const { root, identity, disk } = await crashedLinkedTurn();
    const model = { provider: "ollama", model: "review", reference: "ollama:review" };
    disk.choice.pending.route = { ...disk.choice.pending.route, model, effort: "high" };
    disk.recovery = { turnToken: randomUUID(), sequence: 7, reason: "timeout", continuity: "retained", certifiedTimeout: true };
    disk.preProvider.recovery = disk.recovery;
    const question = { question: "Which scope?" }; disk.pendingQuestion = question;
    await writeJsonAtomic(resolve(subagentConversationRoot(root, "conversation"), "instances.json"), { version: 2, records: [disk] }, true);
    let returnedIdentity: SubagentOwnerIdentity = { ...identity, instanceIncarnation: randomUUID() };
    const handle = await createSubagentInstanceRegistry({ root, retireSession: async () => {}, authorizeRecovery: async () => true,
      resolveOwner: async () => ({ state: "orphaned", identity: returnedIdentity }) }).open("conversation");
    await expect(handle.close("child")).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    returnedIdentity = identity;
    const recovered = await handle.get("child");
    expect(recovered).toMatchObject({ status: "awaiting_reply", pendingQuestion: question,
      choiceRoute: { model, effort: "high" }, recovery: { turnToken: identity.turnToken, sequence: 1, reason: "settlement_unknown", continuity: "unknown" } });
    expect(recovered?.recovery).not.toHaveProperty("certifiedTimeout");
    expect(recovered).not.toHaveProperty("activeTurn");
    const stored = JSON.parse(await readFile(resolve(subagentConversationRoot(root, "conversation"), "instances.json"), "utf8")).records[0];
    expect(stored).not.toHaveProperty("preProvider"); expect(stored).not.toHaveProperty("ownerLink");
    expect(stored.recoveryBinding).not.toEqual(disk.recoveryBinding);
    expect(await handle.inspect("child")).toMatchObject({ status: "structured_job_recovery_unavailable", recovery: { continuity: "unknown" } });
    await expect(handle.begin("child")).rejects.toMatchObject({ code: "subagent_recovery_required" });
    await handle.close("child");
  });

  it("treats an old released certificate as a no-op against a newer active replacement", async () => {
    const root = await mkdtemp(resolve(process.cwd(), ".registry-certificate-noop-")); roots.push(root);
    const storeRoot = resolve(root, "jobs"); const oldJob = randomUUID();
    let proof: SubagentOwnerResolution = { state: "unavailable" };
    const registry = createSubagentInstanceRegistry({ root, retireSession: async () => {},
      ownerForReservation: (jobId) => ({ jobId, storeRoot }), resolveOwner: async () => proof });
    const handle = await registry.open("conversation");
    const created = await handle.create({ ...spec, claim: { ...spec.claim, reservation: oldJob } });
    await arm(handle, await handle.begin("child", oldJob, undefined, undefined, spec.claim));
    const identity: SubagentOwnerIdentity = { conversationId: "conversation", instanceId: "child", instanceIncarnation: created.incarnation!,
      turnToken: oldJob, jobId: oldJob, storeRoot };
    const publication = { identity, sequence: 1, disposition: { status: "ok" as const, continuity: "retained" as const }, released: true,
      outcome: { status: "ok" as const, usage: { costUsd: null, knownCostUsd: 2 } } };
    await handle.publishOwned("intent", publication); await handle.publishOwned("confirm", publication);
    await handle.publishOwned("confirm", publication);
    expect(await handle.get("child")).toMatchObject({ turns: 1, usage: { costUsd: null, knownCostUsd: 2 } });
    proof = { state: "released", identity, sequence: 1, continuity: "retained", receiptRecorded: true };
    await handle.publishOwned("finalize", publication); await handle.publishOwned("acknowledge", publication);
    await handle.close("child"); const replacement = await start(handle, spec);
    expect(replacement.incarnation).not.toBe(identity.instanceIncarnation);
    await expect(handle.publishOwned("acknowledge", publication)).resolves.toBeUndefined();
    expect(await handle.get("child")).toMatchObject({ incarnation: replacement.incarnation, status: "running", activeTurn: replacement.activeTurn });
    await handle.finish("child", { status: "ok" }, replacement.activeTurn!.token);
  });
  it("fails creation closed when retained history cannot be indexed, even without a registry record", async () => {
    const root = await mkdtemp(resolve(process.cwd(), ".registry-index-")); roots.push(root);
    const index = vi.fn(async () => "unavailable" as const);
    const retireSession = vi.fn(async () => {});
    const handle = await createSubagentInstanceRegistry({ root, retireSession, checkOwnerIndex: index }).open("conversation");
    await expect(handle.create(spec)).rejects.toMatchObject({ code: "subagent_owner_unavailable" });
    expect(index).toHaveBeenCalledWith("conversation", []);
    expect(retireSession).not.toHaveBeenCalled();
    expect(await handle.list()).toEqual([]);
  });
  it("persists a minimal foreground loss reason without inventing command ownership", async () => {
    const root = await mkdtemp(resolve(process.cwd(), ".registry-foreground-")); roots.push(root);
    const handle = await createSubagentInstanceRegistry({ root, retireSession: async () => {} }).open("conversation");
    const active = await start(handle, spec);
    expect(active.activeTurn).toMatchObject({ kind: "foreground", settlementPending: true });
    await handle.finish("child", { status: "failed", failureKind: "session_continuity_lost" }, active.activeTurn!.token);
    expect((await handle.get("child"))?.recovery).toMatchObject({ reason: "session_continuity_lost", continuity: "lost" });
    await expect(handle.begin("child")).rejects.toMatchObject({ code: "subagent_recovery_required" });
    await handle.close("child");
  });
});
