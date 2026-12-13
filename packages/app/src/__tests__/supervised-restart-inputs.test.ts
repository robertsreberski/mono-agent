import { beginCredentialPublication, withCredentialPublication } from "../setup/channel-credential-fence.js";
import { trustedTestScratch } from "./trusted-test-scratch.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { startTuiAdapter } from "@mono-agent/channel-operator";

import { ensureStartable } from "../service/start-preflight.js";
import { managedSettingsWorker, prepareSupervisedRestartInputs, runStart, verifySupervisedRestartInputs } from "../cli/commands/cli-background-command.js";
import { backgroundSnapshotForMetadata, captureBackgroundSnapshot, decodeBackgroundSnapshot, encodeBackgroundSnapshot } from "../service/background/background-snapshot.js";
import { createSupervisedRestartAuthority } from "../service/restart/supervised-restart-authority.js";
import { createSupervisedRestartLatch } from "../service/restart/supervised-restart-latch.js";
import { systemdUnitName } from "../service/systemd/systemd.js";
import { resolveApprovedBackgroundSnapshot } from "../service/background/approved-background-snapshot.js";
import { acquireFilesystemLifecycleLock } from "../service/launchd/launchd-lifecycle-lock.js";
import { buildLaunchdMaintenanceProgramArguments, deriveLaunchdMaintenanceLabel, launchdMaintenanceEntrypointPathForCli, launchdPathsFor, launchdMaintenanceCalendarMinute, deriveLaunchdLabel, parseLaunchdManagedWorkerDefinition } from "../service/launchd/launchd.js";
import { workerApprovalBinding } from "../cli/commands/cli-background-command.js";
import { materializeBackgroundRuntimeInputs } from "../service/background/background-snapshot.js";
import type { ParsedCliArgs } from "../cli/cli-args.js";

import * as launchd from "../service/launchd/launchd.js";
import * as workerLease from "../service/background/background-worker-lease.js";
import * as appController from "../host/app-controller.js";
import * as appEntry from "../host/app.js";
import * as maintenanceRuntime from "../service/managed-runtime/managed-runtime-maintenance-entry.js";
import { managedLaunchdLogMaintenanceEnvironment } from "../service/background/target.js";
import { inspectManagedSettingsTarget } from "../service/launchd/managed-settings-target.js";
import { withManagedSettingsLifecycle } from "../service/launchd/managed-settings-lifecycle.js";
import { managedSettingsOperationWriter } from "../service/launchd/managed-settings-operation.js";

const state = vi.hoisted(() => ({ home: "", root: "", packages: "none", runtimeRefusal: undefined as undefined | "replaced" | "missing" | "integrity" | "raw" }));
vi.mock("../host/account-home.js", () => ({ accountHomeDirectory: () => state.home }));
vi.mock("../service/managed-runtime/background-runtime.js", async (original) => {
  const actual = await original<typeof import("../service/managed-runtime/background-runtime.js")>();
  return { ...actual,
    verifyManagedRuntimeLaunch: async () => {
      // The typed verifier error carries fixed text; a raw error stands in for an unclassified failure with a path.
      if (state.runtimeRefusal === "raw") throw new Error(`EACCES: permission denied, lstat '${state.root}'`);
      if (state.runtimeRefusal !== undefined) throw new actual.ManagedRuntimeLaunchError(state.runtimeRefusal, `fixture ${state.runtimeRefusal} at ${state.root}`);
      return { installRoot: state.root, provenanceDetail: "fixture runtime", packageVersion: "0.25.1", cliSha256: "fixture", sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules };
    },
  };
});
vi.mock("../service/managed-runtime/managed-runtime-packages.js", () => ({ resolveConfiguredManagedRuntimePackages: async () => {
  if (state.packages === "missing") throw new Error("fixture package unavailable");
  if (state.packages === "outside") return [{ packageName: "@example/channel", packageSource: "/outside/package" }];
  if (state.packages === "available") return [{ packageName: "@example/channel", packageSource: `${state.root}/node_modules/@example/channel` }];
  return [];
} }));
let dir: string;
let configPath: string;
const config = () => JSON.stringify({
  runtime: { model: "openai-codex:gpt-6.1-terra", workspace: "." },
  context: { identityPath: "IDENTITY.md", soulPath: "SOUL.md", selectedSkills: [] },
  tools: { allowedTools: [], disallowedTools: [], mcpConfigPath: ".mcp.json" },
});
const env = { PATH: "/usr/bin:/bin", MODEL_API_KEY: "fictional-key" };

beforeEach(async () => {
  dir = trustedTestScratch("restart-inputs-");
  state.home = dir; state.root = join(dir, "runtime"); state.packages = "none"; state.runtimeRefusal = undefined;
  configPath = join(dir, "mono-agent.config.json");
  await writeFile(configPath, config());
  await writeFile(join(dir, ".env"), "MODEL_API_KEY=fictional-key\n");
  await writeFile(join(dir, "IDENTITY.md"), "# Identity\n\n## Role\n\nBe helpful.\n");
  await writeFile(join(dir, "SOUL.md"), "# Soul\n\nBe kind.\n");
  await writeFile(join(dir, ".mcp.json"), "{\"mcpServers\":{}}\n");
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function approved() {
  const snapshot = await captureBackgroundSnapshot({ cwd: dir, configPath, env });
  return { expectedBackgroundSnapshot: encodeBackgroundSnapshot(snapshot), expectedManagedRuntimeLaunch: "runtime-proof" } as ParsedCliArgs;
}
function launchctlPrint(pid: number, identity: string, args?: ParsedCliArgs): string {
  const argumentsList = ["/usr/bin/env", "-i", "MONO_AGENT_MANAGED_WORKER=1", "PATH=/usr/bin:/bin", "/node", "/cli.js", "start",
    "--foreground", "--config", identity, "--expected-background-snapshot", args?.expectedBackgroundSnapshot ?? "proof", "--expected-managed-runtime-launch", args?.expectedManagedRuntimeLaunch ?? "proof"];
  return `gui/501/com.mono-agent.demo = {\n\tpath = /tmp/demo.plist\n\tprogram = /usr/bin/env\n\targuments = {\n${argumentsList.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n\tlast exit code = (never exited)\n\n\tsemaphores = {\n\t\tsuccessful exit => 0\n\t}\n\tworking directory = ${dir}\n\tstdout path = /tmp/out.log\n\tstderr path = /tmp/err.log\n\tpid = ${pid}\n}\n`;
}

for (const file of ["mono-agent.config.json", ".env", "IDENTITY.md", "SOUL.md", ".mcp.json"]) {
  it(`approves valid ${file} edits and relaunches with unchanged cached argv`, async () => {
    const args = await approved();
    await writeFile(join(dir, file), `${await readFile(join(dir, file), "utf8")}\n`);
    let releaseLock: (() => Promise<void>) | undefined;
    const stop = vi.fn();
    const latch = createSupervisedRestartLatch(); latch.onStop(stop);
    const authority = createSupervisedRestartAuthority({ configPath, startedAt: "boot-1", platform: "darwin", pid: 4321,
      getuid: () => 501, launchdRunner: async () => ({ code: 0, stdout: launchctlPrint(4321, configPath, args), stderr: "" }),
      prepareStartupInputs: (signal) => prepareSupervisedRestartInputs({ args, cwd: dir, configPath, env, signal,
        runtime: { installRoot: state.root, provenanceDetail: "fixture", packageVersion: "0.25.1", cliSha256: "fixture", sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules },
        runner: async () => ({ code: 0, stdout: launchctlPrint(4321, configPath, args), stderr: "" }),
        pid: 4321, uid: 501, retainLifecycle: (release) => { releaseLock = release; },
      }),
    }, latch);
    const adapter = await startTuiAdapter({ apiKey: "owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
    try {
      const response = await fetch(`${adapter.baseUrl}/v1/restart`, { method: "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}" });
      expect(response.status).toBe(202);
      expect(latch.exitCode).toBe(42);
      expect(stop).toHaveBeenCalledTimes(1);
      const effective = resolveApprovedBackgroundSnapshot(workerApprovalBinding({ args, configPath }));
      expect(encodeBackgroundSnapshot(effective)).not.toBe(args.expectedBackgroundSnapshot);
      const replacement = await materializeBackgroundRuntimeInputs({ snapshot: effective, cwd: dir, env });
      await replacement.dispose();
    } finally { await adapter.stop(); await releaseLock?.(); }
  });
}

it("accepts unchanged launchd inputs and commits a supervised restart", async () => {
  const args = await approved();
  let releaseLock: (() => Promise<void>) | undefined;
  const stop = vi.fn(); const latch = createSupervisedRestartLatch(); latch.onStop(stop);
  const authority = createSupervisedRestartAuthority({ configPath, startedAt: "boot-1", platform: "darwin", pid: 4321,
    getuid: () => 501, launchdRunner: async () => ({ code: 0, stdout: launchctlPrint(4321, configPath, args), stderr: "" }),
    prepareStartupInputs: (signal) => prepareSupervisedRestartInputs({ args, cwd: dir, configPath, env, signal,
      runtime: { installRoot: state.root, provenanceDetail: "fixture", packageVersion: "0.25.1", cliSha256: "fixture", sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules },
      runner: async () => ({ code: 0, stdout: launchctlPrint(4321, configPath, args), stderr: "" }),
      pid: 4321, uid: 501, retainLifecycle: (release) => { releaseLock = release; },
    }),
  }, latch);
  const adapter = await startTuiAdapter({ apiKey: "owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
  try {
    const response = await fetch(`${adapter.baseUrl}/v1/restart`, { method: "POST",
      headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(202);
    expect(latch.exitCode).toBe(42);
    expect(stop).toHaveBeenCalledTimes(1);
  } finally { await adapter.stop(); await releaseLock?.(); }
});

describe("systemd structural startup rule", () => {
  async function requestAfterEdit(edit: () => Promise<void>) {
    const args = await approved();
    await edit();
    const stop = vi.fn(); const latch = createSupervisedRestartLatch(); latch.onStop(stop);
    const authority = createSupervisedRestartAuthority({ configPath, startedAt: "boot-1", platform: "linux", pid: 777,
      systemdRun: async () => ({ code: 0, stderr: "", stdout: ["LoadState=loaded", "ActiveState=active", "MainPID=777",
        `FragmentPath=/tmp/${systemdUnitName(configPath)}`,
        `ExecStart=argv[]=/node /cli start --foreground --config ${configPath} --expected-background-snapshot proof`,
        "Restart=on-failure"].join("\n") }),
      verifyStartupInputs: () => verifySupervisedRestartInputs({ args, cwd: dir, configPath, env, platform: "linux" }),
    }, latch);
    const adapter = await startTuiAdapter({ apiKey: "owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
    try {
      const response = await fetch(`${adapter.baseUrl}/v1/restart`, { method: "POST",
        headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}" });
      return { status: response.status, exitCode: latch.exitCode, stop, body: await response.json() };
    } finally { await adapter.stop(); }
  }
  it("accepts valid edited config and commits a supervised relaunch", async () => {
    const result = await requestAfterEdit(async () => { await writeFile(configPath, `${config()}\n`); });
    const pre = await ensureStartable({ configPath }, { ...env }, { cwd: dir, configPath });
    expect(pre).toMatchObject({ ok: true });
    expect(result).toMatchObject({ status: 202 });
    expect(result.exitCode).toBe(42);
    expect(result.stop).toHaveBeenCalledTimes(1);
  });
  it("refuses invalid edited config before stop", async () => {
    const result = await requestAfterEdit(async () => { await writeFile(configPath, "{invalid-json"); });
    expect(result.status).toBe(409);
    expect(result.exitCode).toBe(0);
    expect(result.stop).not.toHaveBeenCalled();
  });
});

async function preparedRequest(edit: () => Promise<void>, afterPrepare?: () => Promise<void>) {
  const args = await approved();
  await edit();
  let cleanup: Promise<void> | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  const stop = vi.fn(); const latch = createSupervisedRestartLatch(); latch.onStop(stop);
  const authority = createSupervisedRestartAuthority({ configPath, startedAt: "fixture-boot", platform: "darwin", pid: 4321,
    getuid: () => 501, launchdRunner: async () => ({ code: 0, stdout: launchctlPrint(4321, configPath, args), stderr: "" }),
    prepareStartupInputs: async (signal) => {
      const prepared = await prepareSupervisedRestartInputs({ args, cwd: dir, configPath, env, signal,
      runtime: { installRoot: state.root, provenanceDetail: "fixture", packageVersion: "0.25.1", cliSha256: "fixture", sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules },
      runner: async () => ({ code: 0, stdout: launchctlPrint(4321, configPath, args), stderr: "" }), pid: 4321, uid: 501,
      retainLifecycle: (release) => { releaseLock = release; },
      });
      if (prepared.supported) await afterPrepare?.();
      return { ...prepared, dispose: () => cleanup ??= prepared.dispose() };
    },
  }, latch);
  const adapter = await startTuiAdapter({ apiKey: "fictional-owner", responder: { respond: async () => ({ text: "unused" }) }, restart: authority });
  try {
    const response = await fetch(`${adapter.baseUrl}/v1/restart`, { method: "POST", headers: {
      "content-type": "application/json", authorization: "Bearer fictional-owner" }, body: "{}" });
    const body = await response.json() as { error: { message: string } };
    const snapshot = resolveApprovedBackgroundSnapshot(workerApprovalBinding({ args, configPath }));
    return { status: response.status, body, stop, exitCode: latch.exitCode, snapshot, original: args.expectedBackgroundSnapshot };
  } finally { await adapter.stop(); await cleanup; await releaseLock?.(); }
}

it.each([
  ["config", async () => writeFile(configPath, "{malformed")],
  [".env", async () => { await rm(join(dir, ".env")); await symlink(configPath, join(dir, ".env")); }],
  ["IDENTITY", async () => rm(join(dir, "IDENTITY.md"))],
  ["SOUL", async () => rm(join(dir, "SOUL.md"))],
  ["MCP", async () => writeFile(join(dir, ".mcp.json"), "{malformed")],
] as const)("refuses invalid %s with its cause and no approval or stop", async (cause, edit) => {
  const result = await preparedRequest(edit);
  expect(result.status).toBe(409); expect(result.exitCode).toBe(0); expect(result.stop).not.toHaveBeenCalled();
  expect(result.body.error.message).toMatch(new RegExp(cause, "i"));
  expect(encodeBackgroundSnapshot(result.snapshot)).toBe(result.original);
});

it.each(["missing", "outside"])("refuses %s config-selected package in the fixed runtime closure", async (packages) => {
  const result = await preparedRequest(async () => { state.packages = packages; await writeFile(configPath, `${config()}\n`); });
  expect(result.status).toBe(409); expect(result.body.error.message).toContain("pinned runtime");
  expect(result.body.error.message).toContain("terminal"); expect(result.exitCode).toBe(0); expect(result.stop).not.toHaveBeenCalled();
  expect(encodeBackgroundSnapshot(result.snapshot)).toBe(result.original);
});

it.each([
  ["replaced", /Pinned runtime was replaced after this agent started/u],
  ["missing", /Pinned runtime is missing or unsafe/u],
  ["integrity", /Pinned runtime failed integrity checks/u],
  ["raw", /Pinned runtime could not be verified/u],
] as const)("refuses a %s pinned runtime with bounded terminal recovery and no approval or stop", async (refusal, cause) => {
  const result = await preparedRequest(async () => { state.runtimeRefusal = refusal; await writeFile(configPath, `${config()}\n`); });
  expect(result.status).toBe(409); expect(result.exitCode).toBe(0); expect(result.stop).not.toHaveBeenCalled();
  const message = result.body.error.message;
  // Reaches the console intact: within the restart capability's 256-byte reason bound.
  expect(message).toMatch(cause);
  expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(256);
  expect(message).toContain("the old worker is still serving");
  expect(message).toContain("Run `mono-agent restart` in the agent folder with the CLI that controls it");
  expect(message).toContain("managed clone");
  expect(message).toContain("retrying here is refused the same way");
  expect(message).not.toContain(dir);
  expect(message).not.toContain("fixture");
  expect(encodeBackgroundSnapshot(result.snapshot)).toBe(result.original);
});

it("accepts a config-selected package already available in the verified closure", async () => {
  const result = await preparedRequest(async () => { state.packages = "available"; await writeFile(configPath, `${config()}\n`); });
  expect(result.status).toBe(202); expect(result.exitCode).toBe(42); expect(result.stop).toHaveBeenCalledTimes(1);
});

it("reconstructs changed and deleted dotenv values instead of approving stale worker env", async () => {
  const result = await preparedRequest(async () => { await writeFile(join(dir, ".env"), "NEW_VALUE=fictional-new-value\n"); });
  expect(result.status).toBe(202);
  const replacement = await materializeBackgroundRuntimeInputs({ snapshot: result.snapshot, cwd: dir, env: { PATH: env.PATH, NEW_VALUE: "fictional-new-value" } });
  try { expect(replacement.environment.MODEL_API_KEY).toBeUndefined(); expect(replacement.environment.NEW_VALUE).toBe("fictional-new-value"); }
  finally { await replacement.dispose(); }
});

it("refuses lifecycle contention without publication", async () => {
  let unlock: (() => Promise<void>) | undefined;
  const result = await preparedRequest(async () => {
    const label = deriveLaunchdLabel(configPath);
    unlock = await acquireFilesystemLifecycleLock({ label, paths: launchdPathsFor(label) });
  });
  try {
    expect(result.status).toBe(409); expect(result.body.error.message).toContain("lifecycle command");
    expect(result.exitCode).toBe(0); expect(result.stop).not.toHaveBeenCalled();
    expect(encodeBackgroundSnapshot(result.snapshot)).toBe(result.original);
  } finally { await unlock?.(); }
});

it.each(["mono-agent.config.json", ".env", "IDENTITY.md", "SOUL.md", ".mcp.json"])("refuses %s edited after final preparation and before synchronous acceptance", async (file) => {
  const result = await preparedRequest(async () => undefined, async () => {
    await writeFile(join(dir, file), `${await readFile(join(dir, file), "utf8")}\n`);
  });
  expect(result.status).toBe(409);
  expect(result.body.error.message).toContain("inputs changed while preparing the restart");
  expect(result.exitCode).toBe(0); expect(result.stop).not.toHaveBeenCalled();
  expect(encodeBackgroundSnapshot(result.snapshot)).toBe(result.original);
});

it.each(["valid", "drift", "legacy-held", "refused-candidate"] as const)("verifies held preparation ownership and both startup proofs (%s)", async (variant) => {
  const drift = variant === "drift";
  const refused = variant !== "valid";
  const args = await approved();
  const label = deriveLaunchdLabel(configPath);
  const target = { label, paths: launchdPathsFor(label) };
  const root = dirname(target.paths.logDir);
  const helperLabel = deriveLaunchdMaintenanceLabel(label);
  const helperArgv = buildLaunchdMaintenanceProgramArguments({
    label: helperLabel, nodePath: "/node", cliPath: launchdMaintenanceEntrypointPathForCli("/runtime/dist/cli.js"), configPath, cwd: root,
    controllerCliPath: "/controller/cli.js", agentCwd: dir, agentPath: env.PATH,
    expectedManagedRuntimeLaunch: args.expectedManagedRuntimeLaunch!, environment: managedLaunchdLogMaintenanceEnvironment(env), calendarMinute: launchdMaintenanceCalendarMinute(label),
  });
  const helper = [`\tprogram = /usr/bin/env`, "\targuments = {", ...helperArgv.map((part) => `\t\t${part}`), "\t}",
    `\tpath = ${resolve(target.paths.launchAgentsDir, `${helperLabel}.plist`)}`, `\tworking directory = ${root}`].join("\n");
  const worker = launchctlPrint(4321, configPath, args).replace("/cli.js", "/runtime/dist/cli.js");
  const runner = async (argv: readonly string[]) => ({ code: 0, stderr: "", stdout: argv[1]?.endsWith(`/${helperLabel}`) ? helper : worker });
  const signal = new AbortController().signal;
  const capabilities = vi.spyOn(maintenanceRuntime, "readManagedRuntimeUpdateCapabilities").mockResolvedValue(["source-guard-1"]);
  let release: (() => Promise<void>) | undefined;
  const input = { args, cwd: dir, configPath, env, signal, runner, pid: 4321, uid: 501,
    runtime: { installRoot: state.root, provenanceDetail: "fixture", packageVersion: "0.25.1", cliSha256: "fixture", sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules },
    retainLifecycle: (unlock: () => Promise<void>) => { release = unlock; },
  };
  try {
    expect((await prepareSupervisedRestartInputs({ ...input, heldLifecycle: {} })).supported).toBe(false);
    expect(capabilities).not.toHaveBeenCalled();
    const definition = parseLaunchdManagedWorkerDefinition(worker)!;
    await expect(inspectManagedSettingsTarget({ target, definition, runner, uid: 501, signal })).rejects.toThrow("target could not be verified");
    capabilities.mockResolvedValue(["source-guard-1", "managed-settings-operation-1"]);
    const identity = await inspectManagedSettingsTarget({ target, definition, runner, uid: 501, signal });
    const loaded = await captureBackgroundSnapshot({ cwd: dir, configPath, env });
    const gate = managedSettingsWorker(input, { verify: async () => ({ supported: true }),
      accept: () => ({ kind: "refused", reason: "fixture" }), beginStop: () => undefined,
      processIdentity: () => ({ pid: 4321, startedAt: new Date().toISOString() }),
    }, loaded);
    const binding = { ...identity, sourceId: "fixture-source", configPath, cwd: dir,
      workerVersion: 1 as const, helperVersion: 1 as const, process: { pid: 4321, startedAt: new Date().toISOString() },
      holdUntil: new Date(Date.now() + 86_400_000).toISOString(), loadedSnapshot: args.expectedBackgroundSnapshot!, expiresAt: new Date(Date.now() + 60_000).toISOString(), revision: "1".repeat(64), receiptDigest: "2".repeat(64),
    };
    await expect(gate.verifyBinding({ ...binding, definitionDigest: "5".repeat(64) }, signal)).rejects.toThrow();
    const legacy = backgroundSnapshotForMetadata(loaded);
    const legacyGate = managedSettingsWorker(input, gate.authority, legacy);
    await expect(legacyGate.verifyBinding({ ...binding, loadedSnapshot: encodeBackgroundSnapshot(legacy) }, signal))
      .rejects.toThrow("does not cover Cron and Webhook folders");
    const assertBeforeWrite = await gate.verifyBinding(binding, signal);
    expect(assertBeforeWrite).not.toThrow();
    const assertion = await withManagedSettingsLifecycle(target, async (heldLifecycle) => {
      const operationId = "fixture-op";
      await managedSettingsOperationWriter.prepare(heldLifecycle, { operationId, binding: { ...identity, sourceId: "fixture-source", configPath, cwd: dir,
        workerVersion: 1, helperVersion: 1, process: { pid: 4321, startedAt: new Date().toISOString() },
        holdUntil: new Date(Date.now() + 86_400_000).toISOString(), loadedSnapshot: variant === "legacy-held"
          ? encodeBackgroundSnapshot(backgroundSnapshotForMetadata(loaded)) : args.expectedBackgroundSnapshot!, expiresAt: new Date(Date.now() + 60_000).toISOString(), revision: "1".repeat(64), receiptDigest: "2".repeat(64),
      } });
      await managedSettingsOperationWriter.checkpoint(heldLifecycle, operationId, { phase: "saving" });
      await managedSettingsOperationWriter.checkpoint(heldLifecycle, operationId, { phase: "save_intent", intent: {
        configDigest: "3".repeat(64), backupDigest: "4".repeat(64), changeCount: 1,
      } });
      const proposed = JSON.parse(config());
      if (drift) proposed.webhook = { defaultMode: "async" };
      await writeFile(configPath, JSON.stringify(proposed));
      if (variant === "refused-candidate") {
        await mkdir(join(dir, "webhook"));
        await writeFile(join(dir, "webhook", "fixture.md"), "No endpoint path.\n");
      }
      expect(assertBeforeWrite).toThrow();
      const snapshot = await captureBackgroundSnapshot({ cwd: dir, configPath, env });
      await managedSettingsOperationWriter.checkpoint(heldLifecycle, operationId, { phase: "saved", save: {
        configDigest: "3".repeat(64), backupDigest: "4".repeat(64), savedAt: new Date().toISOString(), changeCount: 1,
        expectedConfigFingerprint: snapshot.configFingerprint, expectedTriggerInputsFingerprint: (variant === "refused-candidate" ? snapshot : loaded).triggerInputsFingerprint!,
      } });
      const prepared = await prepareSupervisedRestartInputs({ ...input, heldLifecycle });
      try {
        if (refused) {
          expect(prepared.supported).toBe(false);
          expect(encodeBackgroundSnapshot(resolveApprovedBackgroundSnapshot(workerApprovalBinding({ args, configPath })))).toBe(args.expectedBackgroundSnapshot);
          return true;
        }
        expect(prepared).toMatchObject({ supported: true, configFingerprint: snapshot.configFingerprint });
        expect(await acquireFilesystemLifecycleLock(target)).toBeUndefined();
        expect(encodeBackgroundSnapshot(resolveApprovedBackgroundSnapshot(workerApprovalBinding({ args, configPath })))).toBe(args.expectedBackgroundSnapshot);
        const latch = createSupervisedRestartLatch();
        expect(latch.accept(prepared, prepared.publish).kind).toBe("accepted");
        expect(resolveApprovedBackgroundSnapshot(workerApprovalBinding({ args, configPath })).configFingerprint).toBe(snapshot.configFingerprint);
        return true;
      } finally { await prepared.dispose(); }
    });
    expect(assertion).toBe(true);
    const reacquire = await acquireFilesystemLifecycleLock(target);
    if (refused) {
      expect(reacquire).toBeTypeOf("function");
      await reacquire?.();
    } else expect(reacquire).toBeUndefined();
  } finally { capabilities.mockRestore(); await release?.(); }
});


it.each([
  ["managed-mac", undefined], ["terminal-mac", undefined], ["systemd-linux", undefined],
  ["managed-mac", "openai-api"], ["terminal-mac", "webhook"], ["systemd-linux", "webhook"],
] as const)("reaches app startup with the expected supervision for %s (listener fence=%s)", async (mode, card) => {
  const args = { ...await approved(), foreground: true, configPath };
  if (card !== undefined) await withCredentialPublication(configPath, () => beginCredentialPublication(configPath, join(dir, ".env"), card));
  const guard = new Error("fixture stopped at app startup");
  await mkdir(join(dir, ".mono-agent", "locks"), { mode: 0o700 });
  const hostPlatform = process.platform;
  const stopAtStartup = async (): Promise<never> => {
    expect(process.platform).toBe(hostPlatform);
    throw guard;
  };
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
  const launcher = vi.spyOn(launchd, "makeLaunchctlRunner").mockReturnValue(async () => ({ code: 113, stdout: "", stderr: "" }));
  const lease = vi.spyOn(workerLease, "acquireBackgroundWorkerLease").mockResolvedValue({ path: "fixture", configPath, ownerPid: process.pid, release: async () => undefined });
  const verified = vi.spyOn(appController, "startVerifiedManagedMonoAgentApp").mockImplementation(stopAtStartup);
  const foreground = vi.spyOn(appEntry, "startMonoAgentApp").mockImplementation(stopAtStartup);
  try {
    const systemd = mode === "systemd-linux";
    await expect(runStart(args, { ...env }, mode === "managed-mac", systemd, systemd ? "linux" : "darwin")).rejects.toBe(guard);
    if (mode === "managed-mac") {
      expect(foreground).not.toHaveBeenCalled();
      expect(verified).toHaveBeenCalledOnce();
      const [options, , managed] = verified.mock.calls[0]!;
      expect(managed?.authority).toBe(options.restartAuthority);
      expect(managed?.authority.prepareHeld).toBeTypeOf("function");
    } else {
      expect(verified).not.toHaveBeenCalled();
      expect(foreground).toHaveBeenCalledOnce();
      expect(foreground.mock.calls[0]?.[0]?.restartAuthority?.prepareHeld).toBeUndefined();
    }
  } finally {
    cwd.mockRestore(); launcher.mockRestore(); lease.mockRestore(); verified.mockRestore(); foreground.mockRestore();
  }
});


it("requests a plain managed restart for a proof-less previous approval rather than treating it as changed", async () => {
  const args = await approved();
  const legacy = backgroundSnapshotForMetadata(decodeBackgroundSnapshot(args.expectedBackgroundSnapshot!));
  const runner = vi.fn();
  expect(await prepareSupervisedRestartInputs({ args: { ...args, expectedBackgroundSnapshot: encodeBackgroundSnapshot(legacy) },
    cwd: dir, configPath, env, signal: new AbortController().signal, runner,
    runtime: { installRoot: state.root, provenanceDetail: "fixture", packageVersion: "0.25.1", cliSha256: "fixture", sourceClosureSha256: "a".repeat(64), nodeAbi: process.versions.modules },
    retainLifecycle: () => undefined,
  })).toMatchObject({ supported: false, reason: expect.stringContaining("does not cover Cron and Webhook folders") });
  expect(runner).not.toHaveBeenCalled();
});

it("keeps the systemd trigger comparison on supervised restart, not boot", async () => {
  const args = { ...await approved(), foreground: true, configPath };
  await mkdir(join(dir, "cron"));
  await writeFile(join(dir, "cron", "fixture.md"), "---\nexpression: '* * * * *'\n---\nFictional scheduled prompt.\n");
  expect(await verifySupervisedRestartInputs({ args, cwd: dir, configPath, env, platform: "linux" })).toMatchObject({ supported: false,
    reason: expect.stringContaining("Cron or Webhook startup inputs changed") });
  const guard = new Error("Reached the configured app boundary.");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
  const lease = vi.spyOn(workerLease, "acquireBackgroundWorkerLease").mockResolvedValue({ path: "fixture", configPath, ownerPid: process.pid, release: async () => undefined });
  const start = vi.spyOn(appEntry, "startMonoAgentApp").mockRejectedValue(guard);
  try {
    for (const encoded of [args.expectedBackgroundSnapshot!, encodeBackgroundSnapshot(backgroundSnapshotForMetadata(decodeBackgroundSnapshot(args.expectedBackgroundSnapshot!)))]) {
      await expect(runStart({ ...args, expectedBackgroundSnapshot: encoded }, { ...env }, false, true, "linux")).rejects.toBe(guard);
      const input = start.mock.lastCall?.[0];
      expect(input?.triggerConfigs?.cron).toMatchObject({ jobs: [{ id: "fixture" }] });
      expect(input?.configReadPath).toBeUndefined();
      expect(input?.privateRuntimePaths).toBeUndefined();
    }
  } finally { cwd.mockRestore(); lease.mockRestore(); start.mockRestore(); }
});


it.each(["linux", "darwin"] as const)("explains why supervised restart needs a fresh approval on %s", async (platform) => {
  const args = await approved();
  const legacy = backgroundSnapshotForMetadata(decodeBackgroundSnapshot(args.expectedBackgroundSnapshot!));
  const result = await verifySupervisedRestartInputs({ args: { ...args, expectedBackgroundSnapshot: encodeBackgroundSnapshot(legacy) },
    cwd: dir, configPath, env, platform });
  expect(result).toEqual({ supported: false, reason: "Startup proof does not cover Cron and Webhook folders. Run `mono-agent restart` from the agent folder first." });
});
