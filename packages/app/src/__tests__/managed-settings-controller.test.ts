import "./settings-probe-recorder.js";
import { captureSettingsTriggerInputs } from "../setup/settings-trigger-inputs.js";
import { saveAndRestartManagedSettings } from "../setup/managed-settings-restart.js";
import { loadBackgroundSnapshotKey } from "../service/background/background-snapshot-key.js";
import { publishLoadedTriggerProof, readLoadedTriggerProof } from "../service/background/loaded-trigger-proof.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { beginCredentialPublication, credentialFencePath, withCredentialPublication } from "../setup/channel-credential-fence.js";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readSettingsJson, writeSettingsJson } from "@mono-agent/contracts";
import type { TraceSourceListItem } from "@mono-agent/observability";
import { resolveApprovedBackgroundSnapshot } from "../service/background/approved-background-snapshot.js";
import { backgroundSnapshotForMetadata, captureDurableBackgroundInputs, decodeBackgroundSnapshot, encodeBackgroundSnapshot } from "../service/background/background-snapshot.js";
import { acquireBackgroundWorkerLease } from "../service/background/background-worker-lease.js";
import { managedLaunchdLogMaintenanceEnvironment } from "../service/background/target.js";
import { buildLaunchdMaintenanceProgramArguments, buildLaunchdProgramArguments, deriveLaunchdLabel, deriveLaunchdMaintenanceLabel, launchdMaintenanceEntrypointPathForCli, launchdPathsFor } from "../service/launchd/launchd.js";
import { createManagedSettingsController } from "../service/launchd/managed-settings-controller.js";
import { withManagedSettingsLifecycle } from "../service/launchd/managed-settings-lifecycle.js";
import { managedSettingsMaintenanceHeld, managedSettingsOperationWriter, readManagedSettingsOperation } from "../service/launchd/managed-settings-operation.js";
import { attestManagedSettingsReady } from "../service/launchd/managed-settings-reconnect.js";
import { withLaunchdMaintenanceControllerLock } from "../service/launchd/launchd-maintenance-gate.js";
import { acquireFilesystemLifecycleLock } from "../service/launchd/launchd-lifecycle-lock.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import * as doctor from "../doctor/doctor.js";

import { runBackgroundCommand } from "../cli/commands/cli-background-command.js";
import { runRestoreSettings } from "../cli/commands/cli-restore-settings-command.js";
import { parseCliArgs } from "../cli/cli-args.js";
import * as launchd from "../service/launchd/launchd.js";
import * as preflight from "../service/start-preflight.js";
import * as background from "../service/background/background.js";
import * as depsModule from "../service/background/deps.js";
import * as snapshots from "../service/background/background-snapshot.js";

// Keep real private locks, but supply the same synthetic OS identity to the
// owner marker and its liveness checks. Restore policy never invokes host probes.
vi.mock("@mono-agent/conversation/process-incarnation", async (original) => ({
  ...await original<typeof import("@mono-agent/conversation/process-incarnation")>(),
  currentProcessIncarnation: async (schema = "mono-agent.process-incarnation.v1") => ({ schema, bootSessionId: "fixture-boot", processStartId: "fixture-start" }),
  isSameProcessIncarnation: async (pid: number) => pid === process.pid,
  isProcessIncarnationLive: async (pid: number) => pid === process.pid,
}));

const state = vi.hoisted(() => ({ home: "", refuseRename: "" }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: async (from: string, to: string) => {
    if (to === state.refuseRename) throw Object.assign(new Error("Fixture restore rename refused"), { code: "EIO" });
    return await fs.rename(from, to);
  } };
});
vi.mock("../host/account-home.js", () => ({ accountHomeDirectory: () => state.home }));
// Read-only Automations inspection, observable per call; the real store by default.
const cronInspection = vi.hoisted(() => ({ atPublish: undefined as ((cwd: string) => Promise<unknown>) | undefined, always: undefined as ((cwd: string) => Promise<unknown>) | undefined }));
vi.mock("../cron/cron-control-store.js", async (original) => {
  const actual = await original<typeof import("../cron/cron-control-store.js")>();
  return { ...actual, inspectCronControlStore: (cwd: string) => cronInspection.always !== undefined ? cronInspection.always(cwd) as ReturnType<typeof actual.inspectCronControlStore>
    : cronInspection.atPublish !== undefined && (new Error().stack ?? "").includes("verifyBeforePublish")
      ? cronInspection.atPublish(cwd) as ReturnType<typeof actual.inspectCronControlStore> : actual.inspectCronControlStore(cwd) };
});
vi.mock("../service/managed-runtime/managed-runtime-maintenance-entry.js", () => ({ readManagedRuntimeUpdateCapabilities: async () => ["managed-settings-operation-1"] }));
vi.mock("../service/managed-runtime/background-runtime.js", async (original) => ({ ...await original<typeof import("../service/managed-runtime/background-runtime.js")>(), verifyManagedRuntimeLaunch: async () => ({ provenanceDetail: "test fixture" }) }));
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))); });

async function setup(expanded = false, linkedBindings = false, webProviders = false, triggerFolder?: "cron" | "webhook", prepareOnly = false,
  listener?: { readonly host: string; readonly withBearer: boolean; readonly proposedHost?: string },
  cronJobs: false | "schedule" | "prompt" | "endpoint" | "endpoint-prompt" | "folder" | "jobs" = false, roleModels: boolean | "retarget" = false) {
  const home = trustedTestScratch(".settings-recovery-"); roots.push(home); state.home = home;
  const path = join(home, "mono-agent.config.json");
  let original = expanded ? ' { "agent": { "name": "Harbor" }, "runtime": { "model": "openai-codex:gpt-6.1-terra" }, "context": { "identityPath": "IDENTITY.md" }, "sandbox": { "mode": "off" } }\n'
    : ' { "agent": { "name": "Harbor" }, "runtime": { "model": "openai-codex:gpt-6.1-terra" }, "context": { "identityPath": "IDENTITY.md" } }\n';
  const linkedProfile = (tool: string) => ({ definitions: { version: 2, profiles: [
    { name: "reviewer", description: "Fictional helper", promptPath: "prompt-link.md", access: "auto", native: { allowedTools: [tool], mcpServers: ["harbor"] } },
  ] } });
  if (linkedBindings) {
    await writeFile(join(home, "mcp.json"), '{"mcpServers":{"harbor":{"command":"fictional-driver"}}}', { mode: 0o600 });
    await writeFile(join(home, "prompt.md"), "Fictional helper prompt.", { mode: 0o600 });
    await symlink("mcp.json", join(home, "mcp-link.json"));
    await symlink("prompt.md", join(home, "prompt-link.md"));
    original = `${JSON.stringify({ ...JSON.parse(original), tools: { mcpConfigPath: "mcp-link.json", allowedTools: ["Read", "Agent"] },
      subagents: { enabled: true, ...linkedProfile("Bash") } })}\n`;
  }
  if (webProviders) original = `${JSON.stringify({ ...JSON.parse(original), tools: { web: { search: { backend: ["parallel", "ollama"] } } }, providers: {
    grove: { type: "openai_compat", baseUrl: "http://127.0.0.1:8080/v1" }, piNative: { cacheRetention: "short" },
  } })}\n`;
  if (listener !== undefined) {
    original = `${JSON.stringify({ ...JSON.parse(original), openaiApi: { enabled: true, host: listener.host, allowNonLoopback: true } })}\n`;
    if (listener.withBearer) await writeFile(join(home, ".env"), "MONO_AGENT_OPENAI_API_KEY=fictional-recovery-bearer\n", { mode: 0o600 });
  }
  const job = { id: "morning-brief", expression: "0 7 * * 1-5", timezone: "Europe/Rome", prompt: "Fictional Harbor brief." };
  const endpoint = { name: "harbor-intake", path: "/hooks/harbor" };
  if (cronJobs === "endpoint" || cronJobs === "endpoint-prompt") original = `${JSON.stringify({ ...JSON.parse(original), webhook: { enabled: true, endpoints: [endpoint] } })}\n`;
  else if (cronJobs === "folder") {
    await mkdir(join(home, "cron"), { mode: 0o700 });
    await mkdir(join(home, "grove"), { mode: 0o700 });
    await writeFile(join(home, "cron", "harbor.md"), "---\nexpression: '0 7 * * 1-5'\npreflight: [\"node\", \"check.js\"]\n---\nFictional Harbor prompt.", { mode: 0o600 });
    await writeFile(join(home, "grove", "atlas.md"), "---\nexpression: '0 9 * * 1-5'\n---\nFictional Atlas prompt.", { mode: 0o600 });
  } else if (cronJobs && cronJobs !== "jobs") original = `${JSON.stringify({ ...JSON.parse(original), cron: { jobs: [job] } })}\n`;
  const role = { name: "reviewer", description: "Check the example", prompt: "Check the fictional example.", models: "all", default: "local" };
  const approvedNative = { name: "local", harness: "native", model: "openai-codex:gpt-6.1-terra" };
  const outside = { name: "outside", harness: "antigravity-cli", model: "example-model" };
  if (roleModels) original = `${JSON.stringify({ ...JSON.parse(original), subagents: { models: [approvedNative, outside],
    definitions: { version: 2, profiles: [role] } } })}\n`;
  await writeFile(path, original);
  await writeFile(join(home, "IDENTITY.md"), "# Identity\nA fictional fixture.\n");
  if (triggerFolder !== undefined) {
    await mkdir(join(home, triggerFolder));
    await writeFile(join(home, triggerFolder, "fixture.md"), triggerFolder === "cron"
      ? "---\nexpression: '* * * * *'\n---\nFictional job.\n"
      : "---\npath: /fixture\n---\nFictional endpoint.\n");
  }
  const label = deriveLaunchdLabel(path);
  const helperLabel = deriveLaunchdMaintenanceLabel(label);
  const paths = launchdPathsFor(label, home);
  const managedRoot = dirname(paths.logDir);
  const env = { PATH: "/usr/bin:/bin" };
  const capture = () => captureDurableBackgroundInputs({ cwd: home, configPath: path, operationalEnvironment: env });
  const originalSnapshot = (await capture()).snapshot;
  const anchor = { label, managedRoot, configPath: path, encodedSnapshot: encodeBackgroundSnapshot(originalSnapshot), launchProof: "fixture-proof" };
  const cli = "/runtime/dist/cli.js";
  const buildWorkerArgs = (snapshot: string) => buildLaunchdProgramArguments({ label, cwd: home, nodePath: "/node", cliPath: cli, configPath: path, expectedBackgroundSnapshot: snapshot,
    expectedManagedRuntimeLaunch: anchor.launchProof, environment: { ...env, MONO_AGENT_MANAGED_WORKER: "1" }, stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath });
  let workerArgs = buildWorkerArgs(anchor.encodedSnapshot);
  const helperArgs = buildLaunchdMaintenanceProgramArguments({ label: helperLabel, cwd: managedRoot, nodePath: "/node", cliPath: launchdMaintenanceEntrypointPathForCli(cli),
    controllerCliPath: "/controller/cli.js", configPath: path, agentCwd: home, agentPath: env.PATH, expectedManagedRuntimeLaunch: anchor.launchProof,
    environment: managedLaunchdLogMaintenanceEnvironment(env), calendarMinute: 0 });
  const format = (args: readonly string[], dir: string, plist: string) => ["\tprogram = /usr/bin/env", `\tworking directory = ${dir}`, `\tpath = ${plist}`, "\targuments = {",
    ...args.map((value) => `\t\t${value}`), "\t}", ""].join("\n");
  let pid: number | undefined = 3141;
  let unloaded = false;
  let unloadedCode = 113;
  let clock = Date.now();
  const startedAt = new Date(clock - 1_000).toISOString();
  const sourceId = "fixture-source";
  const process = { pid, startedAt };
  await mkdir(join(home, ".mono-agent", "runtime-inputs"), { recursive: true, mode: 0o700 });
  await publishLoadedTriggerProof(originalSnapshot, process, home);
  let sources: TraceSourceListItem[] = [{ schema: "agent-runtime.trace-source.v1", sourceId, label: "Harbor", pid, startedAt, status: "running", health: "running",
    configPath: path, artifactDir: join(home, "artifacts"), updatedAt: new Date(clock).toISOString(), warnings: [],
    metadata: { lifecycle: { startupCompleted: true }, backgroundSnapshot: originalSnapshot },
  }];
  const runner = vi.fn(async (args: readonly string[]) => unloaded && args[0] === "print"
    ? { code: unloadedCode, stdout: "", stderr: unloadedCode === 113 ? "not loaded" : "could not inspect job" }
    : ({ code: 0, stderr: "", stdout: args[0] !== "print" ? "" : args[1]?.endsWith(`/${helperLabel}`)
    ? format(helperArgs, managedRoot, resolve(paths.launchAgentsDir, `${helperLabel}.plist`)) + "\tpid = 4999\n"
    : format(workerArgs, home, paths.plistPath) + `\tstdout path = ${paths.stdoutPath}\n\tstderr path = ${paths.stderrPath}\n\tsemaphores = {\n\t\tsuccessful exit => 0\n\t}\n`
      + (pid === undefined ? "\tstate = not running\n" : `\tstate = running\n\tpid = ${pid}\n`),
  }));
  const controller = createManagedSettingsController({ home, registryDir: home, runner, uid: 501, clock: () => clock, loadSources: async () => sources, isAlive: (value) => value === pid });
  const id = "save-1";
  const target = { label, paths };
  expect(await controller.prepareSave(sourceId, id, { version: expanded ? 2 : 1, process, confirmed: true, receipt: "a".repeat(64), revision: "b".repeat(64), expiresAt: new Date(clock + 60_000).toISOString() })).toEqual({ available: true });
  if (!prepareOnly) await withManagedSettingsLifecycle(target, async (held) => {
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "saving" });
    await writeSettingsJson({ path, patch: roleModels === "retarget"
      ? { subagents: { models: [{ ...approvedNative, model: "openai-codex:gpt-6.1-sol" }, outside] } }
      : roleModels ? { subagents: { models: [approvedNative] } } : cronJobs === "jobs" ? { processJobs: { enabled: true, maxActivePerConversation: 8 } }
        : cronJobs === "folder" ? { cron: { dir: "grove" } } : cronJobs === "endpoint" ? { webhook: { endpoints: [endpoint, { name: "atlas-relay", path: "/hooks/atlas" }] } }
      : cronJobs === "endpoint-prompt" ? { webhook: { endpoints: [{ ...endpoint, prompt: "Fictional Grove relay." }] } } : cronJobs ? { cron: { jobs: [cronJobs === "schedule" ? { ...job, expression: "30 6 * * 1-5" } : { ...job, prompt: "Fictional Grove brief." }] } } : listener !== undefined ? { openaiApi: { enabled: false, ...(listener.proposedHost === undefined ? {} : { host: listener.proposedHost }) } } : webProviders ? { tools: { web: { search: { backend: ["ollama", "parallel"] } } }, providers: {
      grove: { baseUrl: "http://127.0.0.1:8081/v1" }, piNative: { cacheRetention: "long" },
    } } : linkedBindings ? { subagents: linkedProfile("Read") }
      : expanded ? { sandbox: { mode: "native", network: { mode: "none" } } } : { agent: { name: "Fixture startup failure" } },
    guarded: { expectedVersion: (await readSettingsJson(path)).version,
      validate: async () => undefined, commit: { signal: new AbortController().signal,
        beforeBackup: ({ version, backupDigest }) => managedSettingsOperationWriter.checkpoint(held, id, { phase: "save_intent", intent: { configDigest: version, backupDigest, changeCount: 1 } }),
        onPublished: () => undefined,
      },
    } });
    const saved = (await capture()).snapshot;
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "saved", save: {
      configDigest: (await readSettingsJson(path)).version, backupDigest: (await import("node:crypto")).createHash("sha256").update(await readFile(`${path}.bak`)).digest("hex"),
      expectedConfigFingerprint: saved.configFingerprint, expectedTriggerInputsFingerprint: saved.triggerInputsFingerprint!, savedAt: new Date(clock).toISOString(), changeCount: 1,
    } });
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "dispatch_started", expectedConfigFingerprint: saved.configFingerprint, startedAt: new Date(clock).toISOString() });
  });
  return { home, path, original, id, anchor, sourceId, runner, controller, capture, target, process,
    read: () => readManagedSettingsOperation(target),
    loadSources: async () => sources,
    stop: async () => {
      await withManagedSettingsLifecycle(target, async (held) => {
        // Simulate the proven terminal bootout of both jobs and plist removal;
        // use the actual terminal path's hold-only checkpoint under its lock.
        unloaded = true; pid = undefined; sources = [];
        await managedSettingsOperationWriter.supersede(held, id);
      });
    },
    setUnloadedCode: (code: number) => { unloadedCode = code; },
    republishWorker: (snapshot: typeof originalSnapshot) => { workerArgs = buildWorkerArgs(encodeBackgroundSnapshot(snapshot)); },
    advance: (ms: number) => { clock += ms; },
    observe: (next: number | undefined) => { pid = next; sources = []; },
    ready: async (next: number, snapshot: typeof originalSnapshot, started: number | string = clock, publish = true) => {
      pid = next;
      const startedAt = typeof started === "string" ? started : new Date(started).toISOString();
      if (publish) await publishLoadedTriggerProof(snapshot, { pid, startedAt }, home);
      sources = [{ schema: "agent-runtime.trace-source.v1", sourceId, label: "Harbor", pid, startedAt, status: "running", health: "running",
        configPath: path, artifactDir: join(home, "artifacts"), updatedAt: new Date(clock).toISOString(), warnings: [], metadata: { lifecycle: { startupCompleted: true }, backgroundSnapshot: backgroundSnapshotForMetadata(snapshot) },
      }];
    },
  };
}

it("uses retained evidence and barrier plus lease for a simulated KeepAlive crash loop; restores and starts exactly once", async () => {
  const f = await setup();
  // Test-only failure after real built-in preflight and before binding an operator.
  const startup = async () => {
    const report = await validateMonoAgentFolder({ cwd: f.home, configPath: f.path, env: {}, builtInChannelsOnly: true, allowFilesystemWrites: false, liveness: false, subprocessProbes: false });
    expect(report.structurallyValid).toBe(true);
    if ((await readFile(f.path, "utf8")).includes("Fixture startup failure")) throw new Error("fixture failed before operator bind");
  };
  await expect(startup()).rejects.toThrow("fixture failed before operator bind");
  f.observe(undefined);
  expect(await f.controller.status(f.sourceId)).toMatchObject({ restart: "unknown", reconnect: "not_running", recovery: { status: "available" } });
  // A prior crash-loop incarnation must finish before the quiescence probe can
  // take the real lease. A live successor PID may be parked at the barrier.
  f.observe(2718);
  const current = await acquireBackgroundWorkerLease(f.path, { homeDir: f.home });
  expect(current).toBeDefined();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => { void current?.release(); }, 250);
    const preview = await f.controller.previewRestore(f.sourceId, f.id);
    expect(preview.status).toBe("ready");
    expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart")).toHaveLength(0);
    if (preview.status !== "ready") throw new Error("Expected a recoverable fixture");
    expect(await f.controller.restore(f.sourceId, f.id, "restore-1", preview.receipt)).toEqual({ status: "available" });
    expect(await readFile(f.path, "utf8")).toBe(f.original);
    await expect(readFile(`${f.path}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart").map(([args]) => args)).toEqual([["kickstart", `gui/501/${f.anchor.label}`]]);
    await expect(startup()).resolves.toBeUndefined();
    const effective = resolveApprovedBackgroundSnapshot(f.anchor);
    f.advance(1_000); await f.ready(2718, effective, Date.now() - 15_000);
    expect(await f.controller.status(f.sourceId)).toMatchObject({ restore: { kind: "restored", start: "accepted", reconnect: "verified" } });
    expect(managedSettingsMaintenanceHeld(await f.read())).toBe(false);
    expect(await f.controller.restore(f.sourceId, f.id, "restore-2", preview.receipt)).toMatchObject({ status: "unavailable", reason: "already_used" });
  } finally { if (timer !== undefined) clearTimeout(timer); await current?.release(); }
});

it("does not attest a ready replacement with the wrong fingerprint, even after the waiting window", async () => {
  const f = await setup();
  f.advance(121_000);
  await f.ready(2720, { ...(await f.capture()).snapshot, configFingerprint: "wrong-fingerprint" });
  expect(await f.controller.status(f.sourceId)).toMatchObject({ restart: "unknown", reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "down_unverified" } });
  await f.ready(2720, (await f.capture()).snapshot);
  expect(await f.controller.status(f.sourceId)).toMatchObject({ restart: "unknown", reconnect: "verified" });
});

it("uses the owner fallback after the browser hold expires without requesting a start", async () => {
  const f = await setup();
  f.observe(undefined);
  f.advance(86_400_001);
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toEqual({ status: "unavailable", reason: "hold_expired" });
  const candidate = await f.controller.previewOwnerRestore(f.path);
  if (candidate?.review.status !== "ready") throw new Error("Expected guarded owner recovery");
  expect(await f.controller.restoreForOwner(candidate.sourceId, candidate.id, "terminal-restore", candidate.review.receipt)).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  expect(f.runner.mock.calls.every(([args]) => args[0] === "print")).toBe(true);
  expect(await f.controller.status(f.sourceId)).toMatchObject({ restore: { id: "terminal-restore", kind: "restored", start: "not_requested" } });
});


it("clears only the maintenance hold on terminal stop and restores with the job unloaded", async () => {
  const f = await setup();
  await f.stop();
  const stopped = await f.read();
  expect(stopped).toMatchObject({ holdSuperseded: true, phase: "dispatch_started" });
  expect(managedSettingsMaintenanceHeld(stopped)).toBe(false);
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toEqual({ status: "unavailable", reason: "hold_expired" });
  expect(await f.controller.status(f.sourceId)).toMatchObject({ reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "owner_restore_only" } });
  const candidate = await f.controller.previewOwnerRestore(f.path);
  if (candidate?.review.status !== "ready") throw new Error("Expected restore-only review after terminal stop");
  await expect(f.controller.restoreForOwner(candidate.sourceId, candidate.id, "owner-after-stop", candidate.review.receipt)).resolves.toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  expect(f.runner.mock.calls.every(([args]) => args[0] === "print")).toBe(true);
});

it("does not let a corrupt neighbour poison a verified record but refuses the requested label when corrupt", async () => {
  const f = await setup();
  const dir = join(f.anchor.managedRoot, "managed-settings-operations");
  await writeFile(join(dir, "com.mono-agent.bad-neighbour.json"), "unknown record", { mode: 0o600 });
  expect(await f.controller.status(f.sourceId, f.id)).toMatchObject({ id: f.id, save: { kind: "committed" } });
  await writeFile(join(dir, `${f.anchor.label}.json`), "changed requested record");
  await expect(f.controller.status(f.sourceId, f.id)).rejects.toThrow("operation state is unavailable");
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toEqual({ status: "unavailable", reason: "no_confirmed_save" });
});

it.each(["worker", "helper"] as const)("records ready evidence through %s without polling Console status", async (owner) => {
  const f = await setup();
  f.advance(1_000);
  const snapshot = (await f.capture()).snapshot;
  const startedAt = new Date(Date.now() + 1_000).toISOString();
  await f.ready(2720, snapshot, startedAt);
  const dispatch = vi.fn(async () => 0);
  if (owner === "worker") {
    const confirm = () => withManagedSettingsLifecycle(f.target, (held) => attestManagedSettingsReady({ held, runner: f.runner, uid: 501,
      ready: { sourceId: f.sourceId, pid: 2720, startedAt, snapshot },
    }));
    const unlock = await acquireFilesystemLifecycleLock(f.target);
    try { expect(await confirm()).toBeUndefined(); expect((await f.read())?.reconnected).toBeUndefined(); }
    finally { await unlock?.(); }
    expect(await confirm()).toBe(true);
  } else {
    const gate = {
      runner: f.runner, getuid: () => 501, currentPid: () => 4999, isAlive: () => true,
      acquireLifecycleLock: acquireFilesystemLifecycleLock, stderr: vi.fn(), loadReadySources: f.loadSources,
    };
    await expect(withLaunchdMaintenanceControllerLock(f.target, gate, dispatch, async () => {
      throw new Error("fixture entrypoint proof refused");
    })).rejects.toThrow("fixture entrypoint proof refused");
    expect(await f.read()).not.toHaveProperty("reconnected");
    expect(managedSettingsMaintenanceHeld(await f.read())).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    await expect(withLaunchdMaintenanceControllerLock(f.target, gate, dispatch)).resolves.toBe(0);
    expect(await f.read()).not.toHaveProperty("reconnected");
    expect(dispatch).not.toHaveBeenCalled();
    expect(await withLaunchdMaintenanceControllerLock(f.target, gate, dispatch, async () => {
      expect(await f.read()).not.toHaveProperty("reconnected");
    })).toBe(0);
    expect(dispatch).toHaveBeenCalledOnce();
  }
  expect(await f.read()).toMatchObject({ reconnected: { operationId: f.id } });
  expect(managedSettingsMaintenanceHeld(await f.read())).toBe(false);
});

it("retains recovery for a fresh confirmation after a definite pre-rename restore refusal", async () => {
  const f = await setup(); f.observe(undefined);
  const first = await f.controller.previewRestore(f.sourceId, f.id);
  if (first.status !== "ready") throw new Error("Expected recovery review");
  state.refuseRename = f.path;
  try { expect(await f.controller.restore(f.sourceId, f.id, "restore-1", first.receipt)).toEqual({ status: "unavailable", reason: "restore_not_done" }); }
  finally { state.refuseRename = ""; }
  expect(await f.read()).toMatchObject({ restore: { phase: "restore_not_done" } });
  expect(await f.controller.status(f.sourceId)).toMatchObject({ save: { kind: "committed" }, restore: { kind: "not_done" }, recovery: { status: "available" } });
  expect(await f.controller.restore(f.sourceId, f.id, "restore-2", first.receipt)).toEqual({ status: "unavailable", reason: "review_expired" });
  const again = await f.controller.previewRestore(f.sourceId, f.id);
  if (again.status !== "ready") throw new Error("Expected new recovery review");
  expect(await f.controller.restore(f.sourceId, f.id, "restore-2", again.receipt)).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
});


function ownerTerminal(controller: Awaited<ReturnType<typeof setup>>["controller"]) {
  return { platform: "darwin" as const, interactive: true, controller: () => controller,
    output: vi.fn(), error: vi.fn(), confirm: vi.fn(async () => "restore") };
}

it("attests an explicit CLI restart under its own lifecycle lock before superseding recovery", async () => {
  const f = await setup();
  const { snapshot } = await f.capture();
  const defaults = depsModule.defaultBackgroundDeps();
  const hostPlatform = process.platform;
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(f.home);
  const checks = vi.spyOn(preflight, "ensureStartable").mockResolvedValue({ ok: true });
  const capture = vi.spyOn(snapshots, "captureBackgroundSnapshot").mockResolvedValue(snapshot);
  const runner = vi.spyOn(launchd, "makeLaunchctlRunner").mockReturnValue(f.runner);
  const deps = vi.spyOn(depsModule, "defaultBackgroundDeps").mockReturnValue({ ...defaults,
    runner: f.runner, getuid: () => 501, listTraceSources: async () => ({ sources: [...await f.loadSources()], registryDir: f.home, warnings: [] }),
  });
  const restart = vi.spyOn(background, "restartBackground").mockImplementation(async () => {
    expect(process.platform).toBe(hostPlatform);
    expect(await acquireFilesystemLifecycleLock(f.target)).toBeUndefined();
    // Republish the argv, as the real explicit restart can. The ready trace
    // uses a valid offset that sorts before the dispatch despite starting later.
    f.republishWorker(snapshot);
    await f.ready(2720, snapshot, new Date(Date.now() - 3_600_000 + 5_000).toISOString().replace("Z", "-01:00"));
    return 0;
  });
  try {
    const args = parseCliArgs(["restart", "--config", f.path]);
    const operationPath = join(f.anchor.managedRoot, "managed-settings-operations", `${f.anchor.label}.json`);
    const valid = await readFile(operationPath);
    await writeFile(operationPath, "fixture unreadable state");
    expect(await runBackgroundCommand(args, "restart", { PATH: "/usr/bin:/bin" }, "darwin")).toBe(1);
    expect(restart).not.toHaveBeenCalled();
    expect(await readFile(operationPath, "utf8")).toBe("fixture unreadable state");
    await writeFile(operationPath, valid);
    expect(await runBackgroundCommand(args, "restart", { PATH: "/usr/bin:/bin" }, "darwin")).toBe(0);
    expect(restart).toHaveBeenCalledOnce();
    expect(await f.read()).toMatchObject({ reconnected: { operationId: f.id }, holdSuperseded: true });
  } finally {
    cwd.mockRestore(); checks.mockRestore(); capture.mockRestore(); deps.mockRestore(); restart.mockRestore(); runner.mockRestore();
  }
  await f.stop();
  expect((await f.controller.previewOwnerRestore(f.path))?.review).toEqual({ status: "unavailable", reason: "already_used" });
  const terminal = ownerTerminal(f.controller);
  expect(await runRestoreSettings(f.path, terminal)).toBe(1);
  expect(terminal.confirm).not.toHaveBeenCalled();
  expect(terminal.error).toHaveBeenCalledWith(expect.stringContaining("the agent loaded the saved settings"));
});

it("refuses an unloaded restore while another worker still holds the real lease", async () => {
  const f = await setup(); await f.stop();
  const lease = await acquireBackgroundWorkerLease(f.path, { homeDir: f.home });
  if (lease === undefined) throw new Error("Expected worker lease");
  const saved = await readFile(f.path);
  try {
    expect((await f.controller.previewOwnerRestore(f.path))?.review).toEqual({ status: "unavailable", reason: "worker_running" });
    expect(await readFile(f.path)).toEqual(saved);
  } finally { await lease.release(); }
});

it("refuses an ambiguous non-113 launchctl failure, without offering terminal recovery", async () => {
  const f = await setup(); await f.stop(); f.setUnloadedCode(5);
  expect((await f.controller.previewOwnerRestore(f.path))?.review).toEqual({ status: "unavailable", reason: "target_changed" });
  expect(await f.controller.status(f.sourceId)).toMatchObject({ recovery: { status: "unavailable", reason: "target_changed" } });
});

it("refuses a config edit after the real unloaded restore preflight, through the CLI", async () => {
  const f = await setup(); await f.stop();
  const terminal = ownerTerminal(f.controller);
  const edited = `${await readFile(f.path, "utf8")}\n`;
  const backup = await readFile(`${f.path}.bak`);
  terminal.confirm.mockImplementation(async () => { await writeFile(f.path, edited); return "restore"; });
  expect(await runRestoreSettings(f.path, terminal)).toBe(1);
  expect(terminal.confirm).toHaveBeenCalledOnce();
  expect(terminal.error).toHaveBeenCalledWith("The config file no longer matches the saved revision. No start was requested.\n");
  expect(await readFile(f.path, "utf8")).toBe(edited);
  expect(await readFile(`${f.path}.bak`)).toEqual(backup);
  expect(await f.controller.status(f.sourceId)).toMatchObject({ recovery: { status: "unavailable", reason: "config_changed" } });
});


it("does not show an older verified save as current after a later file-only write", async () => {
  const f = await setup();
  f.advance(1_000);
  await f.ready(2720, (await f.capture()).snapshot);
  expect(await f.controller.status(f.sourceId)).toMatchObject({ id: f.id, reconnect: "verified" });
  await writeFile(f.path, `${await readFile(f.path, "utf8")}\n`);
  expect(await f.controller.status(f.sourceId)).toBeNull();
  expect(await f.controller.status(f.sourceId, f.id)).toMatchObject({ id: f.id, reconnect: "verified" });
});


it("requires a versioned recovery receipt and binds the true effects of restoring a weaker policy", async () => {
  const f = await setup(true);
  f.observe(undefined);
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toMatchObject({ status: "unavailable", reason: "prior_invalid" });
  const review = await f.controller.previewRestoreV2!(f.sourceId, f.id);
  expect(review).toMatchObject({ status: "ready", version: 2, effects: [{ code: "sandbox-weakened" }, { code: "network-expanded" }] });
  if (review.status !== "ready") throw new Error("Expected a versioned review.");
  expect(await f.controller.restore(f.sourceId, f.id, "legacy-attempt", review.receipt)).toMatchObject({ status: "unavailable" });
  expect(await readFile(f.path, "utf8")).not.toBe(f.original);
  await expect(f.controller.restoreV2!(f.sourceId, f.id, "restore-2", review.receipt)).resolves.toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart")).toHaveLength(1);
  await expect(f.controller.restoreV2!(f.sourceId, f.id, "restore-3", review.receipt)).resolves.toMatchObject({ status: "unavailable", reason: "already_used" });
});


it.each([false, true])("restores unchanged linked MCP and prompt bindings, reviewing helper widening (owner=%s)", async (owner) => {
  const f = await setup(true, true);
  f.observe(undefined);
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, ["delegation"], true);
  expect(review).toMatchObject({ status: "ready", version: 2, effects: [{ code: "delegation-expanded" }] });
  if (review?.status !== "ready") throw new Error("Expected a reviewed restore.");
  if (!owner) {
    expect(await f.controller.restoreV2!(f.sourceId, f.id, "hidden", review.receipt, undefined, ["delegation"]))
      .toEqual({ status: "unavailable", reason: "owner_restore_only" });
    expect(await readFile(f.path, "utf8")).not.toBe(f.original);
  }
  const outcome = owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "linked-restore", review.receipt)
    : await f.controller.restoreV2!(f.sourceId, f.id, "linked-restore", review.receipt, undefined, ["delegation"], true);
  expect(outcome).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart")).toHaveLength(owner ? 0 : 1);
});


it.each([false, true])("names web audiences and provider retargeting on guarded recovery (owner=%s)", async (owner) => {
  const f = await setup(true, false, true);
  f.observe(undefined);
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toMatchObject({ status: "unavailable", reason: "prior_invalid" });
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id);
  expect(review).toMatchObject({ status: "ready", version: 2, effects: expect.arrayContaining([
    { code: "search-audience", order: ["parallel", "ollama"] }, { code: "provider-destination" }, { code: "pi-retry-cache" },
  ]) });
  if (review?.status !== "ready") throw new Error("Expected fictional recovery review");
  const result = owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "web-provider-restore", review.receipt)
    : await f.controller.restoreV2!(f.sourceId, f.id, "web-provider-restore", review.receipt);
  expect(result).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart")).toHaveLength(owner ? 0 : 1);
});


it("refuses an offline managed Undo preview and stale restore when token setup is unfinished", async () => {
  const f = await setup(); f.observe(undefined);
  const review = await f.controller.previewRestore(f.sourceId, f.id);
  if (review.status !== "ready") throw new Error("Expected a reviewed restore.");
  const active = await readFile(f.path, "utf8");
  await withCredentialPublication(f.path, () => beginCredentialPublication(f.path, join(f.home, ".env"), "slack"));
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toEqual({ status: "unavailable", reason: "credential_setup_unfinished" });
  expect(await f.controller.restore(f.sourceId, f.id, "token-fence-refusal", review.receipt)).toEqual({ status: "unavailable", reason: "credential_setup_unfinished" });
  expect(await readFile(f.path, "utf8")).toBe(active);
  await rm(credentialFencePath(f.path));
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toMatchObject({ status: "ready" });
});


it("rechecks the token fence at the last publication boundary after restore intent is checkpointed", async () => {
  const f = await setup(); f.observe(undefined);
  const review = await f.controller.previewRestore(f.sourceId, f.id);
  if (review.status !== "ready") throw new Error("Expected a reviewed restore.");
  const active = await readFile(f.path, "utf8");
  const checkpoint = managedSettingsOperationWriter.checkpointRestore;
  const inject = vi.spyOn(managedSettingsOperationWriter, "checkpointRestore").mockImplementation(async (...args) => {
    const result = await checkpoint(...args);
    if (args[2].phase === "restoring") await withCredentialPublication(f.path, () => beginCredentialPublication(f.path, join(f.home, ".env"), "slack"));
    return result;
  });
  try {
    expect(await f.controller.restore(f.sourceId, f.id, "late-token-fence", review.receipt)).toEqual({ status: "unavailable", reason: "credential_setup_unfinished" });
    expect(await readFile(f.path, "utf8")).toBe(active);
    expect(await f.read()).toMatchObject({ restore: { phase: "restore_not_done" } });
  } finally { inject.mockRestore(); }
});


it("reports token setup rather than busy for a fenced running agent", async () => {
  const f = await setup();
  const { pid, startedAt } = (await f.loadSources())[0]!;
  if (pid === undefined) throw new Error("Expected a running fixture worker.");
  await withCredentialPublication(f.path, () => beginCredentialPublication(f.path, join(f.home, ".env"), "slack"));
  expect(await f.controller.eligibility(f.sourceId, { pid, startedAt })).toEqual({ available: false, reason: "credential_setup_unfinished" });
});

it("refuses after structural restore validation without reserving or checkpointing when a fence appears", async () => {
  const f = await setup(); f.observe(undefined);
  const review = await f.controller.previewRestore(f.sourceId, f.id);
  if (review.status !== "ready") throw new Error("Expected a reviewed restore.");
  const active = await readFile(f.path, "utf8");
  const reserve = vi.fn(() => true);
  const checkpoint = vi.spyOn(managedSettingsOperationWriter, "checkpointRestore");
  const validate = doctor.validateMonoAgentFolder;
  const inject = vi.spyOn(doctor, "validateMonoAgentFolder").mockImplementation(async (...args) => {
    const result = await validate(...args);
    await withCredentialPublication(f.path, () => beginCredentialPublication(f.path, join(f.home, ".env"), "slack"));
    return result;
  });
  try {
    expect(await f.controller.restore(f.sourceId, f.id, "late-validation-fence", review.receipt, reserve)).toEqual({ status: "unavailable", reason: "credential_setup_unfinished" });
    expect(inject).toHaveBeenCalledOnce();
    expect(reserve).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(await readFile(f.path, "utf8")).toBe(active);
  } finally { inject.mockRestore(); checkpoint.mockRestore(); }
});


it.each(["cron", "webhook"] as const)("refuses %s member drift after offline recovery Preview at the owner-terminal restore fence", async (kind) => {
  const f = await setup(false, false, false, kind);
  f.observe(undefined);
  const workerReview = await f.controller.previewRestore(f.sourceId, f.id);
  expect(workerReview.status).toBe("ready");
  await f.stop();
  const before = await readFile(f.path);
  const terminal = ownerTerminal(f.controller);
  terminal.confirm.mockImplementation(async () => {
    const path = join(f.home, kind, "fixture.md");
    await writeFile(path, `${await readFile(path, "utf8")}Changed after review.\n`);
    return "restore";
  });
  const code = await runRestoreSettings(f.path, terminal);
  expect(code).not.toBe(0);
  expect(await readFile(f.path)).toEqual(before);
  expect(f.runner.mock.calls.map(([args]) => args[0])).not.toContain("kickstart");
});


it("does not Undo & restart with a changed Webhook member", async () => {
  const f = await setup(false, false, false, "webhook");
  f.observe(undefined);
  const review = await f.controller.previewRestore(f.sourceId, f.id);
  if (review.status !== "ready") throw new Error("Expected fixture review.");
  const before = await readFile(f.path);
  const endpoint = join(f.home, "webhook", "fixture.md");
  await writeFile(endpoint, `${await readFile(endpoint, "utf8")}Changed after review.\n`);
  expect(await f.controller.restore(f.sourceId, f.id, "restore-1", review.receipt)).toMatchObject({ status: "unavailable" });
  expect(await readFile(f.path)).toEqual(before);
  expect(f.runner.mock.calls.map(([args]) => args[0])).not.toContain("kickstart");
});


it("does not offer combined activation when the ready legacy worker has no loaded or approved trigger proof", async () => {
  const f = await setup(false, false, false, undefined, true);
  const legacy = backgroundSnapshotForMetadata(decodeBackgroundSnapshot(f.anchor.encodedSnapshot));
  f.republishWorker(legacy);
  await f.ready(f.process.pid, legacy, f.process.startedAt);
  await rm(join(f.home, ".mono-agent", "runtime-inputs", `${f.anchor.label}.trigger-proof.json`));
  expect(await f.controller.eligibility(f.sourceId, f.process)).toEqual({ available: false, reason: "target_unverified" });
});

it("does not reuse a completed save with a proof-less pre-upgrade snapshot for offline recovery", async () => {
  const f = await setup();
  const recordPath = join(f.anchor.managedRoot, "managed-settings-operations", `${f.anchor.label}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  record.binding.loadedSnapshot = encodeBackgroundSnapshot(backgroundSnapshotForMetadata(decodeBackgroundSnapshot(record.binding.loadedSnapshot)));
  await writeFile(recordPath, JSON.stringify(record));
  f.observe(undefined);
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toEqual({ status: "unavailable", reason: "target_changed" });
  expect(f.runner.mock.calls.map(([args]) => args[0])).not.toContain("kickstart");
});

it.each(["late-member-drift", "missing-proposal-proof"] as const)("refuses combined restart after Save (%s)", async (failure) => {
  const f = await setup(false, false, false, "webhook", true);
  const request = { version: 1 as const, process: f.process, receipt: "a".repeat(64), operationId: f.id, confirmed: true as const };
  const accept = vi.fn(() => ({ kind: "accepted" as const, operationId: "fixture-latch" }));
  const prepareHeld = vi.fn(async () => {
    const record = await f.read();
    if (record?.phase !== "saved" || record.save.expectedConfigFingerprint === undefined) throw new Error("Expected a fixture save.");
    if (failure === "late-member-drift") {
      await writeFile(join(f.home, "webhook", "fixture.md"), "---\npath: /changed\n---\nChanged before the restart latch.\n");
    }
    return { configFingerprint: record.save.expectedConfigFingerprint, accept, dispose: async () => undefined };
  });
  const result = await saveAndRestartManagedSettings({
    worker: {
      target: f.target, verifyBinding: async () => () => undefined,
      loadProofKey: () => loadBackgroundSnapshotKey(f.path, { homeDir: f.home }),
      authority: { prepareHeld, accept, beginStop: () => undefined, processIdentity: () => f.process, verify: async () => ({ supported: true }) },
    },
    configPath: f.path, sourceId: f.sourceId, reviewedRevision: "b".repeat(64), reviewExpires: Date.now() + 120_000,
    changeCount: 1, request, context: { signal: new AbortController().signal, onAccepted: vi.fn() }, current: () => true,
    save: async (commit, proposed) => {
      await writeSettingsJson({ path: f.path, patch: { agent: { name: "Fixture" } }, guarded: { commit,
        expectedVersion: (await readSettingsJson(f.path)).version, validate: async (json) => {
          if (failure === "late-member-drift") proposed(await captureSettingsTriggerInputs({ cwd: f.home, env: {}, json }));
        },
      } });
    },
  });
  expect(result).toMatchObject({ save: { kind: "committed" }, restart: "refused" });
  expect(prepareHeld).toHaveBeenCalledTimes(failure === "late-member-drift" ? 1 : 0);
  expect(accept).not.toHaveBeenCalled();
});


it.each(["pid", "startedAt"] as const)("does not reuse the loaded trigger proof for a different worker %s", async (changed) => {
  const f = await setup(false, false, false, undefined, true);
  const approved = decodeBackgroundSnapshot(f.anchor.encodedSnapshot);
  const core = backgroundSnapshotForMetadata(approved);
  expect(await readLoadedTriggerProof(core, f.process, f.home)).toEqual(approved);
  const successor = changed === "pid" ? { ...f.process, pid: f.process.pid + 1 }
    : { ...f.process, startedAt: new Date(Date.parse(f.process.startedAt) + 1_000).toISOString() };
  // Publishing can fail at boot; the previous incarnation's file remains.
  await f.ready(successor.pid, core, successor.startedAt, false);
  expect(await readLoadedTriggerProof(core, successor, f.home)).toEqual(core);
  expect(await f.controller.eligibility(f.sourceId, successor)).toEqual({ available: false, reason: "target_unverified" });
});

it("declines combined activation even when refused trigger evidence matches the approval", async () => {
  const f = await setup(false, false, false, undefined, true);
  const refused = { ...decodeBackgroundSnapshot(f.anchor.encodedSnapshot), triggerInputsRefused: true as const };
  f.republishWorker(refused);
  await f.ready(f.process.pid, refused, f.process.startedAt);
  expect(await f.controller.eligibility(f.sourceId, f.process)).toEqual({ available: false, reason: "target_unverified" });
});

it("does not offer offline recovery from a refused prior snapshot", async () => {
  const f = await setup();
  const recordPath = join(f.anchor.managedRoot, "managed-settings-operations", `${f.anchor.label}.json`);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  record.binding.loadedSnapshot = encodeBackgroundSnapshot({
    ...decodeBackgroundSnapshot(record.binding.loadedSnapshot), triggerInputsRefused: true,
  });
  await writeFile(recordPath, JSON.stringify(record));
  f.observe(undefined);
  const capture = vi.spyOn(snapshots, "captureDurableBackgroundInputs");
  try {
    expect(await f.controller.previewRestore(f.sourceId, f.id)).toEqual({ status: "unavailable", reason: "target_changed" });
    // Reject the retained proof before paid I/O to recapture startup inputs.
    expect(capture).not.toHaveBeenCalled();
  } finally { capture.mockRestore(); }
});

it.each(["refused", "mismatched"] as const)("confirms Save & restart and releases maintenance with %s trigger proof", async (variant) => {
  const f = await setup();
  const snapshot = (await f.capture()).snapshot;
  expect(managedSettingsMaintenanceHeld(await f.read())).toBe(true);
  f.advance(1_000);
  await f.ready(2720, variant === "refused" ? { ...snapshot, triggerInputsRefused: true }
    : { ...snapshot, triggerInputsFingerprint: `${"1".repeat(64)}:${"2".repeat(64)}` });
  const maintained = vi.fn(async () => 0);
  const gate = {
    runner: f.runner, getuid: () => 501, currentPid: () => 4999, isAlive: () => true,
    acquireLifecycleLock: acquireFilesystemLifecycleLock, stderr: vi.fn(), loadReadySources: f.loadSources,
  };
  await expect(withLaunchdMaintenanceControllerLock(f.target, gate, maintained, async () => undefined)).resolves.toBe(0);
  expect(maintained).toHaveBeenCalledOnce();
  const record = await f.read();
  expect(record?.reconnected).toMatchObject({ operationId: f.id });
  expect(managedSettingsMaintenanceHeld(record)).toBe(false);
  expect(await f.controller.status(f.sourceId)).toHaveProperty("reconnect", "verified");
});

it.each(["refused", "mismatched"] as const)("confirms Undo & restart without retaining a hold for %s trigger proof", async (variant) => {
  const f = await setup();
  f.observe(undefined);
  const review = await f.controller.previewRestore(f.sourceId, f.id);
  if (review.status !== "ready") throw new Error("Expected fixture review.");
  const undoId = "restore-1";
  expect(await f.controller.restore(f.sourceId, f.id, undoId, review.receipt)).toEqual({ status: "available" });
  const before = await f.read();
  expect(before?.restore).toMatchObject({ phase: "start_accepted", operationId: undoId });
  expect(managedSettingsMaintenanceHeld(before)).toBe(true);
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  f.advance(1_000);
  const restored = (await f.capture()).snapshot;
  await f.ready(2720, variant === "refused" ? { ...restored, triggerInputsRefused: true }
    : { ...restored, triggerInputsFingerprint: `${"1".repeat(64)}:${"2".repeat(64)}` });
  expect(await f.controller.status(f.sourceId, f.id)).toMatchObject({
    reconnect: "not_running", restore: { id: undoId, reconnect: "verified" },
  });
  const record = await f.read();
  expect(record?.reconnected).toMatchObject({ operationId: undoId });
  expect(managedSettingsMaintenanceHeld(record)).toBe(false);
  expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart")).toHaveLength(1);
});

it("attests a Save & restart already in flight across upgrade with no trigger proof", async () => {
  const f = await setup();
  const path = join(f.anchor.managedRoot, "managed-settings-operations", `${f.anchor.label}.json`);
  const legacy = JSON.parse(await readFile(path, "utf8"));
  delete legacy.save.expectedTriggerInputsFingerprint;
  legacy.binding.loadedSnapshot = encodeBackgroundSnapshot(backgroundSnapshotForMetadata(decodeBackgroundSnapshot(legacy.binding.loadedSnapshot)));
  await writeFile(path, JSON.stringify(legacy));
  f.advance(1_000);
  // The replacement is ready, but its best-effort folder-proof write failed.
  await f.ready(2720, backgroundSnapshotForMetadata((await f.capture()).snapshot), undefined, false);
  expect(await f.controller.status(f.sourceId, f.id)).toHaveProperty("reconnect", "verified");
  const record = await f.read();
  expect(record?.reconnected).toMatchObject({ operationId: f.id });
  expect(managedSettingsMaintenanceHeld(record)).toBe(false);
});

it.each([false, true])("runs the durable listener evaluator in offline restore (owner=%s)", async (owner) => {
  const f = await setup(true, false, false, undefined, false, { host: "192.0.2.10", withBearer: true });
  f.observe(undefined);
  expect(await f.controller.previewRestore(f.sourceId, f.id)).toMatchObject({ status: "unavailable", reason: "prior_invalid" });
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["slack"])).toMatchObject({ status: "ready", effects: [{ code: "other-config-restored" }] });
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, ["openai-api"]);
  expect(review).toMatchObject({ status: "ready", effects: expect.arrayContaining([
    expect.objectContaining({ code: "listener-exposure-changed", channel: "openai-api", address: "192.0.2.10", port: 0 }),
    expect.objectContaining({ code: "listener-auth-changed", channel: "openai-api" }),
  ]) });
  if (review?.status !== "ready") throw new Error("Expected fictional listener recovery review.");
  const result = owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "listener-restore", review.receipt)
    : await f.controller.restoreV2!(f.sourceId, f.id, "listener-restore", review.receipt, undefined, ["openai-api"]);
  expect(result).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
});

it.each([false, true])("runs the Scheduled jobs evaluator in offline restore and scopes its effects (owner=%s)", async (owner) => {
  const f = await setup(true, false, false, undefined, false, undefined, "schedule");
  f.observe(undefined);
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["slack"])).toMatchObject({ status: "ready", effects: [{ code: "other-config-restored" }] });
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, ["cron"]);
  expect(review).toMatchObject({ status: "ready", effects: [expect.objectContaining({ code: "trigger-schedule-changed", channel: "cron", count: 1,
    schedules: [{ name: "morning-brief", before: { expression: "30 6 * * 1-5", timezone: "Europe/Rome" }, after: { expression: "0 7 * * 1-5", timezone: "Europe/Rome" } }] })] });
  if (review?.status !== "ready") throw new Error("Expected fictional Cron recovery review.");
  const result = owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "cron-restore", review.receipt)
    : await f.controller.restoreV2!(f.sourceId, f.id, "cron-restore", review.receipt, undefined, ["cron"]);
  expect(result).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
  await expect(lstat(join(f.home, ".mono-agent", "cron-control-v1"))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  { owner: false, groups: ["cron"] as const, reason: "automations_changed" },
  { owner: true, groups: ["cron"] as const, reason: "automations_changed" },
  { owner: false, groups: ["slack"] as const, reason: "review_expired" },
])("refuses an offline restore when Automations changes after its last recheck (owner=$owner, $groups)", async ({ owner, groups, reason }) => {
  const f = await setup(true, false, false, undefined, false, undefined, "schedule");
  f.observe(undefined);
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, [...groups]);
  if (review?.status !== "ready") throw new Error("Expected fictional Cron recovery review.");
  // The pause appears only at the final check under the settings lock.
  cronInspection.atPublish = async () => ({ status: "ready", overrides: new Map([["morning-brief", false]]) });
  try {
    const result = owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "cron-restore", review.receipt)
      : await f.controller.restoreV2!(f.sourceId, f.id, "cron-restore", review.receipt, undefined, [...groups]);
    expect(result).toEqual({ status: "unavailable", reason });
  } finally { cronInspection.atPublish = undefined; }
  expect(await readFile(f.path, "utf8")).not.toBe(f.original);
  // Review again sees the current state and restores.
  const again = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, [...groups]);
  if (again?.status !== "ready") throw new Error(`Expected a fresh review: ${JSON.stringify(again)}`);
  expect(owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "cron-restore-2", again.receipt)
    : await f.controller.restoreV2!(f.sourceId, f.id, "cron-restore-2", again.receipt, undefined, [...groups])).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
});

it.each([
  { owner: false, groups: ["cron"] as const, reason: "automations_changed" },
  { owner: true, groups: ["cron"] as const, reason: "automations_changed" },
  { owner: false, groups: ["slack"] as const, reason: "review_expired" },
])("names a pause set between Review and confirmation apart from an expired review (owner=$owner, $groups)", async ({ owner, groups, reason }) => {
  const f = await setup(true, false, false, undefined, false, undefined, "schedule");
  f.observe(undefined);
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, [...groups]);
  if (review?.status !== "ready") throw new Error("Expected fictional Cron recovery review.");
  const confirm = (receipt: string) => owner ? f.controller.restoreForOwner(f.sourceId, f.id, "cron-restore", receipt)
    : f.controller.restoreV2!(f.sourceId, f.id, "cron-restore", receipt, undefined, [...groups]);
  // A pause from Automations after Review: every inspection now sees it.
  cronInspection.always = async () => ({ status: "ready", overrides: new Map([["morning-brief", false]]) });
  try {
    expect(await confirm(review.receipt)).toEqual({ status: "unavailable", reason });
    // A receipt this controller never issued stays an expired review, never a named change.
    const [expiry] = review.receipt.split(".");
    expect(await confirm(`${expiry}.${"0".repeat(64)}`)).toEqual({ status: "unavailable", reason: "review_expired" });
  } finally { cronInspection.always = undefined; }
  expect(await readFile(f.path, "utf8")).not.toBe(f.original);
});

it.each([false, true])("runs the Webhook endpoints evaluator in offline restore and scopes its effects (owner=%s)", async (owner) => {
  const f = await setup(true, false, false, undefined, false, undefined, "endpoint");
  f.observe(undefined);
  // A console that reviewed the listener but not endpoints gets the generic disclosure.
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["webhook"])).toMatchObject({ status: "ready", effects: [{ code: "other-config-restored" }] });
  const review = owner ? (await f.controller.previewOwnerRestore(f.path))?.review : await f.controller.previewRestoreV2!(f.sourceId, f.id, ["webhook", "webhook-endpoints"]);
  expect(review).toMatchObject({ status: "ready", effects: [{ code: "trigger-volume-changed", channel: "webhook-endpoints", volume: { before: 2, after: 1 } }] });
  if (review?.status !== "ready") throw new Error("Expected fictional endpoint recovery review.");
  const result = owner ? await f.controller.restoreForOwner(f.sourceId, f.id, "endpoint-restore", review.receipt)
    : await f.controller.restoreV2!(f.sourceId, f.id, "endpoint-restore", review.receipt, undefined, ["webhook", "webhook-endpoints"]);
  expect(result).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
});

it("discloses a Webhook endpoints change without effects generically to an un-negotiated console", async () => {
  const f = await setup(true, false, false, undefined, false, undefined, "endpoint-prompt");
  f.observe(undefined);
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["webhook"])).toMatchObject({ status: "ready", effects: [{ code: "other-config-restored" }] });
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["webhook", "webhook-endpoints"])).toMatchObject({ status: "ready", effects: [] });
});

it("discloses a Scheduled jobs change without effects generically to an un-negotiated console", async () => {
  const f = await setup(true, false, false, undefined, false, undefined, "prompt");
  f.observe(undefined);
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["slack"])).toMatchObject({ status: "ready", effects: [{ code: "other-config-restored" }] });
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["cron"])).toMatchObject({ status: "ready", effects: [] });
});

it("needs Helpers review for a ProcessJobs inverse from a console, but not from the owner terminal", async () => {
  const f = await setup(true, false, false, undefined, false, undefined, "jobs");
  f.observe(undefined);
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["slack"])).toEqual({ status: "unavailable", reason: "owner_restore_only" });
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["helpers"])).toMatchObject({ status: "ready", effects: expect.arrayContaining([{ code: "background-disabled", channel: "helpers" }]) });
  expect((await f.controller.previewOwnerRestore(f.path))?.review).toMatchObject({ status: "ready" });
});

it("requires a negotiated restore for an all-model profile’s first external approval", async () => {
  const f = await setup(true, false, false, undefined, false, undefined, false, true);
  f.observe(undefined);
  const groups = ["delegation", "helpers"] as const;
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, [...groups])).toEqual({ status: "unavailable", reason: "owner_restore_only" });
  const review = (await f.controller.previewOwnerRestore(f.path))?.review;
  expect(review).toMatchObject({ status: "ready", effects: expect.arrayContaining([{ code: "subagent-all-models" }, { code: "antigravity-cli" }]) });
  if (review?.status !== "ready") throw new Error("Missing fixture review.");
  expect(await f.controller.restoreV2!(f.sourceId, f.id, "role-restore", review.receipt, undefined, [...groups])).toEqual({ status: "unavailable", reason: "owner_restore_only" });
  expect(await readFile(f.path, "utf8")).not.toBe(f.original);
  expect(await f.controller.restoreForOwner(f.sourceId, f.id, "role-restore-owner", review.receipt)).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
});

it("keeps a managed retarget of a named subagent default owner-only without negotiation", async () => {
  const f = await setup(true, false, false, undefined, false, undefined, false, "retarget");
  f.observe(undefined);
  const groups = ["delegation", "helpers"] as const;
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, [...groups])).toEqual({ status: "unavailable", reason: "owner_restore_only" });
  const owner = (await f.controller.previewOwnerRestore(f.path))?.review;
  expect(owner).toMatchObject({ status: "ready", effects: expect.arrayContaining([{ code: "delegation-model-changed" }]) });
  if (owner?.status !== "ready") throw new Error("Missing fixture review.");
  expect(await f.controller.restoreV2!(f.sourceId, f.id, "default-restore", owner.receipt, undefined, [...groups])).toEqual({ status: "unavailable", reason: "owner_restore_only" });
  expect(JSON.parse(await readFile(f.path, "utf8")).subagents.models[0].model).toBe("openai-codex:gpt-6.1-sol");
});

it.each([
  { host: "192.0.2.10", withBearer: false },
  { host: "legacy.example.com", proposedHost: "192.0.2.10", withBearer: true },
])("refuses an unsafe prior listener in both offline inverse owners: $host ($withBearer)", async (fixture) => {
  const f = await setup(true, false, false, undefined, false, fixture);
  f.observe(undefined);
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["openai-api"])).toMatchObject({ status: "unavailable", reason: "prior_invalid" });
  expect((await f.controller.previewOwnerRestore(f.path))?.review).toMatchObject({ status: "unavailable", reason: "prior_invalid" });
  expect(await readFile(f.path, "utf8")).not.toBe(f.original);
  expect(f.runner.mock.calls.filter(([args]) => args[0] === "kickstart")).toHaveLength(0);
});


it("runs folder Review in offline restore, scopes the effects, and restores the exact backup", async () => {
  const f = await setup(true, false, false, undefined, false, undefined, "folder");
  f.observe(undefined);
  expect(await f.controller.previewRestoreV2!(f.sourceId, f.id, ["cron", "webhook-endpoints"])).toMatchObject({ status: "ready", effects: [{ code: "other-config-restored" }] });
  const review = (await f.controller.previewOwnerRestore(f.path))?.review;
  expect(review).toMatchObject({ status: "ready", effects: expect.arrayContaining([
    { code: "preflight-armed", channel: "cron", start: "managed", count: 1, names: ["harbor"] },
    { code: "folder-jobs-removed", channel: "cron", start: "managed", count: 1, names: ["atlas"] },
  ]) });
  if (review?.status !== "ready") throw new Error("Expected fictional folder recovery.");
  expect(await f.controller.restoreForOwner(f.sourceId, f.id, "folder-restore", review.receipt)).toEqual({ status: "available" });
  expect(await readFile(f.path, "utf8")).toBe(f.original);
});

it.each(["cron/harbor.md", "grove/atlas.md"])("refuses offline folder drift at publication: %s", async (file) => {
  const f = await setup(true, false, false, undefined, false, undefined, "folder");
  f.observe(undefined);
  const review = (await f.controller.previewOwnerRestore(f.path))?.review;
  if (review?.status !== "ready") throw new Error("Expected fictional folder recovery.");
  const before = await readFile(f.path, "utf8"), path = join(f.home, file);
  cronInspection.atPublish = async () => {
    await writeFile(path, `${await readFile(path, "utf8")}\nChanged prompt only.`);
    return { status: "ready", overrides: new Map() };
  };
  try { expect(await f.controller.restoreForOwner(f.sourceId, f.id, "folder-restore", review.receipt)).toEqual({ status: "unavailable", reason: "config_changed" }); }
  finally { cronInspection.atPublish = undefined; }
  expect(await readFile(f.path, "utf8")).toBe(before);
});
