import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { readSettingsJson, writeSettingsJson } from "@mono-agent/contracts";
import type { TraceSourceListItem } from "@mono-agent/observability";
import { resolveApprovedBackgroundSnapshot } from "../service/background/approved-background-snapshot.js";
import { captureDurableBackgroundInputs, encodeBackgroundSnapshot } from "../service/background/background-snapshot.js";
import { acquireBackgroundWorkerLease } from "../service/background/background-worker-lease.js";
import { managedLaunchdLogMaintenanceEnvironment } from "../service/background/target.js";
import { buildLaunchdMaintenanceProgramArguments, buildLaunchdProgramArguments, deriveLaunchdLabel, deriveLaunchdMaintenanceLabel, launchdMaintenanceEntrypointPathForCli, launchdPathsFor } from "../service/launchd/launchd.js";
import { createManagedSettingsController } from "../service/launchd/managed-settings-controller.js";
import { withManagedSettingsLifecycle } from "../service/launchd/managed-settings-lifecycle.js";
import { managedSettingsOperationWriter } from "../service/launchd/managed-settings-operation.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";

const state = vi.hoisted(() => ({ home: "" }));
vi.mock("../host/account-home.js", () => ({ accountHomeDirectory: () => state.home }));
vi.mock("../service/managed-runtime/managed-runtime-maintenance-entry.js", () => ({ readManagedRuntimeUpdateCapabilities: async () => ["managed-settings-operation-1"] }));
vi.mock("../service/managed-runtime/background-runtime.js", async (original) => ({ ...await original<typeof import("../service/managed-runtime/background-runtime.js")>(), verifyManagedRuntimeLaunch: async () => ({ provenanceDetail: "test fixture" }) }));
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true }))); });

async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "settings-recovery-"))); roots.push(home); state.home = home;
  const path = join(home, "mono-agent.config.json");
  const original = ' { "agent": { "name": "Harbor" }, "runtime": { "model": "openai-codex:gpt-6.1-terra" }, "context": { "identityPath": "IDENTITY.md" } }\n';
  await writeFile(path, original);
  await writeFile(join(home, "IDENTITY.md"), "# Identity\nA fictional fixture.\n");
  const label = deriveLaunchdLabel(path);
  const helperLabel = deriveLaunchdMaintenanceLabel(label);
  const paths = launchdPathsFor(label, home);
  const managedRoot = dirname(paths.logDir);
  const env = { PATH: "/usr/bin:/bin" };
  const capture = () => captureDurableBackgroundInputs({ cwd: home, configPath: path, operationalEnvironment: env });
  const originalSnapshot = (await capture()).snapshot;
  const anchor = { label, managedRoot, configPath: path, encodedSnapshot: encodeBackgroundSnapshot(originalSnapshot), launchProof: "fixture-proof" };
  const cli = "/runtime/dist/cli.js";
  const workerArgs = buildLaunchdProgramArguments({ label, cwd: home, nodePath: "/node", cliPath: cli, configPath: path, expectedBackgroundSnapshot: anchor.encodedSnapshot,
    expectedManagedRuntimeLaunch: anchor.launchProof, environment: { ...env, MONO_AGENT_MANAGED_WORKER: "1" }, stdoutPath: paths.stdoutPath, stderrPath: paths.stderrPath });
  const helperArgs = buildLaunchdMaintenanceProgramArguments({ label: helperLabel, cwd: managedRoot, nodePath: "/node", cliPath: launchdMaintenanceEntrypointPathForCli(cli),
    controllerCliPath: "/controller/cli.js", configPath: path, agentCwd: home, agentPath: env.PATH, expectedManagedRuntimeLaunch: anchor.launchProof,
    environment: managedLaunchdLogMaintenanceEnvironment(env), calendarMinute: 0 });
  const format = (args: readonly string[], dir: string, plist: string) => ["\tprogram = /usr/bin/env", `\tworking directory = ${dir}`, `\tpath = ${plist}`, "\targuments = {",
    ...args.map((value) => `\t\t${value}`), "\t}", ""].join("\n");
  let pid: number | undefined = 3141;
  let clock = Date.now();
  const startedAt = new Date(clock - 1_000).toISOString();
  const sourceId = "fixture-source";
  const process = { pid, startedAt };
  let sources: TraceSourceListItem[] = [{ schema: "agent-runtime.trace-source.v1", sourceId, label: "Harbor", pid, startedAt, status: "running", health: "running",
    configPath: path, artifactDir: join(home, "artifacts"), updatedAt: new Date(clock).toISOString(), warnings: [],
    metadata: { lifecycle: { startupCompleted: true }, backgroundSnapshot: originalSnapshot },
  }];
  const runner = vi.fn(async (args: readonly string[]) => ({ code: 0, stderr: "", stdout: args[0] !== "print" ? "" : args[1]?.endsWith(`/${helperLabel}`)
    ? format(helperArgs, managedRoot, resolve(paths.launchAgentsDir, `${helperLabel}.plist`))
    : format(workerArgs, home, paths.plistPath) + `\tstdout path = ${paths.stdoutPath}\n\tstderr path = ${paths.stderrPath}\n\tsemaphores = {\n\t\tsuccessful exit => 0\n\t}\n`
      + (pid === undefined ? "\tstate = not running\n" : `\tstate = running\n\tpid = ${pid}\n`),
  }));
  const controller = createManagedSettingsController({ home, registryDir: home, runner, uid: 501, clock: () => clock, loadSources: async () => sources, isAlive: (value) => value === pid });
  const id = "save-1";
  const target = { label, paths };
  expect(await controller.prepareSave(sourceId, id, { version: 1, process, confirmed: true, receipt: "a".repeat(64), revision: "b".repeat(64), expiresAt: new Date(clock + 60_000).toISOString() })).toEqual({ available: true });
  await withManagedSettingsLifecycle(target, async (held) => {
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "saving" });
    await writeSettingsJson({ path, patch: { agent: { name: "Fixture startup failure" } }, guarded: { expectedVersion: (await readSettingsJson(path)).version,
      validate: async () => undefined, commit: { signal: new AbortController().signal,
        beforeBackup: ({ version, backupDigest }) => managedSettingsOperationWriter.checkpoint(held, id, { phase: "save_intent", intent: { configDigest: version, backupDigest, changeCount: 1 } }),
        onPublished: () => undefined,
      },
    } });
    const saved = (await capture()).snapshot;
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "saved", save: {
      configDigest: (await readSettingsJson(path)).version, backupDigest: (await import("node:crypto")).createHash("sha256").update(await readFile(`${path}.bak`)).digest("hex"),
      expectedConfigFingerprint: saved.configFingerprint, savedAt: new Date(clock).toISOString(), changeCount: 1,
    } });
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "dispatch_started", expectedConfigFingerprint: saved.configFingerprint, startedAt: new Date(clock).toISOString() });
  });
  return { home, path, original, id, anchor, sourceId, runner, controller, capture,
    advance: (ms: number) => { clock += ms; },
    observe: (next: number | undefined) => { pid = next; sources = []; },
    ready: (next: number, snapshot: typeof originalSnapshot) => {
      pid = next;
      sources = [{ schema: "agent-runtime.trace-source.v1", sourceId, label: "Harbor", pid, startedAt: new Date(clock).toISOString(), status: "running", health: "running",
        configPath: path, artifactDir: join(home, "artifacts"), updatedAt: new Date(clock).toISOString(), warnings: [], metadata: { lifecycle: { startupCompleted: true }, backgroundSnapshot: snapshot },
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
    f.advance(1_000); f.ready(2720, effective);
    expect(await f.controller.status(f.sourceId)).toMatchObject({ restore: { kind: "restored", start: "accepted", reconnect: "verified" } });
    expect(await f.controller.restore(f.sourceId, f.id, "restore-2", preview.receipt)).toMatchObject({ status: "unavailable", reason: "already_used" });
  } finally { if (timer !== undefined) clearTimeout(timer); await current?.release(); }
});

it("does not attest a ready replacement with the wrong fingerprint, even after the waiting window", async () => {
  const f = await setup();
  f.advance(121_000);
  f.ready(2720, { ...(await f.capture()).snapshot, configFingerprint: "wrong-fingerprint" });
  expect(await f.controller.status(f.sourceId)).toMatchObject({ restart: "unknown", reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "down_unverified" } });
  f.ready(2720, (await f.capture()).snapshot);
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
