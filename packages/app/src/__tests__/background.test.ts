import { addLauncherFixtureSignature, fakeLauncherCodesign, installedLauncherFixture, launcherArtifactFixture } from "./fixtures/installed-launcher.js";
import { prepareLaunchdLauncher } from "../service/launchd/launcher-bundle.js";
import { launcherPaths, readPerServiceLauncher, readSharedLauncher, sharedLauncherPaths } from "../service/launchd/launcher-paths.js";
import { readLaunchdPlistArguments } from "../service/launchd/launchd.js";
import { writeOwnerPrivateLaunchdFile } from "../service/launchd/plist-files.js";
import { withLegacyWebWorker } from "./fixtures/launchd-worker-print.js";
import { errorLine } from "../cli/ui.js";
import { maintainLaunchdLogsWithLifecycleLockOperation } from "../service/launchd/background-log-maintenance.js";
import { ensureManagedBackgroundRuntime, defaultManagedBackgroundRuntimeDeps, verifyManagedRuntimeLaunch } from "../service/managed-runtime/background-runtime.js";
import { verifyManagedRuntimeMaintenanceEntrypoint } from "../service/managed-runtime/managed-runtime-maintenance-entry.js";
import { runWebCommand } from "../cli/commands/web-command.js";
import { allowUnattendedMaintenanceStop, MAINTENANCE_MAX_DEFERRAL_MS, type LaunchdMaintenanceActivityStatus } from "../service/launchd/launchd-maintenance-activity.js";
import type { WorkerActivityProbe } from "../durable-state/activity-snapshot.js";
import { LAUNCHD_LOG_MAX_BYTES } from "../service/launchd/launchd-logs.js";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it, vi } from "vitest";

import { listTraceSources, registerTraceSource } from "@mono-agent/observability";
import type { RecordedRunListItem, TraceSourceListItem } from "@mono-agent/observability";

import { pollInstanceReady, ensureBackgroundReady, forceRestartBackground, maintainLaunchdController, unattendedLogDeps, restartBackground, startBackground, stopBackground, tailLogs } from "../service/background/background.js";
import { canonicalBackgroundConfigPath, managedLaunchdLogMaintenanceEnvironment, resolveInstanceTarget } from "../service/background/target.js";
import { defaultBackgroundDeps } from "../service/background/deps.js";
import { statusBackground } from "../service/background/status.js";
import { acquireFilesystemLifecycleLock } from "../service/launchd/launchd-lifecycle-lock.js";
import { acquireSharedLaunchdLogLock, sharedLaunchdLogLockTarget } from "../service/launchd/launchd-lifecycle-lock.js";
import { withLaunchdMaintenanceControllerLock } from "../service/launchd/launchd-maintenance-gate.js";
import type { BackgroundDeps, InstanceTarget } from "../service/background/types.js";
import type { BackgroundSnapshot } from "../service/background/background-snapshot.js";
import { invalidateApprovedBackgroundSnapshots, parkApprovedBackgroundSnapshots, resolveApprovedBackgroundSnapshot, stageApprovedBackgroundSnapshot } from "../service/background/approved-background-snapshot.js";
import { encodeBackgroundSnapshot } from "../service/background/background-snapshot.js";
import type { LaunchdLogInspection } from "../service/launchd/launchd-logs.js";
import { buildLaunchdProgramArguments, buildPlistXml, deriveLaunchdLabel, deriveLaunchdMaintenanceLabel, launchdPathsFor } from "../service/launchd/launchd.js";
import { recordManagedSnapshotRefusal } from "../cli/commands/cli-background-command.js";
import type { LaunchctlRunner } from "../service/launchd/launchd.js";
import type { ProcessIncarnation } from "@mono-agent/conversation/process-incarnation";
import type { OwnerPrivateLock } from "../durable-state/owner-private-lock.js";
import { readLaunchdStartupRefusal, clearLaunchdSnapshotRefusal, writeLaunchdStartupRefusal } from "../service/launchd/launchd-snapshot-refusal.js";
import {
  readLaunchdLogMonitorStatus,
  removeLaunchdLogMonitorStatus,
  writeLaunchdLogMonitorStatus,
} from "../service/launchd/launchd-log-monitor-status.js";

import { inspectMaintenanceSource } from "../service/update/maintenance-source.js";
import { checkoutBlockers, updateMaintenanceFixture } from "./fixtures/update-maintenance-source-fixture.js";

const POLL = { timeoutMs: 5_000, intervalMs: 100 };
const CLOCK_START = 1_000_000;
const execFileAsync = promisify(execFile);

function processIncarnation(id: string): ProcessIncarnation {
  return {
    schema: "mono-agent.process-incarnation.v1",
    bootSessionId: "boot-test",
    processStartId: id,
  };
}

function makeTarget(
  overrides: Omit<Partial<InstanceTarget>, "expectedSnapshot"> & {
    readonly expectedSnapshot?: BackgroundSnapshot | undefined;
  } = {},
): InstanceTarget {
  const label = "com.mono-agent.demo-0a1b2c3d";
  const { expectedSnapshot, ...targetOverrides } = overrides;
  const target: InstanceTarget = {
    cwd: "/work/demo",
    configPath: "/work/demo/mono-agent.config.json",
    label,
    registryDir: "/home/u/.mono-agent/trace-sources",
    staleAfterMs: 30_000,
    paths: {
      launchAgentsDir: "/home/u/Library/LaunchAgents",
      logDir: "/home/u/.mono-agent/logs",
      plistPath: `/home/u/Library/LaunchAgents/${label}.plist`,
      stdoutPath: `/home/u/.mono-agent/logs/${label}.out.log`,
      stderrPath: `/home/u/.mono-agent/logs/${label}.err.log`,
    },
    nodePath: "/usr/local/bin/node",
    cliPath: "/opt/app/dist/cli.js",
    configurationEnvironment: { PATH: "/usr/bin:/bin" },
    environment: { PATH: "/usr/bin:/bin", MONO_AGENT_MANAGED_WORKER: "1" },
    ...targetOverrides,
    ...(expectedSnapshot === undefined ? {} : { expectedSnapshot }),
  };
  return Object.prototype.hasOwnProperty.call(overrides, "expectedSnapshot")
    ? target
    : { ...target, expectedSnapshot: makeSnapshot(target) };
}

function makeSource(target: InstanceTarget, overrides: Partial<TraceSourceListItem> = {}): TraceSourceListItem {
  const metadata = {
    reason: "startup-complete",
    lifecycle: { startupCompleted: true },
    channels: {
      telegram: { kind: "running" },
      slack: { kind: "waiting_for_config", reason: "Missing appToken" },
    },
    ...(overrides.metadata ?? {}),
    ...(target.expectedSnapshot === undefined || overrides.metadata?.backgroundSnapshot !== undefined
      ? {}
      : { backgroundSnapshot: target.expectedSnapshot }),
  };
  return {
    schema: "agent-runtime.trace-source.v1",
    sourceId: "mono-agent-abcdef012345",
    label: "Mono Agent",
    artifactDir: "/work/demo/.mono-agent/artifacts",
    pid: 4321,
    status: "running",
    startedAt: new Date(CLOCK_START).toISOString(),
    updatedAt: new Date(CLOCK_START).toISOString(),
    configPath: target.configPath,
    health: "running",
    warnings: [],
    ...overrides,
    metadata,
  } as TraceSourceListItem;
}

function makeSnapshot(target: InstanceTarget, suffix = "approved"): BackgroundSnapshot {
  return {
    schema: "mono-agent.background-snapshot.v1",
    configPath: target.configPath,
    configFingerprint: `config-fingerprint-${suffix}`,
    dotenvPath: target.envFile ?? resolve(target.cwd, ".env"),
    dotenvFingerprint: `dotenv-fingerprint-${suffix}`,
    identityPath: resolve(target.cwd, "IDENTITY.md"),
    identityFingerprint: `identity-fingerprint-${suffix}`,
    operationalEnvironmentFingerprint: `environment-fingerprint-${suffix}`,
  };
}

function managedLaunchctlPrint(
  target: InstanceTarget,
  overrides: {
    readonly cliPath?: string;
    readonly launchProof?: string;
    readonly launcherPath?: string;
    readonly snapshot?: BackgroundSnapshot;
    readonly pid?: number;
  } = {},
): string {
  const args = buildLaunchdProgramArguments({
    label: target.label,
    ...(overrides.launcherPath === undefined ? {} : { launcherPath: overrides.launcherPath }),
    nodePath: target.nodePath,
    cliPath: overrides.cliPath ?? "/home/u/.mono-agent/runtimes/agent-app/old/dist/cli.js",
    configPath: target.configPath,
    cwd: target.cwd,
    ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
    expectedBackgroundSnapshot: encodeBackgroundSnapshot(overrides.snapshot ?? target.expectedSnapshot!),
    expectedManagedRuntimeLaunch: overrides.launchProof ?? "old-runtime-proof",
    stdoutPath: target.paths.stdoutPath,
    stderrPath: target.paths.stderrPath,
    environment: target.environment,
  });
  return `gui/501/${target.label} = {\n`
    + `\tpath = ${target.paths.plistPath}\n`
    + `\tprogram = ${args[0]}\n`
    + `\targuments = {\n${args.map((argument) => `\t\t${argument}`).join("\n")}\n\t}\n`
    + `\tworking directory = ${target.cwd}\n`
    + `\tstdout path = ${target.paths.stdoutPath}\n`
    + `\tstderr path = ${target.paths.stderrPath}\n`
    + `\tpid = ${String(overrides.pid ?? 4321)}\n}\n`;
}

interface RunnerOptions {
  readonly loaded: boolean;
  readonly initialPid?: number;
  readonly bootstrapPid?: number;
  readonly bootstrapCode?: number;
  readonly loadsAfterBootstrap?: boolean;
  readonly kickstartCode?: number;
  readonly bootoutCode?: number;
  /** Simulate a bootout that fails and leaves the service still loaded. */
  readonly bootoutKeepsLoaded?: boolean;
  readonly maintenanceLoaded?: boolean;
  readonly maintenancePid?: number;
  readonly maintenanceBootstrapCode?: number;
  readonly maintenanceLoadsAfterBootstrap?: boolean;
  readonly maintenanceBootoutCode?: number;
  readonly maintenanceBootoutKeepsLoaded?: boolean;
  readonly mainPrintOutput?: string;
}

type StatefulRunner = LaunchctlRunner & {
  readonly isAlive: (pid: number) => boolean;
  readonly isLoaded: (label: string) => boolean;
};

function makeRunner(opts: RunnerOptions): { runner: StatefulRunner; calls: string[][] } {
  const calls: string[][] = [];
  const main: { loaded: boolean; pid?: number } = {
    loaded: opts.loaded,
    ...(opts.loaded ? { pid: opts.initialPid ?? 4321 } : {}),
  };
  const maintenance: { loaded: boolean; pid?: number } = {
    loaded: opts.maintenanceLoaded ?? false,
    ...(opts.maintenancePid === undefined ? {} : { pid: opts.maintenancePid }),
  };
  const stateForLabel = (label: string | undefined): { loaded: boolean; pid?: number } =>
    label?.startsWith("com.mono-agent-maintenance.") ? maintenance : main;
  const labelFromTarget = (target: string | undefined): string | undefined => target?.split("/").at(-1);
  const runner = (async (args: readonly string[]) => {
    calls.push([...args]);
    switch (args[0]) {
      case "print": {
        const label = labelFromTarget(args[1]);
        const state = stateForLabel(label);
        const detailed = label?.startsWith("com.mono-agent-maintenance.") ? undefined : opts.mainPrintOutput;
        const stdout = detailed === undefined
          ? state.loaded && state.pid !== undefined ? `pid = ${state.pid}\n` : ""
          : detailed.replace(/^\s*pid\s*=\s*\d+\s*$/mu, `\tpid = ${String(state.pid ?? 0)}`);
        return {
          code: state.loaded ? 0 : 113,
          stdout: state.loaded ? stdout : "",
          stderr: "",
        };
      }
      case "bootstrap": {
        const isMaintenance = args[2]?.includes("com.mono-agent-maintenance.") === true;
        const state = isMaintenance ? maintenance : main;
        const code = isMaintenance ? opts.maintenanceBootstrapCode ?? 0 : opts.bootstrapCode ?? 0;
        if (isMaintenance
          ? (opts.maintenanceLoadsAfterBootstrap ?? code === 0)
          : (opts.loadsAfterBootstrap ?? code === 0)) {
          state.loaded = true;
          if (!isMaintenance) state.pid = opts.bootstrapPid ?? 4321;
        }
        return { code, stdout: "", stderr: "bootstrap detail" };
      }
      case "kickstart":
        return { code: opts.kickstartCode ?? 0, stdout: "", stderr: "" };
      case "bootout": {
        const label = labelFromTarget(args[1]);
        const isMaintenance = label?.startsWith("com.mono-agent-maintenance.") === true;
        const state = stateForLabel(label);
        const keepsLoaded = isMaintenance ? opts.maintenanceBootoutKeepsLoaded : opts.bootoutKeepsLoaded;
        if (!keepsLoaded) {
          state.loaded = false;
          delete state.pid;
        }
        return {
          code: isMaintenance ? opts.maintenanceBootoutCode ?? 0 : opts.bootoutCode ?? 0,
          stdout: "",
          stderr: "bootout detail",
        };
      }
      default:
        return { code: 0, stdout: "", stderr: "" };
    }
  }) as StatefulRunner;
  Object.defineProperties(runner, {
    isAlive: { value: (pid: number) => [main, maintenance].some((state) => state.loaded && state.pid === pid) },
    isLoaded: { value: (label: string) => stateForLabel(label).loaded },
  });
  return { runner, calls };
}

function listReturning(getSources: () => readonly TraceSourceListItem[]): BackgroundDeps["listTraceSources"] {
  return (async (options: { registryDir: string }) => ({
    registryDir: options.registryDir,
    sources: [...getSources()],
    warnings: [],
  })) as unknown as BackgroundDeps["listTraceSources"];
}

interface Harness {
  readonly deps: BackgroundDeps;
  readonly out: string[];
  readonly err: string[];
  readonly written: { path: string; data: string }[];
  readonly removed: string[];
  readonly mkdirs: string[];
  readonly tailCalls: string[][];
  readonly rotations: string[];
  readonly rotationLoadedStates: boolean[];
}

function makeHarness(opts: {
  runner: LaunchctlRunner;
  list: BackgroundDeps["listTraceSources"];
  listRecordedRuns?: BackgroundDeps["listRecordedRuns"];
  isAlive?: (pid: number) => boolean;
  currentPid?: () => number;
  inspectLaunchdLogs?: BackgroundDeps["inspectLaunchdLogs"];
  rotateStoppedLaunchdLogs?: BackgroundDeps["rotateStoppedLaunchdLogs"];
  readLaunchdLogMaintenanceIntent?: BackgroundDeps["readLaunchdLogMaintenanceIntent"];
  beginLaunchdLogMaintenanceIntent?: BackgroundDeps["beginLaunchdLogMaintenanceIntent"];
  markLaunchdLogMaintenanceStopped?: BackgroundDeps["markLaunchdLogMaintenanceStopped"];
  markLaunchdLogMaintenanceRestoring?: BackgroundDeps["markLaunchdLogMaintenanceRestoring"];
  markLaunchdLogMaintenanceStopping?: BackgroundDeps["markLaunchdLogMaintenanceStopping"];
  clearLaunchdLogMaintenanceIntent?: BackgroundDeps["clearLaunchdLogMaintenanceIntent"];
  removeLaunchdLogMonitorStatus?: NonNullable<BackgroundDeps["removeLaunchdLogMonitorStatus"]>;
  verifyLaunchdPlist?: BackgroundDeps["verifyLaunchdPlist"];
  ensureManagedRuntime?: BackgroundDeps["ensureManagedRuntime"];
  inspectManagedRuntimeSourceIdentity?: BackgroundDeps["inspectManagedRuntimeSourceIdentity"];
  verifyManagedRuntimeLaunch?: BackgroundDeps["verifyManagedRuntimeLaunch"];
  resolveManagedRuntimePackages?: NonNullable<BackgroundDeps["resolveManagedRuntimePackages"]>;
  acquireLifecycleLock?: BackgroundDeps["acquireLifecycleLock"];
  acquireRuntimePublicationBarrier?: NonNullable<BackgroundDeps["acquireRuntimePublicationBarrier"]>;
  captureSnapshot?: NonNullable<BackgroundDeps["captureSnapshot"]>;
  now?: BackgroundDeps["now"];
  sleep?: BackgroundDeps["sleep"];
}): Harness {
  const out: string[] = [];
  const err: string[] = [];
  const written: { path: string; data: string }[] = [];
  const removed: string[] = [];
  const mkdirs: string[] = [];
  const tailCalls: string[][] = [];
  const rotations: string[] = [];
  const rotationLoadedStates: boolean[] = [];
  const isAlive = opts.isAlive ?? ("isAlive" in opts.runner
    ? (opts.runner as StatefulRunner).isAlive
    : () => false);
  let clock = CLOCK_START;
  const deps: BackgroundDeps = {
    runner: async (args) => {
      const result = await opts.runner(args);
      if (args[0] !== "print" || args[1]?.split("/").length !== 3 || args[1]?.includes("mono-agent-maintenance.") || result.code !== 0
        || result.stdout.includes("program =")) return result;
      const pid = /\bpid = (\d+)/u.exec(result.stdout)?.[1];
      const detail = managedLaunchctlPrint(makeTarget(), { pid: Number(pid ?? 0) });
      return { ...result, stdout: detail };
    },
    getuid: () => 501,
    currentPid: opts.currentPid ?? (() => 9001),
    now: opts.now ?? (() => clock),
    sleep: opts.sleep ?? (async (ms) => {
      clock += ms;
    }),
    listRecordedRuns: opts.listRecordedRuns ?? (async () => ({ totalRuns: 0, runs: [], warnings: [] })),
    listTraceSources: opts.list,
    writeFile: async (path, data) => {
      written.push({ path, data });
    },
    mkdir: async (path) => {
      mkdirs.push(path);
    },
    rm: async (path) => {
      removed.push(path);
    },
    inspectLaunchdLogs: opts.inspectLaunchdLogs ?? (async () => emptyLogInspection()),
    rotateStoppedLaunchdLogs: opts.rotateStoppedLaunchdLogs ?? (async (paths) => {
      rotations.push(paths.logDir);
      rotationLoadedStates.push("isLoaded" in opts.runner
        ? (opts.runner as StatefulRunner).isLoaded("com.mono-agent.demo-0a1b2c3d")
        : false);
    }),
    readLaunchdLogMaintenanceIntent: opts.readLaunchdLogMaintenanceIntent ?? (async () => undefined),
    beginLaunchdLogMaintenanceIntent: opts.beginLaunchdLogMaintenanceIntent ?? (async () => undefined),
    markLaunchdLogMaintenanceStopped: opts.markLaunchdLogMaintenanceStopped ?? (async (_paths, intent) => ({
      ...intent,
      phase: "stopped",
    })),
    markLaunchdLogMaintenanceRestoring: opts.markLaunchdLogMaintenanceRestoring ?? (async (_paths, intent) => ({
      ...intent,
      phase: "restoring",
    })),
    markLaunchdLogMaintenanceStopping: opts.markLaunchdLogMaintenanceStopping ?? (async (_paths, intent) => ({
      ...intent,
      phase: "stopping",
    })),
    clearLaunchdLogMaintenanceIntent: opts.clearLaunchdLogMaintenanceIntent ?? (async () => undefined),
    ...(opts.removeLaunchdLogMonitorStatus === undefined
      ? {}
      : { removeLaunchdLogMonitorStatus: opts.removeLaunchdLogMonitorStatus }),
    verifyLaunchdPlist: opts.verifyLaunchdPlist ?? (async () => "plist-identity"),
    isAlive,
    ensureManagedRuntime: opts.ensureManagedRuntime ?? (async (input) => ({
      cliPath: "/home/u/.mono-agent/runtimes/agent-app/verified/dist/cli.js",
      nodePath: input.nodePath,
      installRoot: "/home/u/.mono-agent/runtimes/agent-app/verified",
      packageVersion: "0.8.0",
      cliSha256: "a".repeat(64),
      nodeAbi: "137",
      verificationMode: "fast-reuse",
      launchProof: "verified-runtime-launch-proof",
    })),
    inspectManagedRuntimeSourceIdentity: opts.inspectManagedRuntimeSourceIdentity ?? (async () => ({
      packageVersion: "0.8.0",
      cliSha256: "a".repeat(64),
    })),
    verifyManagedRuntimeLaunch: opts.verifyManagedRuntimeLaunch ?? (async () => ({
      installRoot: "/home/u/.mono-agent/runtimes/agent-app/verified",
      packageVersion: "0.8.0",
      cliSha256: "a".repeat(64),
      sourceClosureSha256: "a".repeat(64),
      nodeAbi: process.versions.modules,
      provenanceDetail: "verified runtime",
    })),
    ...(opts.resolveManagedRuntimePackages === undefined
      ? {}
      : { resolveManagedRuntimePackages: opts.resolveManagedRuntimePackages }),
    acquireLifecycleLock: opts.acquireLifecycleLock ?? (async () => async () => undefined),
    acquireRuntimePublicationBarrier: opts.acquireRuntimePublicationBarrier ?? (async () => ({
      path: "/home/u/.mono-agent/locks/com.mono-agent.demo-0a1b2c3d.runtime-install.lock",
      ownerPid: 1234,
      release: async () => undefined,
    } satisfies OwnerPrivateLock)),
    captureSnapshot: opts.captureSnapshot ?? (async (target) => target.expectedSnapshot ?? makeSnapshot(target)),
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    spawnTail: async (args) => {
      tailCalls.push([...args]);
      return 0;
    },
  };
  return { deps, out, err, written, removed, mkdirs, tailCalls, rotations, rotationLoadedStates };
}

function emptyLogInspection(overrides: Partial<LaunchdLogInspection> = {}): LaunchdLogInspection {
  const stream = { activeBytes: 0, retainedBytes: 0, totalBytes: 0, byteAccountingComplete: true, files: [] };
  return {
    stdout: stream,
    stderr: stream,
    present: false,
    canMaintain: true,
    needsMaintenance: false,
    perAgentFileReasons: [],
    sharedDirectoryNeedsMaintenance: false,
    pendingTransaction: false,
    pendingMaintenance: false,
    pendingPreparation: false,
    issues: [],
    ...overrides,
  };
}

describe("background config identity", () => {
  it("pins the unattended log maintainer to the closed system PATH", () => {
    const environment = managedLaunchdLogMaintenanceEnvironment({
      HOME: "/home/u",
      PATH: "/tmp/shadow:/custom/bin",
    });

    expect(environment.PATH).toBe("/usr/bin:/bin");
    expect(Object.values(environment)).not.toContain("/tmp/shadow:/custom/bin");
  });

  it.skipIf(process.platform === "win32")("canonicalizes symlinked parent aliases without following the final config name", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-config-identity-"));
    try {
      const agent = join(home, "agent");
      const alias = join(home, "agent-alias");
      await mkdir(agent, { mode: 0o700 });
      await writeFile(join(agent, "mono-agent.config.json"), "{}\n", "utf8");
      await symlink(agent, alias, "dir");

      await expect(canonicalBackgroundConfigPath(alias))
        .resolves.toBe(join(await realpath(agent), "mono-agent.config.json"));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("persists a canonical working directory for a symlinked agent folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-working-directory-"));
    try {
      const agent = join(home, "agent");
      const alias = join(home, "agent-alias");
      await mkdir(agent, { mode: 0o700 });
      await writeFile(join(agent, "mono-agent.config.json"), "{}\n", "utf8");
      await symlink(agent, alias, "dir");

      const target = await resolveInstanceTarget({
        args: {},
        cwd: alias,
        cliPath: "/opt/app/dist/cli.js",
        env: { PATH: "/usr/bin:/bin" },
      });

      expect(target.cwd).toBe(await realpath(agent));
      expect(target.configPath).toBe(await realpath(join(agent, "mono-agent.config.json")));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("uses the stored final-component casing on case-insensitive filesystems", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-config-case-"));
    try {
      const stored = join(home, "MiXeD.Config.JSON");
      const alternate = join(home, "mixed.config.json");
      await writeFile(stored, "{}\n", "utf8");
      let alternateDetails;
      try {
        alternateDetails = await lstat(alternate);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const storedDetails = await lstat(stored);
      if (alternateDetails.dev !== storedDetails.dev || alternateDetails.ino !== storedDetails.ino) return;

      await expect(canonicalBackgroundConfigPath(home, "mixed.config.json"))
        .resolves.toBe(await realpath(stored));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("startBackground", () => {
  it("refuses a managed launch without an approved snapshot before any mutation", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget({ expectedSnapshot: undefined });
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: false, action: "start", reason: "snapshot" });
    expect(harness.written).toEqual([]);
    expect(calls).toEqual([]);
    expect(harness.err.join("")).toContain("without an approved background snapshot");
  });

  it("returns the fresh authoritative trace source from the structured readiness boundary", async () => {
    const { runner } = makeRunner({ loaded: false, bootstrapPid: 9876 });
    const target = makeTarget();
    const source = makeSource(target, { sourceId: "mono-agent-ready-source", pid: 9876 });
    let clearedIntents = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => [source]),
      clearLaunchdLogMaintenanceIntent: async () => { clearedIntents += 1; },
    });

    const result = await ensureBackgroundReady(target, harness.deps, POLL);

    expect(result).toEqual({ ok: true, action: "started", source });
    expect(clearedIntents).toBe(1);
  });

  it("warns about unconfirmed trigger inputs without failing core readiness or stopping the agent", async () => {
    const { runner, calls } = makeRunner({ loaded: false, bootstrapPid: 9876 });
    const base = makeTarget();
    const core = makeSnapshot(base);
    const expectedSnapshot = { ...core, triggerInputsFingerprint: `${"a".repeat(64)}:${"b".repeat(64)}` };
    const target = makeTarget({ expectedSnapshot });
    const source = makeSource(target, { pid: 9876, metadata: { backgroundSnapshot: core } });
    const harness = makeHarness({ runner, list: listReturning(() => [source]) });

    await expect(ensureBackgroundReady(target, harness.deps, POLL)).resolves.toEqual({ ok: true, action: "started", source });
    expect(harness.err.join("")).toContain("The agent is running, but Cron or Webhook inputs could not be confirmed");
    expect(calls.some(([command]) => command === "bootout")).toBe(false);
  });

  it("allows a worker that completes after 35 seconds within the default 60-second readiness budget", async () => {
    const { runner } = makeRunner({ loaded: false, bootstrapPid: 9876 });
    const target = makeTarget();
    const ready = makeSource(target, { sourceId: "mono-agent-slow-ready", pid: 9876 });
    let clock = CLOCK_START;
    const harness = makeHarness({
      runner,
      list: listReturning(() => clock - CLOCK_START >= 35_000 ? [ready] : []),
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });

    await expect(ensureBackgroundReady(target, harness.deps))
      .resolves.toEqual({ ok: true, action: "started", source: ready });
    expect(clock - CLOCK_START).toBeGreaterThanOrEqual(35_000);
    expect(clock - CLOCK_START).toBeLessThan(60_000);
  });

  it("keeps durable startup readiness after the latest trace reason changes", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const source = makeSource(target, { metadata: { reason: "memory-health-periodic" } });
    const harness = makeHarness({ runner, list: listReturning(() => [source]) });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: true, action: "started", source });
  });

  it("requires the live worker metadata and current files to match the exact approved snapshot", async () => {
    const { runner } = makeRunner({ loaded: false, bootstrapPid: 9876 });
    const base = makeTarget();
    const approved = makeSnapshot(base);
    const target = makeTarget({ expectedSnapshot: approved });
    const source = makeSource(target, {
      sourceId: "mono-agent-snapshot-source",
      pid: 9876,
      metadata: {
        reason: "startup-complete",
        channels: { tui: { kind: "running", baseUrl: "http://127.0.0.1:5151/gui" } },
        backgroundSnapshot: approved,
      },
    });
    const harness = makeHarness({
      runner,
      list: listReturning(() => [source]),
      captureSnapshot: async () => approved,
    });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: true, action: "started", source });
  });

  it("fails before runtime installation or plist creation when the approved snapshot drifted", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const base = makeTarget();
    const approved = makeSnapshot(base);
    const target = makeTarget({ expectedSnapshot: approved });
    let installs = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      captureSnapshot: async () => makeSnapshot(target, "changed"),
      ensureManagedRuntime: async (input) => {
        installs += 1;
        return {
          cliPath: input.currentCliPath,
          nodePath: input.nodePath,
          installRoot: "/unused",
          packageVersion: "0.8.0",
          cliSha256: "a".repeat(64),
          nodeAbi: "137",
          verificationMode: "fast-reuse",
          launchProof: "unused-runtime-launch-proof",
        };
      },
    });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: false, action: "start", reason: "snapshot" });
    expect(installs).toBe(0);
    expect(harness.written).toEqual([]);
    expect(calls).toEqual([]);
    expect(harness.err.join(""))
      .toContain("No readiness claim was made for a different snapshot");
  });

  it("unloads a worker when inputs drift after plist commit but before readiness", async () => {
    const { runner, calls } = makeRunner({ loaded: false, bootstrapPid: 9876 });
    const target = makeTarget();
    const approved = target.expectedSnapshot!;
    let captures = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      captureSnapshot: async () => {
        captures += 1;
        return captures <= 2 ? approved : makeSnapshot(target, "post-plist-drift");
      },
    });

    await expect(ensureBackgroundReady(target, harness.deps, { timeoutMs: 300, intervalMs: 100 }))
      .resolves.toEqual({ ok: false, action: "start", reason: "snapshot" });

    expect(calls.map((call) => call[0])).toEqual(expect.arrayContaining(["bootstrap", "bootout"]));
    expect(harness.removed).toContain(target.paths.plistPath);
    expect(harness.err.join("")).toContain("drifted LaunchAgent was stopped");
    expect(harness.written[0]?.data).toContain("--expected-background-snapshot");
  });

  it("prints runtime copy and live-installer wait progress before worker readiness", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const fallback = makeHarness({ runner, list: listReturning(() => [makeSource(target)]) }).deps.ensureManagedRuntime;
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]),
      ensureManagedRuntime: async (input) => {
        input.onProgress?.({ phase: "waiting", elapsedMs: 360_000, completed: 0, ownerPid: 1234 });
        input.onProgress?.({ phase: "copy", elapsedMs: 362_000, completed: 8, total: 12 });
        return await fallback(input);
      },
    });
    expect(await startBackground(target, harness.deps, POLL)).toBe(0);
    const output = harness.out.join("");
    expect(output).toContain("Waiting for another mono-agent process preparing the runtime (pid 1234)");
    expect(output).toContain("8/12 packages copied");
    expect(output.indexOf("8/12 packages copied")).toBeLessThan(output.indexOf("Waiting for the worker to report ready"));
  });

  it("coalesces concurrent agent start and web start beyond five minutes on a cold runtime", async () => {
    const homeDir = await mkdtemp(join(tmpdir(), "mono-agent-concurrent-runtime-"));
    try {
      const packageSource = join(homeDir, "source");
      const currentCliPath = join(packageSource, "dist", "cli.js");
      await mkdir(join(packageSource, "dist"), { recursive: true, mode: 0o700 });
      await writeFile(currentCliPath, "console.log('fictional runtime');\n");
      await writeFile(join(packageSource, "dist", "launchd-maintenance-entry.js"), "export const fixture = true;\n");
      await writeFile(join(packageSource, "package.json"), JSON.stringify({ name: "@mono-agent/app", version: "9.8.7" }));
      await mkdir(join(homeDir, "Library"), { mode: 0o700 });
      const defaults = defaultManagedBackgroundRuntimeDeps();
      let now = CLOCK_START;
      let releaseInstall!: () => void;
      let beganInstall!: () => void;
      let runtimeFinished!: () => void;
      const hold = new Promise<void>((resolvePromise) => { releaseInstall = resolvePromise; });
      const started = new Promise<void>((resolvePromise) => { beganInstall = resolvePromise; });
      const finished = new Promise<void>((resolvePromise) => { runtimeFinished = resolvePromise; });
      let installs = 0;
      const ownerIncarnation = processIncarnation("concurrent-runtime");
      const firstRuntime = async (input: Parameters<typeof ensureManagedBackgroundRuntime>[0]) => {
        const runtime = await ensureManagedBackgroundRuntime({ ...input, currentCliPath, packageSource, homeDir, nodePath: process.execPath }, {
          ...defaults, now: () => now, sleep: async (ms) => { now += ms; },
          currentProcessIncarnation: async () => ownerIncarnation, isSameProcessIncarnation: async () => true,
          installPackage: async (install) => { installs += 1; beganInstall(); await hold; await defaults.installPackage(install); },
        });
        await verifyManagedRuntimeLaunch({ currentCliPath: runtime.cliPath, launchProof: runtime.launchProof, homeDir,
          now: () => now, sleep: async (ms) => { now += ms; } });
        runtimeFinished();
        return runtime;
      };
      const { runner } = makeRunner({ loaded: false });
      const target = makeTarget();
      const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]), ensureManagedRuntime: firstRuntime });
      const agentStart = startBackground(target, harness.deps, POLL);
      await Promise.race([started, agentStart.then((code) => { throw new Error(`agent start exited ${code}: ${harness.err.join("")}`); })]);
      let waited = 0;
      let releaseRequested = false;
      let webOutput = "";
      let webErrors = "";
      const loaded = new Map<string, boolean>();
      const webRunner: LaunchctlRunner = async (args) => {
        const label = args[0] === "bootstrap" ? args[2]!.split("/").at(-1)!.replace(/\.plist$/u, "") : args[1]!.split("/").at(-1)!;
        if (args[0] === "bootstrap") loaded.set(label, true);
        if (args[0] === "bootout") loaded.delete(label);
        return { code: args[0] === "print" && !loaded.get(label) ? 113 : 0,
          stdout: loaded.get(label) ? "pid = 4321\n" : "", stderr: "" };
      };
      const webStart = runWebCommand({ positionals: ["start"], env: {}, loopback: true }, {
        platform: "darwin", homeDir, getuid: () => 501, prepareState: async () => undefined,
        acquireLifecycleLock: async () => async () => undefined, launchctl: withLegacyWebWorker(webRunner), healthcheck: async () => true,
        prepareLauncher: async () => ({ executable: sharedLauncherPaths(homeDir).executable }),
        isAlive: () => true, stdout: { write: (text) => { webOutput += text; } }, stderr: { write: (text) => { webErrors += text; } },
        ensureManagedRuntime: async (input) => ensureManagedBackgroundRuntime({ ...input, currentCliPath, packageSource, homeDir, nodePath: process.execPath }, {
          ...defaults, now: () => CLOCK_START + waited,
          currentProcessIncarnation: async () => ownerIncarnation, isSameProcessIncarnation: async () => true,
          installPackage: async () => { installs += 1; throw new Error("unexpected second install"); },
          sleep: async (ms) => {
            waited += ms;
            if (waited < 390_000) return;
            if (!releaseRequested) { releaseRequested = true; releaseInstall(); }
            await finished;
          },
        }),
      });
      const checkedWeb = webStart.then((code) => {
        if (code !== 0) releaseInstall();
        return code;
      });
      expect(await agentStart, harness.err.join("")).toBe(0);
      expect(await checkedWeb, webErrors).toBe(0);
      expect(installs).toBe(1);
      expect(waited).toBeGreaterThanOrEqual(390_000);
      expect(webOutput).toContain("Waiting for another mono-agent process preparing the runtime");
      expect(harness.out.join("")).toContain("Managed runtime ready");
    } finally { await rm(homeDir, { recursive: true, force: true }); }
  });

  it("bootstraps a fresh instance, writes the plist, and prints its info", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]) });

    const code = await startBackground(target, harness.deps, POLL);

    expect(code).toBe(0);
    const verbs = calls.map((call) => call[0]);
    expect(verbs).toContain("bootstrap");
    expect(verbs).not.toContain("kickstart");
    expect(harness.mkdirs).toContain(target.paths.logDir);
    expect(harness.mkdirs).toContain(target.paths.launchAgentsDir);
    expect(harness.written[0]?.path).toBe(target.paths.plistPath);
    expect(harness.written[0]?.data).toContain(target.label);
    expect(harness.written[0]?.data).toContain("/home/u/.mono-agent/runtimes/agent-app/verified/dist/cli.js");
    expect(harness.written[0]?.data).not.toContain(target.cliPath);
    expect(harness.written[1]?.path).toContain("com.mono-agent-maintenance.demo-0a1b2c3d.plist");
    expect(harness.written[1]?.data).toContain("__launchd-log-maintenance");
    expect(harness.written[1]?.data).toContain(
      "/home/u/.mono-agent/runtimes/agent-app/verified/dist/launchd-maintenance-entry.js",
    );
    expect(harness.written[1]?.data).toContain("--expected-managed-runtime-launch");
    expect(harness.written[1]?.data).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(harness.written[1]?.data).toContain(
      "<key>StartCalendarInterval</key>\n  <dict>\n    <key>Minute</key>\n    <integer>17</integer>",
    );
    expect(harness.written[1]?.data).not.toContain("<key>StartInterval</key>");
    expect(harness.written[1]?.data).toContain("<string>/dev/null</string>");
    expect(harness.written[1]?.data).toContain("<string>/home/u/.mono-agent</string>");
    expect(harness.written[1]?.data).toContain("<string>--agent-cwd</string>");
    expect(harness.written[1]?.data).toContain("<string>/work/demo</string>");
    expect(harness.written[1]?.data).toContain("<string>--agent-path</string>");
    expect(harness.written[1]?.data).toContain("<string>/usr/bin:/bin</string>");
    expect(harness.written[1]?.data).not.toContain("--expected-background-snapshot");
    const bootstraps = calls.filter((call) => call[0] === "bootstrap").map((call) => call[2]);
    expect(bootstraps[0]).toContain("com.mono-agent-maintenance.");
    expect(bootstraps[1]).toBe(target.paths.plistPath);
    const stdout = harness.out.join("");
    expect(stdout).toContain("Verifying the durable managed runtime");
    expect(stdout).toContain("Managed runtime ready (warm reuse, 0 ms)");
    expect(stdout).toContain("Replacing the managed worker");
    expect(stdout).toContain("Waiting for the worker to report ready");
    expect(stdout).toContain("started in the background");
    expect(stdout).toContain("4321");
    expect(stdout).toContain(target.label);
  });

  it("keeps the current worker serving until runtime installation resolves, then releases the barrier after plist commit", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 4321 });
    const target = makeTarget();
    const oldSource = makeSource(target, { pid: 1111, startedAt: new Date(CLOCK_START - 1).toISOString() });
    const newSource = makeSource(target, { pid: 4321, startedAt: new Date(CLOCK_START + 1).toISOString() });
    let resolveInstall!: () => void;
    const installGate = new Promise<void>((resolvePromise) => { resolveInstall = resolvePromise; });
    let markInstallStarted!: () => void;
    const installStarted = new Promise<void>((resolvePromise) => { markInstallStarted = resolvePromise; });
    const events: string[] = [];
    let harness!: Harness;
    const barrier: OwnerPrivateLock = {
      path: "/home/u/.mono-agent/locks/runtime-install.lock",
      ownerPid: 1234,
      release: async () => {
        events.push(`barrier-released:writes=${harness.written.length}:bootstraps=${calls.filter((call) => call[0] === "bootstrap").length}`);
      },
    };
    harness = makeHarness({
      runner,
      list: listReturning(() => calls.some((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath)
        ? [newSource]
        : [oldSource]),
      acquireRuntimePublicationBarrier: async () => {
        events.push("barrier-acquired");
        return barrier;
      },
      ensureManagedRuntime: async (input) => {
        events.push("runtime-install-started");
        markInstallStarted();
        await installGate;
        events.push("runtime-install-finished");
        return {
          cliPath: "/home/u/.mono-agent/runtimes/agent-app/verified/dist/cli.js",
          nodePath: input.nodePath,
          installRoot: "/home/u/.mono-agent/runtimes/agent-app/verified",
          packageVersion: "0.8.0",
          cliSha256: "a".repeat(64),
          nodeAbi: "137",
          verificationMode: "installed",
          launchProof: "deferred-runtime-launch-proof",
        };
      },
    });

    const starting = ensureBackgroundReady(target, harness.deps, POLL);
    await installStarted;

    expect(events).toEqual(["barrier-acquired", "runtime-install-started"]);
    expect(harness.written).toEqual([]);
    expect(calls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);

    resolveInstall();
    await expect(starting).resolves.toMatchObject({ ok: true, action: "restarted" });
    expect(events).toContain("barrier-released:writes=2:bootstraps=0");
    expect(harness.written[0]?.data).toContain("--expected-managed-runtime-launch");
    expect(harness.written[0]?.data).toContain("deferred-runtime-launch-proof");
  });

  it("recovers a worker pinned to a runtime replaced at the same path by reissuing both definitions from the verified runtime", async () => {
    const homeDir = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-stale-pin-")));
    try {
      const packageSource = join(homeDir, "source");
      const currentCliPath = join(packageSource, "dist", "cli.js");
      await mkdir(join(packageSource, "dist"), { recursive: true, mode: 0o700 });
      await writeFile(currentCliPath, "console.log('fictional runtime');\n");
      await writeFile(join(packageSource, "dist", "launchd-maintenance-entry.js"), "export const fixture = true;\n");
      await writeFile(join(packageSource, "package.json"), JSON.stringify({ name: "@mono-agent/app", version: "9.8.7" }));
      let now = Date.now();
      const runtimeDeps = { ...defaultManagedBackgroundRuntimeDeps(), now: () => now, sleep: async (ms: number) => { now += ms; } };
      const ensure = async (input: Parameters<BackgroundDeps["ensureManagedRuntime"]>[0]) =>
        await ensureManagedBackgroundRuntime({ ...input, currentCliPath, packageSource, homeDir, nodePath: process.execPath }, runtimeDeps);
      const verifyLaunch = async (cliPath: string, launchProof: string) =>
        await verifyManagedRuntimeLaunch({ currentCliPath: cliPath, launchProof, homeDir, now: () => now, sleep: async (ms) => { now += ms; } });
      const target = makeTarget();
      const pinned = await ensure({ currentCliPath, nodePath: process.execPath });
      // Another preparation repaired the shared closure in place after a metadata-only change.
      const dist = dirname(pinned.cliPath);
      const mode = Number((await lstat(dist)).mode & 0o7777);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
      await chmod(dist, mode);
      const replacement = await ensure({ currentCliPath, nodePath: process.execPath });
      expect(replacement.verificationMode).toBe("repaired");
      expect(replacement.installRoot).toBe(pinned.installRoot);
      await expect(verifyLaunch(pinned.cliPath, pinned.launchProof)).rejects.toMatchObject({ reason: "mismatch" });

      // The old worker (and its helper) still run with the stale pin until a trusted terminal restart.
      const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 4321, maintenanceLoaded: true, maintenancePid: 2222,
        mainPrintOutput: managedLaunchctlPrint(target, { cliPath: pinned.cliPath, launchProof: pinned.launchProof, pid: 1111 }) });
      const oldSource = makeSource(target, { pid: 1111, startedAt: new Date(CLOCK_START - 1).toISOString() });
      const newSource = makeSource(target, { pid: 4321, startedAt: new Date(CLOCK_START + 1).toISOString() });
      const harness = makeHarness({ runner, ensureManagedRuntime: ensure,
        verifyManagedRuntimeLaunch: async (input) => await verifyLaunch(input.currentCliPath, input.launchProof),
        list: listReturning(() => calls.some((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath) ? [newSource] : [oldSource]),
      });
      expect(await restartBackground(target, harness.deps, POLL), harness.err.join("")).toBe(0);

      const main = harness.written.find((write) => write.path === target.paths.plistPath)!;
      const helper = harness.written.find((write) => write.path.includes("com.mono-agent-maintenance."))!;
      const mainArgs = readLaunchdPlistArguments(main.data)!;
      const helperArgs = [...helper.data.matchAll(/<string>([^<]*)<\/string>/gu)].map((match) => match[1]!);
      const proofAfter = (args: readonly string[]) => args[args.indexOf("--expected-managed-runtime-launch") + 1]!;
      // Both definitions carry the verified replacement's proof, never the stale pin.
      expect(proofAfter(mainArgs)).toBe(replacement.launchProof);
      expect(proofAfter(helperArgs)).toBe(replacement.launchProof);
      expect(`${main.data}${helper.data}`).not.toContain(pinned.launchProof);
      await expect(verifyLaunch(mainArgs.find((arg) => arg.endsWith("/dist/cli.js"))!, proofAfter(mainArgs)))
        .resolves.toMatchObject({ installRoot: replacement.installRoot });
      await expect(verifyManagedRuntimeMaintenanceEntrypoint({
        currentEntrypointPath: helperArgs.find((arg) => arg.endsWith("/dist/launchd-maintenance-entry.js"))!, launchProof: proofAfter(helperArgs), homeDir,
      })).resolves.toBeUndefined();
      expect(calls.filter((call) => call[0] === "bootstrap").map((call) => call[2])).toEqual(expect.arrayContaining([target.paths.plistPath]));
      expect(calls.filter((call) => call[0] === "bootstrap").some((call) => call[2]?.includes("com.mono-agent-maintenance."))).toBe(true);
    } finally { await rm(homeDir, { recursive: true, force: true }); }
  });

  it("binds config-selected plugin packages into the managed runtime request", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const additionalPackages = [{
      packageName: "@mono-agent/channel-a2a",
      packageSource: "/resolved/a2a-adapter",
    }] as const;
    let runtimeInput: Parameters<BackgroundDeps["ensureManagedRuntime"]>[0] | undefined;
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target)]),
      resolveManagedRuntimePackages: async (resolvedTarget) => {
        expect(resolvedTarget).toBe(target);
        return additionalPackages;
      },
      ensureManagedRuntime: async (input) => {
        runtimeInput = input;
        return {
          cliPath: "/managed/agent-app/dist/cli.js",
          nodePath: input.nodePath,
          installRoot: "/managed",
          packageVersion: "0.8.0",
          cliSha256: "a".repeat(64),
          nodeAbi: "137",
          verificationMode: "full-reuse",
          launchProof: "plugin-runtime-launch-proof",
        };
      },
    });

    await expect(ensureBackgroundReady(target, harness.deps, POLL)).resolves.toMatchObject({ ok: true });
    expect(runtimeInput?.additionalPackages).toEqual(additionalPackages);
  });

  it("rotates launchd logs only after an existing writer is unloaded and before bootstrap", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 4321 });
    const target = makeTarget();
    const oldSource = makeSource(target, { pid: 1111, startedAt: new Date(CLOCK_START - 1).toISOString() });
    const newSource = makeSource(target, { pid: 4321, startedAt: new Date(CLOCK_START + 1).toISOString() });
    const harness = makeHarness({
      runner,
      list: listReturning(() => calls.some((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath)
        ? [newSource]
        : [oldSource]),
    });

    const code = await startBackground(target, harness.deps, POLL);

    expect(code).toBe(0);
    expect(harness.rotations).toEqual([target.paths.logDir]);
    expect(harness.rotationLoadedStates).toEqual([false]);
    expect(calls.map((call) => call[0])).toEqual(expect.arrayContaining(["bootout", "bootstrap"]));
    expect(harness.written.some((entry) => entry.path.includes("com.mono-agent-maintenance."))).toBe(true);
  });

  it("invalidates stale stopped-writer proof before controller bootout and renews it before rotation", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 4321 });
    const target = makeTarget();
    const oldSource = makeSource(target, { pid: 1111, startedAt: new Date(CLOCK_START - 1).toISOString() });
    const newSource = makeSource(target, { pid: 4321, startedAt: new Date(CLOCK_START + 1).toISOString() });
    const stoppedIntent = {
      version: 1 as const,
      phase: "stopped" as const,
      label: target.label,
      plistFingerprint: "plist-identity",
    };
    const lifecycle: string[] = [];
    const harness = makeHarness({
      runner,
      list: listReturning(() => calls.some((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath)
        ? [newSource]
        : [oldSource]),
      readLaunchdLogMaintenanceIntent: async () => stoppedIntent,
      markLaunchdLogMaintenanceStopping: async (_paths, expected) => {
        expect(runner.isLoaded(target.label)).toBe(true);
        lifecycle.push("stopping");
        return { ...expected, phase: "stopping" };
      },
      markLaunchdLogMaintenanceStopped: async (_paths, expected) => {
        expect(runner.isLoaded(target.label)).toBe(false);
        lifecycle.push("stopped");
        return { ...expected, phase: "stopped" };
      },
      rotateStoppedLaunchdLogs: async () => { lifecycle.push("rotate"); },
      clearLaunchdLogMaintenanceIntent: async (_paths, expected) => {
        expect(expected?.phase).toBe("stopped");
        lifecycle.push("clear");
      },
    });

    await expect(startBackground(target, harness.deps, POLL)).resolves.toBe(0);
    expect(lifecycle).toEqual(["stopping", "stopped", "rotate", "clear"]);
  });

  it("tolerates a bootstrap that reports already-loaded", async () => {
    const { runner, calls } = makeRunner({ loaded: false, bootstrapCode: 37, loadsAfterBootstrap: true });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]) });

    const code = await startBackground(target, harness.deps, POLL);

    expect(code).toBe(0);
    expect(calls.map((call) => call[0])).toContain("bootstrap");
  });

  it("returns non-zero and points at the logs when the worker never reports ready", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    const code = await startBackground(target, harness.deps, { timeoutMs: 1_000, intervalMs: 200 });

    expect(code).toBe(1);
    const stderr = harness.err.join("");
    expect(stderr).toContain("did not report ready");
    expect(stderr).toContain(target.paths.stderrPath);
    expect(stderr).toContain("mono-agent start");
    expect(stderr).toContain("mono-agent status");
    expect(stderr).toContain("mono-agent logs --follow");
    expect(stderr).toContain("were stopped and their definitions removed");
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(false);
    expect(harness.removed).toContain(target.paths.plistPath);
    expect(harness.removed).toContain("/home/u/Library/LaunchAgents/com.mono-agent-maintenance.demo-0a1b2c3d.plist");
  });

  it("fails explicitly when readiness cleanup cannot prove the worker stopped", async () => {
    const { runner } = makeRunner({ loaded: false, bootoutKeepsLoaded: true });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    const result = await ensureBackgroundReady(target, harness.deps, { timeoutMs: 300, intervalMs: 100 });

    expect(result).toEqual({ ok: false, action: "start", reason: "timeout" });
    expect(runner.isLoaded(target.label)).toBe(true);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(true);
    expect(harness.removed).not.toContain(target.paths.plistPath);
    const stderr = harness.err.join("");
    expect(stderr).toContain("could not be proven stopped");
    expect(stderr).toContain("may still be running");
    expect(stderr).toContain("mono-agent status");
    expect(stderr).toContain("mono-agent logs --follow");
  });

  it("returns a structured launchctl failure and prints exact recovery commands", async () => {
    const { runner } = makeRunner({ loaded: false, bootstrapCode: 5, loadsAfterBootstrap: false });
    const target = makeTarget({
      configPath: "/work/My Agent/custom.json",
      envFile: "/work/My Agent/.env.agent",
    });
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    const result = await ensureBackgroundReady(target, harness.deps, POLL);

    expect(result).toEqual({ ok: false, action: "start", reason: "launchctl" });
    const stderr = harness.err.join("");
    const flags = "--config '/work/My Agent/custom.json' --env-file '/work/My Agent/.env.agent'";
    expect(stderr).toContain(`mono-agent start ${flags}`);
    expect(stderr).toContain(`mono-agent status ${flags}`);
    expect(stderr).toContain(`mono-agent logs ${flags} --follow`);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(false);
  });

  it("never bootstraps the main service when scheduled maintenance cannot load", async () => {
    const { runner, calls } = makeRunner({ loaded: false, maintenanceBootstrapCode: 5 });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: false, action: "start", reason: "launchctl" });
    const bootstraps = calls.filter((call) => call[0] === "bootstrap");
    expect(bootstraps).toHaveLength(1);
    expect(bootstraps[0]?.[2]).toContain("com.mono-agent-maintenance.");
    expect(runner.isLoaded(target.label)).toBe(false);
  });

  it("rejects a code-zero helper bootstrap that never becomes loaded", async () => {
    const { runner, calls } = makeRunner({
      loaded: false,
      maintenanceBootstrapCode: 0,
      maintenanceLoadsAfterBootstrap: false,
    });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: false, action: "start", reason: "launchctl" });
    const bootstraps = calls.filter((call) => call[0] === "bootstrap");
    expect(bootstraps).toHaveLength(1);
    expect(bootstraps[0]?.[2]).toContain("com.mono-agent-maintenance.");
    expect(runner.isLoaded(target.label)).toBe(false);
  });

  it("does not rotate, rewrite, or touch the main service when the old helper cannot stop", async () => {
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      maintenanceLoaded: true,
      maintenancePid: 7777,
      maintenanceBootoutKeepsLoaded: true,
    });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      isAlive: (pid) => pid === 4321 || pid === 7777,
    });

    await expect(ensureBackgroundReady(target, harness.deps, { timeoutMs: 300, intervalMs: 100 }))
      .resolves.toEqual({ ok: false, action: "restart", reason: "launchctl" });
    expect(harness.rotations).toEqual([]);
    expect(harness.written).toEqual([]);
    expect(calls.filter((call) => call[0] === "bootout" && call[1]?.endsWith(`/${target.label}`)))
      .toHaveLength(0);
  });

  it("restores the previously loaded helper when the main writer cannot be proven stopped", async () => {
    const { runner, calls } = makeRunner({
      loaded: true,
      maintenanceLoaded: true,
      maintenancePid: 7777,
      bootoutCode: 5,
      bootoutKeepsLoaded: true,
    });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
    });

    await expect(ensureBackgroundReady(target, harness.deps, { timeoutMs: 300, intervalMs: 100 }))
      .resolves.toEqual({ ok: false, action: "restart", reason: "launchctl" });
    const mutations = calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap");
    expect(mutations.map((call) => call[0])).toEqual(["bootout", "bootout", "bootstrap"]);
    expect(mutations[0]?.[1]).toContain("com.mono-agent-maintenance.");
    expect(mutations[1]?.[1]).toContain(target.label);
    expect(mutations[2]?.[2]).toContain("com.mono-agent-maintenance.");
    expect(harness.rotations).toEqual([]);
    expect(harness.written).toEqual([]);
    expect(runner.isLoaded(target.label)).toBe(true);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(true);
  });

  it.each([
    ["bootstrap error", { maintenanceBootstrapCode: 5 }],
    ["code-zero false success", { maintenanceBootstrapCode: 0, maintenanceLoadsAfterBootstrap: false }],
  ] as const)("reports helper restoration failure after main stop failure: %s", async (_name, restore) => {
    const { runner } = makeRunner({
      loaded: true,
      maintenanceLoaded: true,
      maintenancePid: 7777,
      bootoutKeepsLoaded: true,
      ...restore,
    });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
    });

    await expect(ensureBackgroundReady(target, harness.deps, { timeoutMs: 300, intervalMs: 100 }))
      .resolves.toEqual({ ok: false, action: "restart", reason: "launchctl" });
    expect(harness.rotations).toEqual([]);
    expect(harness.written).toEqual([]);
    expect(runner.isLoaded(target.label)).toBe(true);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(false);
    expect(harness.err.join(" ")).toContain("scheduled maintenance restoration failed");
  });

  it("converts plist preparation exceptions into a preserved-files recovery result", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });
    const deps: BackgroundDeps = {
      ...harness.deps,
      writeFile: async () => {
        throw new Error("plist destination is unavailable");
      },
    };

    const result = await ensureBackgroundReady(target, deps, POLL);

    expect(result).toEqual({ ok: false, action: "start", reason: "preparation" });
    const stderr = harness.err.join("");
    expect(stderr).toContain("Failed to prepare the stopped LaunchAgent");
    expect(stderr).toContain("plist destination is unavailable");
    expect(stderr).toContain("committed agent files were preserved");
    expect(stderr).toContain("mono-agent start");
  });

  it("validates and rotates launchd log destinations before committing either plist", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });
    const deps: BackgroundDeps = {
      ...harness.deps,
      rotateStoppedLaunchdLogs: async () => {
        throw new Error("LaunchAgent log must be a regular non-symbolic-link file");
      },
    };

    await expect(ensureBackgroundReady(target, deps, POLL))
      .resolves.toEqual({ ok: false, action: "start", reason: "preparation" });
    expect(harness.written).toEqual([]);
    expect(harness.err.join("")).toContain("non-symbolic-link");
  });

  it("converts readiness registry exceptions into a preserved-files recovery result", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    let calls = 0;
    const list = (async () => {
      calls += 1;
      if (calls === 2) throw new Error("trace registry is unreadable");
      return { registryDir: target.registryDir, sources: [], warnings: [] };
    }) as BackgroundDeps["listTraceSources"];
    const harness = makeHarness({ runner, list });

    const result = await ensureBackgroundReady(target, harness.deps, POLL);

    expect(result).toEqual({ ok: false, action: "start", reason: "readiness" });
    const stderr = harness.err.join("");
    expect(stderr).toContain("Failed to read the worker readiness trace");
    expect(stderr).toContain("trace registry is unreadable");
    expect(stderr).toContain("committed agent files were preserved");
    expect(stderr).toContain("mono-agent status");
    expect(stderr).toContain("were stopped and their definitions removed");
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(false);
    expect(harness.removed).toContain(target.paths.plistPath);
  });

  it("fails before writing a plist when the durable runtime cannot be verified", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    let barrierReleases = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      acquireRuntimePublicationBarrier: async () => ({
        path: "/home/u/.mono-agent/locks/runtime-install.lock",
        ownerPid: 1234,
        release: async () => { barrierReleases += 1; },
      }),
      ensureManagedRuntime: async () => { throw new Error("exact CLI SHA mismatch"); },
    });

    const result = await ensureBackgroundReady(target, harness.deps, POLL);

    expect(result).toEqual({ ok: false, action: "start", reason: "runtime" });
    expect(harness.written).toEqual([]);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
    expect(harness.err.join("")).toContain("exact CLI SHA mismatch");
    expect(barrierReleases).toBe(1);
  });

  it("fails closed when a live matching manifest is not owned by launchd", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    const orphan = makeSource(target, { pid: 8765 });
    const harness = makeHarness({
      runner,
      list: listReturning(() => [orphan]),
      isAlive: (pid) => pid === 8765,
    });

    const result = await ensureBackgroundReady(target, harness.deps, POLL);

    expect(result).toEqual({ ok: false, action: "start", reason: "ownership" });
    expect(harness.written).toEqual([]);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
    expect(harness.err.join("")).toContain("Refusing to launch a second worker");
  });

  it("requires trace pid ownership by the live launchd service", async () => {
    const { runner } = makeRunner({ loaded: false, bootstrapPid: 4321 });
    const target = makeTarget();
    const source = makeSource(target, { pid: 9876 });
    let lists = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => (lists += 1) === 1 ? [] : [source]),
      isAlive: (pid) => pid === 4321 || pid === 9876,
    });

    const code = await startBackground(target, harness.deps, { timeoutMs: 300, intervalMs: 100 });

    expect(code).toBe(1);
    expect(harness.err.join("")).toContain("did not report ready");
  });

  it("rejects startup-complete metadata when a configured channel failed", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const source = makeSource(target, {
      metadata: { reason: "startup-complete", channels: { telegram: { kind: "failed", reason: "bind failed" } } },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [source]) });

    expect(await startBackground(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
  });

  it("rejects a concurrent lifecycle command before runtime or plist mutation", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    let runtimeCalls = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      acquireLifecycleLock: async () => undefined,
      ensureManagedRuntime: async () => {
        runtimeCalls += 1;
        throw new Error("must not run");
      },
    });

    const result = await ensureBackgroundReady(target, harness.deps, POLL);

    expect(result).toEqual({ ok: false, action: "start", reason: "ownership" });
    expect(runtimeCalls).toBe(0);
    expect(harness.written).toEqual([]);
  });

  it("fails visibly without plist/log mutation when the interactive shared lock is unavailable", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      acquireLifecycleLock: async (_lockTarget, options) => options?.purpose === "shared-launchd-logs"
        ? undefined
        : async () => undefined,
    });

    await expect(ensureBackgroundReady(target, harness.deps, POLL))
      .resolves.toEqual({ ok: false, action: "start", reason: "shared-contention" });
    expect(harness.written).toEqual([]);
    expect(harness.mkdirs).toEqual([]);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
    expect(calls.map((call) => call[0])).not.toContain("bootout");
    expect(harness.err.join(" ")).toContain("another agent on this account");
  });
});

describe("filesystem lifecycle lock", () => {
  it("uses immediate helper deferral and the exact interactive 18s/400ms wait", async () => {
    const target = makeTarget();
    const calls: Array<{ label: string; options: Record<string, unknown> | undefined }> = [];
    const deps = {
      acquireLifecycleLock: async (
        lockTarget: Parameters<BackgroundDeps["acquireLifecycleLock"]>[0],
        options?: Parameters<BackgroundDeps["acquireLifecycleLock"]>[1],
      ) => {
        calls.push({ label: lockTarget.label, options: options as Record<string, unknown> | undefined });
        return async () => undefined;
      },
    };

    await acquireSharedLaunchdLogLock(target, deps, "automatic");
    await acquireSharedLaunchdLogLock(target, deps, "interactive");

    expect(calls.map((call) => call.options)).toEqual([
      expect.objectContaining({ waitTimeoutMs: 0, pollIntervalMs: 400 }),
      expect.objectContaining({ waitTimeoutMs: 18_000, pollIntervalMs: 400 }),
    ]);
  });

  it("does not steal a fresh ownerless lock during the mkdir-to-owner write window", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-lifecycle-lock-"));
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    const lockDir = join(home, ".mono-agent", "locks", `${target.label}.lock`);
    try {
      await mkdir(lockDir, { recursive: true, mode: 0o700 });

      const acquired = await acquireFilesystemLifecycleLock(target, {
        processIncarnation: processIncarnation("ownerless-contender"),
      });

      expect(acquired).toBeUndefined();
      expect((await lstat(lockDir)).isDirectory()).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("does not remove a live contender swapped in at the stale-lock rename boundary", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-lifecycle-lock-race-"));
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    const lockDir = join(home, ".mono-agent", "locks", `${target.label}.lock`);
    const displaced = join(home, ".mono-agent", "locks", "old-dead-lock");
    try {
      await mkdir(lockDir, { recursive: true, mode: 0o700 });
      await writeFile(join(lockDir, "owner.json"), JSON.stringify({
        pid: 1111,
        token: "dead",
        incarnation: processIncarnation("dead-owner"),
      }), "utf8");

      const acquired = await acquireFilesystemLifecycleLock(target, {
        pid: 3333,
        processIncarnation: processIncarnation("acquirer"),
        isSameProcessIncarnation: async (pid) => pid === 2222,
        randomToken: () => "race-token",
        beforeStaleLockRename: async () => {
          await rename(lockDir, displaced);
          await mkdir(lockDir, { mode: 0o700 });
          await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: 2222, token: "live" }), "utf8");
        },
      });

      expect(acquired).toBeUndefined();
      expect(JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8"))).toMatchObject({
        pid: 2222,
        token: "live",
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("recovers a stale lifecycle lock when an unrelated process reused the owner pid", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-lifecycle-lock-incarnation-"));
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    try {
      const original = await acquireFilesystemLifecycleLock(target, {
        pid: 1111,
        processIncarnation: processIncarnation("original-owner"),
        randomToken: () => "original-token",
      });
      expect(original).toBeTypeOf("function");

      const replacement = await acquireFilesystemLifecycleLock(target, {
        pid: 2222,
        processIncarnation: processIncarnation("replacement-owner"),
        // PID-only liveness says the old number exists, but the OS birth
        // identity proves that process is not the lock creator.
        isProcessAlive: (pid) => pid === 1111,
        isSameProcessIncarnation: async () => false,
        randomToken: () => "replacement-token",
      });

      expect(replacement).toBeTypeOf("function");
      await replacement?.();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("uses one synthetic shared key and defers automatic contenders without mutation", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-shared-log-lock-"));
    const firstTarget = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    const secondTarget = { ...firstTarget, label: "com.mono-agent.other-12345678" };
    try {
      const synthetic = sharedLaunchdLogLockTarget(firstTarget);
      expect(synthetic.label).toMatch(/^launchd-log-shared-[a-f0-9]{24}$/u);
      expect(sharedLaunchdLogLockTarget(secondTarget).label).toBe(synthetic.label);
      const held = await acquireFilesystemLifecycleLock(synthetic, {
        purpose: "shared-launchd-logs",
        ownerLabel: firstTarget.label,
        processIncarnation: processIncarnation("shared-owner"),
        randomToken: () => "shared-token",
      });
      expect(held).toBeTypeOf("function");
      const owner = JSON.parse(await readFile(
        join(home, ".mono-agent", "locks", `${synthetic.label}.lock`, "owner.json"),
        "utf8",
      )) as Record<string, unknown>;
      expect(owner).toMatchObject({
        schema: "mono-agent.shared-launchd-log-lock.v1",
        label: firstTarget.label,
      });

      const deferred = await acquireSharedLaunchdLogLock(secondTarget, {
        acquireLifecycleLock: async (target, options) =>
          await acquireFilesystemLifecycleLock(target, {
            ...options,
            processIncarnation: processIncarnation("contender"),
            isSameProcessIncarnation: async () => true,
            randomToken: () => "contender-token",
          }),
      }, "automatic");
      expect(deferred).toBeUndefined();
      await held?.();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fails visibly with holder identity after a bounded shared-lock wait", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-shared-log-wait-"));
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    const synthetic = sharedLaunchdLogLockTarget(target);
    try {
      const held = await acquireFilesystemLifecycleLock(synthetic, {
        purpose: "shared-launchd-logs",
        ownerLabel: target.label,
        processIncarnation: processIncarnation("holder"),
        randomToken: () => "holder-token",
      });
      await expect(acquireFilesystemLifecycleLock(synthetic, {
        purpose: "shared-launchd-logs",
        ownerLabel: "com.mono-agent.contender-12345678",
        waitTimeoutMs: 1,
        pollIntervalMs: 1,
        processIncarnation: processIncarnation("contender"),
        isSameProcessIncarnation: async () => true,
        randomToken: () => "contender-token",
      })).rejects.toThrow(/holder pid=.*label=com\.mono-agent\.demo-0a1b2c3d.*acquiredAt=.*incarnation=/u);
      await held?.();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fails closed when the shared lock root cannot be authenticated", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-shared-log-unsafe-"));
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    try {
      const foreignRoot = join(home, "foreign-root");
      await mkdir(foreignRoot, { mode: 0o700 });
      await symlink(foreignRoot, join(home, ".mono-agent"));
      await expect(acquireFilesystemLifecycleLock(sharedLaunchdLogLockTarget(target), {
        purpose: "shared-launchd-logs",
        ownerLabel: target.label,
        processIncarnation: processIncarnation("unsafe-root-contender"),
      })).rejects.toBeDefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("LaunchAgent private filesystem boundary", () => {
  it("round-trips only bounded owner-private monitor status and rejects a linked replacement", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-monitor-status-"));
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(home, ".mono-agent", "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(home, ".mono-agent", "logs", "agent.out.log"),
        stderrPath: join(home, ".mono-agent", "logs", "agent.err.log"),
      },
    });
    const status = {
      version: 1 as const,
      lastInspectionAt: "2026-08-14T08:00:00.000Z",
      wakeCount: 2,
      lastOutcome: "requested" as const,
      cooldownDeadline: "2026-08-14T08:10:00.000Z",
    };
    try {
      await mkdir(join(home, ".mono-agent"), { mode: 0o700 });
      await writeLaunchdLogMonitorStatus(target, status);
      await expect(readLaunchdLogMonitorStatus(target.label, target.paths)).resolves.toEqual(status);
      const statusDirectory = join(home, ".mono-agent", "launchd-log-monitor");
      const [statusName] = await readdir(statusDirectory);
      expect(statusName).toBeDefined();
      const statusPath = join(statusDirectory, statusName!);
      expect((await lstat(statusPath)).mode & 0o777).toBe(0o600);
      expect((await lstat(statusPath)).size).toBeLessThanOrEqual(1024);

      await removeLaunchdLogMonitorStatus(target);
      await expect(lstat(statusPath)).rejects.toMatchObject({ code: "ENOENT" });
      await writeLaunchdLogMonitorStatus(target, status);
      await rm(statusPath);
      const outside = join(home, "outside-status.json");
      await writeFile(outside, `${JSON.stringify(status)}\n`, { mode: 0o600 });
      await symlink(outside, statusPath);
      await expect(readLaunchdLogMonitorStatus(target.label, target.paths)).rejects.toBeDefined();
      await expect(removeLaunchdLogMonitorStatus(target)).rejects.toBeDefined();
      await expect(readFile(outside, "utf8")).resolves.toContain("requested");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps status available under a safe root needing repair without mutating that root", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-monitor-status-repairable-root-"));
    const root = join(home, ".mono-agent");
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(root, "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(root, "logs", "agent.out.log"),
        stderrPath: join(root, "logs", "agent.err.log"),
      },
    });
    const status = {
      version: 1 as const,
      lastInspectionAt: "2026-08-14T08:00:00.000Z",
      wakeCount: 3,
      lastOutcome: "shared-only" as const,
      cooldownDeadline: "2026-08-14T08:05:00.000Z",
    };
    try {
      await mkdir(root, { mode: 0o755 });
      await chmod(root, 0o755);
      await writeLaunchdLogMonitorStatus(target, status);

      expect((await lstat(root)).mode & 0o777).toBe(0o755);
      const statusDirectory = join(root, "launchd-log-monitor");
      expect((await lstat(statusDirectory)).mode & 0o777).toBe(0o700);
      await expect(readLaunchdLogMonitorStatus(target.label, target.paths)).resolves.toEqual(status);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("fails closed on an unsafe shared root without creating status state", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-monitor-status-unsafe-root-"));
    const root = join(home, ".mono-agent");
    const target = makeTarget({
      paths: {
        launchAgentsDir: join(home, "Library", "LaunchAgents"),
        logDir: join(root, "logs"),
        plistPath: join(home, "Library", "LaunchAgents", "agent.plist"),
        stdoutPath: join(root, "logs", "agent.out.log"),
        stderrPath: join(root, "logs", "agent.err.log"),
      },
    });
    const status = {
      version: 1 as const,
      lastInspectionAt: "2026-08-14T08:00:00.000Z",
      wakeCount: 0,
      lastOutcome: "inspection-failed" as const,
      cooldownDeadline: "2026-08-14T08:05:00.000Z",
    };
    try {
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o777);
      await expect(writeLaunchdLogMonitorStatus(target, status)).rejects.toThrow(/unavailable or unsafe/u);
      await expect(readLaunchdLogMonitorStatus(target.label, target.paths)).rejects.toThrow(/unavailable or unsafe/u);
      expect((await lstat(root)).mode & 0o777).toBe(0o777);
      await expect(lstat(join(root, "launchd-log-monitor"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects symlinked plist and log destinations without modifying their targets", async () => {
    // macOS exposes tmpdir() through the /var -> /private/var alias. Use its
    // canonical spelling so this fixture reaches the final-component symlink
    // assertion instead of correctly failing earlier on the parent alias.
    const home = await realpath(await mkdtemp(join(tmpdir(), "mono-agent-launchd-paths-")));
    const outsidePlist = join(home, "outside.plist");
    const outsideLog = join(home, "outside.log");
    const launchAgentsDir = join(home, "Library", "LaunchAgents");
    const logDir = join(home, ".mono-agent", "logs");
    const plistPath = join(launchAgentsDir, "agent.plist");
    const logPath = join(logDir, "agent.out.log");
    try {
      await mkdir(launchAgentsDir, { recursive: true, mode: 0o700 });
      await mkdir(logDir, { recursive: true, mode: 0o700 });
      await writeFile(outsidePlist, "outside-plist\n", "utf8");
      await writeFile(outsideLog, "outside-log\n", "utf8");
      await symlink(outsidePlist, plistPath);
      await symlink(outsideLog, logPath);
      const deps = defaultBackgroundDeps();

      await expect(deps.writeFile(plistPath, "new-plist\n"))
        .rejects.toThrow("non-symbolic-link");
      await expect(deps.verifyLaunchdPlist(plistPath)).rejects.toBeDefined();
      const inspection = await deps.inspectLaunchdLogs({
        logDir,
        stdoutPath: logPath,
        stderrPath: join(logDir, "agent.err.log"),
      });
      expect(inspection.canMaintain).toBe(false);
      expect(inspection.issues.join(" ")).toContain("non-symbolic-link");
      await expect(readFile(outsidePlist, "utf8")).resolves.toBe("outside-plist\n");
      await expect(readFile(outsideLog, "utf8")).resolves.toBe("outside-log\n");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("fingerprints plist identity and content without accepting in-place drift", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-launchd-plist-identity-"));
    const plistPath = join(home, "agent.plist");
    try {
      await writeFile(plistPath, "first definition\n", { encoding: "utf8", mode: 0o600 });
      const deps = defaultBackgroundDeps();
      const first = await deps.verifyLaunchdPlist(plistPath);

      await writeFile(plistPath, "second definition\n", { encoding: "utf8", mode: 0o600 });
      const second = await deps.verifyLaunchdPlist(plistPath);

      expect(second).not.toBe(first);
      expect(await readFile(plistPath, "utf8")).toBe("second definition\n");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a fifo plist without blocking the maintainer", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-launchd-plist-fifo-"));
    const plistPath = join(home, "agent.plist");
    try {
      await execFileAsync("mkfifo", [plistPath]);
      await expect(defaultBackgroundDeps().verifyLaunchdPlist(plistPath))
        .rejects.toThrow(/regular non-symbolic-link file/u);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("maintainLaunchdController", () => {
  it("revives a loaded legacy worker with no PID through unattended recovery", async () => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 0, bootstrapPid: 4321,
      maintenanceLoaded: true, maintenancePid: process.pid, mainPrintOutput: managedLaunchctlPrint(target) });
    const harness = makeHarness({ runner, currentPid: () => process.pid, list: listReturning(() => [makeSource(target)]) });
    const allowUnattendedStop = vi.fn(async () => true);
    const status = await maintainLaunchdController(target, { ...harness.deps, allowUnattendedStop },
      { sourceAvailable: false, controlPoll: POLL, readinessPoll: POLL });
    expect(status, harness.err.join(" ")).toBe(0);
    expect(allowUnattendedStop).toHaveBeenCalledWith(expect.objectContaining({ label: target.label }), expect.objectContaining({ override: "worker-unready" }));
    expect(calls).toContainEqual(["bootout", `gui/501/${target.label}`]);
    expect(calls).toContainEqual(["bootstrap", "gui/501", target.paths.plistPath]);
  });

  const recoveryKinds = ["unhealthy worker", "snapshot drift", "definition drift", "runtime upgrade"] as const;
  const checkoutStates = ["complete dirty build", ...checkoutBlockers, "marker replaced during staging",
    "lock appears during staging", "hold appears during staging", "staging failed with changed fingerprint",
    "staging failed with unchanged fingerprint", "identity inspection failed", "npm controller"] as const;
  it.each(checkoutStates.flatMap((checkoutState) => recoveryKinds.map((reason) => [checkoutState, reason] as const)))(
    "%s: %s uses the proven runtime and preserves the expected exit code",
    async (checkoutState, reason) => {
      const f = await updateMaintenanceFixture();
      try {
        const initialBlocker = checkoutBlockers.find((blocker) => blocker === checkoutState);
        if (initialBlocker !== undefined) await f.block(initialBlocker);
        const controllerCli = checkoutState === "npm controller"
          ? join(f.home, "node_modules", "@mono-agent", "app", "dist", "cli.js") : f.cliPath;
        if (checkoutState === "npm controller") {
          await mkdir(dirname(controllerCli), { recursive: true });
          await writeFile(controllerCli, "// installed controller\n");
          await f.writeHold(); // npm adoption ignores the hold for a source checkout.
        }
        const source = await inspectMaintenanceSource(controllerCli, f.home);
        const privateCliPath = "/home/example/runtimes/helper/dist/cli.js";
        const original = makeTarget({ cliPath: source.kind === "unavailable" ? privateCliPath : source.cliPath,
          controllerCliPath: controllerCli });
        const target = reason === "definition drift" ? { ...original, environment: { ...original.environment, PATH: "/usr/bin:/bin:/fixture" } } : original;
        const prior = reason === "snapshot drift" ? makeSnapshot(original, "prior") : original.expectedSnapshot!;
        const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321, bootstrapPid: 5432,
          maintenanceLoaded: true, maintenancePid: process.pid, mainPrintOutput: managedLaunchctlPrint(original, { snapshot: prior }) });
        const stage = vi.fn<BackgroundDeps["ensureManagedRuntime"]>(async ({ currentCliPath, nodePath }) => {
          const isSource = currentCliPath === controllerCli;
          if (isSource) {
            if (checkoutState === "marker replaced during staging" || checkoutState === "staging failed with changed fingerprint") {
              await f.writeMarker("2030-01-02T00:00:01.000Z");
            }
            if (checkoutState === "lock appears during staging") await f.block("build lock");
            if (checkoutState === "hold appears during staging") await f.writeHold();
            if (checkoutState.startsWith("staging failed")) throw new Error("fixture staging failure");
          }
          return {
            cliPath: isSource ? "/home/example/runtimes/source/dist/cli.js" : privateCliPath,
            installRoot: "/home/example/runtimes/selected", nodePath, packageVersion: "0.8.1", cliSha256: "b".repeat(64),
            nodeAbi: "137", verificationMode: "installed", launchProof: isSource ? "source-proof" : "private-proof",
          };
        });
        const inspect = vi.fn(async () => {
          if (checkoutState === "identity inspection failed") throw new Error("fixture identity read failure");
          return { packageVersion: "0.8.1", cliSha256: "b".repeat(64) };
        });
        const harness = makeHarness({ runner, currentPid: () => process.pid, inspectManagedRuntimeSourceIdentity: inspect, ensureManagedRuntime: stage,
          list: listReturning(() => calls.some((call) => call[0] === "bootstrap") ? [makeSource(target, { pid: 5432 })] : [
            makeSource(original, { pid: 4321, ...(reason === "unhealthy worker" ? { health: "stale" } : {}), metadata: { backgroundSnapshot: prior } }),
          ]),
        });
        const allowUnattendedStop = vi.fn<NonNullable<BackgroundDeps["allowUnattendedStop"]>>(async () => true);
        const stableFailure = checkoutState === "staging failed with unchanged fingerprint";
        expect(await maintainLaunchdController(target, { ...harness.deps, allowUnattendedStop }, {
          sourceAvailable: source.kind !== "unavailable",
          ...(source.kind === "checkout" ? { checkoutSource: { ...source, privateCliPath } } : {}),
          controlPoll: POLL, readinessPoll: POLL,
        }), harness.err.join(" ")).toBe(stableFailure ? 1 : 0);
        const staged = stage.mock.calls.map(([input]) => input.currentCliPath);
        const adoptsSource = checkoutState === "complete dirty build" || checkoutState === "npm controller";
        const stagedSource = initialBlocker === undefined && checkoutState !== "identity inspection failed";
        const repairs = reason !== "runtime upgrade";
        expect(staged).toEqual(adoptsSource ? [controllerCli] : [
          ...(stagedSource ? [controllerCli] : []), ...(repairs && !stableFailure ? [privateCliPath] : []),
        ]);
        if (initialBlocker !== undefined) expect(inspect).not.toHaveBeenCalled();
        const activityReasons = allowUnattendedStop.mock.calls.flatMap(([, request]) => request.reasons);
        expect(activityReasons.includes("runtime-upgrade")).toBe(adoptsSource);
        if (adoptsSource || (repairs && !stableFailure)) {
          expect(harness.written[0]?.data).toContain(adoptsSource ? "source-proof" : "private-proof");
          expect(harness.written[1]?.data).toContain(controllerCli);
        } else {
          expect(harness.written).toEqual([]);
          expect(calls.some(([verb]) => verb === "bootout" || verb === "bootstrap")).toBe(false);
          expect(runner.isAlive(4321)).toBe(true);
        }
        const skipLines = harness.err.filter((line) => line.includes("did not use checkout source"));
        const skipReason = checkoutState === "identity inspection failed" ? "checkout identity unreadable"
          : checkoutState === "lock appears during staging" ? "build lock present"
            : checkoutState === "hold appears during staging" ? "update hold present"
              : checkoutState === "marker replaced during staging" || checkoutState === "staging failed with changed fingerprint"
                ? "checkout changed during staging" : undefined;
        expect(skipLines).toHaveLength(skipReason === undefined ? 0 : 1);
        if (skipReason !== undefined) expect(skipLines[0]).toContain(`${skipReason}.`);
        if (stableFailure) expect(harness.err.join(" ")).toContain("fixture staging failure");
        if (checkoutState === "build lock" || checkoutState === "lock appears during staging") {
          expect((await lstat(f.lockPath)).isSymbolicLink()).toBe(true);
        } else await expect(lstat(f.lockPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await f.cleanup();
      }
    },
  );

  it("treats a console-approved effective snapshot as healthy despite unchanged loaded argv", async () => {
    const target = makeTarget();
    const anchor = makeSnapshot(target, "original");
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321,
      maintenanceLoaded: true, maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { snapshot: anchor }),
    });
    const harness = makeHarness({ runner, currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      acquireLifecycleLock: async (_target, options) => options?.purpose === "shared-launchd-logs" ? undefined : async () => undefined,
    });
    const resolveApprovedSnapshot = vi.fn((binding) => {
      expect(binding.encodedSnapshot).toBe(encodeBackgroundSnapshot(anchor));
      return target.expectedSnapshot!;
    });
    const invalidateApprovedSnapshots = vi.fn(async () => undefined);
    const preflight = vi.fn(async () => 0);
    expect(await maintainLaunchdController(target, { ...harness.deps, resolveApprovedSnapshot, invalidateApprovedSnapshots }, {
      sourceAvailable: true, recoveryPreflight: preflight,
    })).toBe(0);
    expect(resolveApprovedSnapshot).toHaveBeenCalledTimes(1);
    expect(invalidateApprovedSnapshots).not.toHaveBeenCalled(); expect(preflight).not.toHaveBeenCalled();
    expect(calls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);
  });

  it("defers at the per-agent nonblocking lock before any expensive helper work", async () => {
    const target = makeTarget();
    const { runner } = makeRunner({
      loaded: true,
      initialPid: 4321,
      maintenanceLoaded: true,
      maintenancePid: 9001,
      mainPrintOutput: managedLaunchctlPrint(target),
    });
    const lockCalls: Array<{ label: string; waitTimeoutMs: number | undefined }> = [];
    const releases: string[] = [];
    let sleeps = 0;
    const harness = makeHarness({
      runner,
      currentPid: () => 9001,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      acquireLifecycleLock: async (lockTarget, options) => {
        lockCalls.push({ label: lockTarget.label, waitTimeoutMs: options?.waitTimeoutMs });
        return undefined;
      },
      sleep: async () => { sleeps += 1; },
    });
    const expensiveInspection = vi.fn(async () => 0);

    expect(await withLaunchdMaintenanceControllerLock(
      target,
      harness.deps,
      expensiveInspection,
    )).toBe(0);
    expect(expensiveInspection).not.toHaveBeenCalled();
    expect(lockCalls).toEqual([
      { label: target.label, waitTimeoutMs: 0 },
    ]);
    expect(releases).toEqual([]);
    expect(sleeps).toBe(0);
  });

  it("uses bounded fast proofs and defers healthy log-only work on its separate shared lease", async () => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target),
    });
    let preflights = 0;
    let installs = 0;
    let sharedAttempts = 0;
    let logInspections = 0;
    const harness = makeHarness({
      runner,
      currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      acquireLifecycleLock: async (_lockTarget, options) => {
        if (options?.purpose === "shared-launchd-logs") {
          sharedAttempts += 1;
          return undefined;
        }
        return async () => undefined;
      },
      inspectLaunchdLogs: async () => {
        logInspections += 1;
        throw new Error("shared contention must defer before log inspection");
      },
      ensureManagedRuntime: async (input) => {
        installs += 1;
        return await makeHarness({ runner, list: listReturning(() => []) }).deps.ensureManagedRuntime(input);
      },
    });

    expect(await maintainLaunchdController(target, harness.deps, {
      sourceAvailable: true,
      recoveryPreflight: async () => {
        preflights += 1;
        return 0;
      },
    })).toBe(0);
    expect(preflights).toBe(0);
    expect(installs).toBe(0);
    expect(sharedAttempts).toBe(1);
    expect(logInspections).toBe(0);
    expect(calls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);
  });

  it("upgrades a drifted worker while the old PID serves and preserves the running helper", async () => {
    const target = makeTarget({ controllerCliPath: "/checkout/packages/app/dist/cli.js" });
    const priorSnapshot = makeSnapshot(target, "prior");
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      bootstrapPid: 5432,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { snapshot: priorSnapshot }),
    });
    let installedWhileOldWorkerServed = false;
    const harness = makeHarness({
      runner,
      currentPid: () => process.pid,
      list: listReturning(() => calls.some((call) =>
        call[0] === "bootstrap" && call[2] === target.paths.plistPath)
        ? [makeSource(target, { pid: 5432 })]
        : [makeSource(target, { pid: 4321, metadata: { backgroundSnapshot: priorSnapshot } })]),
      inspectManagedRuntimeSourceIdentity: async () => ({
        packageVersion: "0.14.0",
        cliSha256: "b".repeat(64),
      }),
      verifyManagedRuntimeLaunch: async () => ({
        installRoot: "/home/u/.mono-agent/runtimes/agent-app/old",
        packageVersion: "0.13.0",
        cliSha256: "a".repeat(64),
        sourceClosureSha256: "a".repeat(64),
        nodeAbi: process.versions.modules,
        provenanceDetail: "old runtime",
      }),
      ensureManagedRuntime: async (input) => {
        installedWhileOldWorkerServed = runner.isLoaded(target.label) && runner.isAlive(4321);
        return {
          cliPath: "/home/u/.mono-agent/runtimes/agent-app/new/dist/cli.js",
          nodePath: input.nodePath,
          installRoot: "/home/u/.mono-agent/runtimes/agent-app/new",
          packageVersion: "0.14.0",
          cliSha256: "b".repeat(64),
          nodeAbi: "137",
          verificationMode: "installed",
          launchProof: "new-runtime-proof",
        };
      },
    });

    let preflights = 0;
    expect(await maintainLaunchdController(target, harness.deps, {
      sourceAvailable: true,
      controlPoll: POLL,
      readinessPoll: POLL,
      recoveryPreflight: async () => {
        preflights += 1;
        return 0;
      },
    })).toBe(0);
    expect(preflights).toBe(1);
    expect(installedWhileOldWorkerServed).toBe(true);
    expect(harness.written.map(({ path }) => path)).toEqual([
      target.paths.plistPath,
      "/home/u/Library/LaunchAgents/com.mono-agent-maintenance.demo-0a1b2c3d.plist",
    ]);
    const mutations = calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap");
    expect(mutations.some((call) => call.join(" ").includes("com.mono-agent-maintenance"))).toBe(false);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(true);
    expect(runner.isLoaded(target.label)).toBe(true);
    expect(harness.written[1]?.data).toContain("/checkout/packages/app/dist/cli.js");
  });

  it("holds the shared lease only across post-install shared mutation and releases it before readiness", async () => {
    const target = makeTarget({ controllerCliPath: "/checkout/packages/app/dist/cli.js" });
    const priorSnapshot = makeSnapshot(target, "prior-shared-boundary");
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      bootstrapPid: 5432,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { snapshot: priorSnapshot }),
    });
    const events: string[] = [];
    let sharedHeld = false;
    const harness = makeHarness({
      runner,
      currentPid: () => process.pid,
      list: listReturning(() => {
        if (calls.some((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath)) {
          expect(sharedHeld).toBe(false);
          events.push("readiness");
          return [makeSource(target, { pid: 5432 })];
        }
        return [makeSource(target, { pid: 4321, metadata: { backgroundSnapshot: priorSnapshot } })];
      }),
      acquireLifecycleLock: async (_lockTarget, options) => {
        if (options?.purpose === "shared-launchd-logs") {
          expect(sharedHeld).toBe(false);
          sharedHeld = true;
          events.push("shared-acquired");
          return async () => {
            sharedHeld = false;
            events.push("shared-released");
          };
        }
        events.push("per-agent-acquired");
        return async () => { events.push("per-agent-released"); };
      },
      inspectManagedRuntimeSourceIdentity: async () => ({
        packageVersion: "0.14.0",
        cliSha256: "b".repeat(64),
      }),
      verifyManagedRuntimeLaunch: async () => ({
        installRoot: "/home/u/.mono-agent/runtimes/agent-app/old",
        packageVersion: "0.13.0",
        cliSha256: "a".repeat(64),
        sourceClosureSha256: "a".repeat(64),
        nodeAbi: process.versions.modules,
        provenanceDetail: "old runtime",
      }),
      ensureManagedRuntime: async (input) => {
        expect(sharedHeld).toBe(false);
        events.push("runtime-installed");
        return {
          cliPath: "/home/u/.mono-agent/runtimes/agent-app/new/dist/cli.js",
          nodePath: input.nodePath,
          installRoot: "/home/u/.mono-agent/runtimes/agent-app/new",
          packageVersion: "0.14.0",
          cliSha256: "b".repeat(64),
          nodeAbi: "137",
          verificationMode: "installed",
          launchProof: "new-runtime-proof",
        };
      },
      rotateStoppedLaunchdLogs: async () => {
        expect(sharedHeld).toBe(true);
        events.push("shared-mutated");
      },
    });

    await expect(maintainLaunchdController(target, harness.deps, {
      sourceAvailable: true,
      controlPoll: POLL,
      readinessPoll: POLL,
    })).resolves.toBe(0);

    expect(events.indexOf("runtime-installed")).toBeLessThan(events.indexOf("shared-acquired"));
    expect(events.indexOf("shared-acquired")).toBeLessThan(events.indexOf("shared-mutated"));
    expect(events.indexOf("shared-mutated")).toBeLessThan(events.indexOf("shared-released"));
    expect(events.indexOf("shared-released")).toBeLessThan(events.indexOf("readiness"));
    expect(events.indexOf("readiness")).toBeLessThan(events.indexOf("per-agent-released"));
  });

  it("lets another agent enter interactive shared maintenance while a helper installs, then defers the helper cleanly", async () => {
    const helperTarget = makeTarget({ controllerCliPath: "/checkout/packages/app/dist/cli.js" });
    const priorSnapshot = makeSnapshot(helperTarget, "prior-two-agent");
    const interactiveTarget = makeTarget({
      cwd: "/work/other",
      configPath: "/work/other/mono-agent.config.json",
      label: "com.mono-agent.other-12345678",
      paths: {
        launchAgentsDir: "/home/u/Library/LaunchAgents",
        logDir: "/home/u/.mono-agent/logs",
        plistPath: "/home/u/Library/LaunchAgents/com.mono-agent.other-12345678.plist",
        stdoutPath: "/home/u/.mono-agent/logs/com.mono-agent.other-12345678.out.log",
        stderrPath: "/home/u/.mono-agent/logs/com.mono-agent.other-12345678.err.log",
      },
    });
    const { runner: helperRunner, calls: helperCalls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      bootstrapPid: 5432,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(helperTarget, { snapshot: priorSnapshot }),
    });
    const { runner: interactiveRunner } = makeRunner({ loaded: false });
    const events: string[] = [];
    let sharedOwner: string | undefined;
    const acquireLifecycleLock: BackgroundDeps["acquireLifecycleLock"] = async (lockTarget, options) => {
      if (options?.purpose !== "shared-launchd-logs") {
        events.push(`${lockTarget.label}:per-agent-acquired`);
        return async () => { events.push(`${lockTarget.label}:per-agent-released`); };
      }
      const owner = options.ownerLabel ?? "unknown";
      if (sharedOwner !== undefined) {
        events.push(`${owner}:shared-deferred`);
        return undefined;
      }
      sharedOwner = owner;
      events.push(`${owner}:shared-acquired`);
      return async () => {
        events.push(`${owner}:shared-released`);
        sharedOwner = undefined;
      };
    };
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((resolvePromise) => { releaseInstall = resolvePromise; });
    let markInstallStarted!: () => void;
    const installStarted = new Promise<void>((resolvePromise) => { markInstallStarted = resolvePromise; });
    const helperHarness = makeHarness({
      runner: helperRunner,
      currentPid: () => process.pid,
      list: listReturning(() => [makeSource(helperTarget, {
        pid: 4321,
        metadata: { backgroundSnapshot: priorSnapshot },
      })]),
      acquireLifecycleLock,
      inspectManagedRuntimeSourceIdentity: async () => ({ packageVersion: "0.14.0", cliSha256: "b".repeat(64) }),
      verifyManagedRuntimeLaunch: async () => ({
        installRoot: "/home/u/.mono-agent/runtimes/agent-app/old",
        packageVersion: "0.13.0",
        cliSha256: "a".repeat(64),
        sourceClosureSha256: "a".repeat(64),
        nodeAbi: process.versions.modules,
        provenanceDetail: "old runtime",
      }),
      ensureManagedRuntime: async (input) => {
        events.push("helper-runtime-started");
        markInstallStarted();
        await installGate;
        events.push("helper-runtime-finished");
        return {
          cliPath: "/home/u/.mono-agent/runtimes/agent-app/new/dist/cli.js",
          nodePath: input.nodePath,
          installRoot: "/home/u/.mono-agent/runtimes/agent-app/new",
          packageVersion: "0.14.0",
          cliSha256: "b".repeat(64),
          nodeAbi: "137",
          verificationMode: "installed",
          launchProof: "new-runtime-proof",
        };
      },
    });
    let releaseInteractiveStop!: () => void;
    const interactiveStopGate = new Promise<void>((resolvePromise) => { releaseInteractiveStop = resolvePromise; });
    let markInteractiveSharedHeld!: () => void;
    const interactiveSharedHeld = new Promise<void>((resolvePromise) => { markInteractiveSharedHeld = resolvePromise; });
    const interactiveHarness = makeHarness({
      runner: interactiveRunner,
      list: listReturning(() => []),
      acquireLifecycleLock,
      readLaunchdLogMaintenanceIntent: async () => {
        markInteractiveSharedHeld();
        await interactiveStopGate;
        return undefined;
      },
    });

    const helper = maintainLaunchdController(helperTarget, helperHarness.deps, {
      sourceAvailable: true,
      controlPoll: POLL,
      readinessPoll: POLL,
    });
    await installStarted;
    expect(sharedOwner).toBeUndefined();

    const interactiveStop = stopBackground(interactiveTarget, interactiveHarness.deps, POLL);
    await interactiveSharedHeld;
    expect(sharedOwner).toBe(interactiveTarget.label);
    releaseInstall();

    await expect(helper).resolves.toBe(0);
    expect(events).toContain(`${helperTarget.label}:shared-deferred`);
    expect(helperHarness.written).toEqual([]);
    expect(helperCalls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);

    releaseInteractiveStop();
    await expect(interactiveStop).resolves.toBe(0);
    expect(sharedOwner).toBeUndefined();
  });

  it("keeps both definitions and the helper when recovered worker readiness fails", async () => {
    const target = makeTarget({ controllerCliPath: "/checkout/packages/app/dist/cli.js" });
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      bootstrapPid: 5432,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target),
    });
    const harness = makeHarness({
      runner,
      currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      inspectManagedRuntimeSourceIdentity: async () => ({
        packageVersion: "0.14.0",
        cliSha256: "b".repeat(64),
      }),
      verifyManagedRuntimeLaunch: async () => ({
        installRoot: "/home/u/.mono-agent/runtimes/agent-app/old",
        packageVersion: "0.13.0",
        cliSha256: "a".repeat(64),
        sourceClosureSha256: "a".repeat(64),
        nodeAbi: process.versions.modules,
        provenanceDetail: "old runtime",
      }),
    });

    expect(await maintainLaunchdController(target, harness.deps, {
      sourceAvailable: true,
      controlPoll: { timeoutMs: 300, intervalMs: 100 },
      readinessPoll: { timeoutMs: 300, intervalMs: 100 },
    })).toBe(1);
    expect(harness.written).toHaveLength(2);
    expect(harness.removed).toEqual([]);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(true);
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(calls.filter((call) => call[0] === "bootout" && call[1]?.includes(target.label))).toHaveLength(2);
    expect(harness.err.join(" ")).toContain("scheduled recovery controller remain for retry");
  });

  it("refuses recovery unless launchd owns the exact helper PID", async () => {
    const target = makeTarget();
    const { runner } = makeRunner({
      loaded: false,
      maintenanceLoaded: true,
      maintenancePid: 7777,
    });
    let inspected = false;
    const harness = makeHarness({
      runner,
      currentPid: () => 9001,
      list: listReturning(() => []),
      inspectManagedRuntimeSourceIdentity: async () => {
        inspected = true;
        return { packageVersion: "0.14.0", cliSha256: "b".repeat(64) };
      },
    });

    expect(await maintainLaunchdController(target, harness.deps, { sourceAvailable: true })).toBe(1);
    expect(inspected).toBe(false);
    expect(harness.err.join(" ")).toContain("authenticate the launchd-owned recovery controller");
  });

  it("does not downgrade a healthy worker when the original source CLI is unavailable", async () => {
    const target = makeTarget({
      cliPath: "/home/u/.mono-agent/runtimes/agent-app/helper/dist/cli.js",
      controllerCliPath: "/home/u/.mono-agent/runtimes/agent-app/helper/dist/cli.js",
    });
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target),
    });
    let installs = 0;
    const harness = makeHarness({
      runner,
      currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      inspectManagedRuntimeSourceIdentity: async () => ({
        packageVersion: "0.12.0",
        cliSha256: "c".repeat(64),
      }),
      verifyManagedRuntimeLaunch: async () => ({
        installRoot: "/home/u/.mono-agent/runtimes/agent-app/current",
        packageVersion: "0.13.0",
        cliSha256: "a".repeat(64),
        sourceClosureSha256: "a".repeat(64),
        nodeAbi: process.versions.modules,
        provenanceDetail: "current runtime",
      }),
      ensureManagedRuntime: async (input) => {
        installs += 1;
        return await makeHarness({ runner, list: listReturning(() => []) }).deps.ensureManagedRuntime(input);
      },
    });

    expect(await maintainLaunchdController(target, harness.deps, { sourceAvailable: false })).toBe(0);
    expect(installs).toBe(0);
    expect(calls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);
  });

  it("recovers snapshot drift from the private helper closure when source disappeared", async () => {
    const helperCli = "/home/u/.mono-agent/runtimes/agent-app/helper/dist/cli.js";
    const originalControllerCli = "/work/source/packages/app/dist/cli.js";
    const target = makeTarget({ cliPath: helperCli, controllerCliPath: originalControllerCli });
    const priorSnapshot = makeSnapshot(target, "prior");
    const { runner, calls } = makeRunner({
      loaded: true,
      initialPid: 4321,
      bootstrapPid: 5432,
      maintenanceLoaded: true,
      maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { snapshot: priorSnapshot }),
    });
    let installationInput: string | undefined;
    const harness = makeHarness({
      runner,
      currentPid: () => process.pid,
      list: listReturning(() => calls.some((call) =>
        call[0] === "bootstrap" && call[2] === target.paths.plistPath)
        ? [makeSource(target, { pid: 5432 })]
        : [makeSource(target, { pid: 4321, metadata: { backgroundSnapshot: priorSnapshot } })]),
      inspectManagedRuntimeSourceIdentity: async () => ({
        packageVersion: "0.12.0",
        cliSha256: "c".repeat(64),
      }),
      verifyManagedRuntimeLaunch: async () => ({
        installRoot: "/home/u/.mono-agent/runtimes/agent-app/current",
        packageVersion: "0.13.0",
        cliSha256: "a".repeat(64),
        sourceClosureSha256: "a".repeat(64),
        nodeAbi: process.versions.modules,
        provenanceDetail: "current runtime",
      }),
      ensureManagedRuntime: async (input) => {
        installationInput = input.currentCliPath;
        return {
          cliPath: helperCli,
          nodePath: input.nodePath,
          installRoot: "/home/u/.mono-agent/runtimes/agent-app/helper",
          packageVersion: "0.12.0",
          cliSha256: "c".repeat(64),
          nodeAbi: "137",
          verificationMode: "fast-reuse",
          launchProof: "helper-runtime-proof",
        };
      },
    });

    expect(await maintainLaunchdController(target, harness.deps, {
      sourceAvailable: false,
      controlPoll: POLL,
      readinessPoll: POLL,
    })).toBe(0);
    expect(installationInput).toBe(helperCli);
    expect(harness.written[1]?.data).toContain(`<string>${originalControllerCli}</string>`);
    expect(runner.isLoaded(target.label)).toBe(true);
  });
});

describe("runLogMaintenanceFixture", () => {
  it("does not stop, rotate, or reload a scheduled worker with unrecognized cached argv and no PID", async () => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 0, mainPrintOutput: "\tprogram = /mock/historical-worker\n" });
    const begin = vi.fn(async () => undefined);
    const harness = makeHarness({ runner, list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      beginLaunchdLogMaintenanceIntent: begin });
    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(harness.err.join(" ")).toContain("Unrecognized cached worker definition");
    expect(begin).not.toHaveBeenCalled();
    expect(harness.rotations).toEqual([]);
    expect(calls.some(([command]) => command === "bootout" || command === "bootstrap")).toBe(false);
  });

  it("does nothing and never resurrects a main service that was not loaded", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    let inspections = 0;
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => {
        inspections += 1;
        return emptyLogInspection({
          present: true,
          needsMaintenance: true,
          pendingTransaction: true,
        });
      },
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(inspections).toBe(1);
    expect(rotations).toBe(0);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
  });

  it("recovers its durable pending transaction and restores the previously booted worker", async () => {
    const { runner, calls } = makeRunner({ loaded: false, bootstrapPid: 2222 });
    const target = makeTarget();
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        needsMaintenance: true,
        pendingTransaction: true,
        pendingMaintenance: true,
        issues: ["pending launchd-log rotation transaction requires recovery"],
      }),
      readLaunchdLogMaintenanceIntent: async () => ({
        version: 1,
        phase: "stopped",
        label: target.label,
        plistFingerprint: "plist-identity",
      }),
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(rotations).toBe(1);
    expect(runner.isLoaded(target.label)).toBe(true);
    expect(calls.filter((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath))
      .toHaveLength(1);
  });

  it("retries a persisted stopping phase only while launchd still owns the writer", async () => {
    const { runner } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    const intent = {
      version: 1 as const,
      phase: "stopping" as const,
      label: target.label,
      plistFingerprint: "plist-identity",
    };
    const lifecycle: string[] = [];
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        needsMaintenance: true,
        pendingMaintenance: true,
      }),
      readLaunchdLogMaintenanceIntent: async () => intent,
      markLaunchdLogMaintenanceStopped: async (_paths, expected) => {
        expect(expected).toEqual(intent);
        expect(runner.isLoaded(target.label)).toBe(false);
        lifecycle.push("stopped");
        return { ...expected, phase: "stopped" };
      },
      rotateStoppedLaunchdLogs: async () => { lifecycle.push("rotate"); },
      markLaunchdLogMaintenanceRestoring: async (_paths, expected) => {
        lifecycle.push("restoring");
        return { ...expected, phase: "restoring" };
      },
      clearLaunchdLogMaintenanceIntent: async (_paths, expected) => {
        expect(expected?.phase).toBe("restoring");
        lifecycle.push("clear");
      },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(lifecycle).toEqual(["stopped", "rotate", "restoring", "clear"]);
  });

  it("fails closed on a persisted stopping phase after launchd lost the writer pid", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    let marks = 0;
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        needsMaintenance: true,
        pendingMaintenance: true,
      }),
      readLaunchdLogMaintenanceIntent: async () => ({
        version: 1,
        phase: "stopping",
        label: target.label,
        plistFingerprint: "plist-identity",
      }),
      markLaunchdLogMaintenanceStopped: async (_paths, intent) => {
        marks += 1;
        return { ...intent, phase: "stopped" };
      },
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(marks).toBe(0);
    expect(rotations).toBe(0);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
    expect(harness.err.join(" ")).toContain("did not durably prove every old writer PID dead");
  });

  it("clears a restoring phase only after the exact replacement writer is live", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 2222 });
    const target = makeTarget();
    let rotations = 0;
    let clears = 0;
    const restoring = {
      version: 1 as const,
      phase: "restoring" as const,
      label: target.label,
      plistFingerprint: "plist-identity",
    };
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        needsMaintenance: true,
        pendingMaintenance: true,
      }),
      readLaunchdLogMaintenanceIntent: async () => restoring,
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
      clearLaunchdLogMaintenanceIntent: async (_paths, expected) => {
        expect(expected).toEqual(restoring);
        clears += 1;
      },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(clears).toBe(1);
    expect(rotations).toBe(0);
    expect(calls.map((call) => call[0])).not.toContain("bootout");
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
  });

  it("refreshes launchd ownership before clearing a restoring phase", async () => {
    const target = makeTarget();
    let prints = 0;
    const runner: LaunchctlRunner = async (args) => {
      if (args[0] !== "print") return { code: 0, stdout: "", stderr: "" };
      prints += 1;
      return prints === 1
        ? { code: 0, stdout: "pid = 2222\n", stderr: "" }
        : { code: 113, stdout: "", stderr: "" };
    };
    let clears = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      isAlive: (pid) => pid === 2222,
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        needsMaintenance: true,
        pendingMaintenance: true,
      }),
      readLaunchdLogMaintenanceIntent: async () => ({
        version: 1,
        phase: "restoring",
        label: target.label,
        plistFingerprint: "plist-identity",
      }),
      clearLaunchdLogMaintenanceIntent: async () => { clears += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(clears).toBe(0);
    expect(prints).toBe(2);
    expect(harness.err.join(" ")).toContain("replacement writer identity was lost");
  });

  it("fails closed when a restoring phase loses its replacement writer identity", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        needsMaintenance: true,
        pendingMaintenance: true,
      }),
      readLaunchdLogMaintenanceIntent: async () => ({
        version: 1,
        phase: "restoring",
        label: target.label,
        plistFingerprint: "plist-identity",
      }),
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(rotations).toBe(0);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
    expect(harness.err.join(" ")).toContain("replacement writer identity was lost");
  });

  it("skips safely when another lifecycle command owns the lock", async () => {
    const { runner, calls } = makeRunner({ loaded: true });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      acquireLifecycleLock: async () => undefined,
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(calls).toEqual([]);
  });

  it("defers scheduled maintenance immediately when another agent owns the shared chain", async () => {
    const { runner, calls } = makeRunner({ loaded: true });
    const target = makeTarget();
    let inspections = 0;
    let lifecycleReleased = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      acquireLifecycleLock: async (_lockTarget, options) => options?.purpose === "shared-launchd-logs"
        ? undefined
        : async () => { lifecycleReleased += 1; },
      inspectLaunchdLogs: async () => {
        inspections += 1;
        return emptyLogInspection();
      },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(inspections).toBe(0);
    expect(calls).toEqual([]);
    expect(lifecycleReleased).toBe(1);
  });

  it("refuses unsafe inventory before bootout or mutation", async () => {
    const { runner, calls } = makeRunner({ loaded: true });
    const target = makeTarget();
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({
        present: true,
        canMaintain: false,
        needsMaintenance: true,
        issues: ["stdout: symbolic link"],
      }),
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(rotations).toBe(0);
    expect(calls.map((call) => call[0])).not.toContain("bootout");
    expect(harness.err.join(" ")).toContain("refused unsafe paths");
  });

  it("boots out the writer, rotates under the lock, revalidates the plist, and restores only that service", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    let verifies = 0;
    let rotations = 0;
    const lifecycle: string[] = [];
    let intentPublished = false;
    const guardedRunner: LaunchctlRunner = async (args) => {
      if (args[0] === "bootout" && args[1]?.endsWith(`/${target.label}`)) {
        expect(intentPublished).toBe(true);
      }
      return await runner(args);
    };
    const harness = makeHarness({
      runner: guardedRunner,
      list: listReturning(() => []),
      isAlive: runner.isAlive,
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      verifyLaunchdPlist: async (path) => {
        expect(path).toBe(target.paths.plistPath);
        verifies += 1;
        return "plist-identity";
      },
      rotateStoppedLaunchdLogs: async () => {
        expect(runner.isLoaded(target.label)).toBe(false);
        lifecycle.push("rotate");
        rotations += 1;
      },
      beginLaunchdLogMaintenanceIntent: async () => {
        intentPublished = true;
        lifecycle.push("intent");
      },
      markLaunchdLogMaintenanceStopped: async (_paths, intent) => {
        expect(runner.isLoaded(target.label)).toBe(false);
        lifecycle.push("stopped");
        return { ...intent, phase: "stopped" };
      },
      markLaunchdLogMaintenanceRestoring: async (_paths, intent) => {
        expect(runner.isLoaded(target.label)).toBe(false);
        lifecycle.push("restoring");
        return { ...intent, phase: "restoring" };
      },
      clearLaunchdLogMaintenanceIntent: async () => { lifecycle.push("clear"); },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(0);
    expect(verifies).toBe(3);
    expect(rotations).toBe(1);
    expect(lifecycle).toEqual(["intent", "stopped", "rotate", "restoring", "clear"]);
    expect(calls.filter((call) => call[0] === "bootout")).toHaveLength(1);
    expect(calls.filter((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath)).toHaveLength(1);
  });

  it("collects KeepAlive replacement pids during bootout and refuses rotation until all are dead", async () => {
    const target = makeTarget();
    const calls: string[][] = [];
    let postBootoutPrints = 0;
    let bootedOut = false;
    const runner: LaunchctlRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "bootout") {
        bootedOut = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "print") {
        if (!bootedOut) return { code: 0, stdout: "pid = 1111\n", stderr: "" };
        postBootoutPrints += 1;
        if (postBootoutPrints === 1) return { code: 0, stdout: "pid = 2222\n", stderr: "" };
        return { code: 113, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      isAlive: (pid) => pid === 2222,
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    expect(rotations).toBe(0);
    expect(calls.map((call) => call[0])).not.toContain("bootstrap");
    expect(harness.err.join(" ")).toContain("2222");
  });

  it("refreshes a stale service snapshot immediately before bootout", async () => {
    const target = makeTarget();
    const calls: string[][] = [];
    let prints = 0;
    let bootedOut = false;
    const runner: LaunchctlRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "print") {
        prints += 1;
        if (bootedOut) return { code: 113, stdout: "", stderr: "" };
        return { code: 0, stdout: `pid = ${prints === 1 ? 1111 : 2222}\n`, stderr: "" };
      }
      if (args[0] === "bootout") {
        bootedOut = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    let rotations = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      isAlive: (pid) => pid === 2222,
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      rotateStoppedLaunchdLogs: async () => { rotations += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    expect(rotations).toBe(0);
    expect(calls.filter((call) => call[0] === "bootout")).toHaveLength(1);
    expect(harness.err.join(" ")).toContain("2222");
  });

  it("leaves the main service stopped and reports a failed rotation instead of looping", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    let intents = 0;
    let clears = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      rotateStoppedLaunchdLogs: async () => { throw new Error("fsync failed"); },
      beginLaunchdLogMaintenanceIntent: async () => { intents += 1; },
      clearLaunchdLogMaintenanceIntent: async () => { clears += 1; },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(calls.filter((call) => call[0] === "bootstrap")).toHaveLength(0);
    expect(intents).toBe(1);
    expect(clears).toBe(0);
    expect(harness.err.join(" ")).toContain("fsync failed");
  });

  it("unloads a replacement that never exposes a live pid instead of leaving KeepAlive looping", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      isAlive: (pid) => pid === 1111 && runner.isAlive(pid),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(calls.filter((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath))
      .toHaveLength(1);
    expect(calls.filter((call) => call[0] === "bootout" && call[1]?.endsWith(`/${target.label}`)))
      .toHaveLength(2);
    expect(harness.err.join(" ")).toContain("did not expose a live replacement worker");
  });

  it("leaves the main service stopped when its plist changes across the maintenance window", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    let verifies = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      verifyLaunchdPlist: async () => {
        verifies += 1;
        return verifies === 1 ? "original-plist" : "replaced-plist";
      },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(calls.filter((call) => call[0] === "bootstrap")).toHaveLength(0);
    expect(harness.err.join(" ")).toContain("plist changed during stopped-writer maintenance");
  });

  it("stops a restored worker when the plist changes at the bootstrap boundary", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    let verifies = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      verifyLaunchdPlist: async () => {
        verifies += 1;
        return verifies < 3 ? "original-plist" : "replaced-plist";
      },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, POLL)).toBe(1);
    expect(runner.isLoaded(target.label)).toBe(false);
    expect(calls.filter((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath))
      .toHaveLength(1);
    expect(calls.filter((call) => call[0] === "bootout" && call[1]?.endsWith(`/${target.label}`)))
      .toHaveLength(2);
    expect(harness.err.join(" ")).toContain("changed while launchd restored the worker");
  });

  it("retains every restore pid when cleaning up a changed-plist worker", async () => {
    const target = makeTarget();
    const calls: string[][] = [];
    let stage: "initial" | "stopped" | "restored" | "final-stopped" = "initial";
    let restoredPrints = 0;
    const runner: LaunchctlRunner = async (args) => {
      calls.push([...args]);
      if (args[0] === "print") {
        if (stage === "initial") return { code: 0, stdout: "pid = 1111\n", stderr: "" };
        if (stage === "restored") {
          restoredPrints += 1;
          return { code: 0, stdout: `pid = ${restoredPrints === 1 ? 2222 : 3333}\n`, stderr: "" };
        }
        return { code: 113, stdout: "", stderr: "" };
      }
      if (args[0] === "bootout") {
        stage = stage === "initial" ? "stopped" : "final-stopped";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "bootstrap") {
        stage = "restored";
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    let verifies = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      isAlive: (pid) => pid === 2222 || (pid === 3333 && stage === "restored"),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
      verifyLaunchdPlist: async () => {
        verifies += 1;
        return verifies < 3 ? "original-plist" : "replaced-plist";
      },
    });

    expect(await runLogMaintenanceFixture(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    expect(calls.filter((call) => call[0] === "bootout")).toHaveLength(2);
    expect(harness.err.join(" ")).toContain("2222");
    expect(harness.err.join(" ")).toContain("remained alive");
  });
});

describe("restartBackground", () => {
  it("migrates legacy agent definitions only on explicit start or restart", async () => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-migration-")));
    try {
      const configPath = join(fixture, "mono-agent.config.json");
      await writeFile(configPath, '{"agent":{"name":"Morgan"}}');
      const target = makeTarget({ configPath, label: deriveLaunchdLabel(configPath) });
      const setup = (scheduled = false) => {
        const fake = makeRunner({ loaded: true, mainPrintOutput: managedLaunchctlPrint(target, {
          ...(scheduled ? { snapshot: makeSnapshot(target, "prior") } : {}),
        }), ...(scheduled ? { maintenanceLoaded: true, maintenancePid: process.pid } : {}) });
        const harness = makeHarness({ runner: fake.runner, currentPid: () => process.pid, list: listReturning(() => [makeSource(target)]) });
        const prepareLauncher = vi.fn(async () => {
          expect(fake.calls.some(([verb]) => verb === "bootout")).toBe(false);
          return { executable: sharedLauncherPaths("/home/u").executable };
        });
        return { harness, prepareLauncher, deps: { ...harness.deps, prepareLauncher } };
      };
      const legacy = setup();
      expect(await startBackground(target, legacy.deps, POLL), legacy.harness.err.join(" ")).toBe(0);
      expect(legacy.prepareLauncher).toHaveBeenCalledWith(expect.objectContaining({ migrateFrom: "legacy" }));
      expect(legacy.harness.written[0]?.data).toContain("Mono Agent.app/Contents/MacOS/Mono Agent");
      const scheduled = setup(true);
      expect(await maintainLaunchdController(target, scheduled.deps, { sourceAvailable: false,
        controlPoll: POLL, readinessPoll: POLL }), scheduled.harness.err.join(" ")).toBe(0);
      expect(scheduled.prepareLauncher).not.toHaveBeenCalled();
      expect(scheduled.harness.written[0]?.data).not.toContain("MonoAgent.app");
      const migration = setup();
      expect(await restartBackground(target, migration.deps, POLL), migration.harness.err.join(" ")).toBe(0);
      expect(migration.prepareLauncher).toHaveBeenCalledOnce();
      expect(migration.harness.written[0]?.data).toContain("Mono Agent.app/Contents/MacOS/Mono Agent");
      expect(migration.harness.written[1]?.data).not.toContain("MonoAgent.app");
    } finally { await rm(fixture, { recursive: true, force: true }); }
  });

  it.each(["restart", "start", "force", "stop", "parallel-stop", "retry-retire", "force-lease-refusal", "approval-restore-failure", "scheduled", "signing-failure", "main-plist-failure", "plist-failure", "readiness-failure"] as const)(
    "handles v1 launcher publication during %s without mixing bundle and plist layouts", async (scenario) => {
      const home = await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-v1-agent-")));
      try {
        // Bundle files and the mocked launchd domains must use the same account.
        const uid = (await lstat(home)).uid;
        const configPath = join(home, "mono-agent.config.json");
        const label = deriveLaunchdLabel(configPath);
        const paths = launchdPathsFor(label, home);
        const helperLabel = deriveLaunchdMaintenanceLabel(label);
        const helperPath = join(paths.launchAgentsDir, `${helperLabel}.plist`);
        const cliPath = launcherArtifactFixture(home);
        const managedRoot = dirname(paths.logDir);
        const nodePath = join(managedRoot, "cli/releases/gen-123-456/runtime/bin/node");
        const target = makeTarget({ label, configPath, cwd: home, paths, cliPath, nodePath });
        const approvalDir = join(managedRoot, "approved-startup", label);
        const approvalFile = join(approvalDir, "fixture-approval.json");
        await mkdir(approvalDir, { recursive: true, mode: 0o700 });
        await writeFile(approvalFile, "original", { mode: 0o600 });
        const old = installedLauncherFixture(home, label, "Mono Agent – Morgan", configPath, "bundled-v1");
        addLauncherFixtureSignature(old.bundle);
        await mkdir(paths.launchAgentsDir, { recursive: true, mode: 0o700 });
        await writeFile(configPath, '{"agent":{"name":"Changed display name"}}');
        const sharedAlready = scenario === "retry-retire" || scenario === "force-lease-refusal";
        const previousPath = sharedAlready
          ? (await prepareLaunchdLauncher({ runtimeCliPath: cliPath, identity: { kind: "agent", configPath } },
            { home, platform: "darwin", uid, codesign: fakeLauncherCodesign })).executable
          : old.executable;
        const oldPlist = buildPlistXml({ ...target, ...paths, launcherPath: previousPath,
          expectedBackgroundSnapshot: encodeBackgroundSnapshot(makeSnapshot(target, "prior")), expectedManagedRuntimeLaunch: "prior-proof" });
        const oldHelper = `<plist><dict><key>Label</key><string>${helperLabel}</string></dict></plist>`;
        await writeOwnerPrivateLaunchdFile(paths.plistPath, oldPlist);
        await writeOwnerPrivateLaunchdFile(helperPath, oldHelper);
        let cachedLauncher = previousPath;
        const launcherPid = 91_123;
        const workerPid = 91_234;
        const fake = makeRunner({ loaded: true, initialPid: launcherPid, bootstrapPid: launcherPid,
          maintenanceLoaded: true, maintenancePid: process.pid,
          get mainPrintOutput() { return managedLaunchctlPrint(target, { cliPath, launcherPath: cachedLauncher, snapshot: makeSnapshot(target, "prior") }); },
        });
        const runner: LaunchctlRunner = async (args) => {
          if (args[0] === "print" && [`gui/${uid}`, `user/${uid}`].includes(args[1] ?? "")) {
            return { code: 0, stdout: "\tservices = {\n\t}\n", stderr: "" };
          }
          if (args[0] === "bootstrap" && args[2] === paths.plistPath) {
            cachedLauncher = readLaunchdPlistArguments(await readFile(paths.plistPath, "utf8"))![0]!;
            expect([old.executable, readSharedLauncher(home)?.executable]).toContain(cachedLauncher);
            if (scenario !== "scheduled" && (!sharedAlready || cachedLauncher !== previousPath)) {
              const pins = (await readdir(paths.launchAgentsDir)).filter((name) => name.startsWith(".mono-agent-rollback-"));
              expect(pins).toHaveLength(1);
              expect(await readFile(join(paths.launchAgentsDir, pins[0]!, "definition-0"), "utf8")).toBe(oldPlist);
              if (cachedLauncher !== previousPath) await expect(readFile(approvalFile)).rejects.toThrow(/ENOENT/u);
            }
          }
          return await fake.runner(args);
        };
        let sharedHeld = false;
        const acquireLifecycleLock: BackgroundDeps["acquireLifecycleLock"] = async (_target, options) => {
          if (options?.purpose !== "shared-launchd-logs") return async () => {};
          if (sharedHeld) return undefined;
          sharedHeld = true;
          return async () => { sharedHeld = false; };
        };
        const harness = makeHarness({ runner, currentPid: () => process.pid, acquireLifecycleLock,
          isAlive: (pid) => pid === workerPid ? fake.runner.isLoaded(label) : fake.runner.isAlive(pid),
          list: listReturning(() => (scenario === "readiness-failure" || scenario === "approval-restore-failure") ? [] : [makeSource(target, { pid: workerPid })]),
        });
        const prepareLauncher = vi.fn<NonNullable<BackgroundDeps["prepareLauncher"]>>(async (input) => await prepareLaunchdLauncher(input, {
          home, platform: "darwin", uid, codesign: async (args) => {
            if (args[0] === "--force") {
              expect(fake.calls.some(([verb]) => verb === "bootout")).toBe(false);
              if (scenario === "signing-failure") return { code: 1, stderr: "fixture signing denied", stdout: "" };
            }
            return await fakeLauncherCodesign(args);
          },
        }));
        let rejectedWrite = false;
        const otherTarget = makeTarget();
        const otherRunner = makeRunner({ loaded: true });
        const other = makeHarness({ runner: otherRunner.runner, acquireLifecycleLock, list: listReturning(() => [makeSource(otherTarget)]) });
        let otherStopped = false;
        const deps: BackgroundDeps = { ...harness.deps, getuid: () => uid, prepareLauncher,
          parkApprovedSnapshots: async (_target, rollback) => {
            const parked = await parkApprovedBackgroundSnapshots({ label, managedRoot }, rollback);
            return scenario !== "approval-restore-failure" || parked === undefined ? parked : { ...parked,
              restore: async () => { throw new Error("fixture approval restore refused"); },
            };
          },
          ...(scenario === "force-lease-refusal" ? { acquireStoppedWorkerLease: async () => undefined } : {}),
          invalidateApprovedSnapshots: async () => await invalidateApprovedBackgroundSnapshots({ label, managedRoot }),
          listTraceSources: (async (options: Parameters<BackgroundDeps["listTraceSources"]>[0]) => {
            if (scenario === "parallel-stop" && cachedLauncher !== previousPath && !otherStopped) {
              otherStopped = true;
              expect(await stopBackground(otherTarget, { ...other.deps, getuid: () => uid }, POLL), other.err.join(" ")).toBe(0);
            }
            return await harness.deps.listTraceSources(options);
          }) as BackgroundDeps["listTraceSources"],
          ensureManagedRuntime: async (input) => ({ ...await harness.deps.ensureManagedRuntime(input), cliPath }),
          probeLauncher: async () => ({ service: { pid: launcherPid, incarnation: processIncarnation("fixture-launcher") },
            worker: { pid: workerPid, incarnation: processIncarnation("fixture-worker") } }),
          writeFile: async (path, data) => {
            expect(fake.runner.isLoaded(label)).toBe(false);
            if (scenario === "main-plist-failure" && path === paths.plistPath) {
              expect(readSharedLauncher(home)?.layout).toBe("shared");
              throw new Error("fixture main plist not writable");
            }
            if (scenario === "plist-failure" && path === helperPath && !rejectedWrite) {
              rejectedWrite = true;
              expect(readSharedLauncher(home)?.layout).toBe("shared");
              throw new Error("fixture helper write refused");
            }
            await writeOwnerPrivateLaunchdFile(path, data);
          },
        };
        const whileStopped = vi.fn(async () => {
          expect(fake.runner.isLoaded(label)).toBe(false);
          expect(readPerServiceLauncher(home, label, configPath)?.layout).toBe("bundled-v1");
        });
        if (scenario === "stop") {
          expect(await stopBackground(target, deps, POLL), harness.err.join(" ")).toBe(0);
          expect(prepareLauncher).not.toHaveBeenCalled();
          expect(fake.runner.isLoaded(label)).toBe(false);
          expect(fake.runner.isLoaded(helperLabel)).toBe(false);
          expect(readPerServiceLauncher(home, label, configPath)?.executable).toBe(old.executable);
          expect(readSharedLauncher(home)).toBeUndefined();
          expect(harness.removed).toEqual(expect.arrayContaining([paths.plistPath, helperPath]));
          return;
        }
        const result = scenario === "scheduled" ? await maintainLaunchdController(target, deps, {
          sourceAvailable: false, controlPoll: POLL, readinessPoll: POLL,
        }) : scenario === "start" ? await startBackground(target, deps, POLL)
          : (scenario === "force" || scenario === "force-lease-refusal") ? await forceRestartBackground(target, deps, whileStopped, POLL)
          : await restartBackground(target, deps, POLL);
        const failed = scenario.endsWith("-failure") || scenario === "force-lease-refusal";
        expect(result, harness.err.join(" ")).toBe(failed ? 1 : 0);
        expect(whileStopped).toHaveBeenCalledTimes(scenario === "force" ? 1 : 0);
        expect(prepareLauncher).toHaveBeenCalledWith(expect.objectContaining(scenario === "scheduled"
          ? { preserveLayout: "bundled-v1" } : sharedAlready ? { preserveLayout: "shared", checkRetiredBundle: true } : { migrateFrom: "bundled-v1" }));
        expect(otherStopped).toBe(scenario === "parallel-stop");
        expect((await readdir(paths.launchAgentsDir)).filter((name) => name.startsWith(".mono-agent-rollback-"))).toEqual([]);
        if (failed && scenario !== "approval-restore-failure") expect(await readFile(approvalFile, "utf8")).toBe("original");
        else await expect(readFile(approvalFile)).rejects.toThrow(/ENOENT/u);
        const previousPerService = failed && !sharedAlready || scenario === "scheduled";
        const installed = previousPerService ? readPerServiceLauncher(home, label, configPath) : readSharedLauncher(home);
        expect(installed?.bundle).toBe(previousPerService ? old.bundle : sharedLauncherPaths(home).bundle);
        if (failed || scenario === "scheduled") expect(await readdir(launcherPaths(home, label).directory)).toEqual([old.bundleName]);
        else expect(readPerServiceLauncher(home, label, configPath), harness.err.join(" ")).toBeUndefined();
        expect(readLaunchdPlistArguments(await readFile(paths.plistPath, "utf8"))?.[0]).toBe(installed?.executable);
        expect(fake.runner.isLoaded(label)).toBe(true);
        expect(fake.runner.isLoaded(helperLabel)).toBe(true);
        if (failed) {
          expect(await readFile(paths.plistPath, "utf8")).toBe(oldPlist);
          expect(await readFile(helperPath, "utf8")).toBe(oldHelper);
        }
        if (scenario === "signing-failure") expect(fake.calls.every(([verb]) => verb !== "bootout")).toBe(true);
        if (failed && scenario !== "signing-failure" && scenario !== "force-lease-refusal") expect(harness.err.join(" ")).toContain("was rolled back");
        if (scenario === "approval-restore-failure") expect(harness.err.join(" ")).toContain("fixture approval restore refused");
        if (scenario === "force-lease-refusal") {
          expect(harness.err.join(" ")).toContain("foreground or orphaned worker");
          expect(fake.calls).toContainEqual(["bootstrap", `gui/${uid}`, paths.plistPath]);
          expect(fake.calls).toContainEqual(["bootstrap", `gui/${uid}`, helperPath]);
        }
      } finally { await rm(home, { recursive: true, force: true }); }
    });

  it("refuses a force purge under a lease owner even if the foreground worker has not published a trace", async () => {
    const target = makeTarget({ label: deriveLaunchdLabel(makeTarget().configPath) });
    const fake = makeRunner({ loaded: false });
    const harness = makeHarness({ runner: fake.runner, list: listReturning(() => []) });
    const purge = vi.fn(async () => {});
    const deps = { ...harness.deps, prepareLauncher: async () => ({ executable: sharedLauncherPaths("/home/u").executable }),
      acquireStoppedWorkerLease: async () => undefined };
    expect(await forceRestartBackground(target, deps, purge, POLL)).toBe(1);
    expect(purge).not.toHaveBeenCalled();
    expect(harness.written).toEqual([]);
    expect(harness.err.join(" ")).toContain("foreground or orphaned worker");
  });

  it.each([stopBackground, restartBackground])("preserves both definitions when a historical job has a foreign live trace writer (%p)", async (command) => {
    const target = makeTarget();
    const fake = makeRunner({ loaded: true, maintenanceLoaded: true, maintenancePid: 4444,
      mainPrintOutput: "\tprogram = /mock/historical-worker\n\tpid = 4321\n" });
    const harness = makeHarness({ runner: fake.runner, isAlive: (pid) => pid === 5222 || fake.runner.isAlive(pid),
      list: listReturning(() => [makeSource(target, { pid: 5222 })]) });
    const probeProcessGroup = vi.fn(async () => false);
    const result = await command(target, { ...harness.deps, probeProcessGroup }, POLL);
    expect(result).toBe(1);
    expect(probeProcessGroup).toHaveBeenCalledWith(4321, [5222], 501);
    expect(fake.calls.some(([verb]) => verb === "bootout")).toBe(false);
    expect(harness.err.join(" ")).toContain("not owned by");
    expect(harness.removed).toEqual([]);
  });

  it("allows explicit bootout when a historical job's trace belongs to its launchd process group", async () => {
    const target = makeTarget();
    const fake = makeRunner({ loaded: true, mainPrintOutput: "\tprogram = /mock/historical-worker\n\tpid = 4321\n" });
    const harness = makeHarness({ runner: fake.runner, isAlive: (pid) => (pid === 5222 && fake.runner.isLoaded(target.label)) || fake.runner.isAlive(pid),
      list: listReturning(() => [makeSource(target, { pid: 5222 })]) });
    const probeProcessGroup = vi.fn(async () => true);
    expect(await stopBackground(target, { ...harness.deps, probeProcessGroup }, POLL)).toBe(0);
    expect(probeProcessGroup).toHaveBeenCalledWith(4321, [5222], 501);
    expect(fake.calls).toContainEqual(["bootout", `gui/501/${target.label}`]);
  });

  it("explicitly restarts a worker whose previous cached definition cannot be recognized", async () => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "mono-launcher-historical-")));
    try {
      const configPath = join(fixture, "mono-agent.config.json");
      await writeFile(configPath, '{"agent":{"name":"Morgan"}}');
      const target = makeTarget({ configPath, label: deriveLaunchdLabel(configPath) });
      let published = false;
      const fake = makeRunner({ loaded: true, get mainPrintOutput() {
        return published ? managedLaunchctlPrint(target) : "\tprogram = /mock/historical-worker\n\tpid = 4321\n";
      } });
      const harness = makeHarness({ runner: fake.runner, isAlive: fake.runner.isAlive, list: listReturning(() => [makeSource(target)]) });
      const prepareLauncher = vi.fn(async () => ({ executable: sharedLauncherPaths("/home/u").executable }));
      const result = await restartBackground(target, { ...harness.deps, prepareLauncher, writeFile: async (path, data) => {
        published ||= path === target.paths.plistPath;
        await harness.deps.writeFile(path, data);
      } }, POLL);
      expect(result, harness.err.join(" ")).toBe(0);
      expect(prepareLauncher).toHaveBeenCalledOnce();
      expect(fake.calls).toContainEqual(["bootout", `gui/501/${target.label}`]);
      expect(harness.err.join(" ")).toContain("controlling it by the launchd service PID only");
      expect(harness.written[0]?.data).toContain("Mono Agent.app");
    } finally { await rm(fixture, { recursive: true, force: true }); }
  });

  it("does not stop or clear sessions when pre-stop privacy signing fails", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "mono-launcher-fail-"));
    try {
      const configPath = join(fixture, "mono-agent.config.json");
      await writeFile(configPath, '{"agent":{"name":"Taylor"}}');
      const target = makeTarget({ configPath, label: deriveLaunchdLabel(configPath) });
      const { runner, calls } = makeRunner({ loaded: true, mainPrintOutput: managedLaunchctlPrint(target) });
      const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]) });
      const deps = { ...harness.deps, prepareLauncher: async () => { throw new Error("fixture signing denied"); } };
      const purge = vi.fn(async () => undefined);
      expect(await restartBackground(target, deps, POLL)).toBe(1);
      expect(await forceRestartBackground(target, deps, purge, POLL)).toBe(1);
      expect(calls.some(([verb]) => verb === "bootout")).toBe(false);
      expect(purge).not.toHaveBeenCalled();
      expect(harness.written).toEqual([]);
      expect(harness.err.join(" ")).toContain("fixture signing denied");
    } finally { await rm(fixture, { recursive: true, force: true }); }
  });

  it("keeps one lifecycle lock across stop, stopped-worker mutation, and start", async () => {
    const { runner } = makeRunner({ loaded: true, initialPid: 4321, bootstrapPid: 4321 });
    const target = makeTarget();
    let lifecycleAcquisitions = 0;
    let lifecycleReleases = 0;
    let sharedAcquisitions = 0;
    let sharedReleases = 0;
    let lifecycleHeld = false;
    let sharedHeld = false;
    let mutationRan = false;
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target)]),
      acquireLifecycleLock: async (_lockTarget, options) => {
        if (options?.purpose === "shared-launchd-logs") {
          sharedAcquisitions += 1;
          expect(lifecycleHeld).toBe(true);
          expect(sharedHeld).toBe(false);
          sharedHeld = true;
          return async () => {
            expect(sharedHeld).toBe(true);
            sharedHeld = false;
            sharedReleases += 1;
          };
        }
        lifecycleAcquisitions += 1;
        expect(lifecycleHeld).toBe(false);
        lifecycleHeld = true;
        return async () => {
          expect(lifecycleHeld).toBe(true);
          expect(sharedHeld).toBe(false);
          lifecycleHeld = false;
          lifecycleReleases += 1;
        };
      },
    });

    const code = await forceRestartBackground(target, harness.deps, async () => {
      expect(lifecycleHeld).toBe(true);
      expect(sharedHeld).toBe(false);
      mutationRan = true;
    }, POLL);

    expect(code).toBe(0);
    expect(mutationRan).toBe(true);
    expect(lifecycleAcquisitions).toBe(1);
    expect(lifecycleReleases).toBe(1);
    expect(sharedAcquisitions).toBe(2);
    expect(sharedReleases).toBe(2);
    expect(lifecycleHeld).toBe(false);
    expect(sharedHeld).toBe(false);
  });

  it("fully boots out and bootstraps an already-loaded service so the rewritten plist is loaded", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 4321 });
    const target = makeTarget();
    const oldSource = makeSource(target, { pid: 1111, startedAt: new Date(CLOCK_START - 1).toISOString() });
    const newSource = makeSource(target, { pid: 4321, startedAt: new Date(CLOCK_START + 1).toISOString() });
    const harness = makeHarness({
      runner,
      list: listReturning(() => calls.some((call) => call[0] === "bootstrap") ? [newSource] : [oldSource]),
    });

    const code = await restartBackground(target, harness.deps, POLL);

    expect(code).toBe(0);
    const verbs = calls.map((call) => call[0]);
    expect(verbs).toContain("bootout");
    expect(verbs).toContain("bootstrap");
    expect(verbs).not.toContain("kickstart");
    expect(harness.out.join("")).toContain("restarted in the background");
  });

  it("waits for the new worker and ignores the previous instance's manifest", async () => {
    const { runner } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    // Even a just-started previous process is not proof that this restart is ready.
    const oldSource = makeSource(target, { startedAt: new Date(CLOCK_START - 1).toISOString(), pid: 1111 });
    const newSource = makeSource(target, { startedAt: new Date(CLOCK_START + 50).toISOString(), pid: 2222 });
    let polls = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => {
        polls += 1;
        return polls < 2 ? [oldSource] : [newSource];
      }),
    });

    const code = await restartBackground(target, harness.deps, POLL);

    expect(code).toBe(0);
    const stdout = harness.out.join("");
    expect(stdout).toContain("2222");
    expect(stdout).not.toContain("1111");
  });

  it("does not wait on a recycled pid from a cleanly stopped trace manifest", async () => {
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const target = makeTarget();
    const oldSource = makeSource(target, {
      pid: 1111,
      startedAt: new Date(CLOCK_START - 1).toISOString(),
    });
    const recycledStoppedSource = makeSource(target, {
      sourceId: "historical-stopped-source",
      pid: 9999,
      health: "stopped",
      status: "stopped",
      startedAt: new Date(CLOCK_START - 10_000).toISOString(),
    });
    const newSource = makeSource(target, {
      pid: 2222,
      startedAt: new Date(CLOCK_START + 1).toISOString(),
    });
    const harness = makeHarness({
      runner,
      list: listReturning(() => calls.some((call) => call[0] === "bootstrap")
        ? [newSource, recycledStoppedSource]
        : [oldSource, recycledStoppedSource]),
      // PID 9999 now belongs to unrelated live work. Restart must not treat a
      // historical stopped trace as ownership of that recycled process.
      isAlive: (pid) => pid === 9999 || runner.isAlive(pid),
    });

    const code = await restartBackground(target, harness.deps, POLL);

    expect(code).toBe(0);
    expect(calls.map((call) => call[0])).toContain("bootstrap");
    expect(harness.err.join("")).not.toContain("9999");
  });
});

describe("stopBackground", () => {
  it("fails visibly before inspection when the shared mutation lock cannot be acquired", async () => {
    const { runner, calls } = makeRunner({ loaded: true, maintenanceLoaded: true });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      acquireLifecycleLock: async (_lockTarget, options) => options?.purpose === "shared-launchd-logs"
        ? undefined
        : async () => undefined,
    });

    expect(await stopBackground(target, harness.deps, POLL)).toBe(1);
    expect(calls).toEqual([]);
    expect(harness.removed).toEqual([]);
    expect(harness.err.join(" ")).toContain("another agent on this account");
  });

  it("boots maintenance out before the service and removes both plists", async () => {
    const { runner, calls } = makeRunner({ loaded: true, maintenanceLoaded: true, maintenancePid: 7777 });
    const target = makeTarget();
    const existing = makeSource(target, { pid: 4321 });
    let clearedIntents = 0;
    let removedMonitorStatus = 0;
    const harness = makeHarness({
      runner,
      list: listReturning(() => [existing]),
      clearLaunchdLogMaintenanceIntent: async () => { clearedIntents += 1; },
      removeLaunchdLogMonitorStatus: async () => { removedMonitorStatus += 1; },
    });

    const code = await stopBackground(target, harness.deps);

    expect(code).toBe(0);
    const bootouts = calls.filter((call) => call[0] === "bootout").map((call) => call[1]);
    expect(bootouts[0]).toContain("com.mono-agent-maintenance.");
    expect(bootouts[1]).toContain(target.label);
    expect(harness.removed).toContain(
      resolve(target.paths.launchAgentsDir, "com.mono-agent-maintenance.demo-0a1b2c3d.plist"),
    );
    expect(harness.removed).toContain(target.paths.plistPath);
    expect(harness.removed).toContain(resolve(target.registryDir, `${existing.sourceId}.json`));
    expect(harness.out.join("")).toContain("Stopped");
    expect(clearedIntents).toBe(1);
    expect(removedMonitorStatus).toBe(1);
  });

  it("fails closed on an invalidated maintenance phase whose launchd writer is already gone", async () => {
    const { runner, calls } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => []),
      readLaunchdLogMaintenanceIntent: async () => ({
        version: 1,
        phase: "stopping",
        label: target.label,
        plistFingerprint: "plist-identity",
      }),
    });

    expect(await stopBackground(target, harness.deps, POLL)).toBe(1);
    expect(calls.map((call) => call[0])).not.toContain("bootout");
    expect(harness.removed).toEqual([]);
    expect(harness.err.join(" ")).toContain("without stopped-writer proof");
  });

  it("invalidates and renews a stopped phase around explicit-stop PID proof", async () => {
    const { runner } = makeRunner({ loaded: true, initialPid: 4321 });
    const target = makeTarget();
    const stoppedIntent = {
      version: 1 as const,
      phase: "stopped" as const,
      label: target.label,
      plistFingerprint: "plist-identity",
    };
    const lifecycle: string[] = [];
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      readLaunchdLogMaintenanceIntent: async () => stoppedIntent,
      markLaunchdLogMaintenanceStopping: async (_paths, expected) => {
        lifecycle.push("stopping");
        return { ...expected, phase: "stopping" };
      },
      markLaunchdLogMaintenanceStopped: async (_paths, expected) => {
        expect(runner.isLoaded(target.label)).toBe(false);
        lifecycle.push("stopped");
        return { ...expected, phase: "stopped" };
      },
      clearLaunchdLogMaintenanceIntent: async (_paths, expected) => {
        expect(expected?.phase).toBe("stopped");
        lifecycle.push("clear");
      },
    });

    expect(await stopBackground(target, harness.deps, POLL)).toBe(0);
    expect(lifecycle).toEqual(["stopping", "stopped", "clear"]);
  });

  it("preserves both definitions and never touches the main service when maintenance cannot stop", async () => {
    const { runner, calls } = makeRunner({
      loaded: true,
      maintenanceLoaded: true,
      maintenancePid: 7777,
      maintenanceBootoutKeepsLoaded: true,
    });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      isAlive: (pid) => pid === 4321 || pid === 7777,
    });

    expect(await stopBackground(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    expect(calls.filter((call) => call[0] === "bootout" && call[1]?.endsWith(`/${target.label}`))).toHaveLength(0);
    expect(harness.removed).not.toContain(target.paths.plistPath);
    expect(harness.removed).not.toContain(
      resolve(target.paths.launchAgentsDir, "com.mono-agent-maintenance.demo-0a1b2c3d.plist"),
    );
    expect(harness.err.join(" ")).toContain("Failed to stop scheduled log maintenance");
  });

  it("tolerates a not-loaded bootout and unlinks a dead instance's manifest", async () => {
    const { runner } = makeRunner({ loaded: false, bootoutCode: 3 });
    const target = makeTarget();
    const existing = makeSource(target, { pid: 4321, health: "stale" });
    const harness = makeHarness({ runner, list: listReturning(() => [existing]), isAlive: () => false });

    const code = await stopBackground(target, harness.deps);

    expect(code).toBe(0);
    expect(harness.removed).toContain(target.paths.plistPath);
    expect(harness.removed).toContain(resolve(target.registryDir, `${existing.sourceId}.json`));
    expect(harness.out.join("")).toContain("was not running");
  });

  it("reports failure when bootout errors and the service is still loaded", async () => {
    const { runner } = makeRunner({
      loaded: true,
      bootoutCode: 1,
      bootoutKeepsLoaded: true,
      maintenanceLoaded: true,
    });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]), isAlive: () => true });

    const code = await stopBackground(target, harness.deps);

    expect(code).toBe(1);
    expect(harness.removed).not.toContain(target.paths.plistPath);
    expect(harness.err.join("")).toContain("Failed to prove");
    expect(harness.err.join("")).toContain("plists were preserved");
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(true);
  });

  it("preserves both definitions and reports when helper restoration also fails", async () => {
    const { runner, calls } = makeRunner({
      loaded: true,
      bootoutCode: 1,
      bootoutKeepsLoaded: true,
      maintenanceLoaded: true,
      maintenancePid: 7777,
      maintenanceBootstrapCode: 5,
    });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]) });

    expect(await stopBackground(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    const mutations = calls.filter((call) => call[0] === "bootout" || call[0] === "bootstrap");
    expect(mutations.map((call) => call[0])).toEqual(["bootout", "bootout", "bootstrap"]);
    expect(harness.removed).not.toContain(target.paths.plistPath);
    expect(harness.removed).not.toContain(
      resolve(target.paths.launchAgentsDir, "com.mono-agent-maintenance.demo-0a1b2c3d.plist"),
    );
    expect(runner.isLoaded(target.label)).toBe(true);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(false);
    expect(harness.err.join(" ")).toContain("Scheduled log maintenance also could not be restored");
  });

  it("preserves the plist when launchd unloads but the recorded worker pid remains alive", async () => {
    const { runner } = makeRunner({ loaded: true, initialPid: 4321 });
    const target = makeTarget();
    const harness = makeHarness({
      runner,
      list: listReturning(() => [makeSource(target, { pid: 4321 })]),
      isAlive: () => true,
    });

    expect(await stopBackground(target, harness.deps, { timeoutMs: 300, intervalMs: 100 })).toBe(1);
    expect(harness.removed).not.toContain(target.paths.plistPath);
    expect(harness.err.join("")).toContain(`${target.label} pid(s) 4321 remained alive`);
  });
});

describe("statusBackground", () => {
  it("never reports a refused cooldown PID as running even with a matching cached healthy manifest", async () => {
    const home = await mkdtemp(join(tmpdir(), "runtime-refusal-status-"));
    try {
      const target = makeTarget({ paths: { ...makeTarget().paths, logDir: join(home, "logs") } });
      const { runner } = makeRunner({ loaded: true, initialPid: 4321 });
      const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target, { pid: 4321 })]), isAlive: () => true });
      await writeLaunchdStartupRefusal(target.label, target.paths, "runtime-proof-refused");
      expect(await statusBackground(target, harness.deps, { json: true })).toBe(1);
      const result = JSON.parse(harness.out.join(""));
      expect(result).toMatchObject({
        ok: false,
        startupFailure: { reason: "runtime-proof-refused", message: expect.stringContaining("mono-agent restart --config") },
        instance: { health: "stopped", status: "stopped", pid: null },
      });
      expect(result.instance).not.toHaveProperty("transports");
      expect(await pollInstanceReady(target, harness.deps, { sinceMs: 0, timeoutMs: 0, intervalMs: 100 })).toBeUndefined();
      harness.out.length = 0;
      expect(await statusBackground(target, harness.deps)).toBe(1);
      expect(harness.out.join("")).toContain("refused its finalized runtime proof");
      await clearLaunchdSnapshotRefusal(target.label, target.paths);
      expect(await pollInstanceReady(target, harness.deps, { sinceMs: 0, timeoutMs: 0, intervalMs: 100 })).toBeDefined();
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("shows an offline launchd snapshot refusal in text and JSON until approved startup clears it", async () => {
    const home = await mkdtemp(join(tmpdir(), "snapshot-refusal-status-"));
    try {
      const target = makeTarget({ label: deriveLaunchdLabel(makeTarget().configPath), paths: { ...makeTarget().paths, logDir: join(home, "logs") } });
      const { runner } = makeRunner({ loaded: false });
      const harness = makeHarness({ runner, list: listReturning(() => []), isAlive: () => false });
      await recordManagedSnapshotRefusal(target.configPath, target.paths);
      expect(await readLaunchdStartupRefusal(target.label, target.paths)).toBe("snapshot-refused");
      expect(await statusBackground(target, harness.deps, { json: true })).toBe(1);
      expect(JSON.parse(harness.out.join(""))).toMatchObject({ ok: false, startupFailure: { reason: "snapshot-refused" } });
      harness.out.length = 0;
      expect(await statusBackground(target, harness.deps)).toBe(1);
      expect(harness.out.join("")).toContain("mono-agent restart");
      await clearLaunchdSnapshotRefusal(target.label, target.paths);
      expect(await readLaunchdStartupRefusal(target.label, target.paths)).toBeUndefined();
      harness.out.length = 0;
      await statusBackground(target, harness.deps, { json: true });
      expect(JSON.parse(harness.out.join(""))).not.toHaveProperty("startupFailure");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === "win32")("finds the running agent for an absolute --config from another cwd", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-status-elsewhere-"));
    try {
      const agent = join(home, "agent");
      const elsewhere = join(home, "elsewhere");
      const globalRegistryDir = join(home, "global-trace-sources");
      await mkdir(agent, { mode: 0o700 });
      await mkdir(elsewhere, { mode: 0o700 });
      await writeFile(join(agent, "mono-agent.config.json"),
        `${JSON.stringify({ traceability: { registryDir: "./.mono-agent/trace-sources" } })}\n`, "utf8");
      const env = { PATH: "/usr/bin:/bin", MONO_AGENT_GLOBAL_TRACE_REGISTRY_DIR: globalRegistryDir };
      const cliPath = "/opt/app/dist/cli.js";
      const fromAgent = await resolveInstanceTarget({ args: {}, cwd: agent, cliPath, env });
      const fromElsewhere = await resolveInstanceTarget({ args: { configPath: fromAgent.configPath }, cwd: elsewhere, cliPath, env });
      expect(fromElsewhere.configPath).toBe(fromAgent.configPath);
      expect(fromElsewhere.label).toBe(fromAgent.label);
      // The relative registry resolves against the caller's cwd, not the agent folder.
      expect(fromElsewhere.registryDir).not.toBe(fromAgent.registryDir);
      // The worker registers in its folder-local registry and mirrors the manifest globally.
      for (const registryDir of [fromAgent.registryDir, globalRegistryDir]) {
        await registerTraceSource({ registryDir, sourceId: "fictional-agent", label: "Fictional Agent",
          artifactDir: join(agent, ".mono-agent", "artifacts"), pid: 4321, configPath: fromAgent.configPath });
      }
      for (const target of [fromAgent, fromElsewhere]) {
        const { runner } = makeRunner({ loaded: true });
        const harness = makeHarness({ runner, list: listTraceSources, isAlive: (pid) => pid === 4321 });
        expect(await statusBackground(target, harness.deps, { json: true })).toBe(0);
        expect(JSON.parse(harness.out.join(""))).toMatchObject({ ok: true, instance: { pid: 4321, health: "running" }, others: [] });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("prefers the mirror entry with the launchd pid over a stale local manifest with the same sourceId", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget({ registryDir: "/elsewhere/.mono-agent/trace-sources", mirrorRegistryDir: "/home/u/.mono-agent/trace-sources" });
    const stale = makeSource(target, { pid: 1111, sourceId: "fictional-agent", status: "stopped", health: "stopped" });
    const fresh = makeSource(target, { pid: 4321, sourceId: "fictional-agent" });
    const harness = makeHarness({
      runner,
      isAlive: (pid) => pid === 4321,
      list: (async (options: { registryDir: string }) => ({ registryDir: options.registryDir,
        sources: options.registryDir === target.mirrorRegistryDir ? [fresh] : [stale], warnings: [] })) as unknown as BackgroundDeps["listTraceSources"],
    });

    expect(await statusBackground(target, harness.deps, { json: true })).toBe(0);
    expect(JSON.parse(harness.out.join(""))).toMatchObject({ ok: true, instance: { pid: 4321, health: "running" }, others: [] });
  });

  it("keeps lifecycle commands off the global mirror", async () => {
    const { runner, calls } = makeRunner({ loaded: true });
    const target = makeTarget({ registryDir: "/elsewhere/.mono-agent/trace-sources", mirrorRegistryDir: "/home/u/.mono-agent/trace-sources" });
    const listed: string[] = [];
    const harness = makeHarness({
      runner,
      isAlive: () => false,
      list: (async (options: { registryDir: string }) => {
        listed.push(options.registryDir);
        return { registryDir: options.registryDir, sources: [], warnings: [] };
      }) as unknown as BackgroundDeps["listTraceSources"],
    });

    expect(await stopBackground(target, harness.deps, POLL)).toBe(0);
    expect(calls.some((call) => call[0] === "bootout" && call[1]?.endsWith(target.label))).toBe(true);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).not.toContain(target.mirrorRegistryDir);
  });

  it("prints this config's instance plus a brief list of others", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, { pid: 4321 });
    const other = makeSource(target, {
      configPath: "/work/other/mono-agent.config.json",
      sourceId: "mono-agent-999999999999",
      pid: 9999,
    });
    const harness = makeHarness({ runner, list: listReturning(() => [current, other]) });

    const code = await statusBackground(target, harness.deps);

    expect(code).toBe(0);
    const stdout = harness.out.join("");
    expect(stdout).toContain(target.label);
    expect(stdout).toContain("4321");
    expect(stdout).toContain("Other mono-agent instances");
    expect(stdout).toContain("/work/other/mono-agent.config.json");
  });

  it("emits a flat JSON envelope with the instance record and others in --json mode", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, {
      pid: 4321,
      metadata: {
        reason: "startup-complete",
        observability: { endpoint: "http://127.0.0.1:6006/v1/traces", includeSensitiveData: false },
        processJobs: {
          protection: {
            protection: "unsafe-unprotected",
            retainedRoots: true,
            unsafeAllowUnprotectedState: true,
            warning: "UNSAFE: ProcessJobs state and operator secret are model-accessible.",
          },
        },
        channels: { telegram: { kind: "running" } },
      },
    });
    const other = makeSource(target, {
      configPath: "/work/other/mono-agent.config.json",
      sourceId: "mono-agent-999999999999",
      pid: 9999,
    });
    const harness = makeHarness({
      runner,
      list: listReturning(() => [current, other]),
      listRecordedRuns: async () => ({ totalRuns: 7, runs: [], warnings: [] }),
    });

    const code = await statusBackground(target, harness.deps, { json: true });

    expect(code).toBe(0);
    const stdout = harness.out.join("");
    // stdout is exactly one JSON object with no ANSI escape (ESC) sequences.
    expect(stdout).not.toContain(String.fromCharCode(27));
    const parsed = JSON.parse(stdout) as {
      readonly ok: boolean;
      readonly instance: {
        readonly pid: number;
        readonly health: string;
        readonly configPath: string;
        readonly logs: { readonly stdout: string; readonly stderr: string };
        readonly processJobs?: { readonly protection: Record<string, unknown> };
        readonly channels?: Record<string, unknown>;
        readonly runsHealth: { readonly totalRuns: number } | null;
      } | null;
      readonly others: readonly { readonly sourceId: string; readonly configPath?: string }[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.instance?.pid).toBe(4321);
    expect(parsed.instance?.health).toBe("running");
    expect(parsed.instance?.configPath).toBe(target.configPath);
    expect(parsed.instance?.logs.stdout).toBe(target.paths.stdoutPath);
    expect(parsed.instance).not.toHaveProperty("observability");
    expect(parsed.instance?.processJobs?.protection).toEqual({
      protection: "unsafe-unprotected",
      retainedRoots: true,
      unsafeAllowUnprotectedState: true,
      warning: "UNSAFE: ProcessJobs state and operator secret are model-accessible.",
    });
    expect(JSON.stringify(parsed.instance?.processJobs?.protection)).not.toContain("/work/");
    expect(parsed.instance?.channels).toMatchObject({ telegram: { kind: "running" } });
    expect(parsed.instance?.runsHealth?.totalRuns).toBe(7);
    expect(parsed.others.some((entry) => entry.sourceId === "mono-agent-999999999999")).toBe(true);
  });

  it("emits ok:false with instance:null and exit 1 when no instance is running in --json mode", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    const code = await statusBackground(target, harness.deps, { json: true });

    expect(code).toBe(1);
    const parsed = JSON.parse(harness.out.join("")) as { readonly ok: boolean; readonly instance: unknown; readonly others: readonly unknown[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.instance).toBeNull();
    expect(parsed.others).toEqual([]);
  });

  it("makes launchd authoritative and removes cached live channel facts when the worker is inactive", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const cached = makeSource(target, {
      pid: 4321,
      transports: ["http://127.0.0.1:9999"],
      metadata: {
        reason: "startup-complete",
        channels: {
          tui: { kind: "running", baseUrl: "http://127.0.0.1:9999" },
          webhook: { kind: "running", invokeUrls: { event: "http://127.0.0.1:9998/hook" } },
          slack: { kind: "waiting_for_config", reason: "Missing appToken" },
        },
      },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [cached]) });

    expect(await statusBackground(target, harness.deps, { json: true })).toBe(1);
    const parsed = JSON.parse(harness.out.join("")) as {
      readonly ok: boolean;
      readonly instance: Record<string, unknown> & {
        readonly pid: number | null;
        readonly health: string;
        readonly channels: Record<string, unknown>;
      };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.instance.pid).toBeNull();
    expect(parsed.instance.health).toBe("stopped");
    expect(parsed.instance).not.toHaveProperty("transports");
    expect(parsed.instance.channels).toEqual({
      tui: { kind: "stopped", reason: "instance is not running" },
      webhook: { kind: "stopped", reason: "instance is not running" },
      slack: { kind: "waiting_for_config", reason: "Missing appToken" },
    });
    expect(JSON.stringify(parsed)).not.toContain("127.0.0.1:9999");
    expect(JSON.stringify(parsed)).not.toContain("127.0.0.1:9998");
  });

  it.skipIf(process.platform === "win32")("recognizes a legacy trace source recorded through a symlinked config alias", async () => {
    const home = await mkdtemp(join(tmpdir(), "mono-agent-status-alias-"));
    try {
      const agent = join(home, "agent");
      const alias = join(home, "agent-alias");
      await mkdir(agent, { mode: 0o700 });
      const canonicalConfig = join(agent, "mono-agent.config.json");
      await writeFile(canonicalConfig, "{}\n", "utf8");
      await symlink(agent, alias, "dir");

      const target = makeTarget({
        cwd: await realpath(agent),
        configPath: await realpath(canonicalConfig),
      });
      const legacy = makeSource(target, {
        configPath: join(alias, "mono-agent.config.json"),
      });
      const { runner } = makeRunner({ loaded: true });
      const harness = makeHarness({ runner, list: listReturning(() => [legacy]) });

      expect(await statusBackground(target, harness.deps)).toBe(0);
      const stdout = harness.out.join("");
      expect(stdout).toContain(target.label);
      expect(stdout).not.toContain("No running mono-agent instance");
      expect(stdout).not.toContain("Other mono-agent instances");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("ignores retired observability metadata while reporting local runs health", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const endpoint = "http://127.0.0.1:6006/v1/traces";
    const current = makeSource(target, {
      metadata: {
        reason: "startup-complete",
        observability: {
          endpoint,
          includeSensitiveData: false,
          jsonlArtifactsLocal: true,
        },
      },
    });
    const listRecordedRuns = vi.fn(async () => ({ totalRuns: 7, runs: [], warnings: [] }));
    const harness = makeHarness({
      runner,
      list: listReturning(() => [current]),
      listRecordedRuns,
    });

    await statusBackground(target, harness.deps);

    expect(listRecordedRuns).toHaveBeenCalledWith({
      artifactDir: current.artifactDir,
      maxRuns: 50,
      scope: "agent",
    });
    const stdout = harness.out.join("");
    expect(stdout).toContain("runs health");
    expect(stdout).toContain("Recorded runs: 7 total");
    expect(stdout).not.toContain("observability");
    expect(stdout).not.toContain(endpoint);
  });

  it("ignores sensitive legacy exporter metadata while retaining process-job protection warnings", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const endpoint = "http://127.0.0.1:6006/v1/traces";
    const protectionWarning = "UNSAFE: ProcessJobs state and operator secret are model-accessible.";
    const current = makeSource(target, {
      metadata: {
        reason: "startup-complete",
        observability: {
          endpoint,
          includeSensitiveData: true,
          jsonlArtifactsLocal: true,
        },
        processJobs: {
          protection: {
            protection: "unsafe-unprotected",
            retainedRoots: true,
            unsafeAllowUnprotectedState: true,
            warning: protectionWarning,
          },
        },
      },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [current]) });

    await statusBackground(target, harness.deps);

    const stdout = harness.out.join("");
    expect(stdout).toContain("process jobs protection");
    expect(stdout).toContain(protectionWarning);
    expect(stdout).not.toContain("includeSensitiveData=true");
    expect(stdout).not.toContain(endpoint);
  });

  it("prints effective sandbox state from persisted metadata", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, {
      metadata: {
        reason: "startup-complete",
        sandbox: {
          configured: true,
          configuredMode: "native",
          effective: "unsafe-host-process",
          engine: "srt",
          engineAvailable: false,
          fallback: "unsafe-host-process",
          fallbackActive: true,
          unsafeAllowHostProcess: true,
          detail:
            "Sandbox unsafe-host-process fallback is active because engine \"srt\" is unavailable; all sandbox roots/denyWrite entries are inert; commands run unsandboxed.",
          warning:
            "WARNING: Unsafe sandbox fallback is active: all sandbox roots/denyWrite entries are inert; commands run unsandboxed.",
        },
      },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [current]) });

    await statusBackground(target, harness.deps);

    const stdout = harness.out.join("");
    expect(stdout).toContain("sandbox");
    expect(stdout).toContain("effective: unsafe-host-process");
    expect(stdout).toContain("engine: srt (absent)");
    expect(stdout).toContain("fallback active: yes");
    expect(stdout).toContain("WARNING: Unsafe sandbox fallback is active");
    expect(stdout).toContain("all sandbox roots/denyWrite entries are inert; commands run unsandboxed");
  });

  it("prints the path-free unsafe ProcessJobs protection warning from persisted metadata", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, {
      metadata: {
        processJobs: {
          protection: {
            protection: "unsafe-unprotected",
            retainedRoots: true,
            unsafeAllowUnprotectedState: true,
            warning: "UNSAFE: ProcessJobs state and operator secret are model-accessible.",
          },
        },
      },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [current]) });

    await statusBackground(target, harness.deps);

    const stdout = harness.out.join("");
    expect(stdout).toContain("process jobs protection");
    expect(stdout).toContain("protection: unsafe-unprotected; retained roots: yes");
    expect(stdout).toContain("UNSAFE: ProcessJobs state and operator secret are model-accessible.");
    expect(stdout).not.toContain(".mono-agent/process-jobs");
  });

  it("prints session status from persisted trace-source metadata", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, {
      metadata: {
        reason: "session-saved",
        session: {
          currentBucketId: "telegram:123#2026-07-06",
          state: "warm",
          event: "saved",
          providerSessionId: "ps-123",
          createdAt: CLOCK_START - 90_000,
          lastActivityAt: CLOCK_START - 1_000,
          snapshot: [{
            conversationId: "telegram:123#2026-07-06",
            providerSessionId: "ps-123",
            createdAt: CLOCK_START - 90_000,
            lastActivityAt: CLOCK_START - 1_000,
            busy: false,
          }],
          updatedAt: new Date(CLOCK_START).toISOString(),
          nextRolloverAt: "2026-07-07T00:00:00.000Z",
        },
      },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [current]) });

    await statusBackground(target, harness.deps);

    const stdout = harness.out.join("");
    expect(stdout).toContain("session");
    expect(stdout).toContain("bucket: telegram:123#2026-07-06");
    expect(stdout).toContain("state: warm");
    expect(stdout).toContain("age: 1m");
    expect(stdout).toContain("event: saved");
    expect(stdout).toContain("provider: ps-123");
    expect(stdout).toContain("next rollover: 2026-07-07T00:00:00.000Z");
  });

  it("derives cold status from an empty session snapshot while preserving eviction detail", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, {
      metadata: {
        reason: "session-evicted",
        session: {
          currentBucketId: "telegram:123#2026-07-06",
          state: "warm",
          event: "evicted",
          reason: "idle_timeout",
          providerSessionId: "ps-old",
          snapshot: [],
          updatedAt: new Date(CLOCK_START).toISOString(),
        },
      },
    });
    const harness = makeHarness({ runner, list: listReturning(() => [current]) });

    await statusBackground(target, harness.deps);

    const stdout = harness.out.join("");
    expect(stdout).toContain("bucket: telegram:123#2026-07-06");
    expect(stdout).toContain("state: cold");
    expect(stdout).toContain("event: evicted");
    expect(stdout).toContain("reason: idle_timeout");
  });

  it("prints runs-health explanations from recent local summaries", async () => {
    const { runner } = makeRunner({ loaded: true });
    const target = makeTarget();
    const current = makeSource(target, {
      metadata: {
        reason: "startup-complete",
        context: {
          selectedSkills: ["context-example", "todoist-cli"],
        },
      },
    });
    const startedAt = new Date(CLOCK_START - 5 * 60_000).toISOString();
    const runs: RecordedRunListItem[] = [
      makeRun({ runId: "run-live", status: "running", startedAt, updatedAt: startedAt }),
      makeRun({ runId: "run-usage", status: "failed", failureKind: "usage_limit", startedAt }),
      makeRun({ runId: "run-process", status: "interrupted", failureKind: "process_death", startedAt }),
      makeRun({ runId: "run-cancelled", status: "cancelled", startedAt }),
      makeRun({ runId: "run-provider-error", status: "failed", failureKind: "provider_error", startedAt }),
    ];
    const harness = makeHarness({
      runner,
      list: listReturning(() => [current]),
      listRecordedRuns: async (options) => {
        expect(options.artifactDir).toBe(current.artifactDir);
        expect(options.maxRuns).toBe(50);
        expect(options.scope).toBe("agent");
        return { totalRuns: 12, runs, warnings: [] };
      },
      isAlive: () => false,
    });

    await statusBackground(target, harness.deps);

    const stdout = harness.out.join("");
    expect(stdout).toContain("runs health");
    expect(stdout).toContain("Active skills: context-example, todoist-cli.");
    expect(stdout).toContain("Recorded runs: 12 total; showing 5 recent (max 50).");
    expect(stdout).toContain("Last runs: run-live running 5m ago");
    expect(stdout).toContain("Recent status counts: running=1, succeeded=0, failed=2, cancelled=1, interrupted=1.");
    expect(stdout).not.toContain("Running summaries while process is gone");
    expect(stdout).toContain("Usage limit [usage_limit, 1 recent]");
    expect(stdout).toContain("Process death [process_death, 1 recent]");
    expect(stdout).toContain("Cancelled [cancelled, 1 recent]");
    expect(stdout).toContain("Unclassified failure (provider_error) [provider_error (unclassified), 1 recent]");
    expect(stdout).toContain("The runtime hit a provider usage, quota, output-token, or turn limit");
    expect(stdout).toContain("not yet part of the documented display taxonomy");
  });

  it("returns non-zero when no instance is running for this config", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget();
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    const code = await statusBackground(target, harness.deps);

    expect(code).toBe(1);
    expect(harness.out.join("")).toContain("No running mono-agent instance");
  });

  it("includes --config in the start hint for a non-default config", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget({ configPath: "/work/demo/custom.json" });
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    await statusBackground(target, harness.deps);

    expect(harness.out.join("")).toContain("mono-agent start --config /work/demo/custom.json");
  });

  it("preserves the explicit env file in a stopped-instance start hint", async () => {
    const { runner } = makeRunner({ loaded: false });
    const target = makeTarget({ envFile: "/work/demo/.env.operator" });
    const harness = makeHarness({ runner, list: listReturning(() => []) });

    await statusBackground(target, harness.deps);

    expect(harness.out.join("")).toContain("mono-agent start --env-file /work/demo/.env.operator");
  });
});

function makeRun(overrides: Partial<RecordedRunListItem>): RecordedRunListItem {
  return {
    runId: "run",
    conversationId: "chat",
    status: "succeeded",
    durationMs: 1000,
    eventCount: 1,
    updatedAt: new Date(CLOCK_START).toISOString(),
    ...overrides,
  };
}

describe("tailLogs", () => {
  it("tails the error then output log, following when asked", async () => {
    const target = makeTarget();
    const harness = makeHarness({ runner: makeRunner({ loaded: true }).runner, list: listReturning(() => []) });

    const code = await tailLogs(target, harness.deps, { follow: true, lines: 50 });

    expect(code).toBe(0);
    expect(harness.tailCalls[0]).toEqual(["-n", "50", "-F", target.paths.stderrPath, target.paths.stdoutPath]);
  });

  it("omits -F when not following", async () => {
    const target = makeTarget();
    const harness = makeHarness({ runner: makeRunner({ loaded: true }).runner, list: listReturning(() => []) });

    await tailLogs(target, harness.deps, { follow: false, lines: 200 });

    expect(harness.tailCalls[0]).toEqual(["-n", "200", target.paths.stderrPath, target.paths.stdoutPath]);
  });
});

function withActivityGate(deps: BackgroundDeps, activity: () => WorkerActivityProbe) {
  let status: LaunchdMaintenanceActivityStatus | undefined;
  const complete = vi.fn(async () => {
    if (status === undefined) return;
    const { pending: _pending, ...history } = status;
    status = history;
  });
  return {
    complete,
    status: () => status,
    deps: { ...deps, clearMaintenanceDeferral: complete, allowUnattendedStop: (target, request) => allowUnattendedMaintenanceStop(target, {
      ...deps, probe: async () => activity(), readStatus: async () => status,
      writeStatus: async (_target, value) => { status = value; },
    }, request) } satisfies BackgroundDeps,
  };
}

describe("unattended maintenance activity protection", () => {
  it.each(["turns", "jobs", "asks"] as const)("busy %s prevents log intent/bootout; idle retries rotate", async (source) => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const beginIntent = vi.fn(async () => undefined);
    const harness = makeHarness({ runner, list: listReturning(() => []), beginLaunchdLogMaintenanceIntent: beginIntent,
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true, perAgentFileReasons: ["oversize"] }) });
    let busy = true;
    const gate = withActivityGate(harness.deps, () => ({ disposition: busy ? "busy" : "idle", counts: { turns: 0, jobs: 0, asks: 0, [source]: busy ? 1 : 0 } }));
    expect(await runLogMaintenanceFixture(target, gate.deps, POLL)).toBe(0);
    expect(gate.status()?.lastDecision?.outcome).toBe("deferred-busy");
    expect(beginIntent).not.toHaveBeenCalled();
    expect(calls.some((call) => call[0] === "bootout")).toBe(false);
    expect(harness.rotations).toEqual([]);
    busy = false;
    expect(await runLogMaintenanceFixture(target, gate.deps, POLL)).toBe(0);
    expect(beginIntent).toHaveBeenCalledOnce();
    expect(harness.rotations).toHaveLength(1);
    expect(gate.status()?.lastDecision?.outcome).toBe("proceeded-idle");
  });

  it.each(["snapshot", "runtime", "definition"] as const)("healthy busy worker defers %s drift without disguising it as unready recovery", async (drift) => {
    const target = makeTarget(); const prior = makeSnapshot(target, "prior");
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321, maintenanceLoaded: true, maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { ...(drift === "snapshot" ? { snapshot: prior } : {}) }) });
    const harness = makeHarness({ runner, currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target, { ...(drift === "snapshot" ? { metadata: { backgroundSnapshot: prior } } : {}) })]),
      ...(drift === "runtime" ? { inspectManagedRuntimeSourceIdentity: async () => ({ packageVersion: "0.9.0", cliSha256: "b".repeat(64) }) } : {}),
    });
    const gate = withActivityGate(harness.deps, () => ({ disposition: "busy", counts: { turns: 1, jobs: 0, asks: 0 } }));
    // Definition drift: change desired environment while retaining a ready trace.
    const desired = drift === "definition" ? { ...target, environment: { ...target.environment, PATH: "/usr/bin:/bin:/fictional" } } : target;
    expect(await maintainLaunchdController(desired, gate.deps, { sourceAvailable: true, controlPoll: POLL, readinessPoll: POLL }), harness.err.join(" ")).toBe(0);
    expect(gate.status()?.lastDecision?.outcome).toBe("deferred-busy");
    expect(gate.status()?.lastDecision?.reasons).toContain(drift === "runtime" ? "runtime-upgrade" : drift === "snapshot" ? "snapshot-drift" : "definition-drift");
    expect(calls.some((call) => call[0] === "bootout" || call[0] === "bootstrap")).toBe(false);
    expect(harness.written).toEqual([]);
    expect(runner.isLoaded("com.mono-agent-maintenance.demo-0a1b2c3d")).toBe(true);
    expect(runner.isAlive(process.pid)).toBe(true);
  });

  it("a live but unready worker recovers immediately even with unknown activity", async () => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321, bootstrapPid: 5432, maintenanceLoaded: true, maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target) });
    const harness = makeHarness({ runner, currentPid: () => process.pid, list: listReturning(() =>
      calls.some((call) => call[0] === "bootstrap") ? [makeSource(target, { pid: 5432 })] : [makeSource(target, { health: "stopped" })]) });
    const gate = withActivityGate(harness.deps, () => ({ disposition: "unknown" }));
    expect(await maintainLaunchdController(target, gate.deps, { sourceAvailable: true, controlPoll: POLL, readinessPoll: POLL })).toBe(0);
    expect(gate.status()?.lastDecision?.outcome, JSON.stringify({ calls, err: harness.err })).toBe("override-worker-unready");
    expect(calls.some((call) => call[0] === "bootout")).toBe(true);
  });

  it.each(["size", "permissions", "intent"] as const)("%s forces/overrides busy log maintenance with a recorded reason", async (mode) => {
    const target = makeTarget(); const { runner } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
    const empty = emptyLogInspection();
    const harness = makeHarness({ runner, list: listReturning(() => []),
      inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true,
        ...(mode === "size" ? { stdout: { ...empty.stdout, activeBytes: 2 * LAUNCHD_LOG_MAX_BYTES } } : {}),
        ...(mode === "permissions" ? { stderr: { ...empty.stderr, files: [{ generation: 0, state: "repairable", bytes: 0 }] } } : {}),
        ...(mode === "intent" ? { pendingMaintenance: true } : {}) }),
      ...(mode === "intent" ? { readLaunchdLogMaintenanceIntent: async () => ({ version: 1 as const, phase: "stopping" as const, label: target.label, plistFingerprint: "plist-identity" }) } : {}),
    });
    const gate = withActivityGate(harness.deps, () => ({ disposition: "busy", counts: { turns: 1, jobs: 0, asks: 0 } }));
    expect(await runLogMaintenanceFixture(target, gate.deps, POLL)).toBe(0);
    expect(harness.rotations).toHaveLength(1);
    expect(gate.status()?.lastDecision?.outcome).toBe(mode === "size" ? "forced-size" : mode === "permissions" ? "override-permission-repair" : "override-transaction-recovery");
  });

  it("explicit stop/restart never consult the unattended gate", async () => {
    const target = makeTarget(); const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321, bootstrapPid: 5432 });
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target, { pid: calls.some((c) => c[0] === "bootstrap") ? 5432 : 4321 })]) });
    const gate = vi.fn(async () => false); const deps = { ...harness.deps, allowUnattendedStop: gate };
    expect(await restartBackground(target, deps, POLL), harness.err.join(" ")).toBe(0);
    expect(await stopBackground(target, deps, POLL)).toBe(0);
    expect(gate).not.toHaveBeenCalled();
  });
});

describe("maintenance review regressions", () => {
  it("rechecks readiness when an initially unready worker becomes ready and busy during runtime preparation", async () => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321, maintenanceLoaded: true, maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target) });
    let ready = false; let beginInstall!: () => void; let finishInstall!: () => void;
    const began = new Promise<void>((resolve) => { beginInstall = resolve; });
    const finish = new Promise<void>((resolve) => { finishInstall = resolve; });
    const runtime = makeHarness({ runner, list: listReturning(() => []) }).deps.ensureManagedRuntime;
    const harness = makeHarness({ runner, currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target, { health: ready ? "running" : "stopped" })]),
      ensureManagedRuntime: async (input) => { beginInstall(); await finish; return await runtime(input); },
    });
    const gate = withActivityGate(harness.deps, () => ({ disposition: "busy", counts: { turns: 1, jobs: 0, asks: 0 } }));
    const attempt = maintainLaunchdController(target, gate.deps, { sourceAvailable: true, controlPoll: POLL, readinessPoll: POLL });
    await began; ready = true; finishInstall();
    expect(await attempt).toBe(0);
    expect(gate.status()?.lastDecision?.outcome).toBe("deferred-busy");
    expect(calls.some((call) => call[0] === "bootout")).toBe(false);
    expect(gate.complete).not.toHaveBeenCalled();
  });

  it("a forced ceiling followed by failed bootout forces again next pass with the same episode", async () => {
    const target = makeTarget();
    const { runner } = makeRunner({ loaded: true, initialPid: 4321, bootoutKeepsLoaded: true,
      maintenanceLoaded: true, maintenancePid: process.pid, mainPrintOutput: managedLaunchctlPrint(target) });
    const harness = makeHarness({ runner, currentPid: () => process.pid,
      list: listReturning(() => [makeSource(target)]),
      inspectManagedRuntimeSourceIdentity: async () => ({ packageVersion: "0.9.0", cliSha256: "b".repeat(64) }),
    });
    const gate = withActivityGate(harness.deps, () => ({ disposition: "busy", counts: { turns: 1, jobs: 0, asks: 0 } }));
    const attempt = () => maintainLaunchdController(target, gate.deps, { sourceAvailable: true, controlPoll: POLL, readinessPoll: POLL });
    expect(await attempt()).toBe(0);
    const firstDeferredAt = gate.status()?.pending?.firstDeferredAt;
    await harness.deps.sleep(MAINTENANCE_MAX_DEFERRAL_MS);
    expect(await attempt()).toBe(1); expect(gate.status()?.lastDecision?.outcome).toBe("forced-ceiling");
    expect(gate.status()?.pending).toMatchObject({ firstDeferredAt, count: 2 });
    expect(await attempt()).toBe(1); expect(gate.status()?.lastDecision?.outcome).toBe("forced-ceiling");
    expect(gate.status()?.pending).toMatchObject({ firstDeferredAt, count: 3 });
    expect(gate.complete).not.toHaveBeenCalled();
  });

  it.each(["start", "restart"] as const)("explicit stop preserves the episode; successful explicit %s clears only pending state", async (command) => {
    const target = makeTarget();
    const { runner, calls } = makeRunner({ loaded: true, initialPid: 4321, bootstrapPid: 5432 });
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target, {
      pid: calls.some((call) => call[0] === "bootstrap" && call[2] === target.paths.plistPath) ? 5432 : 4321,
      // After the simulated ceiling elapsed, the replacement needs a fresh startup timestamp.
      startedAt: new Date(harness.deps.now()).toISOString(),
    })]) });
    const gate = withActivityGate(harness.deps, () => ({ disposition: "busy", counts: { turns: 1, jobs: 0, asks: 0 } }));
    await gate.deps.allowUnattendedStop!(target, { reasons: ["runtime-upgrade"] });
    await harness.deps.sleep(MAINTENANCE_MAX_DEFERRAL_MS);
    await gate.deps.allowUnattendedStop!(target, { reasons: ["runtime-upgrade"] });
    const before = gate.status(); expect(before?.lastForced?.outcome).toBe("forced-ceiling");
    expect(await stopBackground(target, gate.deps, POLL)).toBe(0);
    expect(gate.status()).toEqual(before); expect(gate.complete).not.toHaveBeenCalled();
    expect(await (command === "start" ? startBackground : restartBackground)(target, gate.deps, POLL), harness.err.join(" ")).toBe(0);
    expect(gate.status()?.pending).toBeUndefined();
    expect(gate.status()?.lastDecision).toEqual(before?.lastDecision);
    expect(gate.status()?.lastForced).toEqual(before?.lastForced);
    expect(gate.complete).toHaveBeenCalledOnce();
  });
});

it("acknowledges a deferred log episode only after successful rotation/restoration, not merely an idle decision", async () => {
  const target = makeTarget(); const { runner } = makeRunner({ loaded: true, initialPid: 1111, bootstrapPid: 2222 });
  let entered!: () => void; let release!: () => void; let busy = true;
  const rotating = new Promise<void>((resolve) => { entered = resolve; });
  const finish = new Promise<void>((resolve) => { release = resolve; });
  const harness = makeHarness({ runner, list: listReturning(() => []),
    inspectLaunchdLogs: async () => emptyLogInspection({ present: true, needsMaintenance: true }),
    rotateStoppedLaunchdLogs: async () => { entered(); await finish; },
  });
  const gate = withActivityGate(harness.deps, () => ({ disposition: busy ? "busy" : "idle", counts: { turns: busy ? 1 : 0, jobs: 0, asks: 0 } }));
  expect(await runLogMaintenanceFixture(target, gate.deps, POLL)).toBe(0);
  const firstDeferredAt = gate.status()?.pending?.firstDeferredAt;
  busy = false;
  const attempt = runLogMaintenanceFixture(target, gate.deps, POLL);
  try {
    await rotating;
    expect(gate.status()?.lastDecision?.outcome).toBe("proceeded-idle");
    expect(gate.status()?.pending?.firstDeferredAt).toBe(firstDeferredAt);
    expect(gate.complete).not.toHaveBeenCalled();
  } finally { release(); }
  expect(await attempt).toBe(0);
  expect(gate.status()?.pending).toBeUndefined(); expect(gate.complete).toHaveBeenCalledOnce();
});

describe("terminal approval invalidation", () => {
  it.each(["start", "restart", "stop"])("invalidates label approvals only after stopping under lifecycle ownership for %s", async (command) => {
    const target = makeTarget(); const { runner } = makeRunner({ loaded: false });
    let locked = false;
    const harness = makeHarness({ runner, list: listReturning(() => []),
      acquireLifecycleLock: async (_target, options) => {
        if (options?.purpose === "shared-launchd-logs") return async () => undefined;
        locked = true; return async () => { locked = false; };
      },
    });
    const invalidateApprovedSnapshots = vi.fn(async () => { expect(locked).toBe(true); expect(runner.isLoaded(target.label)).toBe(false); });
    const deps = { ...harness.deps, invalidateApprovedSnapshots };
    await (command === "start" ? startBackground : command === "restart" ? restartBackground : stopBackground)(target, deps, POLL);
    expect(invalidateApprovedSnapshots).toHaveBeenCalled(); expect(locked).toBe(false);
  });
});

describe("approval invalidation commit points and recovery", () => {
  async function approvedFixture() {
    const managedRoot = await realpath(await mkdtemp(join(tmpdir(), "approval-lifecycle-")));
    const base = makeTarget();
    const target = makeTarget({ paths: { ...base.paths, logDir: join(managedRoot, "logs") } });
    const anchor = makeSnapshot(target, "original-argv");
    const binding = { managedRoot, label: target.label, configPath: target.configPath,
      encodedSnapshot: encodeBackgroundSnapshot(anchor), launchProof: "runtime-proof" };
    const staged = await stageApprovedBackgroundSnapshot(binding, target.expectedSnapshot!);
    staged.publish(); await staged.dispose();
    return { managedRoot, target, binding, anchor };
  }
  const revoke: NonNullable<BackgroundDeps["invalidateApprovedSnapshots"]> = (target) =>
    invalidateApprovedBackgroundSnapshots({ managedRoot: resolve(target.paths.logDir, ".."), label: target.label });

  it.each(["runtime", "snapshot", "barrier", "shared-logs", "ownership", "stop-failed"])("preserves console approval when terminal restart fails early at %s", async (failure) => {
    const { managedRoot, target, binding } = await approvedFixture();
    const { runner } = makeRunner({ loaded: true, initialPid: 4321,
      mainPrintOutput: managedLaunchctlPrint(target),
      ...(failure === "stop-failed" ? { bootoutCode: 1, bootoutKeepsLoaded: true } : {}),
    });
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target,
      failure === "ownership" ? { pid: 9876 } : {})]),
      ...(failure === "ownership" ? { isAlive: (pid: number) => pid === 4321 || pid === 9876 } : {}),
      ...(failure === "runtime" ? { ensureManagedRuntime: async () => { throw new Error("fixture install failure"); } } : {}),
      ...(failure === "snapshot" ? { captureSnapshot: async () => makeSnapshot(target, "unapproved-edit") } : {}),
      ...(failure === "barrier" ? { acquireRuntimePublicationBarrier: async () => undefined } : {}),
      ...(failure === "shared-logs" ? { acquireLifecycleLock: async (_target, options) =>
        options?.purpose === "shared-launchd-logs" ? undefined : async () => undefined } : {}),
    });
    try {
      expect(await restartBackground(target, { ...harness.deps, invalidateApprovedSnapshots: revoke }, POLL)).toBe(1);
      expect(runner.isAlive(4321)).toBe(true);
      expect(resolveApprovedBackgroundSnapshot(binding)).toEqual(target.expectedSnapshot);
    } finally { await rm(managedRoot, { recursive: true, force: true }); }
  });

  it.each(["stop", "force-restart"])("preserves console approval when %s fails to stop", async (command) => {
    const { managedRoot, target, binding } = await approvedFixture();
    const { runner } = makeRunner({ loaded: true, initialPid: 4321, bootoutCode: 1, bootoutKeepsLoaded: true });
    const harness = makeHarness({ runner, list: listReturning(() => [makeSource(target)]) });
    const whileStopped = vi.fn(async () => undefined);
    try {
      const deps = { ...harness.deps, invalidateApprovedSnapshots: revoke };
      expect(await (command === "stop" ? stopBackground(target, deps, POLL) : forceRestartBackground(target, deps, whileStopped, POLL))).toBe(1);
      expect(whileStopped).not.toHaveBeenCalled(); expect(runner.isAlive(4321)).toBe(true);
      expect(resolveApprovedBackgroundSnapshot(binding)).toEqual(target.expectedSnapshot);
    } finally { await rm(managedRoot, { recursive: true, force: true }); }
  });

  it.each(["restart", "maintenance"])("clears approval on successful unchanged-input %s replacement", async (command) => {
    const { managedRoot, target, binding, anchor } = await approvedFixture();
    const { runner } = makeRunner({ loaded: true, initialPid: 4321, bootstrapPid: 4321,
      maintenanceLoaded: true, maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { snapshot: anchor }),
    });
    const harness = makeHarness({ runner, currentPid: () => process.pid, list: listReturning(() => [makeSource(target)]) });
    try {
      const deps = { ...harness.deps, invalidateApprovedSnapshots: revoke };
      const code = command === "restart" ? await restartBackground(target, deps, POLL)
        : await maintainLaunchdController(target, deps, { sourceAvailable: true, controlPoll: POLL, readinessPoll: POLL });
      expect(code, harness.err.join(" ")).toBe(0); expect(runner.isLoaded(target.label)).toBe(true);
      expect(resolveApprovedBackgroundSnapshot(binding)).toEqual(anchor);
    } finally { await rm(managedRoot, { recursive: true, force: true }); }
  });

  it.each([
    ["restart", "mode"], ["restart", "symlink"],
    ["maintenance", "mode"], ["maintenance", "symlink"],
  ] as const)("recovers %s with a %s approval store without stranding the worker", async (command, corruption) => {
    const { managedRoot, target, binding, anchor } = await approvedFixture();
    const store = join(managedRoot, "approved-startup");
    const outside = join(managedRoot, "outside");
    if (corruption === "mode") await chmod(store, 0o755);
    else {
      await rename(store, outside);
      await symlink(outside, store);
    }
    expect(() => resolveApprovedBackgroundSnapshot(binding)).toThrow();
    const { runner } = makeRunner({ loaded: true, initialPid: 4321,
      maintenanceLoaded: true, maintenancePid: process.pid,
      mainPrintOutput: managedLaunchctlPrint(target, { snapshot: anchor }),
    });
    const harness = makeHarness({ runner, currentPid: () => process.pid, list: listReturning(() => [makeSource(target)]) });
    try {
      const deps = { ...harness.deps, invalidateApprovedSnapshots: revoke,
        resolveApprovedSnapshot: resolveApprovedBackgroundSnapshot };
      const code = command === "restart" ? await restartBackground(target, deps, POLL)
        : await maintainLaunchdController(target, deps, { sourceAvailable: true, controlPoll: POLL, readinessPoll: POLL });
      expect(code, harness.err.join(" ")).toBe(0); expect(runner.isLoaded(target.label)).toBe(true);
      expect(resolveApprovedBackgroundSnapshot(binding)).toEqual(anchor);
      expect((await lstat(store)).mode & 0o777).toBe(0o700);
      if (corruption === "symlink") {
        expect((await lstat(outside)).isDirectory()).toBe(true);
        expect(await readdir(join(outside, target.label))).toHaveLength(1);
      }
    } finally { await rm(managedRoot, { recursive: true, force: true }); }
  });
});

async function runLogMaintenanceFixture(
  target: Parameters<typeof maintainLaunchdLogsWithLifecycleLockOperation>[0],
  deps: Parameters<typeof unattendedLogDeps>[1],
  poll: Parameters<typeof maintainLaunchdLogsWithLifecycleLockOperation>[2],
): Promise<number> {
  // Production's controller already owns lifecycle admission before entering the log operation.
  const maintenanceDeps = unattendedLogDeps(target, deps);
  const release = await maintenanceDeps.acquireLifecycleLock(target);
  if (release === undefined) return 0;
  try {
    return await maintainLaunchdLogsWithLifecycleLockOperation(target, maintenanceDeps, poll,
      async () => await acquireSharedLaunchdLogLock(target, deps, "automatic"));
  } finally {
    await release().catch((error: unknown) => {
      maintenanceDeps.stderr(errorLine(
        `Could not release lifecycle lock for ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
      ));
    });
  }
}
