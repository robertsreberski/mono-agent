import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  continuityGenerationId,
  continuityRecordId,
  ToolHistoryReader,
  ToolHistoryWriter,
  TOOL_HISTORY_DATABASE,
  TOOL_HISTORY_DIRECTORY,
  TOOL_HISTORY_OWNER_DATABASE,
  type ContinuityPreparation,
  type ToolHistoryWriterOptions,
} from "@mono-agent/conversation";

const processIdentity = vi.hoisted(() => ({
  schema: "mono-agent.process-incarnation.v1" as const,
  bootSessionId: "test-boot",
  processStartId: "vitest-sessions",
}));

vi.mock("@mono-agent/conversation/process-incarnation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@mono-agent/conversation/process-incarnation")>(),
  currentProcessIncarnation: async () => processIdentity,
  isSameProcessIncarnation: () => true,
  isProcessIncarnationLive: () => true,
}));

import { loadAppCoreConfig, resolveAppSessionsRoot, resolveAppSessionsRootSetting } from "../composition/app-config.js";
import { resolveConversationStatePurgeRoots } from "../conversation-admin/conversation-state-roots.js";
import { acquireAgentRootOwnership, agentRootLeasePath } from "../durable-state/agent-root-coordinator.js";
import {
  loadProcessJobsRootRegistryProtection,
  processJobsRootRegistryPaths,
  registerProcessJobsRoot,
} from "../process-jobs/process-jobs-root-registry.js";
import { formatConversationStatePurgeResult, runForceRestart } from "../cli/commands/cli-background-command.js";
import { assertClearSessionsPreflight } from "../composition/configured-sessions-root.js";
import {
  assertClearSessionsRecoveryResolved,
  clearSessionsRegistryRoot,
  purgeConversationState,
} from "../conversation-admin/sessions.js";

let dir: string;
const STORAGE_TEST_PERSISTENCE_CEILING_MS = 5_000;

// Match the harness storage-test ceiling: this test asserts durable history
// accounting, not the production 250 ms host-wait timing contract.
async function openStorageTestWriter(options: ToolHistoryWriterOptions): Promise<ToolHistoryWriter> {
  return await ToolHistoryWriter.open({
    ...options,
    persistenceCeilingMs: STORAGE_TEST_PERSISTENCE_CEILING_MS,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sessions-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeConfig(json: unknown): Promise<string> {
  const configPath = join(dir, "mono-agent.config.json");
  await writeFile(configPath, JSON.stringify(json));
  return configPath;
}

// A config the runtime can load; the default store is purged only under one.
function agentConfig(extra: { readonly runtime?: Record<string, unknown> } & Record<string, unknown> = {}): Record<string, unknown> {
  return { ...extra, runtime: { model: "anthropic:claude-sonnet-4-6", ...extra.runtime }, context: { identityPath: "./IDENTITY.md" } };
}

async function createDefaultStore(): Promise<string> {
  const { JsonlSessionRepo } = await import("@mono-agent/turn/engine");
  const root = join(dir, ".mono-agent", "sessions");
  const repo = new JsonlSessionRepo({ sessionsRoot: root });
  const session = await repo.create({ id: "fictional-default-store" });
  await session.appendMessage({ role: "user", content: "Fictional request.", timestamp: 1 });
  await session.sync(); await session.close(); await repo.close();
  return root;
}

function inputFor(configPath: string, env: Record<string, string | undefined> = {}) {
  return { env, cwd: dir, configPath };
}

describe("resolveAppSessionsRoot", () => {
  it("defaults continuous sessions to the agent-local store, like the runtime", async () => {
    const configPath = await writeConfig({ runtime: { model: "x:y" } });
    expect(await resolveAppSessionsRoot(inputFor(configPath))).toBe(join(dir, ".mono-agent", "sessions"));
    expect(await resolveAppSessionsRootSetting(inputFor(configPath))).toEqual({ root: join(dir, ".mono-agent", "sessions"), implicit: true });
  });

  it("returns undefined for memory-only sessions (false or per-message without a path)", async () => {
    for (const session of [{ root: false }, { mode: "per-message" }, { mode: "per-message", root: false }]) {
      const configPath = await writeConfig({ runtime: { model: "x:y", session } });
      expect(await resolveAppSessionsRoot(inputFor(configPath)), JSON.stringify(session)).toBeUndefined();
    }
  });

  it("rejects blank or non-path roots instead of granting deletion authority", async () => {
    for (const root of ["", " ", true, 3, {}]) {
      const configPath = await writeConfig({ runtime: { model: "x:y", session: { root } } });
      await expect(resolveAppSessionsRoot(inputFor(configPath)), JSON.stringify(root)).rejects.toMatchObject({
        code: "invalid_json", details: { path: "runtime.session.root" },
      });
    }
  });

  it("agrees with the loaded runtime config and the purge snapshot for every root form", async () => {
    await writeFile(join(dir, "IDENTITY.md"), "# Fictional\n");
    const cases = [undefined, { root: false }, { mode: "per-message" }, { root: "./state/sessions" }, { mode: "per-message", root: "./state/sessions" }];
    for (const session of cases) {
      const configPath = await writeConfig({ runtime: { model: "anthropic:claude-sonnet-4-6", ...(session === undefined ? {} : { session }) },
        context: { identityPath: "./IDENTITY.md" } });
      const loaded = (await loadAppCoreConfig({ cwd: dir, configPath, env: {} })).runtime.session;
      // A stale environment override never changes the JSON-only rule.
      const raw = await resolveConversationStatePurgeRoots(inputFor(configPath, { MONO_AGENT_PI_SESSIONS_ROOT: "./from-env" }));
      const snapshot = await resolveConversationStatePurgeRoots(inputFor(configPath), { json: JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown> });
      for (const roots of [raw, snapshot]) {
        expect(roots.sessions, JSON.stringify(session)).toBe(loaded.root);
        expect(roots.sessionsImplicit === true, JSON.stringify(session)).toBe(loaded.implicitRoot === true);
      }
    }
  });

  it("resolves runtime.session.root relative to cwd", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } }, providers: { piNative: {} } });
    expect(await resolveAppSessionsRoot(inputFor(configPath))).toBe(join(dir, ".mono-agent", "sessions"));
  });

  it("ignores a stale MONO_AGENT_PI_SESSIONS_ROOT env override in favor of the config file", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./from-config" } }, providers: { piNative: {} } });
    const root = await resolveAppSessionsRoot(inputFor(configPath, { MONO_AGENT_PI_SESSIONS_ROOT: "./from-env" }));
    expect(root).toBe(join(dir, "from-config"));
  });

  it.each([undefined, ".mono-agent/new-sessions"])("rejects the old raw config key even with replacement=%s", async (replacement) => {
    const configPath = await writeConfig({ providers: { piNative: { piSessionsRoot: "old" } },
      runtime: { session: { root: replacement } } });
    await expect(resolveAppSessionsRoot(inputFor(configPath))).rejects.toThrow(
      "providers.piNative.piSessionsRoot was renamed to runtime.session.root; move the value there");
  });

  it("refuses the old sessions root even when it is not the first migration diagnostic", async () => {
    const configPath = await writeConfig({
      runtime: { permissionMode: "old" }, providers: { piNative: { piSessionsRoot: "old" } },
    });
    await expect(resolveAppSessionsRoot(inputFor(configPath))).rejects.toMatchObject({
      details: { path: "runtime.permissionMode", paths: ["runtime.permissionMode", "providers.piNative.piSessionsRoot"] },
    });
  });

  it("names the replacement key when validate and startup load the old key", async () => {
    const configPath = await writeConfig({ providers: { piNative: { piSessionsRoot: "./.mono-agent/sessions" } } });
    const load = loadAppCoreConfig({ cwd: dir, configPath, env: {} });
    await expect(load).rejects.toThrow(
      "providers.piNative.piSessionsRoot was renamed to runtime.session.root; move the value there");
    await expect(loadAppCoreConfig({ cwd: dir, configPath, env: {} })).rejects.not.toThrow("unknown key");
  });

  it("returns undefined (does not throw) when the config file is malformed", async () => {
    const configPath = join(dir, "mono-agent.config.json");
    await writeFile(configPath, "{ not valid json");
    expect(await resolveAppSessionsRoot(inputFor(configPath))).toBeUndefined();
  });
});

describe("purgeConversationState session accounting", () => {
  it("is a no-op when sessions are in-memory (root opted out)", async () => {
    const configPath = await writeConfig({ runtime: { model: "x:y", session: { root: false } } });
    // An opted-out agent never claims the default location, even when it exists.
    const unrelated = join(dir, ".mono-agent", "sessions", "notes.txt");
    await mkdir(join(unrelated, ".."), { recursive: true });
    await writeFile(unrelated, "fictional operator notes");
    const result = (await purgeConversationState(inputFor(configPath))).sessions;
    expect(result).toEqual({ removed: false, files: 0 });
    expect(await readFile(unrelated, "utf8")).toBe("fictional operator notes");
  });

  it("is a no-op for the default root before the first startup and creates nothing there", async () => {
    // Even a config the runtime cannot load needs no authority over an absent root.
    for (const json of [{}, { runtime: { model: "x:y" } }, agentConfig()]) {
      const configPath = await writeConfig(json);
      const result = (await purgeConversationState(inputFor(configPath))).sessions;
      expect(result).toEqual({ root: join(dir, ".mono-agent", "sessions"), removed: false, files: 0 });
      await expect(lstat(join(dir, ".mono-agent", "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("purges a default root that holds a real session store, including staged journals", async () => {
    const configPath = await writeConfig(agentConfig());
    const root = await createDefaultStore();
    await writeFile(join(root, "journals", `${"a".repeat(64)}.jsonl.importing`), "Fictional staging.", { mode: 0o600 });
    await expect(assertClearSessionsPreflight(inputFor(configPath))).resolves.toBeUndefined();
    const result = (await purgeConversationState(inputFor(configPath))).sessions;
    expect(result).toMatchObject({ root, removed: true, files: 1 });
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  const refusals = [
    { kind: "unrelated files", message: /already contains keep\.jsonl/u },
    { kind: "catalogue beside unrelated files", message: /already contains keep\.jsonl/u },
    { kind: "unrelated file in a store directory", message: /already contains journals\/keep\.jsonl/u },
    { kind: "symlinked root", message: /real directory/u },
    { kind: "artifacts overlap", message: /Default sessions root .* overlaps artifacts\.dir/u },
    { kind: "workspace inside the store", message: /Default sessions root .* overlaps runtime\.workspace/u },
    { kind: "memory inside the store", message: /Default sessions root .* overlaps memory\.path/u },
    { kind: "workspace aliased into the store", message: /Default sessions root .* overlaps runtime\.workspace/u },
    { kind: "config the runtime cannot load", message: /context\.identityPath is required/u },
  ] as const;
  it.each(refusals)("refuses to purge a default root with $kind before and after the stop, deleting nothing", async ({ kind, message }) => {
    const root = join(dir, ".mono-agent", "sessions");
    const elsewhere = join(dir, "elsewhere");
    await mkdir(elsewhere, { recursive: true });
    await writeFile(join(elsewhere, "keep.jsonl"), "fictional evidence");
    await mkdir(join(dir, ".mono-agent"), { recursive: true });
    if (kind === "symlinked root") await symlink(elsewhere, root);
    else if (kind === "unrelated files") {
      await mkdir(root);
      await writeFile(join(root, "keep.jsonl"), "fictional evidence");
    } else {
      await createDefaultStore();
      const keep = kind === "unrelated file in a store directory" ? join(root, "journals", "keep.jsonl")
        : kind === "catalogue beside unrelated files" ? join(root, "keep.jsonl")
          : join(root, "work", "keep.jsonl");
      await mkdir(join(keep, ".."), { recursive: true });
      await writeFile(keep, "fictional evidence");
    }
    if (kind === "workspace aliased into the store") await symlink(join(root, "work"), join(dir, "work-link"));
    const extra = kind === "artifacts overlap" ? { artifacts: { dir: "./.mono-agent" } }
      : kind === "workspace inside the store" ? { runtime: { workspace: "./.mono-agent/sessions/work" } }
        : kind === "workspace aliased into the store" ? { runtime: { workspace: "./work-link" } }
          : kind === "memory inside the store" ? { memory: { mode: "lite", path: "./.mono-agent/sessions/work" } } : {};
    const configPath = await writeConfig(kind === "config the runtime cannot load" ? { runtime: { model: "x:y" } } : agentConfig(extra));
    const history = join(dir, ".mono-agent", "history", "fixture.history.json");
    await mkdir(join(history, ".."), { recursive: true });
    await writeFile(history, "fictional history");
    // Pre-stop check from the CLI, then the purge's own frozen-snapshot check.
    await expect(assertClearSessionsPreflight(inputFor(configPath))).rejects.toThrow(message);
    const afterValidation = vi.fn();
    await expect(purgeConversationState(inputFor(configPath), { hooks: { afterValidation } })).rejects.toThrow(message);
    expect(afterValidation).not.toHaveBeenCalled();
    const kept = kind === "symlinked root" ? join(elsewhere, "keep.jsonl")
      : kind === "unrelated files" || kind === "catalogue beside unrelated files" ? join(root, "keep.jsonl")
        : kind === "unrelated file in a store directory" ? join(root, "journals", "keep.jsonl") : join(root, "work", "keep.jsonl");
    expect(await readFile(kept, "utf8")).toBe("fictional evidence");
    expect(await readFile(history, "utf8")).toBe("fictional history");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it("refuses an absent default root whose loadable config overlaps it, before the stop and the purge", async () => {
    // Startup would refuse this config, so the reset must not clear history first.
    const configPath = await writeConfig(agentConfig({ runtime: { workspace: "./.mono-agent/sessions/work" } }));
    const history = join(dir, ".mono-agent", "history", "fixture.history.json");
    await mkdir(join(history, ".."), { recursive: true });
    await writeFile(history, "fictional history");
    await expect(assertClearSessionsPreflight(inputFor(configPath))).rejects.toThrow(/overlaps runtime\.workspace/u);
    await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(/overlaps runtime\.workspace/u);
    expect(await readFile(history, "utf8")).toBe("fictional history");
    await expect(lstat(join(dir, ".mono-agent", "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
    // A partial config with no store on disk keeps the existing reset contract.
    await writeConfig({ runtime: { workspace: "./.mono-agent/sessions/work" } });
    await expect(assertClearSessionsPreflight(inputFor(configPath))).resolves.toBeUndefined();
    await purgeConversationState(inputFor(configPath));
    await expect(readFile(history, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["afterValidation", "afterManifestPublished"] as const)(
    "rechecks default-root contents at %s and deletes nothing when a foreign file appears", async (hook) => {
      const configPath = await writeConfig(agentConfig());
      const root = join(dir, ".mono-agent", "sessions");
      await mkdir(root, { recursive: true });
      const history = join(dir, ".mono-agent", "history", "fixture.history.json");
      await mkdir(join(history, ".."), { recursive: true });
      await writeFile(history, "fictional history");
      const late = join(root, "late-notes.txt");
      // Same directory inode: only a content recheck can see the late file.
      await expect(purgeConversationState(inputFor(configPath), { hooks: { [hook]: async () => {
        await writeFile(late, "fictional late notes");
      } } })).rejects.toThrow(/already contains late-notes\.txt/u);
      expect(await readFile(late, "utf8")).toBe("fictional late notes");
      expect(await readFile(history, "utf8")).toBe("fictional history");
      // A manifest published before the refusal reconciles without touching the root.
      await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(/already contains late-notes\.txt/u);
      expect(await readFile(late, "utf8")).toBe("fictional late notes");
      await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
      await expect(assertClearSessionsRecoveryResolved(dir)).resolves.toBeUndefined();
    });

  it.each([true, false])("runs the restart --clear-sessions preflight before touching the service (store present=%s)", async (present) => {
    const configPath = await writeConfig(agentConfig({ runtime: { workspace: "./.mono-agent/sessions/work" } }));
    if (present) await createDefaultStore();
    const touched: PropertyKey[] = [];
    const deps = new Proxy({}, { get: (_target, key) => { touched.push(key); throw new Error("fictional service touched"); } });
    const target = { cwd: dir, configPath } as Parameters<typeof runForceRestart>[0];
    await expect(runForceRestart(target, deps as Parameters<typeof runForceRestart>[1], {})).rejects.toMatchObject({
      details: { reason: "default_root_unsafe" },
    });
    expect(touched).toEqual([]);
    // An eligible store passes the preflight and only then reaches the service layer.
    await writeConfig(agentConfig());
    await expect(runForceRestart(target, deps as Parameters<typeof runForceRestart>[1], {})).rejects.toThrow();
    expect(touched.length).toBeGreaterThan(0);
  });

  it("removes the sessions store and counts the nested jsonl files", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } }, providers: { piNative: {} } });
    const root = join(dir, ".mono-agent", "sessions");
    // The runtime nests session files under a per-workspace subdirectory.
    const workspaceDir = join(root, "--workspace--");
    await mkdir(workspaceDir, { recursive: true });
    await writeFile(join(workspaceDir, "a.jsonl"), "{}\n");
    await writeFile(join(workspaceDir, "b.jsonl"), "{}\n");
    await writeFile(join(workspaceDir, "notes.txt"), "ignored — not a session file");

    const result = (await purgeConversationState(inputFor(configPath))).sessions;

    expect(result.removed).toBe(true);
    expect(result.root).toBe(root);
    expect(result.files).toBe(2);
    await expect(stat(root)).rejects.toThrow();
  });

  it("rejects old-key purge config before deleting any continuity store", async () => {
    const configPath = await writeConfig({ providers: { piNative: { piSessionsRoot: ".mono-agent/sessions" } } });
    const paths = ["sessions/mono-v2/evidence.jsonl", "history/conversation.history.json",
      "subagents/instances.json", "acp-sessions/authorization.json"];
    for (const name of paths) {
      const path = join(dir, ".mono-agent", name);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "fictional evidence");
    }
    const afterValidation = vi.fn();
    await expect(purgeConversationState(inputFor(configPath), { hooks: { afterValidation } })).rejects.toThrow(
      "providers.piNative.piSessionsRoot was renamed to runtime.session.root; move the value there");
    expect(afterValidation).not.toHaveBeenCalled();
    for (const name of paths) expect(await readFile(join(dir, ".mono-agent", name), "utf8")).toBe("fictional evidence");
  });

  it("keeps the existing recovery-manifest discriminator independent of the Sessions display label", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: ".mono-agent/sessions" } } });
    const root = join(dir, ".mono-agent", "sessions"); await mkdir(root, { recursive: true });
    await writeFile(join(root, "fixture.jsonl"), "fictional evidence");
    await expect(purgeConversationState(inputFor(configPath), { hooks: { afterRootQuarantined: () => {
      throw new Error("fictional interruption");
    } } })).rejects.toThrow("fictional interruption");
    const registry = clearSessionsRegistryRoot(dir), names = (await readdir(registry)).filter((name) => name.endsWith(".json"));
    expect(names).toHaveLength(1);
    // A wire discriminator is not a public config alias; existing interrupted purges must remain recoverable.
    expect(JSON.parse(await readFile(join(registry, names[0]!), "utf8")).kind).toBe("Pi provider sessions");
    await purgeConversationState(inputFor(configPath));
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses pre-release roots during purge without deleting session evidence", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } } });
    const root = join(dir, ".mono-agent", "sessions"), old = join(root, "mono-v2");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "evidence.jsonl"), "fictional evidence");
    await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(`Sessions root contains ${old}, written by a pre-release build; restore a backup or remove it`);
    expect(await readFile(join(old, "evidence.jsonl"), "utf8")).toBe("fictional evidence");
    expect(await readdir(root)).toEqual(["mono-v2"]);
  });

  it.each([false, true])("purges all session artifacts but counts only published journals (quarantine recovery=%s)", async (recover) => {
    const { JsonlSessionRepo } = await import("@mono-agent/turn/engine");
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } }, providers: { piNative: {} } });
    const root = join(dir, ".mono-agent", "sessions");
    const repo = new JsonlSessionRepo({ sessionsRoot: root });
    const session = await repo.create({ id: "fictional-published" });
    await session.appendMessage({ role: "user", content: "Fictional request.", timestamp: 1 });
    await session.sync(); await session.close();
    await mkdir(join(root, "aliases"), { mode: 0o700 });
    await writeFile(join(root, "aliases", "fictional.json"), '{"journalId":"fictional-staging"}', { mode: 0o600 });
    await writeFile(join(root, "journals", "fictional-staging.jsonl.importing"), "Fictional staging.", { mode: 0o600 });
    await writeFile(join(root, "journals", "fictional-staging.jsonl.creating"), "Fictional incomplete header.", { mode: 0o600 });
    let quarantine = "";
    if (recover) {
      await expect(purgeConversationState(inputFor(configPath), { hooks: { afterRootQuarantined: (path) => {
        quarantine = path; throw new Error("fictional quarantine interruption");
      } } })).rejects.toThrow("quarantine interruption");
      expect(await readdir(join(quarantine, "locks"))).toContain("catalog.sqlite");
      expect(await readdir(join(quarantine, "journals"))).toContain("fictional-staging.jsonl.importing");
    }
    const result = await purgeConversationState(inputFor(configPath));
    expect(result.sessions.files).toBe(recover ? 0 : 1);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    if (recover) await expect(stat(quarantine)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(repo.create({ id: "fictional-late" })).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([false, true])("operator whole-root wipe removes v4 chain journals and switch storage (recovery=%s)", async (recover) => {
    const { JsonlSessionRepo } = await import("@mono-agent/turn/engine");
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } }, providers: { piNative: {} }, artifacts: { dir: "./.mono-agent/artifacts" } });
    const nativeRoot = join(dir, ".mono-agent", "sessions"), historyRoot = join(dir, ".mono-agent", "history");
    const id = "fictional-purge-owner", rootId = "1".repeat(64);
    const coordinates = { historyBucket: id, ownerKey: id, rootId, version: 1 as const };
    const authority = { ...coordinates, authorityId: createHash("sha256").update(JSON.stringify(coordinates)).digest("hex") };
    const repo = new JsonlSessionRepo({ sessionsRoot: nativeRoot }), chain = [];
    let predecessorJournalId: string | null = null;
    for (const [ordinal, epoch] of ["a".repeat(64), "b".repeat(64)].entries()) {
      const handleId = createHash("sha256").update("mono-agent-provider-session-v2\0").update(id).update("\0").update(epoch).digest("hex");
      const session = await repo.create({ id: handleId, hostAuthority: authority, assertOwned: async () => {} });
      await session.appendMessage({ role: "user", content: "Fictional chain evidence.", timestamp: 17 }); await session.sync();
      chain.push({ journalId: session.metadata.journalId, epoch, ordinal, handleId, predecessorJournalId, ownerKey: id, historyBucket: id,
        sourceTipId: session.tip ?? null, sourceSeq: session.seq, sourceDigest: "3".repeat(64), provenance: { provider: "faux", api: "faux-api", model: ordinal ? "B" : "A", account: null } });
      predecessorJournalId = session.metadata.journalId; await session.close();
    }
    await repo.close(); await mkdir(join(historyRoot, ".model-switches"), { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update("mono-agent-history-v1\0").update(id).digest("hex");
    await writeFile(join(historyRoot, `${key}.history.json`), JSON.stringify({ version: 4, conversationId: id, messages: [],
      providerSession: { epoch: chain[1]!.epoch, revision: 0, modelKey: "faux:B" }, native: { authority, chain, projection: null } }), { mode: 0o600 });
    await writeFile(join(historyRoot, ".native-history-root.json"), JSON.stringify({ version: 1, kind: "native-history", rootId }), { mode: 0o600 });
    // Whole-root deletion covers immutable artifacts and uncommitted/crash state,
    // without attempting to authorize a per-owner roll-forward or repair first.
    await writeFile(join(historyRoot, ".model-switches", `${key}.${"4".repeat(64)}.${"5".repeat(64)}.handoff.json`), "Fictional retained handoff bytes.", { mode: 0o600 });
    await writeFile(join(historyRoot, ".model-switches", `${key}.${"4".repeat(64)}.${"6".repeat(32)}.state.json`), "Fictional crash state bytes.", { mode: 0o600 });
    const quarantines: string[] = [];
    if (recover) await expect(purgeConversationState(inputFor(configPath), { hooks: { afterRootQuarantined: (path) => {
      quarantines.push(path); throw new Error("Fictional v4 operator wipe interruption");
    } } })).rejects.toThrow("operator wipe interruption");
    await purgeConversationState(inputFor(configPath));
    await expect(stat(nativeRoot)).rejects.toMatchObject({ code: "ENOENT" }); await expect(stat(historyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    for (const path of quarantines) await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    for (const segment of chain) await expect(readFile(join(nativeRoot, "journals", `${segment.journalId}.jsonl`))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("is a no-op when the configured store does not exist on disk yet", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } }, providers: { piNative: {} } });
    const result = (await purgeConversationState(inputFor(configPath))).sessions;
    expect(result.removed).toBe(false);
    expect(result.files).toBe(0);
  });
});

describe("purgeConversationState history accounting", () => {
  it("removes only the history root beside the JSON-configured artifact directory", async () => {
    const configPath = await writeConfig({ artifacts: { dir: "./env-artifacts" } });
    const root = join(dir, "history");
    const memoryRoot = join(dir, "memory");
    await mkdir(join(root, ".locks"), { recursive: true });
    await mkdir(memoryRoot, { recursive: true });
    await writeFile(join(root, "a.history.json"), "{}\n");
    await writeFile(join(root, "b.history.json"), "{}\n");
    await writeFile(join(root, ".locks", "root.sqlite"), "lock");
    await writeFile(join(memoryRoot, "memory.md"), "durable fact\n");

    const { history: result } = await purgeConversationState(inputFor(configPath, {
      MONO_AGENT_ARTIFACT_DIR: join(dir, "stale-env-artifacts"),
    }));

    expect(result).toEqual({
      root,
      removed: true,
      messageHistory: { files: 2, bytes: 6 },
      toolHistory: { files: 0, bytes: 0, countsKnown: true, calls: 0, records: 0, tombstones: 0 },
    });
    await expect(stat(root)).rejects.toThrow();
    await expect(readFile(join(memoryRoot, "memory.md"), "utf8")).resolves.toBe("durable fact\n");
  });

  it("is a no-op when the configured history store does not exist", async () => {
    const configPath = await writeConfig({ artifacts: { dir: "./.mono-agent/artifacts" } });
    const result = (await purgeConversationState(inputFor(configPath))).history;
    expect(result).toEqual({
      root: join(dir, ".mono-agent", "history"),
      removed: false,
      messageHistory: { files: 0, bytes: 0 },
      toolHistory: { files: 0, bytes: 0, countsKnown: true, calls: 0, records: 0, tombstones: 0 },
    });
  });

  it("reports message and tool-history counts and bytes separately before removing both stores", async () => {
    const configPath = await writeConfig({ artifacts: { dir: "./.mono-agent/artifacts" } });
    const root = join(dir, ".mono-agent", "history");
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(join(root, "conversation.history.json"), "{}\n");
    const writer = await openStorageTestWriter({ root });
    await writer.persist({
      conversationId: "chat:42",
      logicalConversationId: "chat:42",
      runId: "prior-run",
      isolated: false,
    }, { phase: "invocation", toolCallId: "call-1", toolName: "Read", arguments: { path: "README.md" } });
    await writer.persist({
      conversationId: "chat:42",
      logicalConversationId: "chat:42",
      runId: "prior-run",
      isolated: false,
    }, { phase: "result", toolCallId: "call-1", state: "success", content: "ok" });
    await writer.close();

    const result = (await purgeConversationState(inputFor(configPath))).history;
    expect(result.messageHistory).toEqual({ files: 1, bytes: 3 });
    expect(result.toolHistory).toMatchObject({
      files: 2,
      bytes: expect.any(Number),
      countsKnown: true,
      calls: 1,
      records: 2,
      tombstones: 0,
    });
    // A v2 sidecar is reported exactly as before: no continuity accounting.
    expect(result.toolHistory).not.toHaveProperty("continuity");
    expect(result.toolHistory.bytes).toBeGreaterThan(0);
    await expect(stat(root)).rejects.toThrow();
  });

  it("counts v3 continuity rows, pins and gaps, then removes every continuity table with the sidecar", async () => {
    const configPath = await writeConfig({ artifacts: { dir: "./.mono-agent/artifacts" } });
    const root = join(dir, ".mono-agent", "history");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const writer = await openStorageTestWriter({ root, continuityEnabled: true });
    const toolBinding = { conversationId: "web:alpha", logicalConversationId: "web:alpha", runId: "prior-run", isolated: false } as const;
    await writer.persist(toolBinding, { phase: "invocation", toolCallId: "call-1", toolName: "Read", arguments: { path: "README.md" } });
    await writer.persist(toolBinding, { phase: "result", toolCallId: "call-1", state: "success", content: "ok" });
    const alpha = continuityFixture("web:alpha", ["Morgan chose the cobalt design.", "Avery agreed."]);
    await writer.prepareContinuity(alpha);
    await writer.commitContinuity({ generationId: alpha.generationId, conversationId: alpha.conversationId, canonicalDigest: alpha.afterDigest });
    await writer.pinContinuity({ logicalConversationId: "web:alpha", recordId: alpha.records[0]!.recordId, ownerKind: "summary", ownerId: "fictional-summary" });
    await writer.prepareContinuity(continuityFixture("web:beta", ["Unpublished fictional reply."]));
    const gamma = continuityFixture("web:gamma", ["Superseded fictional reply."]);
    await writer.prepareContinuity(gamma);
    await writer.reconcileContinuity({ conversationId: gamma.conversationId, canonicalDigest: sha256("web:gamma:advanced") });
    await writer.close();
    const purgeMarkers = [".continuity-purge-" + "a".repeat(64) + ".json", ".continuity-purge-" + "b".repeat(64) + ".json.applying", ".continuity-purge-" + "c".repeat(64) + ".json.tmp"];
    for (const marker of purgeMarkers) await writeFile(join(root, marker), "{invalid", { mode: 0o600 });
    const expectedRetainedBytes = ["Morgan chose the cobalt design.", "Avery agreed.", "Unpublished fictional reply."]
      .reduce((sum, text) => sum + Buffer.byteLength(text), 0);

    const result = await purgeConversationState(inputFor(configPath));

    expect(result.history.toolHistory).toMatchObject({
      countsKnown: true,
      calls: 1,
      records: 2,
      tombstones: 0,
      continuity: {
        records: 3,
        tombstones: 0,
        pins: 1,
        retainedBytes: expectedRetainedBytes,
        generations: 3,
        unresolvedGenerations: 1,
        abandonedGenerations: 1,
        degraded: false,
      },
    });
    expect(formatConversationStatePurgeResult(result)).toContain(
      `; continuity 3 records, 0 tombstones, 1 pins, ${String(expectedRetainedBytes)} retained text bytes, 3 generations (1 unresolved, 1 abandoned))`,
    );
    expect(formatConversationStatePurgeResult(result)).not.toMatch(/Morgan|Avery|Unpublished|Superseded|web:alpha/u);
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(root, ".locks", TOOL_HISTORY_OWNER_DATABASE))).rejects.toMatchObject({ code: "ENOENT" });
    for (const marker of purgeMarkers) await expect(stat(join(root, marker))).rejects.toMatchObject({ code: "ENOENT" });

    // A continuity-capable writer at the same configured root starts from an
    // empty store: no record, pin, prepared generation or gap survives.
    const reader = new ToolHistoryReader(root);
    const scope = { logicalConversationId: "web:alpha", currentConversationId: "web:alpha", currentRunId: "later-run" };
    expect(reader.searchContinuity(scope)).toEqual({ available: false, items: [] });
    const fresh = await openStorageTestWriter({ root, continuityEnabled: true });
    try {
      expect((await fresh.stats()).continuity).toMatchObject({ records: 0, generations: 0, prepared: 0, pins: 0, tombstones: 0, coverageGaps: 0, retainedBytes: 0 });
      expect(reader.searchContinuity(scope).items).toEqual([]);
      expect(reader.getContinuity({ ...scope, recordId: alpha.records[0]!.recordId }).status).toBe("unavailable");
      expect(reader.continuityGaps("web:gamma").total).toBe(0);
      expect(reader.protectedContinuityConversations()).toEqual([]);
    } finally {
      await fresh.close();
    }
  });

  it("reports continuity counts as unavailable rather than zero when the v3 sidecar cannot be read", async () => {
    const configPath = await writeConfig({ artifacts: { dir: "./.mono-agent/artifacts" } });
    const root = join(dir, ".mono-agent", "history");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const writer = await openStorageTestWriter({ root, continuityEnabled: true });
    const alpha = continuityFixture("web:alpha", ["Morgan chose the cobalt design."]);
    await writer.prepareContinuity(alpha);
    await writer.commitContinuity({ generationId: alpha.generationId, conversationId: alpha.conversationId, canonicalDigest: alpha.afterDigest });
    await writer.close();
    await writeFile(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE), "not a sqlite database");

    const result = await purgeConversationState(inputFor(configPath));

    expect(result.history.toolHistory.countsKnown).toBe(false);
    expect(result.history.toolHistory).not.toHaveProperty("continuity");
    expect(formatConversationStatePurgeResult(result)).toContain("record counts unavailable");
    expect(formatConversationStatePurgeResult(result)).not.toContain("continuity");
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Fictional continuity generation for one logical conversation. */
function continuityFixture(conversationId: string, texts: readonly string[]): ContinuityPreparation {
  return {
    generationId: continuityGenerationId(),
    conversationId,
    logicalConversationId: conversationId,
    beforeDigest: sha256(`${conversationId}:before`),
    afterDigest: sha256(`${conversationId}:after`),
    records: texts.map((text, sequence) => ({
      recordId: continuityRecordId(conversationId, `source-${String(sequence)}`),
      runId: "fiction-run",
      kind: "assistant" as const,
      sequence,
      text,
      provenance: "assistant" as const,
    })),
  };
}

describe("purgeConversationState process-root protection", () => {
  it.each([
    {
      name: "sessions",
      config: { runtime: { session: { root: "./.state/sessions" } }, providers: { piNative: {} } },
      retainedRoot: ".state/sessions",
      invoke: async (configPath: string) => (await purgeConversationState(inputFor(configPath))).sessions,
    },
    {
      name: "conversation history",
      config: { artifacts: { dir: "./.state/artifacts" } },
      retainedRoot: ".state/history",
      invoke: async (configPath: string) => (await purgeConversationState(inputFor(configPath))).history,
    },
    {
      name: "ACP authorizations",
      config: { artifacts: { dir: "./.state/artifacts" } },
      retainedRoot: ".state/acp-sessions",
      invoke: async (configPath: string) => (await purgeConversationState(inputFor(configPath))).acpSessions,
    },
  ])("refuses a retained-root overlap before inspecting or deleting $name", async ({
    config,
    retainedRoot,
    invoke,
  }) => {
    const configPath = await writeConfig(config);
    const root = join(dir, retainedRoot);
    const ownership = await seedRetainedProcessJobRoots([root]);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(join(root, "sentinel.txt"), "retained\n");

    try {
      await expect(invoke(configPath)).rejects.toThrow(
        "restart --clear-sessions overlaps retained process-job private state; nothing was deleted.",
      );
      await expect(readFile(join(root, "sentinel.txt"), "utf8")).resolves.toBe("retained\n");
      await expect(stat(processJobsRootRegistryPaths(dir).manifestPath)).resolves.toBeDefined();
    } finally {
      await releaseTestOwnership(ownership);
    }
  });
});

describe("purgeConversationState", () => {
  it("clear-sessions removes bound history fences and transcripts for every model", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },  artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} } });
    const sessionsRoot = join(dir, ".state/sessions");
    const historyRoot = join(dir, ".state/history");
    await mkdir(sessionsRoot, { recursive: true });
    await mkdir(join(historyRoot, ".locks"), { recursive: true });
    for (const name of ["base", "override"]) {
      await writeFile(join(sessionsRoot, `${name}.jsonl`), JSON.stringify({ type: "session", id: name }));
      await writeFile(join(historyRoot, `${name}.history.json`), JSON.stringify({ version: 2, conversationId: name,
        messages: [], providerSession: { epoch: "a".repeat(64), revision: 1, modelKey: `faux:${name}` } }));
    }
    await writeFile(join(historyRoot, ".locks/bound.dirty.json"), JSON.stringify({ version: 4,
      conversationKey: "a".repeat(64), logicalConversationKey: "a".repeat(64), epoch: "b".repeat(64),
      providerSessionId: "c".repeat(64), revision: 0, runIdDigest: "d".repeat(64), modelKey: "faux:override" }));
    const sentinel = join(dir, "unrelated.txt");
    await writeFile(sentinel, "preserved");
    const result = await purgeConversationState(inputFor(configPath));
    expect(result.sessions.removed).toBe(true);
    expect(result.history.removed).toBe(true);
    await expect(stat(sessionsRoot)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(historyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(sentinel, "utf8")).toBe("preserved");
  });

  it("refuses a dormant retained-root overlap before deleting any conversation state", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    const otherRetainedRoot = join(dir, ".private", "older-root");
    const ownership = await seedRetainedProcessJobRoots([otherRetainedRoot, historyRoot]);
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true, mode: 0o700 }),
      mkdir(acpSessionsRoot, { recursive: true }),
      mkdir(otherRetainedRoot, { recursive: true, mode: 0o700 }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
      writeFile(join(otherRetainedRoot, "record.json"), "older private state\n"),
    ]);

    try {
      await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(
        "restart --clear-sessions overlaps retained process-job private state; nothing was deleted.",
      );
      await expect(readFile(join(sessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("session\n");
      await expect(readFile(join(historyRoot, "conversation.history.json"), "utf8")).resolves.toBe("history\n");
      await expect(readFile(join(acpSessionsRoot, "authorization.json"), "utf8")).resolves.toBe("authorization\n");
      await expect(readFile(join(otherRetainedRoot, "record.json"), "utf8")).resolves.toBe("older private state\n");
      await expect(stat(processJobsRootRegistryPaths(dir).manifestPath)).resolves.toBeDefined();
    } finally {
      await releaseTestOwnership(ownership);
    }
  });

  it("preserves every non-overlapping retained root and its registry while clearing sessions", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    const retainedRoots = [join(dir, ".private", "a"), join(dir, ".private", "b")];
    const ownership = await seedRetainedProcessJobRoots(retainedRoots);
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
      ...retainedRoots.map(async (root) => await mkdir(root, { recursive: true, mode: 0o700 })),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
      ...retainedRoots.map(async (root, index) =>
        await writeFile(join(root, "record.json"), `private-${index}\n`)),
    ]);

    try {
      const result = await purgeConversationState(inputFor(configPath));
      expect(result.sessions.removed).toBe(true);
      expect(result.history.removed).toBe(true);
      expect(result.acpSessions.removed).toBe(true);
      await Promise.all(retainedRoots.map(async (root, index) =>
        await expect(readFile(join(root, "record.json"), "utf8")).resolves.toBe(`private-${index}\n`)));
      await expect(stat(processJobsRootRegistryPaths(dir).manifestPath)).resolves.toBeDefined();
    } finally {
      await releaseTestOwnership(ownership);
    }
  });

  it.each([
    ["the agent state parent", "./.mono-agent"],
    ["the default process-job state root", "./.mono-agent/process-jobs"],
  ])("protects stale unconfigured process-job state when sessions use %s", async (_name, configuredRoot) => {
    const configPath = await writeConfig({ runtime: { session: { root: configuredRoot } },
      artifacts: { dir: "./.mono-agent/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, configuredRoot);
    const historyRoot = join(dir, ".mono-agent", "history");
    const acpSessionsRoot = join(dir, ".mono-agent", "acp-sessions");
    const processJobsRoot = join(dir, ".mono-agent", "process-jobs");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
      mkdir(processJobsRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
      writeFile(join(processJobsRoot, "record.json"), "process-job\n"),
    ]);

    await expect(purgeConversationState(inputFor(configPath))).rejects.toMatchObject({
      code: "invalid_json",
      details: { path: "processJobs.stateDir", purgeRootKind: "Sessions" },
    });
    await expect(readFile(join(sessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(readFile(join(historyRoot, "conversation.history.json"), "utf8")).resolves.toBe("history\n");
    await expect(readFile(join(acpSessionsRoot, "authorization.json"), "utf8")).resolves.toBe("authorization\n");
    await expect(readFile(join(processJobsRoot, "record.json"), "utf8")).resolves.toBe("process-job\n");
  });

  it("rejects an overlapping process-job root before deleting any conversation state", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
      processJobs: { enabled: true, stateDir: "./.state/history" },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "{}\n"),
      writeFile(join(historyRoot, "process-job-record.json"), "{}\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "{}\n"),
    ]);

    await expect(purgeConversationState(inputFor(configPath))).rejects.toMatchObject({
      code: "invalid_json",
      details: { path: "processJobs.stateDir", purgeRootKind: "durable session/tool history" },
    });
    await expect(readFile(join(sessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("{}\n");
    await expect(readFile(join(historyRoot, "process-job-record.json"), "utf8")).resolves.toBe("{}\n");
    await expect(readFile(join(acpSessionsRoot, "authorization.json"), "utf8")).resolves.toBe("{}\n");
  });

  it("clears provider transcripts and active history while preserving long-term memory and run artifacts", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.mono-agent/sessions" } },
      artifacts: { dir: "./.mono-agent/artifacts" },
      providers: { piNative: {} },
      memory: { mode: "lite", path: "./.mono-agent/memory", writeMode: "append-host-summary" },
      processJobs: { enabled: true, stateDir: "./.mono-agent/process-jobs" },
    });
    const sessionsRoot = join(dir, ".mono-agent", "sessions");
    const historyRoot = join(dir, ".mono-agent", "history");
    const acpSessionsRoot = join(dir, ".mono-agent", "acp-sessions");
    const memoryRoot = join(dir, ".mono-agent", "memory");
    const artifactsRoot = join(dir, ".mono-agent", "artifacts");
    const processJobsRoot = join(dir, ".mono-agent", "process-jobs");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
      mkdir(memoryRoot, { recursive: true }),
      mkdir(artifactsRoot, { recursive: true }),
      mkdir(processJobsRoot, { recursive: true }),
    ]);
    await writeFile(join(sessionsRoot, "session.jsonl"), "{}\n");
    await writeFile(join(historyRoot, "conversation.history.json"), "{}\n");
    await writeFile(join(acpSessionsRoot, "authorization.json"), "{}\n");
    await writeFile(join(memoryRoot, "memory.md"), "keep memory\n");
    await writeFile(join(artifactsRoot, "run.summary.json"), "{}\n");
    await writeFile(join(processJobsRoot, "record.json"), "{}\n");

    const result = await purgeConversationState(inputFor(configPath));

    expect(result.sessions).toMatchObject({ root: sessionsRoot, removed: true, files: 1 });
    expect(result.history).toEqual({
      root: historyRoot,
      removed: true,
      messageHistory: { files: 1, bytes: 3 },
      toolHistory: { files: 0, bytes: 0, countsKnown: true, calls: 0, records: 0, tombstones: 0 },
    });
    expect(result.acpSessions).toEqual({ root: acpSessionsRoot, removed: true, files: 1 });
    await expect(stat(sessionsRoot)).rejects.toThrow();
    await expect(stat(historyRoot)).rejects.toThrow();
    await expect(stat(acpSessionsRoot)).rejects.toThrow();
    await expect(readFile(join(memoryRoot, "memory.md"), "utf8")).resolves.toBe("keep memory\n");
    await expect(readFile(join(artifactsRoot, "run.summary.json"), "utf8")).resolves.toBe("{}\n");
    await expect(readFile(join(processJobsRoot, "record.json"), "utf8")).resolves.toBe("{}\n");
  });

  it.skipIf(process.platform === "win32")("rejects a target swap after validation without deleting any root or outside sentinel", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const movedSessionsRoot = join(dir, ".state", "sessions-original");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    const outsideRoot = join(dir, "outside-target");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
      mkdir(outsideRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);

    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterValidation: async () => {
          await rename(sessionsRoot, movedSessionsRoot);
          await symlink(outsideRoot, sessionsRoot, "dir");
        },
      },
    })).rejects.toThrow(/real directory|changed after validation/u);
    await expect(readFile(join(movedSessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(readFile(join(historyRoot, "conversation.history.json"), "utf8")).resolves.toBe("history\n");
    await expect(readFile(join(acpSessionsRoot, "authorization.json"), "utf8")).resolves.toBe("authorization\n");
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
  });

  it.skipIf(process.platform === "win32")("rejects an ancestor swap after validation without partial deletion", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const stateRoot = join(dir, ".state");
    const movedStateRoot = join(dir, ".state-original");
    const sessionsRoot = join(stateRoot, "sessions");
    const historyRoot = join(stateRoot, "history");
    const acpSessionsRoot = join(stateRoot, "acp-sessions");
    const outsideRoot = join(dir, "outside-ancestor");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
      mkdir(join(outsideRoot, "sessions"), { recursive: true }),
      mkdir(join(outsideRoot, "history"), { recursive: true }),
      mkdir(join(outsideRoot, "acp-sessions"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);

    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterValidation: async () => {
          await rename(stateRoot, movedStateRoot);
          await symlink(outsideRoot, stateRoot, "dir");
        },
      },
    })).rejects.toThrow(/changed after validation/u);
    await expect(readFile(join(movedStateRoot, "sessions", "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(readFile(join(movedStateRoot, "history", "conversation.history.json"), "utf8")).resolves.toBe("history\n");
    await expect(readFile(join(movedStateRoot, "acp-sessions", "authorization.json"), "utf8")).resolves.toBe("authorization\n");
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
  });

  it("recovers an exact crash-after-rename quarantine on the next clear-sessions invocation", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
    ]);
    let quarantine = "";

    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterRootQuarantined: (path) => {
          quarantine = path;
          throw new Error("simulated crash after durable rename");
        },
      },
    })).rejects.toThrow(/simulated crash/u);
    await expect(readFile(join(quarantine, "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(assertClearSessionsRecoveryResolved(dir)).rejects.toThrow(/recovery is unresolved/u);

    const result = await purgeConversationState(inputFor(configPath));

    expect(result.sessions).toEqual({ root: sessionsRoot, removed: false, files: 0 });
    expect(result.history.removed).toBe(true);
    expect(result.acpSessions.removed).toBe(true);
    await expect(stat(quarantine)).rejects.toThrow();
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
    await expect(assertClearSessionsRecoveryResolved(dir)).resolves.toBeUndefined();
  });

  it("recovers a registered quarantine after the configured purge roots change", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const oldSessionsRoot = join(dir, ".old", "sessions");
    await mkdir(oldSessionsRoot, { recursive: true });
    await writeFile(join(oldSessionsRoot, "session.jsonl"), "old session\n");
    let quarantine = "";
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterRootQuarantined: (path) => {
          quarantine = path;
          throw new Error("simulated old-root crash");
        },
      },
    })).rejects.toThrow(/simulated old-root crash/u);

    const newSessionsRoot = join(dir, ".new", "sessions");
    await mkdir(newSessionsRoot, { recursive: true });
    await writeFile(join(newSessionsRoot, "session.jsonl"), "new session\n");
    await writeFile(configPath, JSON.stringify({ runtime: { session: { root: "./.new/sessions" } },
      artifacts: { dir: "./.new/artifacts" },
      providers: { piNative: {} },
    }));

    const result = await purgeConversationState(inputFor(configPath));

    expect(result.sessions).toEqual({ root: newSessionsRoot, removed: true, files: 1 });
    await expect(stat(quarantine)).rejects.toThrow();
    await expect(stat(newSessionsRoot)).rejects.toThrow();
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it.each([
    {
      name: "combined purge",
      invoke: async (configPath: string) => await purgeConversationState(inputFor(configPath)),
    },
  ])("$name reconciles an older quarantine before validating malformed current config", async ({ invoke }) => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const pending = await createPendingSessionsQuarantine(configPath, "malformed-current-config");
    await writeFile(configPath, "{ not valid json");

    await expect(invoke(configPath)).rejects.toThrow(/config is not valid JSON/u);

    await expect(stat(pending.quarantine)).rejects.toThrow();
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
    await expect(assertClearSessionsRecoveryResolved(dir)).resolves.toBeUndefined();
  });

  it.each([
    {
      name: "combined purge",
      invoke: async (configPath: string) => await purgeConversationState(inputFor(configPath)),
    },
  ])("$name refuses recovery when a pending path became a retained process root", async ({ invoke }) => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const pending = await createPendingSessionsQuarantine(configPath, "retained-recovery-path");
    const ownership = await seedRetainedProcessJobRoots([pending.originalRoot]);

    try {
      await expect(invoke(configPath)).rejects.toThrow(
        "restart --clear-sessions overlaps retained process-job private state; nothing was deleted.",
      );
      await expect(readFile(join(pending.quarantine, "session.jsonl"), "utf8")).resolves.toBe("old session\n");
      await expect(stat(pending.quarantine)).resolves.toBeDefined();
      await expect(assertClearSessionsRecoveryResolved(dir)).rejects.toThrow(/recovery is unresolved/u);
    } finally {
      await releaseTestOwnership(ownership);
    }
  });

  it.skipIf(process.platform === "win32")("standalone sessions recovery settles before rejecting an invalid replacement root", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const oldSessionsRoot = join(dir, ".old", "sessions");
    const outsideRoot = join(dir, "outside-standalone-sessions");
    const replacementRoot = join(dir, "replacement-sessions");
    await Promise.all([
      mkdir(oldSessionsRoot, { recursive: true }),
      mkdir(outsideRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(oldSessionsRoot, "session.jsonl"), "old session\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);
    let quarantine = "";
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterRootQuarantined: (path) => {
          quarantine = path;
          throw new Error("simulated standalone sessions crash");
        },
      },
    })).rejects.toThrow(/simulated standalone sessions crash/u);
    await symlink(outsideRoot, replacementRoot, "dir");
    await writeFile(configPath, JSON.stringify({ runtime: { session: { root: "./replacement-sessions" } },
      providers: { piNative: {} },
    }));

    await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(/must be a real directory/u);

    await expect(stat(quarantine)).rejects.toThrow();
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it.skipIf(process.platform === "win32")("standalone history recovery settles before replacement-root attestation", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const oldSessionsRoot = join(dir, ".old", "sessions");
    const outsideRoot = join(dir, "outside-standalone-history");
    const newArtifactParent = join(dir, ".new");
    const replacementHistoryRoot = join(newArtifactParent, "history");
    await Promise.all([
      mkdir(oldSessionsRoot, { recursive: true }),
      mkdir(outsideRoot, { recursive: true }),
      mkdir(newArtifactParent, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(oldSessionsRoot, "session.jsonl"), "old session\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);
    let quarantine = "";
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterRootQuarantined: (path) => {
          quarantine = path;
          throw new Error("simulated standalone history crash");
        },
      },
    })).rejects.toThrow(/simulated standalone history crash/u);
    await symlink(outsideRoot, replacementHistoryRoot, "dir");
    await writeFile(configPath, JSON.stringify({ artifacts: { dir: "./.new/artifacts" } }));

    await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(/must be a real directory/u);

    await expect(stat(quarantine)).rejects.toThrow();
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it("reconciles an old quarantine before rejecting a replacement root that contains the registry", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const oldSessionsRoot = join(dir, ".old", "sessions");
    const outsideRoot = join(dir, "outside-overlap-recovery");
    await Promise.all([
      mkdir(oldSessionsRoot, { recursive: true }),
      mkdir(outsideRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(oldSessionsRoot, "session.jsonl"), "old session\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);
    let quarantine = "";
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterRootQuarantined: (path) => {
          quarantine = path;
          throw new Error("simulated overlap-recovery crash");
        },
      },
    })).rejects.toThrow(/simulated overlap-recovery crash/u);
    await writeFile(configPath, JSON.stringify({
      artifacts: { dir: "./.mono-agent/clear-sessions-v1/artifacts" },
    }));

    await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(/registry must be disjoint/u);

    await expect(stat(quarantine)).rejects.toThrow();
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
    await expect(assertClearSessionsRecoveryResolved(dir)).resolves.toBeUndefined();
  });

  it("recovers a published manifest whose original root was never renamed", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const oldSessionsRoot = join(dir, ".old", "sessions");
    await mkdir(oldSessionsRoot, { recursive: true });
    await writeFile(join(oldSessionsRoot, "session.jsonl"), "old session\n");
    let manifest = "";
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterManifestPublished: (path) => {
          manifest = path;
          throw new Error("simulated pre-rename crash");
        },
      },
    })).rejects.toThrow(/simulated pre-rename crash/u);
    await expect(stat(manifest)).resolves.toBeDefined();
    await expect(readFile(join(oldSessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("old session\n");
    await writeFile(configPath, JSON.stringify({ artifacts: { dir: "./.new/artifacts" } }));

    await purgeConversationState(inputFor(configPath));

    await expect(stat(manifest)).rejects.toThrow();
    await expect(readFile(join(oldSessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("old session\n");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it("recovers a stale manifest after its quarantine was already deleted", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.old/sessions" } },
      artifacts: { dir: "./.old/artifacts" },
      providers: { piNative: {} },
    });
    const oldSessionsRoot = join(dir, ".old", "sessions");
    await mkdir(oldSessionsRoot, { recursive: true });
    await writeFile(join(oldSessionsRoot, "session.jsonl"), "old session\n");
    let removedQuarantine = "";
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterQuarantineRemoved: (path) => {
          removedQuarantine = path;
          throw new Error("simulated post-delete crash");
        },
      },
    })).rejects.toThrow(/simulated post-delete crash/u);
    await expect(stat(removedQuarantine)).rejects.toThrow();
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toHaveLength(1);
    await writeFile(configPath, JSON.stringify({ artifacts: { dir: "./.new/artifacts" } }));

    await purgeConversationState(inputFor(configPath));

    await expect(stat(oldSessionsRoot)).rejects.toThrow();
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it.skipIf(process.platform === "win32")("validates every pending manifest before deleting the first quarantine", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const outsideRoot = join(dir, "outside-multi-recovery");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(outsideRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);
    const quarantines: string[] = [];
    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterRootQuarantined: (path) => {
          quarantines.push(path);
          if (quarantines.length === 2) throw new Error("simulated two-manifest crash");
        },
      },
    })).rejects.toThrow(/simulated two-manifest crash/u);
    const [first, second] = quarantines as [string, string];
    const movedSecond = `${second}.attacker-moved`;
    await rename(second, movedSecond);
    await symlink(outsideRoot, second, "dir");

    await expect(purgeConversationState(inputFor(configPath))).rejects.toThrow(/non-directory or symbolic-link/u);

    await expect(readFile(join(first, "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(readFile(join(movedSecond, "conversation.history.json"), "utf8")).resolves.toBe("history\n");
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
    await expect(assertClearSessionsRecoveryResolved(dir)).rejects.toThrow(/recovery is unresolved/u);
  });

  it.skipIf(process.platform === "win32")("never follows or deletes a quarantine replacement symlink", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    const outsideRoot = join(dir, "outside-quarantine-swap");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
      mkdir(outsideRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
      writeFile(join(outsideRoot, "sentinel.txt"), "outside\n"),
    ]);
    let movedQuarantine = "";
    let swapped = false;

    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        beforeQuarantineRemoval: async (path) => {
          if (swapped) return;
          swapped = true;
          movedQuarantine = `${path}.attacker-moved`;
          await rename(path, movedQuarantine);
          await symlink(outsideRoot, path, "dir");
        },
      },
    })).rejects.toThrow(/changed|non-directory|symbolic-link/u);
    await expect(readFile(join(movedQuarantine, "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(readFile(join(outsideRoot, "sentinel.txt"), "utf8")).resolves.toBe("outside\n");
    await expect(assertClearSessionsRecoveryResolved(dir)).rejects.toThrow(/recovery is unresolved/u);
  });

  it("rejects an atomic config replacement after validation before deleting any root", async () => {
    const configPath = await writeConfig({ runtime: { session: { root: "./.state/sessions" } },
      artifacts: { dir: "./.state/artifacts" },
      providers: { piNative: {} },
    });
    const sessionsRoot = join(dir, ".state", "sessions");
    const historyRoot = join(dir, ".state", "history");
    const acpSessionsRoot = join(dir, ".state", "acp-sessions");
    await Promise.all([
      mkdir(sessionsRoot, { recursive: true }),
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(sessionsRoot, "session.jsonl"), "session\n"),
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
    ]);
    const replacement = join(dir, "replacement.config.json");

    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterValidation: async () => {
          await writeFile(replacement, JSON.stringify({ runtime: { session: { root: "./replacement/sessions" } },
            artifacts: { dir: "./replacement/artifacts" },
            providers: { piNative: {} },
          }));
          await rename(replacement, configPath);
        },
      },
    })).rejects.toThrow(/config changed after validation/u);
    await expect(readFile(join(sessionsRoot, "session.jsonl"), "utf8")).resolves.toBe("session\n");
    await expect(readFile(join(historyRoot, "conversation.history.json"), "utf8")).resolves.toBe("history\n");
    await expect(readFile(join(acpSessionsRoot, "authorization.json"), "utf8")).resolves.toBe("authorization\n");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });

  it("rejects a config that appears after its absence was validated", async () => {
    const configPath = join(dir, "missing.config.json");
    const historyRoot = join(dir, ".mono-agent", "history");
    const acpSessionsRoot = join(dir, ".mono-agent", "acp-sessions");
    await Promise.all([
      mkdir(historyRoot, { recursive: true }),
      mkdir(acpSessionsRoot, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(historyRoot, "conversation.history.json"), "history\n"),
      writeFile(join(acpSessionsRoot, "authorization.json"), "authorization\n"),
    ]);

    await expect(purgeConversationState(inputFor(configPath), {
      hooks: {
        afterValidation: async () => {
          await writeFile(configPath, JSON.stringify({
            artifacts: { dir: "./replacement/artifacts" },
          }));
        },
      },
    })).rejects.toThrow(/config changed after validation/u);
    await expect(readFile(join(historyRoot, "conversation.history.json"), "utf8")).resolves.toBe("history\n");
    await expect(readFile(join(acpSessionsRoot, "authorization.json"), "utf8")).resolves.toBe("authorization\n");
    await expect(readdir(clearSessionsRegistryRoot(dir))).resolves.toEqual([]);
  });
});

async function createPendingSessionsQuarantine(
  configPath: string,
  tag: string,
): Promise<{ readonly originalRoot: string; readonly quarantine: string }> {
  const originalRoot = join(dir, ".old", "sessions");
  await mkdir(originalRoot, { recursive: true, mode: 0o700 });
  await writeFile(join(originalRoot, "session.jsonl"), "old session\n");
  let quarantine = "";
  const failure = `simulated ${tag} crash`;
  await expect(purgeConversationState(inputFor(configPath), {
    hooks: {
      afterRootQuarantined: (path) => {
        quarantine = path;
        throw new Error(failure);
      },
    },
  })).rejects.toThrow(failure);
  if (quarantine.length === 0) throw new Error("test did not capture a quarantine path");
  return { originalRoot, quarantine };
}

async function seedRetainedProcessJobRoots(stateDirs: readonly string[]) {
  const homeDir = join(dir, ".test-home");
  await mkdir(homeDir, { recursive: true, mode: 0o700 });
  const ownership = await acquireAgentRootOwnership(dir, { homeDir });
  const snapshot = await loadProcessJobsRootRegistryProtection(ownership.agentRoot, ownership.agentRoot);
  ownership.coordinator.synchronizeGeneration(snapshot.generation);
  for (const stateDir of stateDirs) {
    const canonicalStateDir = join(ownership.agentRoot, stateDir.slice(dir.length + 1));
    await registerProcessJobsRoot({
      agentRoot: ownership.agentRoot,
      workspace: ownership.agentRoot,
      stateDir: canonicalStateDir,
      coordinator: ownership.coordinator,
    });
  }
  return { ownership, leasePath: agentRootLeasePath(ownership.agentRoot, homeDir) };
}

async function releaseTestOwnership(
  held: Awaited<ReturnType<typeof seedRetainedProcessJobRoots>>,
): Promise<void> {
  held.ownership.release();
  await vi.waitFor(async () => {
    await expect(lstat(held.leasePath)).rejects.toMatchObject({ code: "ENOENT" });
  }, { timeout: 2_000, interval: 10 });
}
