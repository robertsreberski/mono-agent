import type { LaunchdWorkerServiceInfo } from "../launchd/launchd-worker.js";
import type { PrepareLaunchdLauncher } from "../launchd/launcher-bundle.js";
import type { ProbeLaunchdLauncher, ProbeLaunchdProcessGroup } from "../launchd/launcher-process.js";
import type { listRecordedRuns, listTraceSources, TraceSourceListItem } from "@mono-agent/observability";

import type { ApprovedBackgroundSnapshotBinding } from "./approved-background-snapshot.js";
import type { MaintenanceActivityRequest } from "../launchd/launchd-maintenance-activity.js";
import type { LaunchctlResult, LaunchctlRunner, LaunchdPaths } from "../launchd/launchd.js";
import type { LaunchdLogInspection, LaunchdLogMaintenanceIntent } from "../launchd/launchd-logs.js";
import type {
  ManagedBackgroundRuntime,
  ManagedBackgroundRuntimeInput,
  ManagedRuntimeAdditionalPackage,
  ManagedRuntimeLaunchVerification,
  ManagedRuntimeSourceIdentity,
} from "../managed-runtime/types.js";
import type { CheckoutSourceCheck } from "../update/maintenance-source.js";
import type { BackgroundSnapshot } from "./background-snapshot.js";
import type { OwnerPrivateLock } from "../../durable-state/owner-private-lock.js";
import type {
  BackgroundLifecycleTarget,
  BackgroundLockAcquireOptions,
} from "../launchd/launchd-lifecycle-lock.js";
import type { PollOptions } from "./background-lifecycle-utils.js";

/**
 * Background-service orchestration for the mono-agent CLI. The interactive
 * control commands never talk to the worker directly: they derive a stable
 * launchd label + the trace-source registry location from the resolved config
 * path, drive `launchctl`, and read the worker's published manifest to learn
 * when it is up and what to print.
 */

export interface BackgroundCliArgs {
  readonly configPath?: string;
  readonly envFile?: string;
}

export interface InstanceTarget {
  readonly launcherPath?: string;
  readonly cwd: string;
  readonly configPath: string;
  readonly label: string;
  readonly registryDir: string;
  /**
   * Machine-wide registry that holds the worker's best-effort manifest mirror
   * when `registryDir` differs from it. A relative `traceability.registryDir`
   * is resolved against the caller's cwd, so a control command run outside the
   * agent folder finds the worker only through this mirror. Read by
   * `status` only; lifecycle commands never act on mirror entries.
   */
  readonly mirrorRegistryDir?: string;
  readonly staleAfterMs: number;
  readonly paths: LaunchdPaths;
  readonly nodePath: string;
  readonly cliPath: string;
  /** Mutable controller CLI retained only as inert runtime-installation input. */
  readonly controllerCliPath?: string;
  readonly envFile?: string;
  /**
   * Transient effective config environment reconstructed by the controller.
   * It may contain secrets: never serialize, log, or materialize it in launchd.
   */
  readonly configurationEnvironment: Readonly<Record<string, string | undefined>>;
  readonly environment: Readonly<Record<string, string>>;
  /** Exact wizard/approval snapshot this launch is allowed to claim ready. */
  readonly expectedSnapshot?: BackgroundSnapshot;
  /** Opaque proof that the selected managed runtime was finalized and verified. */
  readonly managedRuntimeLaunchProof?: string;
}

export interface ResolveInstanceTargetInput {
  readonly args: BackgroundCliArgs;
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  /** Absolute path to the running cli.js, baked into the plist. */
  readonly cliPath: string;
}

export interface BackgroundDeps {
  readonly prepareLauncher?: PrepareLaunchdLauncher;
  readonly probeLauncher?: ProbeLaunchdLauncher;
  readonly probeProcessGroup?: ProbeLaunchdProcessGroup;
  /** One fixed-text checkout guard diagnostic, independent of worker log descriptors. */
  readonly logCheckoutSourceSkip?: (message: string) => Promise<void>;
  readonly maintenanceNotNeeded?: () => Promise<void>;
  readonly maintenanceCompleted?: () => Promise<void>;
  readonly clearMaintenanceDeferral?: (target: BackgroundLifecycleTarget) => Promise<void>;
  readonly unattendedLogStop?: (request: MaintenanceActivityRequest) => Promise<boolean>;
  readonly allowUnattendedStop?: (target: BackgroundLifecycleTarget, request: MaintenanceActivityRequest) => Promise<boolean>;
  readonly runner: LaunchctlRunner;
  readonly getuid: () => number;
  readonly currentPid: () => number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly listRecordedRuns: typeof listRecordedRuns;
  readonly listTraceSources: typeof listTraceSources;
  readonly writeFile: (path: string, data: string) => Promise<void>;
  readonly mkdir: (path: string) => Promise<void>;
  /** Create a missing launchd log file owner-only before bootstrap (default: real filesystem; absent in unit fakes). */
  readonly prepareLaunchdLogFile?: (path: string) => Promise<void>;
  readonly rm: (path: string) => Promise<void>;
  /** Read an owner-private LaunchAgent plist (undefined when absent); default: the real filesystem. */
  readonly readLaunchdPlist?: (path: string) => Promise<string | undefined>;
  readonly inspectLaunchdLogs: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
  ) => Promise<LaunchdLogInspection>;
  readonly rotateStoppedLaunchdLogs: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
  ) => Promise<void>;
  readonly readLaunchdLogMaintenanceIntent: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
  ) => Promise<LaunchdLogMaintenanceIntent | undefined>;
  readonly beginLaunchdLogMaintenanceIntent: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
    intent: LaunchdLogMaintenanceIntent,
  ) => Promise<void>;
  readonly markLaunchdLogMaintenanceStopped: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
    expected: LaunchdLogMaintenanceIntent,
  ) => Promise<LaunchdLogMaintenanceIntent>;
  readonly markLaunchdLogMaintenanceRestoring: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
    expected: LaunchdLogMaintenanceIntent,
  ) => Promise<LaunchdLogMaintenanceIntent>;
  readonly markLaunchdLogMaintenanceStopping: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
    expected: LaunchdLogMaintenanceIntent,
  ) => Promise<LaunchdLogMaintenanceIntent>;
  readonly clearLaunchdLogMaintenanceIntent: (
    paths: Pick<LaunchdPaths, "logDir" | "stdoutPath" | "stderrPath">,
    expected?: LaunchdLogMaintenanceIntent,
  ) => Promise<void>;
  readonly removeLaunchdLogMonitorStatus?: (target: BackgroundLifecycleTarget) => Promise<void>;
  /** Read and fingerprint the exact owner-private plist without mutating it. */
  readonly verifyLaunchdPlist: (path: string) => Promise<string>;
  /** True when a pid is still alive (or alive but owned by another user). */
  readonly isAlive: (pid: number) => boolean;
  /** Install/verify an immutable CLI outside npm/npx's disposable cache. */
  readonly ensureManagedRuntime: (input: ManagedBackgroundRuntimeInput) => Promise<ManagedBackgroundRuntime>;
  /** Inspect mutable source as inert bytes; never execute it. */
  readonly inspectManagedRuntimeSourceIdentity: (cliPath: string) => Promise<ManagedRuntimeSourceIdentity>;
  /** Verify the exact private closure and proof persisted in the loaded worker. */
  readonly verifyManagedRuntimeLaunch: (
    input: { readonly currentCliPath: string; readonly launchProof: string },
  ) => Promise<ManagedRuntimeLaunchVerification>;
  /** Resolve config-selected plugin-tier packages before the disposable source can disappear. */
  readonly resolveManagedRuntimePackages?: (
    target: InstanceTarget,
  ) => Promise<readonly ManagedRuntimeAdditionalPackage[]>;
  /** Fail closed when another lifecycle command owns this config label. */
  readonly acquireLifecycleLock: (
    target: BackgroundLifecycleTarget,
    options?: BackgroundLockAcquireOptions,
  ) => Promise<(() => Promise<void>) | undefined>;
  /** Hold KeepAlive respawns until the replacement runtime and plist are committed. */
  readonly acquireRuntimePublicationBarrier?: (target: BackgroundLifecycleTarget) => Promise<OwnerPrivateLock | undefined>;
  readonly resolveApprovedSnapshot?: (binding: ApprovedBackgroundSnapshotBinding) => BackgroundSnapshot;
  readonly sweepLifecycleArtifacts?: (target: BackgroundLifecycleTarget) => Promise<void>;
  readonly parkApprovedSnapshots?: (target: BackgroundLifecycleTarget, rollback: import("./approved-background-snapshot.js").ApprovalRollbackDefinitions) => Promise<import("./approved-background-snapshot.js").ParkedStartupApprovals | undefined>;
  readonly acquireStoppedWorkerLease?: (target: InstanceTarget) => Promise<{ release(): Promise<void> } | undefined>;
  readonly invalidateApprovedSnapshots?: (target: BackgroundLifecycleTarget) => Promise<void>;
  readonly captureSnapshot?: (target: InstanceTarget) => Promise<BackgroundSnapshot>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Run `tail` with inherited stdio; resolves with its exit code. */
  readonly spawnTail: (args: readonly string[]) => Promise<number>;
}

export interface ReadyPollOptions extends PollOptions {
  readonly observeWriter?: (info: LaunchdWorkerServiceInfo) => void;
  /** Only accept a worker that started at or after this time (restart safety). */
  readonly sinceMs: number;
}

export type BackgroundLaunchAction = "started" | "restarted";

export type BackgroundLaunchResult =
  | {
      readonly ok: true;
      readonly action: BackgroundLaunchAction;
      /** The fresh, authoritative worker trace that proved startup complete. */
      readonly source: TraceSourceListItem;
    }
  | {
      readonly ok: false;
      readonly action: "start" | "restart";
      readonly reason: "runtime" | "source-blocked" | "snapshot" | "preparation" | "ownership" | "deferred-busy" | "shared-contention" | "launchctl" | "readiness" | "timeout" | "superseded";
    };

export interface LaunchdControllerOptions {
  /** False when checkout adoption is blocked or the original CLI is unavailable; target uses the helper CLI. */
  readonly sourceAvailable: boolean;
  readonly checkoutSource?: {
    readonly fingerprint: string;
    readonly readCheckout: () => Promise<CheckoutSourceCheck>;
    readonly privateCliPath: string;
  };
  readonly controlPoll?: PollOptions;
  readonly readinessPoll?: PollOptions;
  /** Full structural validation, invoked only after fast proof identifies recovery work. */
  readonly recoveryPreflight?: () => Promise<number>;
}

export interface BackgroundReadyInternalOptions {
  /** Explicit force restart mutates the session state after the writer stops. */
  readonly whileStopped?: () => Promise<void>;
  readonly unattendedMaintenance?: MaintenanceActivityRequest;
  readonly checkoutRecovery?: NonNullable<LaunchdControllerOptions["checkoutSource"]> & {
    readonly upgradeOnly: boolean;
  };
  /** Recovery helpers cannot boot out and wait for their own launchd process. */
  readonly preserveMaintenanceService?: boolean;
  /** Scheduled recovery keeps both definitions so the calendar schedule can retry. */
  readonly preserveDefinitionsOnFailure?: boolean;
  /**
   * Update apply only: a failure after the stop never leaves both jobs
   * unloaded. Before the main bootstrap (stopped-window log pass, plist
   * write, helper bootstrap) the previous pair is restored byte for byte and
   * reloaded as it was, with proof each is loaded again. A refused main
   * bootstrap keeps the replacement helper (proven loaded) with the coherent
   * replacement definitions, so the next update (or the helper) can retry.
   */
  readonly restorePriorPairOnFailure?: boolean;
  /** Helpers defer immediately; interactive lifecycle commands wait visibly. */
  readonly sharedLockMode?: "automatic" | "interactive";
  /**
   * Update apply only: re-proves, under this agent's lifecycle lock and before
   * anything is staged or stopped, that the service is still the one that was
   * planned (owner, loaded state, definition). A reason ends the lifecycle
   * with `superseded` and no change.
   */
  readonly verifyUnchanged?: () => Promise<string | undefined>;
  /**
   * Update apply only: called under the lifecycle lock immediately before the
   * first launchd or definition change (the helper's bootout), after the
   * snapshot re-check, runtime staging and launcher preparation. If it
   * throws, nothing is stopped or written.
   */
  readonly beforeFirstStop?: () => Promise<void>;
  /**
   * Update apply only: called with the replacement main and helper plists
   * immediately before they are written (the service is stopped). If it
   * throws, nothing is written and the previous pair is restored.
   */
  readonly beforeDefinitionsWritten?: (mainXml: string, helperXml: string) => Promise<void>;
  /**
   * Update apply only: wait up to this long for the lifecycle lock (a
   * recovery helper's pass holds it briefly) instead of refusing at once.
   */
  readonly lifecycleLockWaitMs?: number;
  /**
   * Update apply only: path-free milestones of this restart for the
   * updater's advisory progress. A throwing observer is ignored; it never
   * changes the lifecycle.
   */
  readonly onApplyStep?: (step: BackgroundApplyStep) => void;
}

/** What a restart is doing now: staging or verifying the runtime, replacing the worker, or waiting for it to report ready. */
export type BackgroundApplyStep = "verifying-runtime" | "replacing" | "waiting-ready";

export type LaunchOutcome =
  | { readonly ok: true; readonly restarted: boolean }
  | {
    readonly ok: false; readonly restarted: boolean; readonly failure: LaunchctlResult;
    /** The replacement helper is loaded and both new definitions are published; only the main bootstrap was refused. */
    readonly helperKeptAfterMainRefusal?: true;
  };

export interface StatusBackgroundOptions {
  readonly json?: boolean;
}

export interface LogOptions {
  readonly follow: boolean;
  readonly lines: number;
}
