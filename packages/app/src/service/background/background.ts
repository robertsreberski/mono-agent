import { loadedTriggerProofMatches } from "./loaded-trigger-proof.js";
import { deferLifecycleSignals } from "../launchd/lifecycle-signal-deferral.js";
import { pinInstallerRollbackReferences } from "../launchd/launcher-rollback-pin.js";
import { startupApprovalDefinitionHash, type ParkedStartupApprovals } from "./approved-background-snapshot.js";
import type { LauncherMigration, PrepareLaunchdLauncherInput, PreparedLauncher } from "../launchd/launcher-bundle.js";
import { readOwnerPrivateLaunchdPlist } from "../launchd/plist-files.js";
import { probeLaunchdProcessGroup } from "../launchd/launcher-process.js";
import { launchdWorkerInfo, LaunchdWriterHistory } from "../launchd/launchd-worker.js";
import { publishedLauncherForm } from "../launchd/launcher-publication.js";
import { formatManagedRuntimeProgress } from "../managed-runtime/managed-runtime-progress.js";
import {
  MaintenanceDeferred, logPermissionRepairNeeded,
  type MaintenanceActivityRequest, type MaintenanceReason,
} from "../launchd/launchd-maintenance-activity.js";
import { dirname, resolve } from "node:path";

import type { CheckoutSourceBlockReason } from "../update/maintenance-source.js";

import type { TraceSourceListItem } from "@mono-agent/observability";

import {
  bootstrap,
  buildLaunchdMaintenancePlistXml,
  buildPlistXml,
  deriveLaunchdMaintenanceLabel,
  isLoaded,
  launchdMaintenanceEntrypointPathForCli,
  launchdServiceInfo,
  launchdMaintenanceCalendarMinute,
  parseLaunchdManagedWorkerArguments,
  readLaunchdPlistArguments,
} from "../launchd/launchd.js";
import type {
  LaunchctlResult,
  LaunchdManagedWorkerDefinition,
} from "../launchd/launchd.js";
import type { LaunchdLogMaintenanceIntent } from "../launchd/launchd-logs.js";
import type {
  ManagedRuntimeLaunchVerification,
  ManagedRuntimeSourceIdentity,
} from "../managed-runtime/types.js";
import {
  backgroundSnapshotFromMetadata,
  captureBackgroundSnapshot,
  encodeBackgroundSnapshot,
  sameBackgroundCoreSnapshot,
} from "./background-snapshot.js";
import type { BackgroundSnapshot } from "./background-snapshot.js";
import { clearLaunchdSnapshotRefusal, readLaunchdStartupRefusal } from "../launchd/launchd-snapshot-refusal.js";
import { acquireManagedRuntimePublicationBarrier } from "../managed-runtime/managed-runtime-publication.js";
import type { OwnerPrivateLock } from "../../durable-state/owner-private-lock.js";
import { acquireSharedLaunchdLogLock } from "../launchd/launchd-lifecycle-lock.js";
import type { BackgroundLifecycleTarget } from "../launchd/launchd-lifecycle-lock.js";
import {
  assertLaunchdMaintenanceLifecycleLease,
  withLaunchdMaintenanceControllerLock,
} from "../launchd/launchd-maintenance-gate.js";
import type { LaunchdMaintenanceLifecycleLease } from "../launchd/launchd-maintenance-gate.js";
import {
  lifecycleFailure,
  maintenanceErrorMessage,
  pollUntil,
  uniquePids,
  unloadLaunchdService,
} from "./background-lifecycle-utils.js";
import type { PollOptions } from "./background-lifecycle-utils.js";
import {
  maintainLaunchdLogsWithLifecycleLockOperation,
  reportMaintenanceFailure
} from "../launchd/background-log-maintenance.js";
import { managedLaunchdLogMaintenanceEnvironment } from "./target.js";
import { findInstances, isReady, startedAtMs } from "./status.js";
import {
  formatLifecycleDuration,
  printInstanceInfo,
  reportLaunchFailure,
  reportLifecycleException,
  reportOwnershipConflict,
  reportReadinessCleanup,
  reportReadinessException,
  reportSnapshotDrift,
  reportTimeout,
  runtimeVerificationLabel,
} from "./presentation.js";
import type {
  BackgroundApplyStep,
  BackgroundDeps,
  BackgroundLaunchResult,
  BackgroundReadyInternalOptions,
  InstanceTarget,
  LaunchdControllerOptions,
  LaunchOutcome,
  LogOptions,
  ReadyPollOptions,
} from "./types.js";
import * as ui from "../../cli/ui.js";

const DEFAULT_CONTROL_POLL: PollOptions = { timeoutMs: 18_000, intervalMs: 400 };
const DEFAULT_READINESS_POLL: PollOptions = { timeoutMs: 60_000, intervalMs: 400 };

export async function startBackground(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll?: PollOptions,
): Promise<number> {
  return (await ensureBackgroundReady(target, deps, poll)).ok ? 0 : 1;
}

/** Explicit restart can adopt the macOS privacy bundle before replacing the pair. */
export async function restartBackground(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll?: PollOptions,
): Promise<number> {
  return (await ensureBackgroundReady(target, deps, poll)).ok ? 0 : 1;
}

/**
 * Private one-shot recovery controller invoked by the maintenance LaunchAgent.
 * It authenticates the exact helper PID launchd owns, compares the inert source
 * CLI identity with the strictly parsed loaded worker definition, and repairs
 * only when the worker, snapshot, definition, or available source closure has
 * drifted. A healthy worker remains serving while a replacement runtime is
 * materialized.
 */
export async function maintainLaunchdController(
  target: InstanceTarget,
  deps: BackgroundDeps,
  options: LaunchdControllerOptions,
  lifecycleLease?: LaunchdMaintenanceLifecycleLease,
): Promise<number> {
  if (lifecycleLease !== undefined) {
    assertLaunchdMaintenanceLifecycleLease(lifecycleLease, target);
    return await maintainLaunchdControllerWithLifecycleLease(target, deps, options);
  }
  return await withLaunchdMaintenanceControllerLock(target, deps, async (ownership) =>
    await maintainLaunchdController(target, deps, options, ownership));
}

/** Reconcile while the authenticated helper owns only this agent's lifecycle. */
async function maintainLaunchdControllerWithLifecycleLease(
  target: InstanceTarget,
  deps: BackgroundDeps,
  options: LaunchdControllerOptions,
): Promise<number> {
  await recoverLifecycleArtifacts(target, deps);
  const uid = deps.getuid();
  let maintainLogsOnly = false;
  let resultCode = 1;
  try {
    const [worker, sources, startupRefusal] = await Promise.all([
      readWorker(target, deps, uid),
      findInstances(target, deps),
      readLaunchdStartupRefusal(target.label, target.paths),
    ]);
    let recoveryTarget = target;
    let sourceAvailable = options.sourceAvailable;
    let desiredIdentity: ManagedRuntimeSourceIdentity | undefined;
    if (sourceAvailable) {
      try {
        desiredIdentity = await deps.inspectManagedRuntimeSourceIdentity(target.cliPath);
      } catch (error) {
        const checkout = options.checkoutSource;
        if (checkout === undefined) throw error;
        await reportCheckoutSourceSkip(deps, "checkout identity unreadable");
        sourceAvailable = false;
        recoveryTarget = { ...target, cliPath: checkout.privateCliPath };
      }
    }
    let loadedIdentity: ManagedRuntimeLaunchVerification | undefined;
    if (worker.definition !== undefined) {
      try {
        loadedIdentity = await deps.verifyManagedRuntimeLaunch({
          currentCliPath: worker.definition.cliPath,
          launchProof: worker.definition.expectedManagedRuntimeLaunch,
        });
      } catch {
        // A malformed/unverified loaded closure is a recovery condition. Do not
        // trust any identity or execute its advertised CLI.
      }
    }
    const source = worker.workerPid === undefined
      ? undefined
      : sources.find((candidate) => candidate.pid === worker.workerPid);
    const durableSnapshotStillMatches = await snapshotStillMatches(target, deps);
    const workerReady = startupRefusal === undefined
      && worker.loaded
      && worker.workerPid !== undefined
      && deps.isAlive(worker.workerPid)
      && source !== undefined
      && isReady(source);
    const snapshotMatches = source !== undefined
      && snapshotMetadataMatches(source, target.expectedSnapshot) && durableSnapshotStillMatches;
    const workerHealthy = workerReady && snapshotMatches;
    const definitionMatches = worker.definition !== undefined
      && managedWorkerDefinitionMatchesTarget(worker.definition, target, deps);
    const runtimeMatches = loadedIdentity !== undefined && desiredIdentity !== undefined
      && sameManagedRuntimeIdentity(loadedIdentity, desiredIdentity);
    const recoveryReasons: MaintenanceReason[] = [
      ...(!snapshotMatches ? ["snapshot-drift" as const] : []),
      ...(!definitionMatches ? ["definition-drift" as const] : []),
      ...(loadedIdentity === undefined ? ["runtime-unverified" as const] : []),
      ...(sourceAvailable && !runtimeMatches ? ["runtime-upgrade" as const] : []),
    ];
    const repairsNeeded = !workerHealthy || !definitionMatches || loadedIdentity === undefined;
    const needsRecovery = repairsNeeded || (sourceAvailable && !runtimeMatches);
    if (!needsRecovery) {
      maintainLogsOnly = true;
      resultCode = 0;
    } else {
      const preflightCode = await options.recoveryPreflight?.() ?? 0;
      if (preflightCode !== 0) return preflightCode;
      const recovered = await ensureBackgroundReadyUnlocked(
        recoveryTarget,
        deps,
        options.controlPoll ?? DEFAULT_CONTROL_POLL,
        options.readinessPoll ?? DEFAULT_READINESS_POLL,
        {
          preserveMaintenanceService: true,
          preserveDefinitionsOnFailure: true,
          sharedLockMode: "automatic",
          unattendedMaintenance: { reasons: recoveryReasons },
          ...(sourceAvailable && options.checkoutSource !== undefined
            ? { checkoutRecovery: { ...options.checkoutSource, upgradeOnly: !repairsNeeded } } : {}),
        },
      );
      maintainLogsOnly = !recovered.ok && recovered.reason === "source-blocked";
      resultCode = recovered.ok || recovered.reason === "shared-contention" || recovered.reason === "deferred-busy" ? 0 : 1;
    }
  } catch (error) {
    reportMaintenanceFailure(target, deps, "reconcile the managed worker", error);
    resultCode = 1;
  }
  return maintainLogsOnly
    ? await maintainLaunchdLogsWithLifecycleLockOperation(
        target,
        unattendedLogDeps(target, deps),
        options.controlPoll ?? DEFAULT_CONTROL_POLL,
        async () => await acquireSharedLaunchdLogLock(target, deps, "automatic"),
      )
    : resultCode;
}

/** One fixed diagnostic per skipped checkout; the helper's stdout/stderr normally go to /dev/null. */
export async function reportCheckoutSourceSkip(deps: BackgroundDeps, reason: CheckoutSourceBlockReason): Promise<void> {
  const message = `Scheduled recovery did not use checkout source: ${reason}.`;
  try {
    if (deps.logCheckoutSourceSkip === undefined) deps.stderr(ui.style.dim(message) + "\n");
    else await deps.logCheckoutSourceSkip(message);
  } catch {
    // Diagnostic failures must not affect recovery or produce another line.
  }
}

function managedWorkerDefinitionMatchesTarget(
  definition: LaunchdManagedWorkerDefinition,
  target: InstanceTarget,
  deps: BackgroundDeps,
): boolean {
  let effective: string;
  try {
    effective = deps.resolveApprovedSnapshot === undefined ? definition.expectedBackgroundSnapshot
      : encodeBackgroundSnapshot(deps.resolveApprovedSnapshot({
        label: target.label, managedRoot: dirname(target.paths.logDir), configPath: definition.configPath,
        encodedSnapshot: definition.expectedBackgroundSnapshot, launchProof: definition.expectedManagedRuntimeLaunch,
      }));
  } catch { return false; }
  return target.expectedSnapshot !== undefined
    && definition.plistPath === target.paths.plistPath
    && definition.nodePath === target.nodePath
    && definition.configPath === target.configPath
    && definition.cwd === target.cwd
    && definition.envFile === target.envFile
    && definition.stdoutPath === target.paths.stdoutPath
    && definition.stderrPath === target.paths.stderrPath
    && effective === encodeBackgroundSnapshot(target.expectedSnapshot)
    && sameStringRecord(definition.environment, target.environment);
}

function sameManagedRuntimeIdentity(
  loaded: Pick<ManagedRuntimeLaunchVerification, "packageVersion" | "cliSha256">,
  desired: ManagedRuntimeSourceIdentity,
): boolean {
  return loaded.packageVersion === desired.packageVersion && loaded.cliSha256 === desired.cliSha256;
}

function sameStringRecord(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftEntries = Object.entries(left).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const rightEntries = Object.entries(right).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return leftEntries.length === rightEntries.length
    && leftEntries.every(([name, value], index) => {
      const other = rightEntries[index];
      return other?.[0] === name && other[1] === value;
    });
}

/**
 * Stop, perform the caller's stopped-worker mutation, and start again while
 * retaining one lifecycle lock. This closes the force-restart gap in which a
 * concurrent start could previously enter while the session store was purged.
 */
export async function forceRestartBackground(
  target: InstanceTarget,
  deps: BackgroundDeps,
  whileStopped: () => Promise<void>,
  poll?: PollOptions,
): Promise<number> {
  const release = await deps.acquireLifecycleLock(target);
  if (release === undefined) {
    deps.stderr(ui.errorLine(`Another lifecycle command is already active for ${target.label}.`));
    deps.stderr(ui.hint("No LaunchAgent or session changes were made. Wait for that command to finish, then retry."));
    return 1;
  }
  const finishSignals = deferLifecycleSignals();
  try {
    const controlPoll = poll ?? DEFAULT_CONTROL_POLL;
    if (deps.prepareLauncher !== undefined) {
      return (await ensureBackgroundReadyUnlocked(target, deps, controlPoll, poll ?? DEFAULT_READINESS_POLL,
        { whileStopped })).ok ? 0 : 1;
    }
    const stopCode = await stopBackgroundUnlocked(target, deps, controlPoll);
    if (stopCode !== 0) return stopCode;
    await deps.invalidateApprovedSnapshots?.(target);
    await whileStopped();
    return (await ensureBackgroundReadyUnlocked(
      target,
      deps,
      controlPoll,
      poll ?? DEFAULT_READINESS_POLL,
    )).ok ? 0 : 1;
  } finally {
    await release().catch((error: unknown) => {
      deps.stderr(ui.errorLine(
        `Could not release lifecycle lock for ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
      ));
    });
    finishSignals();
  }
}

/**
 * Ensure the canonical per-config LaunchAgent is running and return the fresh
 * trace source that proved it completed the full startup lifecycle. This is the shared
 * lifecycle boundary for CLI start/restart and remote configuration handoffs;
 * callers must not open a console when the result is not ok.
 */
export async function ensureBackgroundReady(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll?: PollOptions,
  options: BackgroundReadyInternalOptions = {},
): Promise<BackgroundLaunchResult> {
  const release = options.lifecycleLockWaitMs === undefined
    ? await deps.acquireLifecycleLock(target)
    : await deps.acquireLifecycleLock(target, { purpose: "lifecycle", waitTimeoutMs: options.lifecycleLockWaitMs });
  if (release === undefined) {
    deps.stderr(ui.errorLine(`Another lifecycle command is already active for ${target.label}.`));
    deps.stderr(ui.hint("No LaunchAgent changes were made. Wait for that command to finish, then retry."));
    return { ok: false, action: "start", reason: "ownership" };
  }
  const finishSignals = deferLifecycleSignals();
  try {
    return await ensureBackgroundReadyUnlocked(
      target,
      deps,
      poll ?? DEFAULT_CONTROL_POLL,
      poll ?? DEFAULT_READINESS_POLL,
      options,
    );
  } finally {
    await release().catch((error: unknown) => {
      deps.stderr(ui.errorLine(
        `Could not release lifecycle lock for ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
      ));
    });
    finishSignals();
  }
}

async function ensureBackgroundReadyUnlocked(
  target: InstanceTarget,
  deps: BackgroundDeps,
  controlPoll: PollOptions,
  readinessPoll: PollOptions,
  options: BackgroundReadyInternalOptions = {},
): Promise<BackgroundLaunchResult> {
  if (options.verifyUnchanged !== undefined) {
    const changed = await options.verifyUnchanged();
    if (changed !== undefined) {
      deps.stderr(ui.errorLine(`${target.label} changed since the update planned it; it was left untouched: ${changed}`));
      return { ok: false, action: "start", reason: "superseded" };
    }
  }
  if (options.preserveMaintenanceService !== true) await recoverLifecycleArtifacts(target, deps);
  if (target.expectedSnapshot === undefined) {
    deps.stderr(ui.errorLine("Refusing to launch a managed worker without an approved background snapshot."));
    deps.stderr(ui.hint("No LaunchAgent changes were made. Retry from the wizard or `mono-agent start`."));
    return { ok: false, action: "start", reason: "snapshot" };
  }
  if (!(await snapshotStillMatches(target, deps))) {
    reportSnapshotDrift(target, deps);
    return { ok: false, action: "start", reason: "snapshot" };
  }
  let publicationBarrier: OwnerPrivateLock | undefined;
  try {
    publicationBarrier = await (deps.acquireRuntimePublicationBarrier
      ?? ((input: BackgroundLifecycleTarget) => acquireManagedRuntimePublicationBarrier({
        label: input.label,
        managedRoot: dirname(input.paths.logDir),
      })))(target);
  } catch (error) {
    reportLifecycleException(target, deps, "establish the managed runtime publication barrier", error);
    return { ok: false, action: "start", reason: "ownership" };
  }
  if (publicationBarrier === undefined) {
    deps.stderr(ui.errorLine(`Another runtime publication is already active for ${target.label}.`));
    return { ok: false, action: "start", reason: "ownership" };
  }
  return await ensureBackgroundReadyWithPublicationBarrier(
    target,
    deps,
    controlPoll,
    readinessPoll,
    publicationBarrier,
    options,
  );
}

export function unattendedLogDeps(target: BackgroundLifecycleTarget, deps: BackgroundDeps): BackgroundDeps {
  const { clearMaintenanceDeferral, allowUnattendedStop } = deps;
  return {
    ...deps,
    ...(clearMaintenanceDeferral === undefined ? {} : {
      maintenanceNotNeeded: () => clearMaintenanceDeferral(target),
      maintenanceCompleted: () => clearMaintenanceDeferral(target),
    }),
    ...(allowUnattendedStop === undefined ? {} : {
      unattendedLogStop: (request: MaintenanceActivityRequest) => allowUnattendedStop(target, request),
    }),
  };
}

async function ensureBackgroundReadyWithPublicationBarrier(
  target: InstanceTarget,
  deps: BackgroundDeps,
  controlPoll: PollOptions,
  readinessPoll: PollOptions,
  publicationBarrier: OwnerPrivateLock,
  options: BackgroundReadyInternalOptions,
): Promise<BackgroundLaunchResult> {
  let barrierReleased = false;
  const releaseBarrier = async (): Promise<void> => {
    if (barrierReleased) return;
    await publicationBarrier.release();
    barrierReleased = true;
  };
  try {
    return await ensureBackgroundReadyAfterPublicationBarrier(
      target,
      deps,
      controlPoll,
      readinessPoll,
      releaseBarrier,
      options,
    );
  } finally {
    if (!barrierReleased) {
      await releaseBarrier().catch((error: unknown) => {
        deps.stderr(ui.errorLine(
          `Could not release runtime publication barrier for ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
        ));
      });
    }
  }
}

/** Update apply's progress observer; it never affects the lifecycle. */
function applyStep(options: BackgroundReadyInternalOptions, step: BackgroundApplyStep): void {
  try { options.onApplyStep?.(step); } catch { /* advisory only */ }
}

async function ensureBackgroundReadyAfterPublicationBarrier(
  target: InstanceTarget,
  deps: BackgroundDeps,
  controlPoll: PollOptions,
  readinessPoll: PollOptions,
  releaseBarrier: () => Promise<void>,
  options: BackgroundReadyInternalOptions,
): Promise<BackgroundLaunchResult> {
  const uid = deps.getuid();
  let launchTarget: InstanceTarget;
  const runtimeStartedAt = deps.now();
  applyStep(options, "verifying-runtime");
  deps.stdout(ui.hint("Verifying the durable managed runtime…"));
  try {
    const stage = async (sourceTarget: InstanceTarget) => await deps.ensureManagedRuntime({
      currentCliPath: sourceTarget.cliPath,
      nodePath: sourceTarget.nodePath,
      additionalPackages: await deps.resolveManagedRuntimePackages?.(sourceTarget) ?? [],
      onProgress: (progress) => {
        // The lifecycle wrapper already prints the initial hint and ready summary.
        if (progress.phase !== "ready" && !(progress.phase === "reuse" && progress.completed === 0)) {
          deps.stdout(ui.hint(formatManagedRuntimeProgress(progress)));
        }
      },
    });
    const checkout = options.checkoutRecovery;
    let runtime;
    if (checkout === undefined) {
      runtime = await stage(target);
    } else {
      // Do not copy from a checkout already known to have changed during
      // preflight. After staging, reject any new build window before touching
      // launchd; the immutable staged cache need not (and must not) be removed.
      let checked = await checkout.readCheckout();
      if (checked.fingerprint === checkout.fingerprint) {
        try {
          runtime = await stage(target);
        } catch (error) {
          checked = await checkout.readCheckout();
          // Unchanged provenance means an ordinary runtime failure, not a
          // blocked upgrade. Keep the interactive/base failure and exit code.
          if (checked.fingerprint === checkout.fingerprint) throw error;
        }
        if (runtime !== undefined) checked = await checkout.readCheckout();
      }
      if (runtime === undefined || checked.fingerprint !== checkout.fingerprint) {
        await reportCheckoutSourceSkip(deps, checked.reason ?? "checkout changed during staging");
        if (checkout.upgradeOnly) return { ok: false, action: "start", reason: "source-blocked" };
        runtime = await stage({ ...target, cliPath: checkout.privateCliPath });
        const activity = options.unattendedMaintenance;
        if (activity !== undefined) {
          options = { ...options, unattendedMaintenance: {
            ...activity, reasons: activity.reasons.filter((reason) => reason !== "runtime-upgrade"),
          } };
        }
      }
    }
    launchTarget = {
      ...target,
      cliPath: runtime.cliPath,
      nodePath: runtime.nodePath,
      managedRuntimeLaunchProof: runtime.launchProof,
    };
    deps.stdout(ui.hint(
      `Managed runtime ready (${runtimeVerificationLabel(runtime.verificationMode)}, `
      + `${formatLifecycleDuration(deps.now() - runtimeStartedAt)}).`,
    ));
  } catch (error) {
    reportLifecycleException(target, deps, "install and verify the durable managed runtime", error);
    return { ok: false, action: "start", reason: "runtime" };
  }

  let previous: AgentLauncherMigration | undefined;
  let priorPair: PriorLaunchPair | undefined;
  let retireLauncher: PreparedLauncher["retire"];
  try {
    if (deps.prepareLauncher !== undefined) {
      const automatic = options.preserveMaintenanceService === true;
      const observed = await readWorker(target, deps, uid);
      const existing = await publishedLauncherForm(target.paths.plistPath, target.label,
        workerOptions(target, deps).home, observed, !automatic);
      if (automatic && existing === "absent") throw new Error("Scheduled recovery has no worker launch form to preserve.");
      if (!automatic || existing !== "legacy") {
        const input: PrepareLaunchdLauncherInput = {
          runtimeCliPath: launchTarget.cliPath, runtimeNodePath: launchTarget.nodePath,
          identity: { kind: "agent", configPath: launchTarget.configPath },
          ...(existing === "shared" || (automatic && existing === "bundled-v1") ? { preserveLayout: existing } : {}),
          ...(!automatic && (existing === "legacy" || existing === "bundled-v1") ? { migrateFrom: existing } : {}),
          ...(!automatic && (existing === "absent" || existing === "shared") ? { checkRetiredBundle: true } : {}),
        };
        const prepared = await deps.prepareLauncher(input);
        retireLauncher = prepared.retire;
        if (prepared.migration !== undefined) {
          previous = await snapshotLauncherMigration(launchTarget, deps, uid, prepared.migration, observed.loaded, existing, releaseBarrier);
        }
        launchTarget = { ...launchTarget, launcherPath: prepared.executable };
      }
    }
  } catch (error) {
    reportLifecycleException(target, deps, "prepare the macOS privacy identity", error);
    return { ok: false, action: "start", reason: "preparation" };
  }
  if (options.restorePriorPairOnFailure === true && previous === undefined) {
    // A launcher migration already snapshots and restores the pair.
    try {
      priorPair = await snapshotPriorLaunchPair(launchTarget, deps, uid, releaseBarrier);
    } catch (error) {
      reportLifecycleException(target, deps, "snapshot the current definitions for a restorable restart", error);
      return { ok: false, action: "start", reason: "preparation" };
    }
  }
  try {
    return await replaceBackgroundWorker(launchTarget, deps, uid, controlPoll, readinessPoll, releaseBarrier, options, previous, retireLauncher, priorPair);
  } finally {
    try { previous?.releasePin?.(); } catch (error) { reportLifecycleException(target, deps, "release the retained runtime references", error); }
    try { priorPair?.releasePin?.(); } catch (error) { reportLifecycleException(target, deps, "release the retained runtime references", error); }
  }
}

async function replaceBackgroundWorker(
  launchTarget: InstanceTarget,
  deps: BackgroundDeps,
  uid: number,
  controlPoll: PollOptions,
  readinessPoll: PollOptions,
  releaseBarrier: () => Promise<void>,
  options: BackgroundReadyInternalOptions,
  previous: AgentLauncherMigration | undefined,
  retireLauncher: PreparedLauncher["retire"],
  priorPair: PriorLaunchPair | undefined,
): Promise<BackgroundLaunchResult> {
  // Exact-closure copying and integrity verification can take time. Recheck the
  // approved files after runtime preparation and before writing any
  // LaunchAgent state.
  if (!(await snapshotStillMatches(launchTarget, deps))) {
    reportSnapshotDrift(launchTarget, deps);
    return { ok: false, action: "start", reason: "snapshot" };
  }

  try {
    const conflict = await findOwnershipConflict(launchTarget, deps, uid, options.preserveMaintenanceService !== true);
    if (conflict !== undefined) {
      reportOwnershipConflict(launchTarget, deps, conflict);
      return { ok: false, action: "start", reason: "ownership" };
    }
  } catch (error) {
    reportLifecycleException(launchTarget, deps, "verify the existing background worker ownership", error);
    return { ok: false, action: "start", reason: "ownership" };
  }

  let releaseSharedLogLock: (() => Promise<void>) | undefined;
  try {
    releaseSharedLogLock = await acquireSharedLaunchdLogLock(
      launchTarget,
      deps,
      options.sharedLockMode ?? "interactive",
    );
  } catch (error) {
    reportLifecycleException(launchTarget, deps, "acquire the shared launchd-log mutation lock", error);
    return { ok: false, action: "start", reason: "ownership" };
  }
  if (releaseSharedLogLock === undefined) {
    if (options.sharedLockMode !== "automatic") {
      deps.stderr(ui.errorLine(
        "Shared launchd-log maintenance is already active for another agent on this account.",
      ));
    }
    return { ok: false, action: "start", reason: "shared-contention" };
  }

  const unlock = releaseSharedLogLock;
  let released = false;
  const releaseOnce = async () => {
    if (released) return;
    released = true;
    await unlock().catch((error: unknown) => reportLifecycleException(launchTarget, deps, "release the shared launchd-log mutation lock", error));
  };
  try {
    return await publishBackgroundWorker(launchTarget, deps, uid, controlPoll, readinessPoll, releaseBarrier, options, previous, retireLauncher,
      releaseOnce, priorPair);
  } finally {
    await releaseOnce();
  }
}

async function publishBackgroundWorker(
  launchTarget: InstanceTarget,
  deps: BackgroundDeps,
  uid: number,
  controlPoll: PollOptions,
  readinessPoll: PollOptions,
  releaseBarrier: () => Promise<void>,
  options: BackgroundReadyInternalOptions,
  previous: AgentLauncherMigration | undefined,
  retireLauncher: PreparedLauncher["retire"],
  releaseSharedLogLock: () => Promise<void>,
  priorPair?: PriorLaunchPair,
): Promise<BackgroundLaunchResult> {
  const migration = previous?.migration;
  const maintenance = maintenancePathsForTarget(launchTarget);
  const writers = new LaunchdWriterHistory();
  let restorePrevious: (() => Promise<void>) | undefined;
  let publicationComplete = false;
  let parkedApprovals: ParkedStartupApprovals | undefined;
  const rollback = async () => {
    if (restorePrevious === undefined) return;
    try {
      // Rollback touches only this label; the enclosing lifecycle lock still
      // excludes its helper and controllers. No shared log mutations follow.
      if (publicationComplete) {
        const helper = await launchdServiceInfo(deps.runner, maintenance.label, uid);
        const worker = await readWorker(launchTarget, deps, uid);
        for (const [label, service, workerRead, history] of [
          [maintenance.label, helper, undefined, undefined],
          [launchTarget.label, worker, workerOptions(launchTarget, deps), writers],
        ] as const) {
          const stopped = await unloadLaunchdService(label, service, [], deps, uid, controlPoll, undefined, workerRead, history);
          if (!stopped.ok) throw new Error(maintenanceErrorMessage(stopped.failure));
        }
      }
      await restorePrevious();
      deps.stderr(ui.hint(migration !== undefined
        ? "The failed launcher migration was rolled back to the previous definitions."
        : "The failed restart was rolled back: the previous definitions are restored and loaded as they were."));
    } catch (error) {
      reportLifecycleException(launchTarget, deps, migration !== undefined
        ? "restore the previous launcher and definitions after migration failed"
        : "restore the previous definitions after the restart failed", error);
    }
  };
  let sinceMs = deps.now();
  let outcome: LaunchOutcome;
  let prepared = false;
  applyStep(options, "replacing");
  deps.stdout(ui.hint("Replacing the managed worker…"));
  try {
    const priorInspection = options.unattendedMaintenance === undefined ? undefined : await deps.inspectLaunchdLogs(launchTarget.paths);
    if (priorInspection !== undefined && !priorInspection.canMaintain) throw new Error("Unsafe launchd log inventory before unattended replacement.");
    const permissionRepair = priorInspection !== undefined && logPermissionRepairNeeded(priorInspection);
    await prepareLaunchdDirectories(launchTarget, deps);
    let interruptedMaintenance = await deps.readLaunchdLogMaintenanceIntent(launchTarget.paths);
    if (interruptedMaintenance?.phase === "stopping" || interruptedMaintenance?.phase === "restoring") {
      const current = await readWorker(launchTarget, deps, uid);
      if (!current.loaded) {
        throw new Error(
          "Interrupted launchd-log maintenance lost its writer PID before durable stopped-writer proof; refusing restart.",
        );
      }
    }
    const checkUnattendedActivity = async (): Promise<void> => {
      if (options.unattendedMaintenance !== undefined && deps.allowUnattendedStop !== undefined) {
        const inspection = await deps.inspectLaunchdLogs(launchTarget.paths);
        if (!inspection.canMaintain) throw new Error("Unsafe launchd log inventory before unattended replacement.");
        // Runtime preparation can outlast startup. The override belongs to the
        // current launchd PID's readiness NOW, not the reconciliation-entry trace.
        const current = await readWorker(launchTarget, deps, uid);
        if (current.loaded && (current.form === undefined || (current.pid !== undefined && current.workerPid === undefined))) {
          throw new MaintenanceDeferred();
        }
        const currentSource = (await findInstances(launchTarget, deps)).find((source) => source.pid === current.workerPid);
        const readyNow = current.loaded && current.workerPid !== undefined && deps.isAlive(current.workerPid)
          && currentSource !== undefined && isReady(currentSource)
          && await readLaunchdStartupRefusal(launchTarget.label, launchTarget.paths) === undefined;
        const override = interruptedMaintenance !== undefined || inspection.pendingTransaction
          ? "transaction-recovery" as const
          : permissionRepair || logPermissionRepairNeeded(inspection) ? "permission-repair" as const
          : !readyNow ? "worker-unready" as const : undefined;
        if (!await deps.allowUnattendedStop(launchTarget, { reasons: options.unattendedMaintenance.reasons, inspection,
          ...(override === undefined ? {} : { override }) })) throw new MaintenanceDeferred();
      }
    };
    const mainXml = mainPlistForTarget(launchTarget);
    outcome = await bootstrapOrRestart(launchTarget, deps, uid, controlPoll, async () => {
      const stoppedIntent = interruptedMaintenance;
      if (stoppedIntent?.phase === "stopped") {
        interruptedMaintenance = await deps.markLaunchdLogMaintenanceStopping(
          launchTarget.paths,
          stoppedIntent,
        );
      }
    }, async (mainStopProven, maintenanceWasLoaded) => {
      let lease: Awaited<ReturnType<NonNullable<BackgroundDeps["acquireStoppedWorkerLease"]>>>;
      if (options.whileStopped !== undefined && deps.acquireStoppedWorkerLease !== undefined) {
        try {
          lease = await deps.acquireStoppedWorkerLease(launchTarget);
          if (lease === undefined) throw new Error("A foreground or orphaned worker still owns this config; its sessions were preserved.");
        } catch (error) {
          await releaseSharedLogLock();
          await releaseBarrier();
          await reloadPriorLaunchJobs(launchTarget, deps, uid, mainStopProven, maintenanceWasLoaded, controlPoll)
            .catch((restoreError: unknown) => reportLifecycleException(launchTarget, deps, "reload the unchanged LaunchAgents after refusing a session purge", restoreError));
          throw error;
        }
      }
      if (previous !== undefined) restorePrevious = async () => {
        await parkedApprovals?.restore().catch((error: unknown) => {
          reportLifecycleException(launchTarget, deps, "restore the parked startup approvals; proceeding with definition rollback", error);
        });
        await previous.restore(mainStopProven, maintenanceWasLoaded, controlPoll);
      };
      else if (priorPair !== undefined) restorePrevious = async () => {
        await parkedApprovals?.restore().catch((error: unknown) => {
          reportLifecycleException(launchTarget, deps, "restore the parked startup approvals; proceeding with definition rollback", error);
        });
        await priorPair.restore(mainStopProven, maintenanceWasLoaded, controlPoll);
      };
      try {
        const stoppingIntent = interruptedMaintenance;
        if (stoppingIntent?.phase === "stopping" || stoppingIntent?.phase === "restoring") {
          if (!mainStopProven) {
            throw new Error("The controller could not renew stopped-writer proof for interrupted log maintenance.");
          }
          interruptedMaintenance = await deps.markLaunchdLogMaintenanceStopped(
            launchTarget.paths,
            stoppingIntent,
          );
        }
        await deps.rotateStoppedLaunchdLogs(launchTarget.paths);
        // A controller may be completing a maintainer that died after bootout.
        // Once journal recovery finishes under the stopped-writer proof, cancel
        // its old restore authority before replacing either plist.
        await deps.clearLaunchdLogMaintenanceIntent(launchTarget.paths, interruptedMaintenance);
        // A restorable replacement (launcher migration, or Apply's prior pair) parks the
        // label's startup approvals instead of revoking them: a rollback restores them
        // with the old definitions; commit (or keeping the new pair) discards them.
        const restorable = previous ?? priorPair;
        if (restorable !== undefined && deps.parkApprovedSnapshots !== undefined) {
          const argv = readLaunchdPlistArguments(mainXml);
          if (argv === undefined) throw new Error("The replacement worker plist has no valid launch arguments.");
          parkedApprovals = await deps.parkApprovedSnapshots(launchTarget, { previous: restorable.previousIdentity,
            replacement: startupApprovalDefinitionHash(argv) });
        } else {
          await deps.invalidateApprovedSnapshots?.(launchTarget);
        }
        await options.whileStopped?.();
      } finally { await lease?.release(); }
      await writePlists(launchTarget, deps, mainXml, options.beforeDefinitionsWritten);
      sinceMs = deps.now();
      prepared = true;
      // The replacement plist now contains the finalized-runtime proof. Let
      // launchd respawn only after the stopped-window commit is complete.
      await releaseBarrier();
      publicationComplete = true;
    }, { preserveMaintenanceService: options.preserveMaintenanceService === true, checkUnattendedActivity,
      ...(options.beforeFirstStop === undefined ? {} : { beforeFirstStop: options.beforeFirstStop }),
      keepHelperOnMainRefusal: priorPair !== undefined });
  } catch (error) {
    if (error instanceof MaintenanceDeferred) return { ok: false, action: "start", reason: "deferred-busy" };
    await releaseSharedLogLock();
    await rollback();
    reportLifecycleException(
      launchTarget,
      deps,
      prepared ? "start the LaunchAgent" : "prepare the stopped LaunchAgent",
      error,
    );
    return { ok: false, action: "start", reason: prepared ? "launchctl" : "preparation" };
  } finally {
    await releaseSharedLogLock();
  }
  const action = outcome.restarted ? "restart" as const : "start" as const;
  if (!outcome.ok) {
    // Apply: a refused main bootstrap keeps the verified replacement helper and
    // the coherent replacement definitions (never both jobs unloaded); the old
    // definitions' parked approvals no longer apply.
    if (outcome.helperKeptAfterMainRefusal !== true) await rollback();
    else await parkedApprovals?.discard();
    reportLaunchFailure(launchTarget, deps, action, outcome.failure);
    return { ok: false, action, reason: "launchctl" };
  }
  applyStep(options, "waiting-ready");
  deps.stdout(ui.hint("Waiting for the worker to report ready…"));
  let ready: TraceSourceListItem | undefined;
  try {
    ready = await pollInstanceReady(launchTarget, deps, {
      ...readinessPoll,
      sinceMs,
      observeWriter: (info) => writers.observe(info),
    });
  } catch (error) {
    reportReadinessException(deps, error);
    if (migration !== undefined) await rollback();
    else {
      await parkedApprovals?.discard();
      reportReadinessCleanup(launchTarget, deps, await cleanUpUnreadyBackground(launchTarget, deps, controlPoll, options, writers), options);
    }
    return { ok: false, action, reason: "readiness" };
  }
  if (ready === undefined) {
    if (!(await snapshotStillMatches(launchTarget, deps))) {
      if (migration !== undefined) {
        await rollback();
        reportSnapshotDrift(launchTarget, deps);
        return { ok: false, action, reason: "snapshot" };
      }
      await parkedApprovals?.discard();
      const stopped = await cleanUpUnreadyBackground(launchTarget, deps, controlPoll, options, writers) ? 0 : 1;
      reportSnapshotDrift(launchTarget, deps);
      if (stopped === 0) {
        deps.stderr(ui.style.dim("The drifted LaunchAgent was stopped before returning control.") + "\n");
      } else {
        deps.stderr(ui.style.yellow("The drifted LaunchAgent could not be proven stopped; follow the recovery commands above.") + "\n");
      }
      return { ok: false, action, reason: "snapshot" };
    }
    reportTimeout(deps);
    if (migration !== undefined) await rollback();
    else {
      await parkedApprovals?.discard();
      reportReadinessCleanup(launchTarget, deps, await cleanUpUnreadyBackground(launchTarget, deps, controlPoll, options, writers), options);
    }
    return { ok: false, action, reason: "timeout" };
  }
  // Successful explicit start/restart also satisfies an older helper episode.
  // Stop deliberately leaves it; no completion is claimed until readiness proof.
  try {
    await deps.clearMaintenanceDeferral?.(launchTarget);
  } catch (error) {
    await rollback();
    reportLifecycleException(launchTarget, deps, "acknowledge completed maintenance", error);
    return { ok: false, action, reason: "preparation" };
  }
  await parkedApprovals?.discard();
  await retireLauncher?.(deps.runner).catch((error: unknown) => {
    deps.stderr(ui.hint(`Retained the previous launcher directory: ${error instanceof Error ? error.message : String(error)}.`));
  });
  const completedAction = outcome.restarted ? "restarted" as const : "started" as const;
  printInstanceInfo(ready, launchTarget, deps, completedAction);
  // This is an outcome warning, not a core readiness/maintenance predicate:
  // a waiting trigger must never roll back or stop the running agent.
  const expectedTriggers = launchTarget.expectedSnapshot?.triggerInputsFingerprint;
  if (expectedTriggers !== undefined && !await readyTriggerInputsMatch(ready, expectedTriggers, launchTarget)) {
    deps.stderr(ui.hint("The agent is running, but Cron or Webhook inputs could not be confirmed. Run mono-agent validate from the agent folder."));
  }
  return { ok: true, action: completedAction, source: ready };
}

/** The current plist pair, restorable after a failure in the stopped window (Apply only). */
interface PriorLaunchPair {
  readonly releasePin: (() => void) | undefined;
  /** Startup-approval definition hash of the current main plist's arguments (null when absent). */
  readonly previousIdentity: string | null;
  restore(mainWasLoaded: boolean, helperWasLoaded: boolean, poll: PollOptions): Promise<void>;
}

async function snapshotPriorLaunchPair(target: InstanceTarget, deps: BackgroundDeps, uid: number,
  releaseBarrier: () => Promise<void>): Promise<PriorLaunchPair> {
  const maintenance = maintenancePathsForTarget(target);
  const paths = [target.paths.plistPath, maintenance.plistPath] as const;
  const readIfPresent = deps.readLaunchdPlist ?? (async (path: string) => {
    try { return (await readOwnerPrivateLaunchdPlist(path)).contents; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  });
  const snapshots = await Promise.all(paths.map(readIfPresent));
  for (const [i, label] of [target.label, maintenance.label].entries()) {
    const contents = snapshots[i];
    if (contents === undefined) continue;
    const fields = [...contents.matchAll(/<key>Label<\/key>\s*<string>([^<]*)<\/string>/gu)];
    if (fields.length !== 1 || fields[0]?.[1] !== label) throw new Error(`The current LaunchAgent plist does not name ${label}.`);
  }
  const home = workerOptions(target, deps).home;
  const priorArgs = snapshots[0] === undefined ? undefined : readLaunchdPlistArguments(snapshots[0]);
  return {
    previousIdentity: priorArgs === undefined ? null : startupApprovalDefinitionHash(priorArgs),
    releasePin: await pinInstallerRollbackReferences(home, target.paths.launchAgentsDir, snapshots),
    async restore(mainWasLoaded, helperWasLoaded, poll) {
      for (const [i, path] of paths.entries()) {
        const contents = snapshots[i];
        if (await readIfPresent(path).catch(() => null) === contents) continue;
        if (contents === undefined) await deps.rm(path);
        else await deps.writeFile(path, contents);
      }
      await releaseBarrier();
      await reloadPriorLaunchJobs(target, deps, uid, mainWasLoaded, helperWasLoaded, poll);
    },
  };
}

interface AgentLauncherMigration {
  readonly migration: LauncherMigration;
  readonly releasePin: (() => void) | undefined;
  readonly previousIdentity: string | null;
  restore(mainWasLoaded: boolean, helperWasLoaded: boolean, poll: PollOptions): Promise<void>;
}

async function snapshotLauncherMigration(target: InstanceTarget, deps: BackgroundDeps, uid: number, migration: LauncherMigration,
  previousLoaded: boolean, form: Awaited<ReturnType<typeof publishedLauncherForm>>,
  releaseBarrier: () => Promise<void>,
): Promise<AgentLauncherMigration> {
  const maintenance = maintenancePathsForTarget(target);
  const paths = [target.paths.plistPath, maintenance.plistPath] as const;
  const readIfPresent = async (path: string) => {
    try { return (await readOwnerPrivateLaunchdPlist(path)).contents; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const snapshots = await Promise.all(paths.map(readIfPresent));
  for (const [i, label] of [target.label, maintenance.label].entries()) {
    const contents = snapshots[i];
    if (contents === undefined) continue;
    const fields = [...contents.matchAll(/<key>Label<\/key>\s*<string>([^<]*)<\/string>/gu)];
    if (fields.length !== 1 || fields[0]?.[1] !== label) throw new Error(`The prior LaunchAgent plist does not name ${label}.`);
  }
  const priorArgs = snapshots[0] === undefined ? undefined : readLaunchdPlistArguments(snapshots[0]);
  const home = workerOptions(target, deps).home;
  const prior = priorArgs === undefined ? undefined : parseLaunchdManagedWorkerArguments(priorArgs, { label: target.label, home });
  if ((previousLoaded && snapshots[0] === undefined)
    || (snapshots[0] !== undefined && (prior?.configPath !== target.configPath
      || prior.launcherPath !== (form === "bundled-v1" ? migration.previousExecutable : undefined)))) {
    throw new Error("The prior worker definition does not match the launcher staged for migration.");
  }
  if (snapshots[1] === undefined && (await launchdServiceInfo(deps.runner, maintenance.label, uid)).loaded) {
    throw new Error("The loaded maintenance helper has no prior definition to restore.");
  }
  return {
    migration,
    previousIdentity: priorArgs === undefined ? null : startupApprovalDefinitionHash(priorArgs),
    releasePin: await pinInstallerRollbackReferences(home, target.paths.launchAgentsDir, snapshots),
    async restore(mainWasLoaded, helperWasLoaded, poll) {
      for (const [i, path] of paths.entries()) {
        const contents = snapshots[i];
        if (await readIfPresent(path) === contents) continue;
        if (contents === undefined) await deps.rm(path);
        else await deps.writeFile(path, contents);
      }
      await releaseBarrier();
      await reloadPriorLaunchJobs(target, deps, uid, mainWasLoaded, helperWasLoaded, poll);
    },
  };
}

async function reloadPriorLaunchJobs(target: InstanceTarget, deps: BackgroundDeps, uid: number,
  mainWasLoaded: boolean, helperWasLoaded: boolean, poll: PollOptions): Promise<void> {
  const maintenance = maintenancePathsForTarget(target);
  const failures: string[] = [];
  for (const [wasLoaded, label, plistPath] of [
    [helperWasLoaded, maintenance.label, maintenance.plistPath], [mainWasLoaded, target.label, target.paths.plistPath],
  ] as const) {
    if (!wasLoaded) continue;
    try {
      const booted = await bootstrap(deps.runner, plistPath, uid);
      if (!await pollUntil(deps, poll, async () => await isLoaded(deps.runner, label, uid))) {
        failures.push(`Could not reload ${label}: ${maintenanceErrorMessage(booted)}`);
      }
    } catch (error) { failures.push(`Could not reload ${label}: ${maintenanceErrorMessage(error)}`); }
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
}

async function prepareLaunchdDirectories(target: InstanceTarget, deps: BackgroundDeps): Promise<void> {
  // launchd will not create the log file's parent directory, so make both dirs
  // before writing the plist that references them.
  await deps.mkdir(dirname(target.paths.logDir));
  await deps.mkdir(target.paths.logDir);
  await deps.mkdir(target.paths.launchAgentsDir);
  // Owner-only log files before bootstrap, so launchd never creates them 0644
  // and the first helper pass has no permission repair (restart) to do.
  for (const path of [target.paths.stdoutPath, target.paths.stderrPath]) await deps.prepareLaunchdLogFile?.(path);
}

function mainPlistForTarget(target: InstanceTarget): string {
  if (target.expectedSnapshot === undefined) {
    throw new Error("A managed LaunchAgent requires an approved background snapshot.");
  }
  if (target.managedRuntimeLaunchProof === undefined) {
    throw new Error("A managed LaunchAgent requires a finalized runtime launch proof.");
  }
  return buildPlistXml({
    label: target.label,
    ...(target.launcherPath === undefined ? {} : { launcherPath: target.launcherPath }),
    nodePath: target.nodePath,
    cliPath: target.cliPath,
    configPath: target.configPath,
    cwd: target.cwd,
    ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
    expectedBackgroundSnapshot: encodeBackgroundSnapshot(target.expectedSnapshot),
    expectedManagedRuntimeLaunch: target.managedRuntimeLaunchProof,
    stdoutPath: target.paths.stdoutPath,
    stderrPath: target.paths.stderrPath,
    environment: target.environment,
  });
}

async function writePlists(
  target: InstanceTarget,
  deps: BackgroundDeps,
  mainXml: string,
  beforeWrite?: (mainXml: string, helperXml: string) => Promise<void>,
): Promise<void> {
  if (target.managedRuntimeLaunchProof === undefined) throw new Error("A managed LaunchAgent requires a finalized runtime launch proof.");
  const agentPath = target.environment.PATH;
  if (agentPath === undefined || agentPath.length === 0) {
    throw new Error("A managed LaunchAgent recovery controller requires the durable worker PATH.");
  }
  const maintenance = maintenancePathsForTarget(target);
  const maintenanceXml = buildLaunchdMaintenancePlistXml({
    label: maintenance.label,
    nodePath: target.nodePath,
    cliPath: launchdMaintenanceEntrypointPathForCli(target.cliPath),
    configPath: target.configPath,
    controllerCliPath: target.controllerCliPath ?? target.cliPath,
    agentCwd: target.cwd,
    agentPath,
    expectedManagedRuntimeLaunch: target.managedRuntimeLaunchProof,
    ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
    // The agent folder may be renamed or removed while its already-running
    // worker still owns log descriptors. Keep the scheduler's cwd in the
    // durable account state tree; its config argument is already absolute.
    cwd: dirname(target.paths.logDir),
    environment: managedLaunchdLogMaintenanceEnvironment(target.environment),
    calendarMinute: launchdMaintenanceCalendarMinute(target.label),
  });
  await beforeWrite?.(mainXml, maintenanceXml);
  await deps.writeFile(target.paths.plistPath, mainXml);
  await deps.writeFile(maintenance.plistPath, maintenanceXml);
}

/**
 * Idempotent: bootstrap when not loaded. A loaded job is always fully removed
 * before bootstrap so launchd cannot retain stale ProgramArguments or env from
 * the previous plist.
 */
async function bootstrapOrRestart(
  target: InstanceTarget,
  deps: BackgroundDeps,
  uid: number,
  poll: PollOptions,
  beforeMainBootout: () => Promise<void>,
  whileStopped: (mainStopProven: boolean, maintenanceWasLoaded: boolean) => Promise<void>,
  options: {
    readonly preserveMaintenanceService?: boolean;
    readonly checkUnattendedActivity?: () => Promise<void>;
    /** Apply: a refused main bootstrap leaves the (proven loaded) replacement helper loaded. */
    readonly keepHelperOnMainRefusal?: boolean;
    /** Apply: immediately before the first launchd change; a throw changes nothing. */
    readonly beforeFirstStop?: () => Promise<void>;
  } = {},
): Promise<LaunchOutcome> {
  const maintenance = maintenancePathsForTarget(target);
  const [service, maintenanceService] = await Promise.all([
    readWorker(target, deps, uid),
    launchdServiceInfo(deps.runner, maintenance.label, uid),
  ]);
  const restarted = service.loaded;
  await options.beforeFirstStop?.();

  // Stop the scheduler first. A helper that is already running either holds
  // this lifecycle lock (so the controller could not enter) or is waiting to
  // acquire it; bootout plus PID death prevents a post-stop resurrection.
  if (options.preserveMaintenanceService !== true) {
    const maintenanceStopped = await unloadLaunchdService(
      maintenance.label,
      maintenanceService,
      uniquePids([maintenanceService.pid]),
      deps,
      uid,
      poll,
    );
    if (!maintenanceStopped.ok) {
      return { ok: false, restarted, failure: maintenanceStopped.failure };
    }
  }

  let mainStopProven = false;
  if (service.loaded) {
    const oldSources = await findInstances(target, deps);
    const oldPids = uniquePids([
      service.pid,
      // A cleanly stopped manifest can outlive its process long enough for the OS
      // to reuse that pid for unrelated work. It is historical evidence, not an
      // ownership claim, so never wait for its recycled pid during restart.
      ...oldSources
        .filter((source) => source.health !== "stopped")
        .map((source) => source.pid),
    ]);
    // Outside unloadLaunchdService: a deferral is not a failed bootout.
    // The only caller that can defer (scheduled reconciliation) always sets
    // preserveMaintenanceService, so it has not unloaded its helper here.
    await options.checkUnattendedActivity?.();
    const mainStopped = await unloadLaunchdService(
      target.label,
      service,
      oldPids,
      deps,
      uid,
      poll,
      beforeMainBootout,
      options.preserveMaintenanceService === true ? workerOptions(target, deps) : explicitWorkerStopOptions(target, deps),
    );
    if (!mainStopped.ok) {
      const restoreFailure = options.preserveMaintenanceService === true
        ? undefined
        : await restoreMaintenanceDefinition(
            maintenanceService.loaded,
            maintenance,
            deps,
            uid,
            poll,
          );
      return {
        ok: false,
        restarted: true,
        failure: restoreFailure === undefined
          ? mainStopped.failure
          : lifecycleFailure(
              mainStopped.failure,
              `scheduled maintenance restoration failed: ${maintenanceErrorMessage(restoreFailure)}`,
            ),
      };
    }
    mainStopProven = true;
  }

  await whileStopped(mainStopProven, maintenanceService.loaded);

  if (options.preserveMaintenanceService !== true) {
    const maintenanceBooted = await bootstrap(deps.runner, maintenance.plistPath, uid);
    const maintenanceLoaded = await pollUntil(
      deps,
      poll,
      async () => await isLoaded(deps.runner, maintenance.label, uid),
    );
    if (!maintenanceLoaded) {
      return {
        ok: false,
        restarted,
        failure: lifecycleFailure(maintenanceBooted, "scheduled recovery controller did not report loaded"),
      };
    }
  }

  const booted = await bootstrap(deps.runner, target.paths.plistPath, uid);
  if (booted.code === 0 || (await isLoaded(deps.runner, target.label, uid))) {
    return { ok: true, restarted };
  }
  if (options.preserveMaintenanceService === true) {
    return {
      ok: false,
      restarted,
      failure: lifecycleFailure(booted, "main service did not load; scheduled recovery remains loaded for retry"),
    };
  }
  if (options.keepHelperOnMainRefusal === true) {
    return {
      ok: false,
      restarted,
      failure: lifecycleFailure(booted, "main service did not load; its recovery helper and the new definitions were kept for retry"),
      helperKeptAfterMainRefusal: true,
    };
  }
  const maintenanceServiceAfterFailure = await launchdServiceInfo(deps.runner, maintenance.label, uid);
  const maintenanceRemoval = await unloadLaunchdService(
    maintenance.label,
    maintenanceServiceAfterFailure,
    uniquePids([maintenanceServiceAfterFailure.pid]),
    deps,
    uid,
    poll,
  );
  return {
    ok: false,
    restarted,
    failure: lifecycleFailure(
      booted,
      maintenanceRemoval.ok
        ? "main service did not load; scheduled maintenance was unloaded"
        : `main service did not load; scheduled maintenance cleanup failed: ${maintenanceErrorMessage(maintenanceRemoval.failure)}`,
    ),
  };
}

function maintenancePathsForTarget(target: BackgroundLifecycleTarget): {
  readonly label: string;
  readonly plistPath: string;
} {
  const label = deriveLaunchdMaintenanceLabel(target.label);
  return { label, plistPath: resolve(target.paths.launchAgentsDir, `${label}.plist`) };
}

async function restoreMaintenanceDefinition(
  wasLoaded: boolean,
  maintenance: { readonly label: string; readonly plistPath: string },
  deps: BackgroundDeps,
  uid: number,
  poll: PollOptions,
): Promise<LaunchctlResult | undefined> {
  if (!wasLoaded) return undefined;
  const restored = await bootstrap(deps.runner, maintenance.plistPath, uid);
  const returned = await pollUntil(
    deps,
    poll,
    async () => await isLoaded(deps.runner, maintenance.label, uid),
  );
  if (returned) return undefined;
  return lifecycleFailure(restored, "scheduled maintenance did not return after the main stop failed");
}

async function findOwnershipConflict(
  target: InstanceTarget,
  deps: BackgroundDeps,
  uid: number,
  explicit: boolean,
): Promise<string | undefined> {
  const [service, sources] = await Promise.all([
    readWorker(target, deps, uid),
    findInstances(target, deps),
  ]);
  const live = liveTracePids(sources, deps);
  if (await jobOwnsLiveTracePids(service, live, deps, uid, explicit)) return undefined;
  return `live matching trace pid(s) ${live.join(", ")} are not owned by a live ${target.label} launchd job`;
}

function liveTracePids(sources: readonly TraceSourceListItem[], deps: BackgroundDeps): number[] {
  return uniquePids(sources.filter((source) => source.health !== "stopped" && source.pid !== undefined
    && deps.isAlive(source.pid)).map((source) => source.pid));
}

async function jobOwnsLiveTracePids(service: Awaited<ReturnType<typeof readWorker>>, pids: readonly number[],
  deps: BackgroundDeps, uid: number, explicit: boolean): Promise<boolean> {
  if (pids.length === 0) return true;
  if (!service.loaded) return false;
  if (service.workerPid !== undefined && deps.isAlive(service.workerPid)) return pids.every((pid) => pid === service.workerPid);
  // Only for explicit control of a historical/unrecognized job. Same-group
  // trace writers are waited on, never promoted to readiness or trust.
  if (!explicit || service.form !== undefined || service.pid === undefined || !deps.isAlive(service.pid)) return false;
  const others = pids.filter((pid) => pid !== service.pid);
  return others.length === 0 || await (deps.probeProcessGroup ?? probeLaunchdProcessGroup)(service.pid, others, uid);
}

export async function stopBackground(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll: PollOptions = DEFAULT_CONTROL_POLL,
): Promise<number> {
  const release = await deps.acquireLifecycleLock(target);
  if (release === undefined) {
    deps.stderr(ui.errorLine(`Another lifecycle command is already active for ${target.label}.`));
    deps.stderr(ui.hint("The LaunchAgent plist was preserved. Wait for that command to finish, then retry."));
    return 1;
  }
  const finishSignals = deferLifecycleSignals();
  try {
    await recoverLifecycleArtifacts(target, deps);
    const code = await stopBackgroundUnlocked(target, deps, poll);
    if (code === 0) await deps.invalidateApprovedSnapshots?.(target);
    return code;
  } finally {
    await release().catch((error: unknown) => {
      deps.stderr(ui.errorLine(
        `Could not release lifecycle lock for ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
      ));
    });
    finishSignals();
  }
}

async function recoverLifecycleArtifacts(target: InstanceTarget, deps: BackgroundDeps): Promise<void> {
  await deps.sweepLifecycleArtifacts?.(target).catch((error: unknown) => {
    reportLifecycleException(target, deps, "sweep abandoned launcher recovery state", error);
  });
}

async function stopBackgroundUnlocked(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll: PollOptions,
  writers?: LaunchdWriterHistory,
): Promise<number> {
  let releaseSharedLogLock: (() => Promise<void>) | undefined;
  try {
    releaseSharedLogLock = await acquireSharedLaunchdLogLock(target, deps, "interactive");
  } catch (error) {
    reportLifecycleException(target, deps, "acquire the shared launchd-log mutation lock", error);
    return 1;
  }
  if (releaseSharedLogLock === undefined) {
    deps.stderr(ui.errorLine(
      "Shared launchd-log maintenance is still active for another agent on this account.",
    ));
    return 1;
  }
  try {
    return await stopBackgroundWithSharedLogLock(target, deps, poll, writers);
  } finally {
    await releaseSharedLogLock().catch((error: unknown) => {
      deps.stderr(ui.errorLine(
        `Could not release the shared launchd-log mutation lock for ${target.label}: ${error instanceof Error ? error.message : String(error)}`,
      ));
    });
  }
}

async function stopBackgroundWithSharedLogLock(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll: PollOptions,
  writers?: LaunchdWriterHistory,
): Promise<number> {
  const uid = deps.getuid();
  const maintenance = maintenancePathsForTarget(target);
  const existing = await findInstances(target, deps);
  const [service, maintenanceService] = await Promise.all([
    readWorker(target, deps, uid),
    launchdServiceInfo(deps.runner, maintenance.label, uid),
  ]);
  let maintenanceIntent: LaunchdLogMaintenanceIntent | undefined;
  try {
    maintenanceIntent = await deps.readLaunchdLogMaintenanceIntent(target.paths);
  } catch (error) {
    deps.stderr(ui.errorLine(`Failed to inspect pending launchd-log maintenance for ${target.label}.`));
    deps.stderr(ui.style.dim(error instanceof Error ? error.message : String(error)) + "\n");
    return 1;
  }
  if ((maintenanceIntent?.phase === "stopping" || maintenanceIntent?.phase === "restoring") && !service.loaded) {
    deps.stderr(ui.errorLine(
      `Refusing to erase interrupted launchd-log maintenance for ${target.label} without stopped-writer proof.`,
    ));
    deps.stderr(ui.hint("Confirm the prior worker is gone, then restore or remove the owner-private maintenance marker explicitly."));
    return 1;
  }
  const tracePids = liveTracePids(existing, deps);
  if (!await jobOwnsLiveTracePids(service, tracePids, deps, uid, true)) {
    deps.stderr(ui.errorLine(
      `Refusing to stop ${target.label}: matching live trace pid(s) ${tracePids.join(", ")} are not owned by that launchd job.`,
    ));
    deps.stderr(ui.hint("The LaunchAgent plist was preserved. Stop the unmanaged process explicitly, then retry."));
    return 1;
  }

  const maintenanceStopped = await unloadLaunchdService(
    maintenance.label,
    maintenanceService,
    uniquePids([maintenanceService.pid]),
    deps,
    uid,
    poll,
  );
  if (!maintenanceStopped.ok) {
    deps.stderr(ui.errorLine(`Failed to stop scheduled log maintenance for ${target.label}.`));
    const detail = (maintenanceStopped.failure.stderr || maintenanceStopped.failure.stdout).trim();
    if (detail.length > 0) deps.stderr(ui.style.dim(detail) + "\n");
    deps.stderr(ui.hint("Both LaunchAgent plists were preserved. Retry stop after the maintenance helper exits."));
    return 1;
  }

  const ownedPids = uniquePids([service.pid, ...tracePids]);
  const mainStopped = await unloadLaunchdService(
    target.label,
    service,
    ownedPids,
    deps,
    uid,
    poll,
    async () => {
      const stoppedIntent = maintenanceIntent;
      if (stoppedIntent?.phase === "stopped") {
        maintenanceIntent = await deps.markLaunchdLogMaintenanceStopping(target.paths, stoppedIntent);
      }
    },
    explicitWorkerStopOptions(target, deps),
    writers,
  );
  if (!mainStopped.ok) {
    const result = mainStopped.failure;
    const maintenanceRestoreFailure = await restoreMaintenanceDefinition(
      maintenanceService.loaded,
      maintenance,
      deps,
      uid,
      poll,
    );
    deps.stderr(ui.errorLine(
      `Failed to prove ${target.label} stopped${result?.code === undefined || result.code === 0 ? "" : ` (launchctl bootout exited ${result.code})`}.`,
    ));
    const detail = (result?.stderr || result?.stdout || "").trim();
    if (detail.length > 0) {
      deps.stderr(ui.style.dim(detail) + "\n");
    }
    if (maintenanceRestoreFailure !== undefined) {
      deps.stderr(ui.style.yellow(
        `Scheduled log maintenance also could not be restored: ${maintenanceErrorMessage(maintenanceRestoreFailure)}`,
      ) + "\n");
    }
    deps.stderr(ui.hint("Both LaunchAgent plists were preserved so the service remains recoverable. Inspect status/logs and retry."));
    return 1;
  }

  try {
    // Explicit stop cancels any interrupted maintainer's restore authority
    // only after both jobs and every observed pid are proven gone.
    if (maintenanceIntent?.phase === "stopping" || maintenanceIntent?.phase === "restoring") {
      maintenanceIntent = await deps.markLaunchdLogMaintenanceStopped(target.paths, maintenanceIntent);
    }
    await deps.clearLaunchdLogMaintenanceIntent(target.paths, maintenanceIntent);
    await deps.removeLaunchdLogMonitorStatus?.(target);
    await clearLaunchdSnapshotRefusal(target.label, target.paths);
  } catch (error) {
    deps.stderr(ui.errorLine(`Failed to clear pending launchd-log state for ${target.label}.`));
    deps.stderr(ui.style.dim(error instanceof Error ? error.message : String(error)) + "\n");
    deps.stderr(ui.hint("Both LaunchAgent plists were preserved; retry stop after the owner-private marker is inspectable."));
    return 1;
  }

  // Remove both definitions only after the helper and worker are unloaded and
  // every observed PID is dead. The helper can never resurrect a stopped job.
  await deps.rm(maintenance.plistPath);
  await deps.rm(target.paths.plistPath);
  for (const source of existing) await maybeUnlinkDeadManifest(target, deps, source);

  deps.stdout(
    service.loaded
      ? `${ui.badge("ok")}${ui.style.bold(`Stopped ${target.label}`)} and removed its LaunchAgent.\n`
      : `${ui.style.dim(`${target.label} was not running; removed its LaunchAgent if present.`)}\n`,
  );
  deps.stdout(ui.keyValue([["config", target.configPath]]));
  return 0;
}

export async function tailLogs(target: InstanceTarget, deps: BackgroundDeps, options: LogOptions): Promise<number> {
  const args = [
    "-n",
    String(options.lines),
    ...(options.follow ? ["-F"] : []),
    target.paths.stderrPath,
    target.paths.stdoutPath,
  ];
  return await deps.spawnTail(args);
}

export async function pollInstanceReady(
  target: InstanceTarget,
  deps: BackgroundDeps,
  options: ReadyPollOptions,
): Promise<TraceSourceListItem | undefined> {
  const deadline = deps.now() + options.timeoutMs;
  for (;;) {
    const service = await readWorker(target, deps, deps.getuid());
    options.observeWriter?.(service);
    if (service.loaded && service.workerPid !== undefined && deps.isAlive(service.workerPid)) {
      const matches = await findInstances(target, deps);
      const match = matches.find((source) => source.pid === service.workerPid);
      if (match !== undefined
        && isReady(match)
        && await readLaunchdStartupRefusal(target.label, target.paths) === undefined
        && startedAtMs(match) >= options.sinceMs
        && snapshotMetadataMatches(match, target.expectedSnapshot)
        && await snapshotStillMatches(target, deps)) {
        return match;
      }
    }
    if (deps.now() >= deadline) {
      return undefined;
    }
    await deps.sleep(options.intervalMs);
  }
}

async function readyTriggerInputsMatch(source: TraceSourceListItem, expected: string, target: InstanceTarget): Promise<boolean> {
  if (source.pid === undefined) return false;
  const snapshot = backgroundSnapshotFromMetadata(source.metadata);
  return snapshot !== undefined && await loadedTriggerProofMatches(snapshot, { pid: source.pid, startedAt: source.startedAt },
    expected, dirname(dirname(target.paths.logDir)));
}

async function snapshotStillMatches(target: InstanceTarget, deps: BackgroundDeps): Promise<boolean> {
  if (target.expectedSnapshot === undefined) return true;
  const capture = deps.captureSnapshot ?? captureTargetSnapshot;
  try {
    return sameBackgroundCoreSnapshot(await capture(target), target.expectedSnapshot);
  } catch {
    return false;
  }
}

async function captureTargetSnapshot(target: InstanceTarget): Promise<BackgroundSnapshot> {
  return await captureBackgroundSnapshot({
    cwd: target.cwd,
    configPath: target.configPath,
    ...(target.envFile === undefined ? {} : { envFile: target.envFile }),
    env: target.configurationEnvironment,
  });
}

function snapshotMetadataMatches(
  source: TraceSourceListItem,
  expected: BackgroundSnapshot | undefined,
): boolean {
  if (expected === undefined) return true;
  const actual = backgroundSnapshotFromMetadata(source.metadata);
  return actual !== undefined && sameBackgroundCoreSnapshot(actual, expected);
}

async function maybeUnlinkDeadManifest(
  target: InstanceTarget,
  deps: BackgroundDeps,
  existing: TraceSourceListItem | undefined,
): Promise<void> {
  // Only clean up a manifest whose process is already gone; a worker that is
  // still shutting down will mark its own manifest stopped.
  if (existing?.pid === undefined || deps.isAlive(existing.pid)) {
    return;
  }
  await deps.rm(resolve(target.registryDir, `${existing.sourceId}.json`));
}

async function cleanUpUnreadyBackground(
  target: InstanceTarget,
  deps: BackgroundDeps,
  poll: PollOptions,
  options: BackgroundReadyInternalOptions,
  writers: LaunchdWriterHistory,
): Promise<boolean> {
  try {
    if (options.preserveDefinitionsOnFailure === true) {
      const uid = deps.getuid();
      const [service, sources] = await Promise.all([
        readWorker(target, deps, uid),
        findInstances(target, deps),
      ]);
      const liveTracePids = uniquePids(sources
        .filter((source) => source.health !== "stopped"
          && source.pid !== undefined
          && deps.isAlive(source.pid))
        .map((source) => source.pid));
      if (liveTracePids.some((pid) => pid !== service.workerPid)) return false;
      const stopped = await unloadLaunchdService(
        target.label,
        service,
        uniquePids([service.pid, ...liveTracePids]),
        deps,
        uid,
        poll,
        undefined,
        workerOptions(target, deps),
        writers,
      );
      return stopped.ok;
    }
    return await stopBackgroundUnlocked(target, { ...deps, stdout: () => undefined }, poll, writers) === 0;
  } catch (error) {
    deps.stderr(ui.errorLine(
      `Failed while trying to stop the unready LaunchAgent: ${error instanceof Error ? error.message : String(error)}`,
    ));
    return false;
  }
}

function workerOptions(target: BackgroundLifecycleTarget, deps: Pick<BackgroundDeps, "probeLauncher">) {
  return { home: dirname(dirname(target.paths.logDir)), ...(deps.probeLauncher === undefined ? {} : { probe: deps.probeLauncher }) };
}

function explicitWorkerStopOptions(target: BackgroundLifecycleTarget, deps: BackgroundDeps) {
  return { ...workerOptions(target, deps), onUnrecognized: () => deps.stderr(ui.hint(
    `Unrecognized cached worker definition for ${target.label}; controlling it by the launchd service PID only.`,
  )) };
}

async function readWorker(target: BackgroundLifecycleTarget, deps: BackgroundDeps, uid: number) {
  return await launchdWorkerInfo(deps.runner, target.label, uid, workerOptions(target, deps));
}
