import { acquireBackgroundWorkerLease } from "./background-worker-lease.js";
import { execFile, spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import process from "node:process";

import { listRecordedRuns, listTraceSources } from "@mono-agent/observability";

import { resolveApprovedBackgroundSnapshot, invalidateApprovedBackgroundSnapshots, parkApprovedBackgroundSnapshots, startupApprovalDefinitionHash, sweepOrphanedStartupApprovals } from "./approved-background-snapshot.js";
import { clearMaintenanceDeferral, allowUnattendedMaintenanceStop } from "../launchd/launchd-maintenance-activity.js";
import { sweepLauncherRollbackPins } from "../launchd/launcher-rollback-pin.js";
import { prepareLaunchdLauncher } from "../launchd/launcher-bundle.js";
import { makeLaunchctlRunner, readLaunchdArguments, readLaunchdField, readLaunchdPlistArguments, serviceTarget } from "../launchd/launchd.js";
import {
  beginLaunchdLogMaintenanceIntent,
  clearLaunchdLogMaintenanceIntent,
  inspectLaunchdLogs,
  markLaunchdLogMaintenanceRestoring,
  markLaunchdLogMaintenanceStopped,
  markLaunchdLogMaintenanceStopping,
  readLaunchdLogMaintenanceIntent,
  rotateStoppedLaunchdLogs,
} from "../launchd/launchd-logs.js";
import {
  ensureManagedBackgroundRuntime,
  inspectManagedRuntimeSourceIdentity,
  verifyManagedRuntimeLaunch,
} from "../managed-runtime/background-runtime.js";
import { resolveConfiguredManagedRuntimePackages } from "../managed-runtime/managed-runtime-packages.js";
import { removeLaunchdLogMonitorStatus } from "../launchd/launchd-log-monitor-status.js";
import { acquireManagedRuntimePublicationBarrier } from "../managed-runtime/managed-runtime-publication.js";
import { ensureOwnerPrivateLaunchdDirectory, ensureOwnerPrivateLaunchdLogFile } from "../launchd/launchd-private-files.js";
import { acquireFilesystemLifecycleLock } from "../launchd/launchd-lifecycle-lock.js";
import { isErrno } from "./background-lifecycle-utils.js";
import { inspectOwnerPrivateLaunchdPlist, readOwnerPrivateLaunchdPlist, writeOwnerPrivateLaunchdFile } from "../launchd/plist-files.js";
import type { BackgroundDeps } from "./types.js";

export function defaultBackgroundDeps(): BackgroundDeps {
  const deps: BackgroundDeps = {
    ...(process.platform !== "darwin" ? {} : { prepareLauncher: prepareLaunchdLauncher, acquireStoppedWorkerLease: (target: import("./types.js").InstanceTarget) => acquireBackgroundWorkerLease(target.configPath) }),
    clearMaintenanceDeferral,
    // Keep the helper's own diagnostics out of the worker logs it may rotate.
    // The caller permits only fixed text without paths, identifiers or config.
    logCheckoutSourceSkip: (message) => new Promise<void>((done) => {
      execFile("/usr/bin/logger", ["-t", "mono-agent-maintenance", message],
        { timeout: 1_000, maxBuffer: 4_096 }, () => done());
    }),
    allowUnattendedStop: async (target, request) => allowUnattendedMaintenanceStop(target, deps, request),
    runner: makeLaunchctlRunner(),
    getuid: () => process.getuid?.() ?? 0,
    currentPid: () => process.pid,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    listRecordedRuns,
    listTraceSources,
    writeFile: writeOwnerPrivateLaunchdFile,
    mkdir: ensureOwnerPrivateLaunchdDirectory,
    prepareLaunchdLogFile: ensureOwnerPrivateLaunchdLogFile,
    rm: (path) => rm(path, { force: true }),
    inspectLaunchdLogs: async (paths) => await inspectLaunchdLogs(paths),
    rotateStoppedLaunchdLogs: async (paths) => {
      await rotateStoppedLaunchdLogs(paths);
    },
    readLaunchdLogMaintenanceIntent: async (paths) => await readLaunchdLogMaintenanceIntent(paths),
    beginLaunchdLogMaintenanceIntent: async (paths, intent) => {
      await beginLaunchdLogMaintenanceIntent(paths, intent);
    },
    markLaunchdLogMaintenanceStopped: async (paths, expected) =>
      await markLaunchdLogMaintenanceStopped(paths, expected),
    markLaunchdLogMaintenanceRestoring: async (paths, expected) =>
      await markLaunchdLogMaintenanceRestoring(paths, expected),
    markLaunchdLogMaintenanceStopping: async (paths, expected) =>
      await markLaunchdLogMaintenanceStopping(paths, expected),
    clearLaunchdLogMaintenanceIntent: async (paths, expected) => {
      await clearLaunchdLogMaintenanceIntent(paths, expected);
    },
    removeLaunchdLogMonitorStatus,
    verifyLaunchdPlist: inspectOwnerPrivateLaunchdPlist,
    isAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        // EPERM means the process exists but is owned by someone else.
        return isErrno(error, "EPERM");
      }
    },
    ensureManagedRuntime: (input) => ensureManagedBackgroundRuntime(input),
    inspectManagedRuntimeSourceIdentity,
    verifyManagedRuntimeLaunch,
    resolveManagedRuntimePackages: (target) => resolveConfiguredManagedRuntimePackages({
      cwd: target.cwd,
      configPath: target.configPath,
      env: target.configurationEnvironment,
    }),
    acquireLifecycleLock: acquireFilesystemLifecycleLock,
    resolveApprovedSnapshot: resolveApprovedBackgroundSnapshot,
    ...(process.platform !== "darwin" ? {} : {
      sweepLifecycleArtifacts: async (target: import("../launchd/launchd-lifecycle-lock.js").BackgroundLifecycleTarget) => {
        const managedRoot = dirname(target.paths.logDir);
        await sweepLauncherRollbackPins(dirname(managedRoot), target.paths.launchAgentsDir);
        await sweepOrphanedStartupApprovals({ label: target.label, managedRoot }, async () => {
          const cached = await deps.runner(["print", serviceTarget(target.label, deps.getuid())]);
          if (cached.code === 0) {
            const argv = readLaunchdArguments(cached.stdout);
            return argv !== undefined && readLaunchdField(cached.stdout, "program") === argv[0]
              ? startupApprovalDefinitionHash(argv) : undefined;
          }
          if (cached.code !== 113 && (cached.code !== 1 || !/^(?:not loaded|could not find service[^\n]*)?$/iu.test(cached.stderr.trim()))) return undefined;
          try {
            const argv = readLaunchdPlistArguments((await readOwnerPrivateLaunchdPlist(target.paths.plistPath)).contents);
            return argv === undefined ? undefined : startupApprovalDefinitionHash(argv);
          } catch (error) { return isErrno(error, "ENOENT") ? null : undefined; }
        });
      },
    }),
    parkApprovedSnapshots: (target, rollback) => parkApprovedBackgroundSnapshots({ label: target.label, managedRoot: dirname(target.paths.logDir) }, rollback),
    invalidateApprovedSnapshots: (target) => invalidateApprovedBackgroundSnapshots({ label: target.label, managedRoot: dirname(target.paths.logDir) }),
    acquireRuntimePublicationBarrier: (target) => acquireManagedRuntimePublicationBarrier({
      label: target.label,
      managedRoot: dirname(target.paths.logDir),
    }),
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    spawnTail: (args) =>
      new Promise<number>((resolvePromise) => {
        const child = spawn("tail", [...args], { stdio: "inherit" });
        child.on("error", () => resolvePromise(127));
        child.on("close", (code) => resolvePromise(code ?? 0));
      }),
  };
  return deps;
}
