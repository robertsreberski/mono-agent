import type { SettingsTriggerConfigs } from "../setup/settings-trigger-inputs.js";
import type { ManagedSettingsRestartWorker } from "../setup/managed-settings-restart.js";
import type { BuildIdentity } from "@mono-agent/contracts";
import { processBuildIdentity } from "../provenance/build-identity.js";
import { WorkerActivityTracker } from "../durable-state/worker-activity.js";
import { createAgentProviderUsage } from "../providers/provider-usage-scope.js";
import { createAntigravityUsageService, type AntigravityUsageTarget } from "../providers/antigravity-usage.js";
import { createProviderUsageHistoryStore } from "../providers/provider-usage-history.js";
import { createProviderUsageService } from "../providers/provider-usage.js";
// Internal host implementation; `app.ts` remains the stable public facade.
import { resolve } from "node:path";

import type { MonoAgentConfig } from "@mono-agent/config";
import type {
  AgentResponder,
  NotifyDeliveryContext,
  ProcessJobProjection,
} from "@mono-agent/contracts";
import type { TraceSourceHandle, TraceSourceMemoryHealth } from "@mono-agent/observability";
import type { TuiRestartAuthority } from "@mono-agent/channel-operator";
import type { MonoRuntimeLike, RuntimeModelReference } from "@mono-agent/turn/host/types";
import { createSrtSandboxEngine } from "@mono-agent/turn/host/sandbox";
import type { SandboxEngine } from "@mono-agent/turn/host/types";

import type { AppTraceDefaults, PrivateBackgroundRuntimePaths } from "../composition/app-config.js";
import type { createConfiguredMemory } from "../composition/configured-memory.js";
import type { ConfiguredAgentSessionEvent } from "../composition/configured-agent-options.js";
import { resolveChannelDrivers } from "../channels/channels.js";
import type { ChannelDriver, ChannelId, ChannelStatus, MonoAgentAppLogger, RunningChannel } from "../channels/types.js";
import type { NotifyDeliveryResult } from "../channels/types.js";
import type { InteractionBridgeHandle } from "../mcp/interaction-bridge.js";
import type { ContinuationServiceHandle } from "../continuations/continuation-service.js";
import type {
  ContinuationHealthSnapshot,
  ContinuationHistoryRecordResult,
  ContinuationNativeDeliveryResult,
  ContinuationStatusSnapshot,
  ContinuationSynthesisInput,
} from "../continuations/continuations.js";
import type { RunningRituals } from "../memory/memory-rituals.js";
import type { RunningArtifactRetentionScheduler } from "../artifacts/artifact-retention.js";
import type { MemoryRetrievalService } from "../memory/memory-retrieval.js";
import type { RuntimeOptionsExtension } from "../composition/runtime-option-extensions.js";
import type { NotifyDestination } from "../delivery/notify-destinations.js";
import { createSeenNotifyDestinationCache } from "../delivery/seen-conversations.js";
import { MemoryHealthWorkerClient } from "../memory/memory-health-worker-client.js";
import type { BackgroundSnapshot } from "../service/background/background-snapshot.js";
import type { ManagedRuntimeLaunchVerification } from "../service/managed-runtime/types.js";
import { reasonOf, sandboxStatusFromState } from "./app-controller-utils.js";
import * as lifecycleOperations from "./app-controller-lifecycle.js";
import * as traceabilityOperations from "./app-controller-traceability.js";
import * as memory_healthOperations from "./app-controller-memory-health.js";
import * as continuationOperations from "./app-controller-continuation.js";
import * as maintenanceOperations from "./app-controller-maintenance.js";
import * as channelsOperations from "./app-controller-channels.js";
import * as responderOperations from "./app-controller-responder.js";
import * as memoryOperations from "./app-controller-memory.js";
import * as processJobsOperations from "./app-controller-process-jobs.js";
import { assertUniqueProcessJobChannelSchemes } from "../process-jobs/process-job-channel-routing.js";
import type { ProcessJobsServiceHandle } from "../process-jobs/process-jobs-service.js";
import {
  acquireAgentRootOwnership,
  releaseAgentRootOwnershipWhenIdle,
  type AgentRootOwnership,
} from "../durable-state/agent-root-coordinator.js";
import type {
  ProcessJobsRootRegistrationProof,
  ProcessJobsRootRegistrySnapshot,
} from "../process-jobs/process-jobs-root-registry.js";
import type { ProcessJobsSettings } from "../process-jobs/process-jobs-config.js";
import type {
  ProcessJobsProtectionPosture,
  ProcessJobsProtectionStatus,
} from "../process-jobs/process-jobs-protection.js";
import { unsafeProcessJobsProtectionStatus } from "../process-jobs/process-jobs-protection.js";
import type {
  ConfigApplyResult,
  SandboxStatus,
  SessionTraceMetadata,
  TraceabilityStatus,
} from "./app-controller-types.js";
import { createProviderAuthObservationTracker } from "../providers/provider-auth-observations.js";

export type {
  ConfigApplyResult,
  SandboxStatus,
  TraceabilityStatus,
} from "./app-controller-types.js";

/**
 * Outcome of a live config re-apply (`applyConfigChange`). Consumed by callers
 * that trigger a reload and by hosts that surface the result.
 */
export interface MonoAgentAppOptions {
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
  /** Path to mono-agent.config.json; defaults to <cwd>/mono-agent.config.json. */
  readonly configPath?: string;
  /** Trusted reloadable dotenv destination. Omit when the embedding host cannot reload it. */
  readonly dotenvPath?: string;
  /**
   * Optional immutable read source for managed workers. The public app and
   * trace metadata continue to identify `configPath`; every runtime/channel
   * config loader reads this path instead.
   */
  readonly configReadPath?: string;
  /** Internal managed-worker override for exact attested private context/tool files. */
  readonly privateRuntimePaths?: PrivateBackgroundRuntimePaths;
  readonly triggerConfigs?: SettingsTriggerConfigs;
  readonly logger?: MonoAgentAppLogger;
  /** Channel drivers to run. Defaults to every built-in channel. */
  readonly drivers?: readonly ChannelDriver[];
  /** Shared runtime override (testing / advanced composition). */
  readonly runtime?: MonoRuntimeLike;
  /** Sandbox engine override (testing / advanced composition). */
  readonly sandboxEngine?: SandboxEngine;
  readonly traceDefaults?: AppTraceDefaults;
  /** Secret-free proof of the durable files/environment observed by this worker. */
  readonly backgroundSnapshot?: BackgroundSnapshot;
  /** Test seam for exercising the isolated memory-health worker transport. */
  readonly memoryHealthWorkerUrl?: URL;
  /** Test seam for exercising the isolated memory-health request deadline. */
  readonly memoryHealthWorkerTimeoutMs?: number;
  readonly activityTracker?: WorkerActivityTracker;
  readonly restartAuthority?: TuiRestartAuthority;
  readonly canWriteCredentials?: () => boolean;
}

export interface MonoAgentApp {
  readonly configPath: string;
  readonly traceabilityStatus: TraceabilityStatus;
  readonly sandboxStatus: SandboxStatus;
  readonly processJobsProtection?: ProcessJobsProtectionStatus | undefined;
  readonly memoryHealth?: TraceSourceMemoryHealth;
  readonly selectedSkills: readonly string[] | undefined;
  channelStatus(id: ChannelId): ChannelStatus;
  channelStatuses(): ReadonlyMap<ChannelId, ChannelStatus>;
  continuationHealth?(): Promise<ContinuationHealthSnapshot | undefined>;
  listContinuations?(): Promise<readonly ContinuationStatusSnapshot[]>;
  capturedContinuationText?(id: string): Promise<string | undefined>;
  retryContinuation?(id: string, options?: { readonly allowUnknown?: boolean }): Promise<ContinuationStatusSnapshot>;
  cancelContinuation?(id: string): Promise<ContinuationStatusSnapshot>;
  listProcessJobs?(): Promise<readonly ProcessJobProjection[]>;
  getProcessJob?(id: string): Promise<ProcessJobProjection | undefined>;
  cancelProcessJob?(id: string): Promise<ProcessJobProjection>;
  resolveContinuationDelivery?(
    id: string,
    outcome: { readonly kind: "delivered"; readonly deliveryId?: string } | { readonly kind: "not_delivered" } | { readonly kind: "dead_lettered" },
  ): Promise<ContinuationStatusSnapshot>;
  startChannelIfConfigured(id: ChannelId, reason: string): Promise<ChannelStatus>;
  applyConfigChange(reason: string): Promise<ConfigApplyResult>;
  stop(shutdownDeadline?: number): Promise<void>;
}

/**
 * Starts a config-first mono-agent host in `cwd`: traceability first, then every
 * configured channel in parallel. Channels with incomplete config report
 * `waiting_for_config` instead of blocking the rest. The host runs headless;
 * config changes take effect on the next restart.
 */
export async function startMonoAgentApp(options: MonoAgentAppOptions = {}): Promise<MonoAgentApp> {
  return await startMonoAgentAppInternal(options);
}

/** Internal managed-worker entrypoint; deliberately not re-exported by app.ts. */
export async function startVerifiedManagedMonoAgentApp(
  options: MonoAgentAppOptions,
  verification: ManagedRuntimeLaunchVerification,
  managedSettingsRestart?: ManagedSettingsRestartWorker,
): Promise<MonoAgentApp> {
  return await startMonoAgentAppInternal(options, verification, managedSettingsRestart);
}

async function startMonoAgentAppInternal(
  options: MonoAgentAppOptions,
  verification?: ManagedRuntimeLaunchVerification,
  managedSettingsRestart?: ManagedSettingsRestartWorker,
): Promise<MonoAgentApp> {
  const startupStartedAt = performance.now();
  const startupPhases: Record<string, number> = {};
  const measure = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
    const startedAt = performance.now();
    try {
      return await operation();
    } finally {
      startupPhases[phase] = roundedMilliseconds(performance.now() - startedAt);
    }
  };
  const cwd = resolve(options.cwd ?? process.cwd());
  // App startup opts in, but may itself run inside a tool sandbox.
  // The sweep independently checks whether process-namespace visibility is safe.
  const agentRootOwnership = await acquireAgentRootOwnership(cwd, { sweepContext: "host" });
  let controller: MonoAgentAppController | undefined;
  try {
    const configPath = resolve(cwd, options.configPath ?? "mono-agent.config.json");
    const configReadPath = resolve(cwd, options.configReadPath ?? configPath);
    const env = options.env ?? process.env;
    const drivers = options.drivers ?? await measure(
      "driverResolution",
      () => resolveChannelDrivers({ env, cwd, configPath: configReadPath }),
    );
    if (options.drivers !== undefined) startupPhases.driverResolution = 0;
    assertUniqueProcessJobChannelSchemes(drivers);

    controller = new MonoAgentAppController({
      cwd,
      buildIdentity: await processBuildIdentity(verification),
      agentRootOwnership,
      configPath,
      configReadPath,
      ...(options.privateRuntimePaths === undefined ? {} : { privateRuntimePaths: options.privateRuntimePaths }),
      ...(options.triggerConfigs === undefined ? {} : { triggerConfigs: options.triggerConfigs }),
      env,
      drivers,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
      ...(options.sandboxEngine === undefined ? {} : { sandboxEngine: options.sandboxEngine }),
      ...(options.traceDefaults === undefined ? {} : { traceDefaults: options.traceDefaults }),
      ...(options.backgroundSnapshot === undefined ? {} : { backgroundSnapshot: options.backgroundSnapshot }),
      ...(options.dotenvPath === undefined ? {} : { dotenvPath: resolve(cwd, options.dotenvPath) }),
      ...(options.memoryHealthWorkerUrl === undefined ? {} : { memoryHealthWorkerUrl: options.memoryHealthWorkerUrl }),
      ...(options.memoryHealthWorkerTimeoutMs === undefined ? {} : { memoryHealthWorkerTimeoutMs: options.memoryHealthWorkerTimeoutMs }),
      ...(options.activityTracker === undefined ? {} : { activityTracker: options.activityTracker }),
      ...(options.restartAuthority === undefined ? {} : { restartAuthority: options.restartAuthority }),
      ...(options.canWriteCredentials === undefined ? {} : { canWriteCredentials: options.canWriteCredentials }),
      ...(managedSettingsRestart === undefined ? {} : { managedSettingsRestart }),
      trustedRuntimeReadRoots: verification === undefined ? [] : [verification.installRoot],
      ...(verification === undefined ? {} : { verifiedRuntimeProvenanceDetail: verification.provenanceDetail }),
    });
    const startedController = controller;

    const processJobsPreparationStartedAt = performance.now();
    await startedController.prepareProcessJobsProtection("startup:prepare");
    const processJobsPreparationDuration = performance.now() - processJobsPreparationStartedAt;
    await measure("sandbox", () => startedController.refreshSandboxStatus("startup"));
    await measure("traceability", () => startedController.startTraceability("startup"));
    await measure("services", async () => {
      await startedController.startContinuationServiceIfConfigured("startup");
      await startedController.startProcessJobsIfConfigured("startup");
    });
    startupPhases.services = roundedMilliseconds(
      (startupPhases.services ?? 0) + processJobsPreparationDuration,
    );
    await measure(
      "channels",
      () => Promise.all(drivers.map((driver) => startedController.startChannelIfConfigured(driver.id, "startup"))),
    );
    await startedController.activateProcessJobWakes();
    await measure("memoryRituals", () => startedController.startMemoryRitualsIfConfigured("startup"));
    const memoryHealthStartedAt = performance.now();
    await startedController.refreshMemoryHealthAfterLifecycle("startup-complete", () => {
      startupPhases.memoryHealth = roundedMilliseconds(performance.now() - memoryHealthStartedAt);
      startedController.startupTimingValue = {
        durationMs: roundedMilliseconds(performance.now() - startupStartedAt),
        phases: { ...startupPhases },
      };
    });
    return startedController;
  } catch (error) {
    if (controller === undefined) {
      await releaseAgentRootOwnershipWhenIdle(agentRootOwnership).catch(() => undefined);
    } else {
      try {
        await controller.stop();
      } catch (cleanupError) {
        try {
          controller.logger?.warn?.("Mono agent app startup cleanup did not complete cleanly.", {
            reason: reasonOf(cleanupError),
          });
        } catch {
          // A diagnostic sink must not replace the original startup failure.
        }
      }
    }
    throw error;
  }
}

function roundedMilliseconds(value: number): number {
  return Math.max(0, Math.round(value * 10) / 10);
}

interface MonoAgentAppControllerInput {
  readonly cwd: string;
  readonly buildIdentity?: BuildIdentity | undefined;
  readonly agentRootOwnership: AgentRootOwnership;
  readonly configPath: string;
  readonly dotenvPath?: string;
  readonly configReadPath: string;
  readonly privateRuntimePaths?: PrivateBackgroundRuntimePaths;
  readonly triggerConfigs?: SettingsTriggerConfigs;
  readonly env: Record<string, string | undefined>;
  readonly drivers: readonly ChannelDriver[];
  readonly logger?: MonoAgentAppLogger;
  readonly runtime?: MonoRuntimeLike;
  readonly sandboxEngine?: SandboxEngine;
  readonly traceDefaults?: AppTraceDefaults;
  readonly backgroundSnapshot?: BackgroundSnapshot;
  readonly memoryHealthWorkerUrl?: URL;
  readonly memoryHealthWorkerTimeoutMs?: number;
  readonly activityTracker?: WorkerActivityTracker;
  readonly restartAuthority?: TuiRestartAuthority;
  readonly canWriteCredentials?: () => boolean;
  readonly managedSettingsRestart?: ManagedSettingsRestartWorker;
  readonly trustedRuntimeReadRoots: readonly string[];
  /** Launch-verified runtime provenance of a managed worker; console validations reuse it. */
  readonly verifiedRuntimeProvenanceDetail?: string;
}

const DEFAULT_SANDBOX_STATUS: SandboxStatus = sandboxStatusFromState({
  configured: false,
  configuredMode: undefined,
  effective: "off",
  engine: undefined,
  engineAvailable: undefined,
  fallback: undefined,
  fallbackActive: false,
  unsafeAllowHostProcess: false,
});

/** Strict memory audits scan durable state; never run them at sub-second trace-heartbeat cadence. */
const MIN_MEMORY_HEALTH_REFRESH_INTERVAL_MS = 30_000;

export class MonoAgentAppController implements MonoAgentApp {
  readonly configPath: string;
  readonly dotenvPath: string | undefined;
  readonly cwd: string;
  readonly configReadPath: string;
  readonly privateRuntimePaths?: PrivateBackgroundRuntimePaths | undefined;
  readonly triggerConfigs?: SettingsTriggerConfigs | undefined;
  readonly env: Record<string, string | undefined>;
  readonly drivers: readonly ChannelDriver[];
  readonly driversById: ReadonlyMap<ChannelId, ChannelDriver>;
  readonly logger: MonoAgentAppLogger | undefined;
  readonly runtime: MonoRuntimeLike | undefined;
  readonly sandboxEngine: SandboxEngine | undefined;
  readonly traceDefaults: AppTraceDefaults | undefined;
  readonly backgroundSnapshot: BackgroundSnapshot | undefined;
  readonly activityTracker: WorkerActivityTracker;
  readonly restartAuthority: TuiRestartAuthority | undefined;
  readonly canWriteCredentials: (() => boolean) | undefined;
  readonly managedSettingsRestart: ManagedSettingsRestartWorker | undefined;
  readonly trustedRuntimeReadRoots: readonly string[];
  readonly verifiedRuntimeProvenanceDetail: string | undefined;
  readonly buildIdentity: BuildIdentity | undefined;
  readonly agentRootOwnership: AgentRootOwnership;
  private agentRootOwnershipReleased = false;
  private trustedSrtSandboxEngine: SandboxEngine | undefined;
  readonly activeRuntimes: MonoRuntimeLike[] = [];
  readonly statuses = new Map<ChannelId, ChannelStatus>();
  readonly running = new Map<ChannelId, RunningChannel>();
  readonly channelStartGenerations = new Map<ChannelId, symbol>();
  readonly startsInFlight = new Map<ChannelId, Promise<ChannelStatus>>();
  /** Captured at construction (~process start): the cutoff for reclaiming orphaned "running" runs. */
  readonly processStartMs = Date.now();
  staleRunsReconciled = false;
  traceabilityStatusValue: TraceabilityStatus = {
    kind: "disabled",
    reason: "Traceability has not started yet.",
  };
  sandboxStatusValue: SandboxStatus = DEFAULT_SANDBOX_STATUS;
  memoryHealthValue: TraceSourceMemoryHealth = {
    backend: "none",
    status: "unknown",
    checkedAt: new Date().toISOString(),
  };
  memoryHealthRefreshInFlight: Promise<TraceSourceMemoryHealth> | undefined;
  memoryHealthRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  memoryHealthRefreshLoopActive = false;
  memoryHealthRefreshIntervalMs = MIN_MEMORY_HEALTH_REFRESH_INTERVAL_MS;
  /** Monotonic completion time for the current generation's cached full audit. */
  memoryHealthLastCompletedAtMs: number | undefined;
  /** One bounded forced refresh reserved by a due timer tick. */
  memoryHealthRefreshDue = false;
  memoryHealthGeneration = 0;
  readonly memoryHealthWorker: MemoryHealthWorkerClient;
  /** Durable trace fact published only after the full current lifecycle completes. */
  startupCompleted = false;
  startupTimingValue: {
    readonly durationMs: number;
    readonly phases: Readonly<Record<string, number>>;
  } | undefined;
  selectedSkillsValue: readonly string[] | undefined;
  sessionMetadataValue: SessionTraceMetadata | undefined;
  traceSource: TraceSourceHandle | undefined;
  /**
   * Whole-publication single flight. A slow health probe must not let periodic
   * heartbeat ticks build an unbounded promise tail behind it.
   */
  traceRefreshInFlight: Promise<void> | undefined;
  traceRefreshDirty = false;
  traceRefreshLatestReason: string | undefined;
  // Best-effort mirror of `traceSource` into the machine-wide global registry,
  // present only when `shouldMirrorTraceSourceGlobally` gates it on (see
  // `startTraceability`). Kept in lockstep with `traceSource` on every
  // refresh/stop so both manifests describe the same instance identically.
  globalTraceSource: TraceSourceHandle | undefined;
  artifactRetentionScheduler: RunningArtifactRetentionScheduler | undefined;
  artifactRetentionGeneration = 0;
  memoryRituals: RunningRituals | undefined;
  // One shared memory store across all channel responders + the ritual scheduler, so there is a single
  // memory.db handle (not one per channel plus one for rituals). Rebuilt on config reload, closed on stop.
  sharedMemory: Awaited<ReturnType<typeof createConfiguredMemory>> = undefined;
  sharedMemoryRetrieval: MemoryRetrievalService | undefined;
  sharedMemoryBuilt = false;
  sharedMemoryBuild: Promise<Awaited<ReturnType<typeof createConfiguredMemory>>> | undefined;
  configApplyTail: Promise<void> = Promise.resolve();
  stopped = false;
  // Interaction bridge (AskUser + tool progress): lazily started once and shared
  // by every channel. Its master bearer stays app-owned and is never exported
  // through the generic host/process environment.
  interactionBridge: InteractionBridgeHandle | undefined;
  interactionBridgeStart: Promise<InteractionBridgeHandle | undefined> | undefined;
  continuationService: ContinuationServiceHandle | undefined;
  continuationServiceStart: Promise<ContinuationServiceHandle | undefined> | undefined;
  processJobsService: ProcessJobsServiceHandle | undefined;
  processJobsServiceStart: Promise<ProcessJobsServiceHandle | undefined> | undefined;
  processJobsServiceStartFlight: symbol | undefined;
  /** Configured private root; retained even when the durable store cannot open. */
  processJobsStateDir: string | undefined;
  processJobsDegradation: { readonly stateDir: string; readonly reason: string } | undefined;
  processJobsRegistry: ProcessJobsRootRegistrySnapshot | undefined;
  processJobsProtectionPosture: ProcessJobsProtectionPosture | undefined;
  preparedProcessJobs: {
    readonly settings: ProcessJobsSettings;
    readonly workspace: string;
    readonly protectionPosture: ProcessJobsProtectionPosture;
    readonly registration?: ProcessJobsRootRegistrationProof;
  } | undefined;
  readonly loadedChannelConfigs = new Map<ChannelId, unknown>();
  /** One bounded scan cache for artifact-derived native-notify destinations. */
  readonly seenNotifyDestinations = createSeenNotifyDestinationCache();
  /** Shared by operator reads and every channel; no request-scoped vendor caches. */
  private readonly providerUsageServices = new Map<string, ReturnType<typeof createProviderUsageService>>();
  private providerUsageHistory: ReturnType<typeof createProviderUsageHistoryStore> | undefined;
  /** One on-demand `agy usage` cache per agent process, keyed by service HOME and executable; stopped with the controller. */
  private readonly antigravityUsage = createAntigravityUsageService();
  providerUsageFor(config: MonoAgentConfig) {
    const path = config.providers?.piAuthPath ?? "";
    let service = this.providerUsageServices.get(path);
    if (service === undefined) {
      const history = this.providerUsageHistory ??= createProviderUsageHistoryStore({ cwd: this.cwd });
      service = createProviderUsageService({ ...(path ? { path } : {}), outcomes: this.providerAuthObservations, history: history.forScope(path || "default-pi") });
      this.providerUsageServices.set(path, service);
    }
    const target: AntigravityUsageTarget = { config, env: this.env, sandbox: () => channelsOperations.antigravityDiscoverySandbox(this, config) };
    return createAgentProviderUsage({
      config,
      drivers: this.drivers,
      input: { cwd: this.cwd, configPath: this.configReadPath, env: this.env },
      service,
      antigravity: {
        snapshot: () => this.antigravityUsage.snapshot(target),
        refresh: () => this.antigravityUsage.refresh(target),
      },
    });
  }
  /** Process-local proof/failure cache shared by every responder and auth status. */
  readonly providerAuthObservations = createProviderAuthObservationTracker();

  constructor(input: MonoAgentAppControllerInput) {
    this.activityTracker = input.activityTracker ?? new WorkerActivityTracker();
    this.cwd = input.cwd;
    this.agentRootOwnership = input.agentRootOwnership;
    this.configPath = input.configPath;
    this.dotenvPath = input.dotenvPath === undefined ? undefined : resolve(input.cwd, input.dotenvPath);
    if (this.dotenvPath !== undefined && input.backgroundSnapshot !== undefined && this.dotenvPath !== input.backgroundSnapshot.dotenvPath) {
      throw new Error("Reloadable dotenv destination conflicts with the managed startup snapshot.");
    }
    this.configReadPath = input.configReadPath;
    this.privateRuntimePaths = input.privateRuntimePaths;
    this.triggerConfigs = input.triggerConfigs;
    this.env = input.env;
    this.drivers = input.drivers;
    this.driversById = new Map(input.drivers.map((driver) => [driver.id, driver]));
    this.logger = input.logger;
    this.runtime = input.runtime;
    this.sandboxEngine = input.sandboxEngine;
    this.traceDefaults = input.traceDefaults;
    this.backgroundSnapshot = input.backgroundSnapshot;
    this.restartAuthority = input.restartAuthority;
    this.canWriteCredentials = input.canWriteCredentials;
    this.managedSettingsRestart = input.managedSettingsRestart;
    this.memoryHealthWorker = new MemoryHealthWorkerClient({
      ...(input.memoryHealthWorkerUrl === undefined ? {} : { workerUrl: input.memoryHealthWorkerUrl }),
      ...(input.memoryHealthWorkerTimeoutMs === undefined ? {} : { timeoutMs: input.memoryHealthWorkerTimeoutMs }),
    });
    this.trustedRuntimeReadRoots = [...input.trustedRuntimeReadRoots];
    this.verifiedRuntimeProvenanceDetail = input.verifiedRuntimeProvenanceDetail;
    this.buildIdentity = input.buildIdentity;
    for (const driver of input.drivers) {
      this.statuses.set(driver.id, {
        kind: "waiting_for_config",
        reason: `${driver.label} has not been configured yet.`,
      });
    }
  }

  get traceabilityStatus(): TraceabilityStatus {
    return this.traceabilityStatusValue;
  }

  get sandboxStatus(): SandboxStatus {
    return this.sandboxStatusValue;
  }

  get processJobsProtection(): ProcessJobsProtectionStatus | undefined {
    return unsafeProcessJobsProtectionStatus(this.processJobsProtectionPosture);
  }

  get memoryHealth(): TraceSourceMemoryHealth {
    return this.memoryHealthValue;
  }

  get selectedSkills(): readonly string[] | undefined {
    return this.selectedSkillsValue;
  }

  sandboxEngineFor(coreConfig: MonoAgentConfig): SandboxEngine | undefined {
    if (this.processJobsProtectionPosture?.suppressSyntheticSandbox === true) return undefined;
    if (this.sandboxEngine !== undefined) return this.sandboxEngine;
    if (coreConfig.sandbox?.engine !== "srt") return undefined;
    this.trustedSrtSandboxEngine ??= createSrtSandboxEngine({
      trustedReadRoots: this.trustedRuntimeReadRoots,
    });
    return this.trustedSrtSandboxEngine;
  }

  channelStatus(id: ChannelId): ChannelStatus {
    const status = this.statuses.get(id);
    if (status === undefined) {
      return { kind: "disabled", reason: `Channel ${id} is not registered with this app.` };
    }
    return status;
  }

  channelStatuses(): ReadonlyMap<ChannelId, ChannelStatus> {
    return new Map(this.statuses);
  }

  async continuationHealth(): Promise<ContinuationHealthSnapshot | undefined> {
    return await this.continuationService?.health();
  }

  async listContinuations(): Promise<readonly ContinuationStatusSnapshot[]> {
    return await this.continuationService?.list() ?? [];
  }

  async capturedContinuationText(id: string): Promise<string | undefined> {
    return await this.requireContinuationService().capturedText(id);
  }

  async retryContinuation(
    id: string,
    options?: { readonly allowUnknown?: boolean },
  ): Promise<ContinuationStatusSnapshot> {
    return await this.requireContinuationService().retry(id, options);
  }

  async cancelContinuation(id: string): Promise<ContinuationStatusSnapshot> {
    return await this.requireContinuationService().cancel(id);
  }

  async listProcessJobs(): Promise<readonly ProcessJobProjection[]> {
    return await this.processJobsService?.list() ?? [];
  }

  async getProcessJob(id: string): Promise<ProcessJobProjection | undefined> {
    return await this.processJobsService?.get(id);
  }

  async cancelProcessJob(id: string): Promise<ProcessJobProjection> {
    if (this.processJobsService === undefined) throw new Error("Process-job controller is not running.");
    return await this.processJobsService.cancel(id);
  }

  async resolveContinuationDelivery(
    id: string,
    outcome: { readonly kind: "delivered"; readonly deliveryId?: string } | { readonly kind: "not_delivered" } | { readonly kind: "dead_lettered" },
  ): Promise<ContinuationStatusSnapshot> {
    return await this.requireContinuationService().resolveUnknown(id, outcome);
  }

  async applyConfigChange(reason: string): Promise<ConfigApplyResult> { return lifecycleOperations.applyConfigChange(this, reason); }

  async startChannelIfConfigured(id: ChannelId, reason: string): Promise<ChannelStatus> { return lifecycleOperations.startChannelIfConfigured(this, id, reason); }

  async startTraceability(reason: string): Promise<TraceabilityStatus> { return traceabilityOperations.startTraceability(this, reason); }

  async refreshSandboxStatus(reason: string): Promise<SandboxStatus> { return traceabilityOperations.refreshSandboxStatus(this, reason); }

  /**
   * One-shot at startup: a process that crashed mid-run leaves its summary stuck at "running"
   * forever (a ghost run in `status`/observability). Reclaim those — any "running" summary that
   * began before THIS process started — by rewriting them to "interrupted". Gated so a config
   * reload (which re-runs startTraceability) does not repeat the scan. Best-effort: never fatal.
   */
  async reconcileStaleRunsOnce(artifactDir: string): Promise<void> { return traceabilityOperations.reconcileStaleRunsOnce(this, artifactDir); }

  refreshTraceSource(reason: string): Promise<void> { return traceabilityOperations.refreshTraceSource(this, reason); }

  /**
   * Refresh the content-free memory snapshot once for all concurrent trace
   * publishers. The cached value is the only memory state read by synchronous
   * manifest composition; provider/native errors collapse to a closed unknown
   * shape and never escape into registry metadata.
   */
  refreshMemoryHealthSnapshot(reason: string, lifecycleForce = false): Promise<TraceSourceMemoryHealth> { return memory_healthOperations.refreshMemoryHealthSnapshot(this, reason, lifecycleForce); }

  async computeMemoryHealth(): Promise<TraceSourceMemoryHealth> { return memory_healthOperations.computeMemoryHealth(this); }

  startMemoryHealthRefreshLoop(intervalMs: number): void { return memory_healthOperations.startMemoryHealthRefreshLoop(this, intervalMs); }

  scheduleMemoryHealthRefresh(delayOverrideMs?: number): void { return memory_healthOperations.scheduleMemoryHealthRefresh(this, delayOverrideMs); }

  recordMemoryHealthCompletion(generation: number): void { return memory_healthOperations.recordMemoryHealthCompletion(this, generation); }

  refreshMemoryHealthOnTimer(): void { return memory_healthOperations.refreshMemoryHealthOnTimer(this); }

  /**
   * Re-audit after channel responders and the shared memory store have started.
   * The trace source is registered first, so its registration audit can only
   * observe the previous/stopped runtime snapshot. This one lifecycle force is
   * generation-fenced and uses the same health/trace single-flights as timer
   * work; ordinary session and trace events continue to reuse the 30s cache.
   */
  async refreshMemoryHealthAfterLifecycle(reason: string, beforePublish?: () => void): Promise<void> {
    return memory_healthOperations.refreshMemoryHealthAfterLifecycle(this, reason, beforePublish);
  }

  clearMemoryHealthRefreshTimer(): void { return memory_healthOperations.clearMemoryHealthRefreshTimer(this); }

  invalidateMemoryHealthRefresh(): void { return memory_healthOperations.invalidateMemoryHealthRefresh(this); }

  /**
   * Start the interaction bridge once, when a blocking ask tool is allowed by
   * the tool policy, a request-context MCP needs scoped progress, or the operator
   * configured the `interaction` block. The master bearer remains app-owned.
   */
  ensureInteractionBridge(coreConfig: MonoAgentConfig): Promise<InteractionBridgeHandle | undefined> { return continuationOperations.ensureInteractionBridge(this, coreConfig); }

  async stopInteractionBridge(): Promise<void> { return continuationOperations.stopInteractionBridge(this); }

  /** Start one durable continuation service shared by all channel responders. */
  ensureContinuationService(coreConfig: MonoAgentConfig): Promise<ContinuationServiceHandle | undefined> { return continuationOperations.ensureContinuationService(this, coreConfig); }

  async startContinuationServiceIfConfigured(reason: string): Promise<void> { return continuationOperations.startContinuationServiceIfConfigured(this, reason); }

  async stopContinuationService(): Promise<void> { return continuationOperations.stopContinuationService(this); }

  ensureProcessJobsService(): Promise<ProcessJobsServiceHandle | undefined> {
    return processJobsOperations.ensureProcessJobsService(this);
  }

  async startProcessJobsIfConfigured(reason: string): Promise<void> {
    return processJobsOperations.startProcessJobsIfConfigured(this, reason);
  }

  async prepareProcessJobsProtection(reason: string): Promise<void> {
    return processJobsOperations.prepareProcessJobsProtection(this, reason);
  }

  async activateProcessJobWakes(): Promise<void> {
    return processJobsOperations.activateProcessJobWakes(this);
  }

  async stopProcessJobsService(shutdownDeadline?: number): Promise<void> {
    return processJobsOperations.stopProcessJobsService(this, shutdownDeadline);
  }

  requireContinuationService(): ContinuationServiceHandle { return continuationOperations.requireContinuationService(this); }

  async synthesizeContinuation(input: ContinuationSynthesisInput): Promise<{ readonly text: string; readonly actionable?: boolean }> { return continuationOperations.synthesizeContinuation(this, input); }

  continuationSynthesisAvailability(input: ContinuationSynthesisInput):
    | { readonly ready: true }
    | { readonly ready: false; readonly code: string; readonly reason: string; readonly retryAfterMs: number } { return continuationOperations.continuationSynthesisAvailability(this, input); }

  async deliverContinuation(
    conversationId: string,
    text: string,
    deliveryKey: string,
  ): Promise<ContinuationNativeDeliveryResult> { return continuationOperations.deliverContinuation(this, conversationId, text, deliveryKey); }

  async recordContinuationHistory(
    conversationId: string,
    text: string,
    deliveryKey: string,
  ): Promise<ContinuationHistoryRecordResult> { return continuationOperations.recordContinuationHistory(this, conversationId, text, deliveryKey); }

  async stop(shutdownDeadline?: number): Promise<void> {
    // Each service aborts and clears synchronously; only its bounded history
    // drain is awaited, after lifecycle stop entry has cleared host timers.
    // Antigravity's stop cancels an in-flight CLI group and waits at most a few seconds for its exit and cleanup.
    const usageStops = [...[...this.providerUsageServices.values()].map(service => service.stop()), this.antigravityUsage.stop()];
    this.providerUsageServices.clear();
    try {
      try { await lifecycleOperations.stop(this, shutdownDeadline); }
      finally {
        await Promise.allSettled(usageStops);
        await this.providerUsageHistory?.close();
      }
    } finally {
      // A teardown failure must not strand this logical host reference. Active
      // request-generation leases still defer the physical owner-lock release.
      if (this.stopped) await this.releaseAgentRootOwnership();
    }
  }

  async releaseAgentRootOwnership(): Promise<void> {
    if (this.agentRootOwnershipReleased) return;
    this.agentRootOwnershipReleased = true;
    await releaseAgentRootOwnershipWhenIdle(this.agentRootOwnership);
  }

  async startMemoryRitualsIfConfigured(reason: string): Promise<void> { return maintenanceOperations.startMemoryRitualsIfConfigured(this, reason); }

  stopMemoryRituals(): void { return maintenanceOperations.stopMemoryRituals(this); }

  restartArtifactRetentionScheduler(artifactDir: string, reason: string): void { return maintenanceOperations.restartArtifactRetentionScheduler(this, artifactDir, reason); }

  stopArtifactRetentionScheduler(): void { return maintenanceOperations.stopArtifactRetentionScheduler(this); }

  /**
   * Deliver a native cron/webhook notification to whichever running channel owns
   * the destination conversationId. With `verbatim`, the channel posts `text`
   * unchanged (no model call) and records it to history; otherwise it runs `text`
   * as a turn. Best-effort: an unavailable/unsupported destination is warned and
   * skipped, never thrown back to the cron/webhook trigger.
   */
  async notifyDestination(
    conversationId: string,
    text: string,
    options?: { readonly verbatim?: boolean; readonly deliveryKey?: string; readonly deliveryContext?: NotifyDeliveryContext },
  ): Promise<NotifyDeliveryResult> { return maintenanceOperations.notifyDestination(this, conversationId, text, options); }

  /**
   * Candidate destinations for native cron/webhook notification delivery, used to
   * infer a target when a job/endpoint sets no explicit `notifyConversationId`.
   */
  async listNotifyDestinations(): Promise<readonly NotifyDestination[]> { return maintenanceOperations.listNotifyDestinations(this); }

  async startChannel(driver: ChannelDriver, reason: string): Promise<ChannelStatus> { return channelsOperations.startChannel(this, driver, reason); }

  async stopChannel(id: ChannelId, reason: string): Promise<void> { return channelsOperations.stopChannel(this, id, reason); }

  async buildResponder(
    coreConfig: MonoAgentConfig,
    channelId?: ChannelId,
    processJobConversationScheme?: string,
  ): Promise<AgentResponder> {
    return responderOperations.buildResponder(this, coreConfig, channelId, processJobConversationScheme);
  }

  /**
   * Per-request extension that applies a cron/webhook/tui per-trigger model +
   * effort override (validated, warn-and-ignore on bad input). Threads the
   * configured local providers so a LOCAL-model override recomputes its endpoint
   * block for the OVERRIDE model (see request-model-override doc). Composed
   * alongside the memory/adapter extensions.
   */
  requestModelOverrideRuntimeOptions(
    coreConfig: MonoAgentConfig,
  ): ReturnType<typeof responderOperations.requestModelOverrideRuntimeOptions> {
    return responderOperations.requestModelOverrideRuntimeOptions(this, coreConfig);
  }

  /**
   * Memoized factory for runtimes bound to a per-request override model. Reuses
   * createConfiguredAgentRuntime so the override becomes the fallback-chain
   * primary with the configured backups after it (override + keep fallbacks).
   * Built runtimes register in `activeRuntimes`, which is disposed on `stop()`
   * (config reload rebuilds the responder but does not drain prior runtimes —
   * same lifetime as the base runtime built in `buildResponder`).
   */
  buildRuntimeForModel(
    coreConfig: MonoAgentConfig,
  ): (model: RuntimeModelReference) => MonoRuntimeLike { return responderOperations.buildRuntimeForModel(this, coreConfig); }

  /**
   * Run-identifying context retained across local recording callers (the same
   * source/run identifiers as the local trace-source registry, so local artifact
   * lookup stays possible). Resolved with the same source-id/label resolvers the
   * trace source uses.
   */
  async observabilityContext(): Promise<{
    readonly sourceId?: string;
    readonly sourceLabel?: string;
    readonly configPath?: string;
  }> { return traceabilityOperations.observabilityContext(this); }

  reportMemoryRecallStatus(
    coreConfig: MonoAgentConfig,
    service: MemoryRetrievalService | undefined,
  ): boolean { return traceabilityOperations.reportMemoryRecallStatus(this, coreConfig, service); }

  async adapterSendToolsRuntimeOptions(coreConfig: MonoAgentConfig): Promise<{
    readonly createExtension?: (
      suppressInteractionTools: (metadata: Record<string, unknown> | undefined) => boolean,
    ) => RuntimeOptionsExtension;
    readonly blockingToolNames: readonly string[];
  }> { return responderOperations.adapterSendToolsRuntimeOptions(this, coreConfig); }

  /** Build the configured memory store once and share it across responders + the ritual scheduler. */
  async memoryStore(
    coreConfig: MonoAgentConfig,
  ): Promise<Awaited<ReturnType<typeof createConfiguredMemory>>> { return memoryOperations.memoryStore(this, coreConfig); }

  /** Close + clear the shared memory store (on config reload or stop) so the next build is fresh. */
  async resetSharedMemory(): Promise<void> { return memoryOperations.resetSharedMemory(this); }

  /** @internal Test-only seam: seed the shared memory store without going through config. */
  __setSharedMemoryForTest(store: Awaited<ReturnType<typeof createConfiguredMemory>>): void { return memoryOperations.__setSharedMemoryForTest(this, store); }

  ensureSharedMemoryRetrieval(
    coreConfig: MonoAgentConfig,
    store: Awaited<ReturnType<typeof createConfiguredMemory>>,
  ): MemoryRetrievalService | undefined { return memoryOperations.ensureSharedMemoryRetrieval(this, coreConfig, store); }

  setStatus(id: ChannelId, status: ChannelStatus): ChannelStatus { return channelsOperations.setStatus(this, id, status); }

  applyResult(): ConfigApplyResult { return channelsOperations.applyResult(this); }

  async stopTraceSource(reason: string): Promise<void> { return traceabilityOperations.stopTraceSource(this, reason); }

  activeTransports(): readonly string[] { return channelsOperations.activeTransports(this); }

  async refreshSelectedSkillsSnapshot(reason: string): Promise<void> { return traceabilityOperations.refreshSelectedSkillsSnapshot(this, reason); }

  rememberSelectedSkills(coreConfig: MonoAgentConfig): void { return traceabilityOperations.rememberSelectedSkills(this, coreConfig); }

  recordSessionEvent(event: ConfiguredAgentSessionEvent, coreConfig: MonoAgentConfig): void { return traceabilityOperations.recordSessionEvent(this, event, coreConfig); }

  traceMetadata(reason: string): Record<string, unknown> { return traceabilityOperations.traceMetadata(this, reason); }
}
