import { OpenAIApiAdapterError } from "@mono-agent/channel-openai-api";
import { WebhookAdapterError } from "@mono-agent/trigger-webhook";
import { isIP } from "node:net";
import { hostForUrl, isLoopbackHost } from "@mono-agent/contracts";
import { isSettingsV2Listener, type SettingsV2Listener, type SettingsV2ListenerProjection, type SettingsV2ListenerEffect } from "@mono-agent/channel-operator";
import { DEFAULT_TELEGRAM_POLL_WATCHDOG_MS } from "../setup/settings-channel-policy.js";
import { listenerIntent, type ListenerConfig } from "../setup/settings-listener-policy.js";
import { WaitingTriggerInputs, type SettingsTriggerConfigs } from "../setup/settings-trigger-inputs.js";
import { credentialPendingByChannel } from "../setup/channel-credential-fence.js";
import { settingsDurableEnvironment } from "../setup/settings-durable-environment.js";
import { loadedSettingsMcpInventory } from "../tools/settings-mcp-inventory.js";
import { settingsToolRoster } from "../tools/settings-tool-roster.js";
import { listTraceSources } from "@mono-agent/observability";
import type { ManagedSettingsRestartWorker } from "../setup/managed-settings-restart.js";
import { createAgentSettingsService } from "../setup/agent-settings.js";
import { createCredentialSetupService } from "../setup/credential-setup.js";
import { createCapabilityActionsService } from "../setup/capability-actions.js";
import { isAgentToolAllowed } from "../tools/known-tools.js";
import { createCapabilityStatusService } from "../setup/capability-status.js";
import { consoleRuntimeProvenanceSource } from "../provenance/process-runtime-provenance.js";
import type { BuildIdentity, ProviderUsageOperator } from "@mono-agent/contracts";
import type { MonoAgentConfig } from "@mono-agent/config";
import { memoryOperatorFor } from "./app-controller-memory.js";
import type { MemoryRetrievalService } from "../memory/memory-retrieval.js";
import type { TuiRestartAuthority } from "@mono-agent/channel-operator";
import type { AgentResponder, NotifyDeliveryContext } from "@mono-agent/contracts";

import {
  isAppCoreConfigError,
  loadAppCoreConfig,
  resolveAppArtifactDir,
  resolveGlobalTraceRegistryDir,
} from "../composition/app-config.js";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import type { ChannelDriver, ChannelId, ChannelStartInput, MonoAgentAppLogger, RunningChannel, ChannelStatus } from "../channels/types.js";
import { resolvePostedMessageIndexPath } from "../delivery/posted-message-index.js";
import { reasonOf } from "./app-controller-utils.js";
import type { ConfigApplyResult, SandboxStatus, TraceabilityStatus } from "./app-controller-types.js";
import { notifyDestination as notifyDestinationForChannel } from "./app-controller-maintenance.js";
import type { InteractionBridgeHandle } from "../mcp/interaction-bridge.js";
import type { ContinuationServiceHandle } from "../continuations/continuation-service.js";
import type { NotifyDeliveryResult } from "../channels/types.js";
import type { NotifyDestination } from "../delivery/notify-destinations.js";
import type { ProcessJobsServiceHandle } from "../process-jobs/process-jobs-service.js";
import type { ProcessJobsSettings } from "../process-jobs/process-jobs-config.js";
import type { LoadedBackground } from "../setup/settings-helpers.js";
import { createProviderAuthObservationTracker, type ProviderAuthObservationTracker } from "../providers/provider-auth-observations.js";
import { createProviderAuthOperator } from "../providers/provider-auth-operator.js";
import { locateBundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { startAppOwnedTuiChannel } from "../channels/drivers/tui.js";
import {
  resolveProcessJobsProtectionPosture,
  unsafeProcessJobsProtectionStatus,
  type ProcessJobsProtectionPosture,
} from "../process-jobs/process-jobs-protection.js";
import { failedProcessJobsRootRegistryProtection, processJobsProtectionPolicyRoots, type ProcessJobsRootRegistrySnapshot } from "../process-jobs/process-jobs-root-registry.js";
import { effectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import type { AntigravityDiscoverySandbox } from "../subagents/antigravity-cli.js";
import type { SandboxEngine } from "@mono-agent/turn/host/types";

export interface ChannelsControllerPort {
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly configReadPath: string;
  readonly configPath: string;
  readonly dotenvPath?: string | undefined;
  readonly triggerConfigs?: SettingsTriggerConfigs | undefined;
  readonly privateRuntimePaths?: import("../composition/app-config.js").PrivateBackgroundRuntimePaths | undefined;
  readonly sandboxStatusValue?: SandboxStatus | undefined;
  readonly logger: MonoAgentAppLogger | undefined;
  readonly drivers: readonly ChannelDriver[];
  readonly driversById: ReadonlyMap<ChannelId, ChannelDriver>;
  readonly statuses: Map<ChannelId, ChannelStatus>;
  readonly running: Map<ChannelId, RunningChannel>;
  readonly loadedChannelConfigs?: Map<ChannelId, unknown>;
  readonly channelStartGenerations: Map<ChannelId, symbol>;
  readonly startsInFlight: Map<ChannelId, Promise<ChannelStatus>>;
  readonly stopped: boolean;
  readonly traceabilityStatusValue: TraceabilityStatus;
  readonly globalTraceSource?: import("@mono-agent/observability").TraceSourceHandle | undefined;
  readonly processJobsService: ProcessJobsServiceHandle | undefined;
  readonly processJobsDegradation: { readonly stateDir: string; readonly reason: string } | undefined;
  readonly processJobsProtectionPosture?: ProcessJobsProtectionPosture | undefined;
  /** The running boundary's retained process-job roots and engine; without them ACP model discovery runs nothing. */
  readonly processJobsRegistry?: ProcessJobsRootRegistrySnapshot | undefined;
  readonly agentRootOwnership?: { readonly agentRoot: string };
  sandboxEngineFor?(coreConfig: MonoAgentConfig): SandboxEngine | undefined;
  readonly preparedProcessJobs?: { readonly settings: ProcessJobsSettings; readonly protectionPosture: ProcessJobsProtectionPosture } | undefined;
  readonly providerAuthObservations?: ProviderAuthObservationTracker;
  readonly restartAuthority?: TuiRestartAuthority | undefined;
  readonly canWriteCredentials?: (() => boolean) | undefined;
  readonly managedSettingsRestart?: ManagedSettingsRestartWorker | undefined;
  readonly runtime?: import("@mono-agent/turn/host/types").MonoRuntimeLike | undefined;
  /** Launch-verified managed-runtime provenance; absent means the lazy process memo. */
  readonly verifiedRuntimeProvenanceDetail?: string | undefined;
  readonly buildIdentity?: BuildIdentity | undefined;
  readonly sharedMemoryRetrieval?: MemoryRetrievalService | undefined;
  providerUsageFor?(config: MonoAgentConfig): ProviderUsageOperator;
  setStatus(id: ChannelId, status: ChannelStatus): ChannelStatus;
  rememberSelectedSkills(coreConfig: MonoAgentConfig): void;
  ensureInteractionBridge(coreConfig: MonoAgentConfig): Promise<InteractionBridgeHandle | undefined>;
  ensureContinuationService(coreConfig: MonoAgentConfig): Promise<ContinuationServiceHandle | undefined>;
  buildResponder(
    coreConfig: MonoAgentConfig,
    channelId?: ChannelId,
    processJobConversationScheme?: string,
  ): Promise<AgentResponder>;
  notifyDestination(
    conversationId: string,
    text: string,
    options?: { readonly verbatim?: boolean; readonly deliveryKey?: string; readonly deliveryContext?: NotifyDeliveryContext },
  ): Promise<NotifyDeliveryResult>;
  listNotifyDestinations(): Promise<readonly NotifyDestination[]>;
  observabilityContext(): Promise<{
    readonly sourceId?: string;
    readonly sourceLabel?: string;
    readonly configPath?: string;
  }>;
  refreshTraceSource(reason: string): Promise<void>;
  activeTransports(): readonly string[];
}

function listenerDriverConfig(id: SettingsV2Listener, config: unknown): config is ListenerConfig {
  // Embedders may supply a custom driver with a built-in ID but an opaque
  // config. Its URL or private config is not built-in listener evidence.
  if (config === null || typeof config !== "object") return false;
  const value = config as Record<string, unknown>;
  return typeof value.enabled === "boolean" && typeof value.host === "string" && typeof value.port === "number"
    && typeof value.allowNonLoopback === "boolean" && (id === "webhook"
      ? typeof value.retentionMs === "number" && typeof value.maxStoredRequests === "number" && (value.defaultMode === "sync" || value.defaultMode === "async")
      : typeof value.basePath === "string" && typeof value.modelId === "string");
}

// Keep the generation and failure classification off the public status/log/trace
// summary. Those surfaces only need the bounded socket and its auth posture.
const listenerEvidence = new WeakMap<ChannelStatus, SettingsV2ListenerEffect>();
const withListenerEvidence = (status: ChannelStatus, state: SettingsV2ListenerEffect): ChannelStatus => {
  listenerEvidence.set(status, state);
  return status;
};
function listenerBindRefusal(error: unknown): "bearer-required" | "non-loopback-disabled" | undefined {
  const cause = error instanceof WaitingTriggerInputs ? error.cause : error;
  if (!(cause instanceof OpenAIApiAdapterError || cause instanceof WebhookAdapterError)) return undefined;
  const reason = cause.details.listenerBind;
  return reason === "bearer-required" ? reason : reason === "non-loopback-disabled" || cause.code === "unsafe_host" ? "non-loopback-disabled" : undefined;
}
function classifyRunningListener(value: unknown): Extract<SettingsV2ListenerEffect, { state: "listening" }> | undefined {
  const b = value as { start?: unknown; address?: unknown; port?: unknown; bearerRequired?: unknown } | undefined;
  if (!b || typeof b.start !== "string" || !/^[a-f0-9-]{36}$/u.test(b.start) || typeof b.address !== "string" || b.address.includes("%") || !isIP(b.address)
    || typeof b.port !== "number" || !Number.isInteger(b.port) || b.port < 1 || b.port > 65535 || typeof b.bearerRequired !== "boolean") return undefined;
  const loopback = isLoopbackHost(b.address);
  return loopback || b.bearerRequired ? { state: "listening", start: b.start, address: b.address, port: b.port, loopback, bearerRequired: b.bearerRequired } : undefined;
}
export function loadedListener(controller: ChannelsControllerPort, id: SettingsV2Listener): Pick<SettingsV2ListenerProjection, "loaded" | "inEffect"> {
  const status = controller.statuses.get(id);
  if (controller.startsInFlight.has(id) || status === undefined) return { inEffect: { state: "unknown" } };
  const loaded = controller.loadedChannelConfigs?.get(id) as SettingsV2ListenerProjection["loaded"];
  const inEffect = listenerEvidence.get(status) ?? (status.kind === "failed" ? { state: "not-bound", reason: "bind-failed" }
    : status.kind === "waiting_for_config" ? { state: "not-bound" }
      : status.kind === "disabled" ? { state: "not-bound", reason: "off" } : { state: "unknown" });
  return { ...(loaded === undefined ? {} : { loaded }), inEffect };
}

export function loadedTelegramPollWatchdog(controller: ChannelsControllerPort): number | undefined {
  const kind = controller.statuses.get("telegram")?.kind;
  if (controller.startsInFlight.has("telegram") || kind !== "running" && kind !== "degraded") return undefined;
  const config = controller.loadedChannelConfigs?.get("telegram") as Pick<import("@mono-agent/channel-telegram").TelegramAdapterConfig, "pollWatchdogMs"> | undefined;
  return config === undefined ? undefined : config.pollWatchdogMs ?? DEFAULT_TELEGRAM_POLL_WATCHDOG_MS;
}

export async function startChannel(controller: ChannelsControllerPort, driver: ChannelDriver, reason: string): Promise<ChannelStatus> {
  const generation = Symbol(driver.id);
  controller.channelStartGenerations.set(driver.id, generation);
  const isCurrentGeneration = (): boolean => controller.channelStartGenerations.get(driver.id) === generation;
  const currentStatus = (): ChannelStatus => controller.statuses.get(driver.id) ?? {
    kind: "waiting_for_config",
    reason: `${driver.label} start was superseded.`,
  };
  const input: MonoAgentAppConfigInput = { env: controller.env, cwd: controller.cwd, configPath: controller.configReadPath,
    ...(controller.privateRuntimePaths === undefined ? {} : { privateRuntimePaths: controller.privateRuntimePaths }),
    ...(controller.triggerConfigs === undefined ? {} : { triggerConfigs: controller.triggerConfigs }) };

  const listenerId = isSettingsV2Listener(driver.id) ? driver.id : undefined;
  const report = (status: ChannelStatus, evidence: SettingsV2ListenerEffect) => {
    const result = controller.setStatus(driver.id, status);
    return listenerId === undefined ? result : withListenerEvidence(result, evidence);
  };
  let config: unknown;
  try {
    config = await driver.loadConfig(input);
  } catch (error) {
    if (!isCurrentGeneration()) return currentStatus();
    if (error instanceof WaitingTriggerInputs && error.fromFolder) {
      controller.logger?.warn?.(error.message);
      return report({ kind: "waiting_for_config", reason: "Trigger inputs need attention. Run mono-agent validate in the agent folder." }, { state: "not-bound", reason: "trigger-inputs" });
    }
    if (driver.isConfigError(error)) {
      const refusal = listenerId === undefined ? undefined : listenerBindRefusal(error);
      return report({ kind: "waiting_for_config", reason: reasonOf(error) }, refusal === undefined ? { state: "not-bound", reason: "config-invalid" } : { state: "refused", reason: refusal });
    }
    throw error;
  }
  if (!isCurrentGeneration()) return currentStatus();

  const listener = listenerId !== undefined && listenerDriverConfig(listenerId, config) ? listenerId : undefined;
  if (listener !== undefined) {
    // Retain only the redacted intent, not the credential-bearing driver config.
    controller.loadedChannelConfigs?.set(listener, listenerIntent(config as ListenerConfig));
  }
  const disabledReason = driver.disabledReason?.(config);
  if (disabledReason !== undefined) {
    return report({ kind: "disabled", reason: disabledReason }, { state: "not-bound", reason: "off" });
  }

  const waitingReason = driver.waitingReason?.(config);
  if (waitingReason !== undefined) {
    return report({ kind: "waiting_for_config", reason: waitingReason }, { state: "not-bound", reason: "no-endpoints" });
  }

  const listenerFenceRefusal = "Bearer setup is unfinished. Only this listener’s non-loopback bind is refused. Reconcile its bearer in Capabilities or the owner terminal.";

  // Structural issues (e.g. an invalid per-trigger model override) fail
  // `validate` but only WARN here: the run-time override path ignores the
  // bad value and falls back, so starting is still the safe choice.
  for (const issue of driver.configIssues?.(config) ?? []) {
    controller.logger?.warn?.("Channel config issue (run `mono-agent validate`).", { channel: driver.id, issue });
  }

  let coreConfig: MonoAgentConfig;
  try {
    coreConfig = await loadAppCoreConfig(input);
    controller.rememberSelectedSkills(coreConfig);
  } catch (error) {
    if (!isCurrentGeneration()) return currentStatus();
    if (isAppCoreConfigError(error)) {
      controller.logger?.info?.("Waiting for a valid agent config.", { reason: error.message });
      return controller.setStatus(driver.id, { kind: "waiting_for_config", reason: error.message });
    }
    throw error;
  }
  if (!isCurrentGeneration()) return currentStatus();

  if (driver.id === "telegram" || driver.id === "slack") controller.loadedChannelConfigs?.set(driver.id, config);

  // Resolve the posted-message index path once so the Slack driver can link
  // posted messages to their producing conversation (in-thread reply continuity).
  const postedMessageIndexPath = resolvePostedMessageIndexPath(await resolveAppArtifactDir(input));
  if (!isCurrentGeneration()) return currentStatus();

  // The bridge must exist BEFORE the responder is built (AskUser settings
  // resolution reads the exported bridge env) and before driver.start (sink
  // registration + pending-ask interception).
  const interactionBridge = await controller.ensureInteractionBridge(coreConfig);
  if (!isCurrentGeneration()) return currentStatus();
  await controller.ensureContinuationService(coreConfig);
  if (!isCurrentGeneration()) return currentStatus();

  let disposeResponder: (() => Promise<void>) | undefined;
  try {
    // The channel identity decides the session boundary this responder applies:
    // the console owns its own (a thread), every other channel takes the
    // configured one.
    const responder = await controller.buildResponder(
      coreConfig,
      driver.id,
      driver.processJobs?.conversationScheme,
    );
    // The AgentResponder contract has no dispose(), but the configured responder
    // (createConversationResponder) exposes one that tears down the harness + live-session
    // manager. Read it LAZILY (at teardown time) off the `responder` so both the
    // normal stop/reload path AND the onFailure (transport-death) path retire the
    // per-channel harness rather than orphan it, and any wrapper applied to the
    // responder is honored. Duck-typed, consistent with the resetSharedMemory /
    // bujo-store patterns elsewhere in this file.
    let responderDisposal: Promise<void> | undefined;
    disposeResponder = (): Promise<void> => {
      responderDisposal ??= Promise.resolve().then(async () => {
        await (responder as { dispose?: () => Promise<void> }).dispose?.();
      });
      return responderDisposal;
    };
    const hasDispose = typeof (responder as { dispose?: () => Promise<void> }).dispose === "function";
    if (!isCurrentGeneration()) {
      await disposeChannelResponder(controller, driver, disposeResponder, `${reason}:superseded`);
      return currentStatus();
    }
    // The console channel binds work to its source; Telegram mirrors forum
    // topics into that source's projects when `telegram.projects` is on.
    const observability = driver.id === "tui" || driver.id === "telegram"
      ? await controller.observabilityContext()
      : {};
    if (!isCurrentGeneration()) {
      await disposeChannelResponder(controller, driver, disposeResponder, `${reason}:superseded`);
      return currentStatus();
    }
    const channelStartInput: ChannelStartInput<unknown> = {
      config,
      coreConfig,
      responder,
      cwd: controller.cwd,
      ...(observability.sourceId === undefined ? {} : { sourceId: observability.sourceId }),
      notifyDestination: (conversationId, text, options) =>
        notifyDestinationForChannel(controller, conversationId, text, options, driver.id),
      listNotifyDestinations: () => controller.listNotifyDestinations(),
      postedMessageIndexPath,
      ...(interactionBridge === undefined ? {} : { interaction: interactionBridge }),
      ...(controller.logger === undefined ? {} : { logger: controller.logger }),
      onFailure: (failureReason) => {
        if (!isCurrentGeneration()) {
          return;
        }
        controller.channelStartGenerations.delete(driver.id);
        controller.running.delete(driver.id);
        controller.loadedChannelConfigs?.delete(driver.id);
        controller.setStatus(driver.id, { kind: "failed", reason: failureReason });
        controller.logger?.error?.(`${driver.label} channel stopped with an error.`, { reason: failureReason });
        // The running-channel entry (which holds the stop/reload dispose handle)
        // was just deleted, so dispose the responder here too — otherwise a
        // transport death orphans the per-channel harness/live-session manager
        // (the stop/reload path early-returns on the now-missing entry).
        void disposeResponder?.().catch((error: unknown) => {
          controller.logger?.warn?.(`${driver.label} responder did not dispose cleanly after failure.`, {
            reason: failureReason,
            error: reasonOf(error),
          });
        });
      },
      // A self-recovering transport (e.g. telegram poll crash on a network blip).
      // Unlike onFailure, this must NOT delete the running entry or dispose the
      // responder: the channel owns its own restart, so the harness stays alive
      // for the restarted transport to deliver into, and a later stop/reload still
      // finds the entry and disposes it exactly once.
      onDegraded: (reason) => {
        if (!isCurrentGeneration()) {
          return;
        }
        if (controller.statuses.get(driver.id)?.kind === "degraded") {
          return;
        }
        controller.setStatus(driver.id, { kind: "degraded", reason });
        controller.logger?.warn?.(`${driver.label} channel degraded; transport is recovering.`, { reason });
      },
      // The transport's self-recovery succeeded. Flip back to running, reusing the
      // preserved entry's summary. Guard on the entry: a recovery that races a
      // stop/reload must not resurrect a torn-down channel's status.
      onRecovered: () => {
        if (!isCurrentGeneration()) {
          return;
        }
        const entry = controller.running.get(driver.id);
        if (entry === undefined) {
          return;
        }
        if (controller.statuses.get(driver.id)?.kind !== "degraded") {
          return;
        }
        controller.setStatus(driver.id, { kind: "running", summary: entry.summary });
        controller.logger?.info?.(`${driver.label} channel recovered.`, {});
      },
      // Runtime controls publish a fresh immutable summary. The controller owns
      // both replacing the running entry and reapplying the status so every
      // observer reads one coherent transition; discovery is then refreshed
      // from that controller-owned snapshot.
      onSummaryChanged: (summary) => {
        if (!isCurrentGeneration()) {
          return;
        }
        const entry = controller.running.get(driver.id);
        if (entry === undefined) {
          return;
        }
        const replacement: RunningChannel = { ...entry, summary: { ...summary } };
        controller.running.set(driver.id, replacement);
        if (controller.statuses.get(driver.id)?.kind === "running") {
          controller.setStatus(driver.id, { kind: "running", summary: replacement.summary });
        }
        void controller.refreshTraceSource(`channel-${driver.id}-summary-changed`).catch((error: unknown) => {
          controller.logger?.warn?.(`${driver.label} summary changed, but discovery refresh failed.`, {
            error: reasonOf(error),
          });
        });
      },
    };
    const providerAuth = driver.id === "tui" ? createProviderAuthOperator({
      config: coreConfig,
      env: controller.env,
      drivers: controller.drivers,
      input,
      observations: controller.providerAuthObservations ?? createProviderAuthObservationTracker(),
    }) : undefined;
    // Console validations never re-verify the runtime closure per call.
    const runtimeProvenanceDetail = consoleRuntimeProvenanceSource(controller.verifiedRuntimeProvenanceDetail);
    const credentialSetup = driver.id === "tui" ? createCredentialSetupService({
        cwd: controller.cwd, configPath: controller.configPath, env: controller.env,
        ...(controller.canWriteCredentials === undefined ? {} : { canWrite: controller.canWriteCredentials }),
        ...(controller.dotenvPath === undefined ? {} : { dotenvPath: controller.dotenvPath }),
      }, { runtimeProvenanceDetail }) : undefined;
    const trace = controller.traceabilityStatusValue;
    const previewRegistryDirs = driver.id === "tui" && trace.kind === "running" && trace.sourceId === observability.sourceId
      ? [trace.registryDir, ...(controller.globalTraceSource?.manifest.sourceId === trace.sourceId
        ? [resolveGlobalTraceRegistryDir(controller.env)] : [])] : undefined;
    const appOwnedTuiStart = startAppOwnedTuiChannel(
      driver,
      channelStartInput,
      controller.processJobsService,
      providerAuth,
      controller.providerUsageFor?.(coreConfig),
      controller.restartAuthority,
      driver.id === "tui" ? createCapabilityStatusService({ ...input, drivers: controller.drivers }, { runtimeProvenanceDetail }) : undefined,
      driver.id === "tui" ? createCapabilityActionsService({
        cwd: controller.cwd,
        configPath: controller.configPath,
        env: controller.env,
        drivers: controller.drivers,
      }, {
        loadedState: () => ({
          memory: coreConfig.memory?.mode === "lite",
          cron: controller.statuses.get("cron")?.kind === "running"
            && controller.running.get("cron")?.summary.operatorActionsEnabled === true,
          subagents: coreConfig.subagents?.enabled === true
            && isAgentToolAllowed(coreConfig.tools.allowedTools, coreConfig.tools.disallowedTools),
        }),
        log: (message) => {
          if (controller.logger?.info) controller.logger.info(message);
          else console.info(message);
        },
        runtimeProvenanceDetail,
      }) : undefined,
      credentialSetup,
      controller.buildIdentity,
      driver.id === "tui" ? (catalog) => createAgentSettingsService({
        cwd: controller.cwd, configPath: controller.configPath, env: controller.env, loaded: coreConfig, catalog,
        dotenvPath: controller.dotenvPath,
        antigravityDiscoverySandbox: () => antigravityDiscoverySandbox(controller, coreConfig),
        readDurableEnvironment: settingsDurableEnvironment(controller),
        ...(controller.triggerConfigs === undefined ? {} : { managedTriggerInputs: true }),
        ...(credentialSetup === undefined ? {} : { readCredentialShadow: credentialSetup.readStartupShadow }),
        readCredentialPending: () => credentialPendingByChannel(controller.configPath),
        readBackground: () => loadedBackground(controller),
        readTelegramPollWatchdog: () => loadedTelegramPollWatchdog(controller),
        readListener: (group) => loadedListener(controller, group),
        readNotifyDestinations: () => controller.listNotifyDestinations(),
        provenance: runtimeProvenanceDetail, current: isCurrentGeneration, routeInputsKnown: controller.runtime === undefined,
        policy: {
          // This Settings service runs in the agent itself, so it may prove the
          // agent-browser copy installed with this very app.
          bundledAgentBrowser: locateBundledAgentBrowser,
          loadedSandbox: () => controller.sandboxStatusValue,
          loadedProcessJobs: () => controller.preparedProcessJobs?.settings,
          toolNames: () => settingsToolRoster(coreConfig),
          loadedMcp: (path) => path === (controller.privateRuntimePaths?.authoredMcpConfigPath ?? coreConfig.tools.mcpConfigPath)
            ? loadedSettingsMcpInventory(coreConfig) : undefined,
          peerIdentities: async () => (await listTraceSources({ registryDir: resolveGlobalTraceRegistryDir(controller.env) })).sources
            .filter((source) => source.health === "running" && source.sourceId !== observability.sourceId).slice(0, 128).map(({ sourceId }) => sourceId),
        },
        ...(controller.managedSettingsRestart === undefined || observability.sourceId === undefined ? {} : {
          managedRestart: { worker: controller.managedSettingsRestart, sourceId: observability.sourceId },
        }),
        log: (message) => {
          if (controller.logger?.info) controller.logger.info(message);
          else console.info(message);
        },
      }) : undefined,
      previewRegistryDirs,
      driver.id === "tui" ? memoryOperatorFor(coreConfig, controller.sharedMemoryRetrieval) : undefined,
    );
    if (listener !== undefined) {
      const intended = config as ListenerConfig;
      // Startup accepts the adapter's effective bearer. Only a hold for this
      // listener can prevent its otherwise approved exposure. Consult it at
      // the last transport boundary; a legacy loopback name must not resolve
      // outside loopback while that hold is pending.
      if (intended.allowNonLoopback && (await credentialPendingByChannel(controller.configPath))?.(listener) !== undefined) {
        if (!isCurrentGeneration()) return currentStatus();
        if (!isLoopbackHost(intended.host)) {
          await disposeChannelResponder(controller, driver, disposeResponder, `${reason}:listener-bearer-pending`);
          if (!isCurrentGeneration()) return currentStatus();
          controller.logger?.warn?.(listenerFenceRefusal);
          // A listener-local policy hold must not fail the whole managed
          // worker's readiness check and make its supervisor roll it back.
          return report({ kind: "waiting_for_config", reason: listenerFenceRefusal }, { state: "refused", reason: "bearer-setup-unfinished" });
        }
        config = { ...intended, allowNonLoopback: false };
      }
      if (!isCurrentGeneration()) return currentStatus();
      controller.loadedChannelConfigs?.set(listener, listenerIntent(config as ListenerConfig));
    }
    const runningChannel = await (appOwnedTuiStart ?? driver.start(config === channelStartInput.config ? channelStartInput : { ...channelStartInput, config }));
    if (!isCurrentGeneration()) {
      await stopStartedChannel(
        controller,
        driver,
        runningChannel,
        disposeResponder,
        `${reason}:superseded`,
      );
      return currentStatus();
    }
    const protectionStatus = unsafeProcessJobsProtectionStatus(controller.processJobsProtectionPosture);
    const protectionSummary = protectionStatus === undefined
      ? {}
      : { processJobsProtection: protectionStatus };
    const { listenerBinding, ...nonListenerSummary } = runningChannel.summary;
    const binding = listener === undefined ? undefined : classifyRunningListener(listenerBinding);
    const summary = driver.id !== "tui"
      ? listenerId === undefined ? runningChannel.summary : { ...nonListenerSummary, ...(binding === undefined ? {} : {
        listenerAddress: `${hostForUrl(binding.address)}:${binding.port}`, listenerAuth: binding.bearerRequired ? "bearer-required" : "keyless",
      }) }
      : controller.processJobsService !== undefined
        ? {
            ...runningChannel.summary,
            ...protectionSummary,
            processJobs: {
              stateDir: controller.processJobsService.settings.stateDir,
              health: controller.processJobsService.health.state,
              quarantinedTransactions: controller.processJobsService.health.quarantinedTransactions,
            },
          }
        : controller.processJobsDegradation === undefined
          ? { ...runningChannel.summary, ...protectionSummary }
          : {
              ...runningChannel.summary,
              ...protectionSummary,
              processJobsDegraded: controller.processJobsDegradation,
            };
    controller.running.set(driver.id, {
      ...runningChannel,
      summary,
      stop: () => runningChannel.stop(),
      ...(hasDispose ? { dispose: () => disposeResponder?.() ?? Promise.resolve() } : {}),
    });
    // A driver may discover durable control-state corruption or a lease conflict
    // only during start. Preserve that fail-visible degraded status instead of
    // overwriting it with a generic running summary after start returns.
    const degraded = controller.statuses.get(driver.id);
    const status = degraded?.kind === "degraded"
      ? degraded
      : report({ kind: "running", summary }, binding ?? { state: "unknown" });
    controller.logger?.info?.(
      degraded?.kind === "degraded" ? `${driver.label} channel started in degraded mode.` : `${driver.label} channel is running.`,
      { reason, ...summary },
    );
    return status;
  } catch (error) {
    if (disposeResponder !== undefined) {
      await disposeChannelResponder(controller, driver, disposeResponder, `${reason}:start-failure`);
    }
    if (!isCurrentGeneration()) return currentStatus();
    if (listener === undefined) controller.loadedChannelConfigs?.delete(driver.id);
    const failure = reasonOf(error);
    controller.logger?.error?.(`${driver.label} channel failed to start.`, { reason: failure });
    const refusal = listenerId === undefined ? undefined : listenerBindRefusal(error);
    return report({ kind: "failed", reason: failure }, refusal === undefined ? { state: "not-bound", reason: "bind-failed" } : { state: "refused", reason: refusal });
  }
}

export async function stopChannel(controller: ChannelsControllerPort, id: ChannelId, reason: string): Promise<void> {
  const startInFlight = controller.startsInFlight.get(id);
  controller.channelStartGenerations.delete(id);
  controller.loadedChannelConfigs?.delete(id);
  const driver = controller.driversById.get(id);
  const runningChannel = controller.running.get(id);
  if (driver !== undefined && runningChannel !== undefined) {
    controller.running.delete(id);
    await stopStartedChannel(
      controller,
      driver,
      runningChannel,
      async () => await runningChannel.dispose?.(),
      reason,
    );
  }
  // A start that had not published a running entry when teardown began owns its
  // responder and possibly a live transport until it settles. Generation
  // invalidation above makes the late result stop itself before returning.
  await startInFlight?.catch(() => undefined);
  if (driver !== undefined && !controller.stopped) {
    controller.setStatus(id, {
      kind: "waiting_for_config",
      reason: `${driver.label} stopped while applying config.`,
    });
  }
}

async function stopStartedChannel(
  controller: ChannelsControllerPort,
  driver: ChannelDriver,
  runningChannel: RunningChannel,
  disposeResponder: () => Promise<void>,
  reason: string,
): Promise<void> {
  try {
    await runningChannel.stop();
  } catch (error) {
    controller.logger?.warn?.(`${driver.label} channel did not stop cleanly.`, { reason, error: reasonOf(error) });
  }
  // Stop the transport first (so no new turns arrive), then dispose the responder
  // so the harness/live-session manager and warm provider sessions are retired.
  await disposeChannelResponder(controller, driver, disposeResponder, reason);
}

async function disposeChannelResponder(
  controller: ChannelsControllerPort,
  driver: ChannelDriver,
  disposeResponder: () => Promise<void>,
  reason: string,
): Promise<void> {
  try {
    await disposeResponder();
  } catch (error) {
    controller.logger?.warn?.(`${driver.label} responder did not dispose cleanly.`, { reason, error: reasonOf(error) });
  }
}

export function setStatus(controller: ChannelsControllerPort, id: ChannelId, status: ChannelStatus): ChannelStatus {
  controller.statuses.set(id, status);
  return status;
}

export function applyResult(controller: ChannelsControllerPort): ConfigApplyResult {
  const transports = controller.activeTransports();
  const statusEntries = [...controller.statuses.entries()];
  const statuses = statusEntries.map(([, status]) => status);
  const failedChannel = statuses.find((status) => status.kind === "failed");
  const failure = failedChannel?.kind === "failed"
    ? failedChannel.reason
    : controller.traceabilityStatusValue.kind === "failed"
      ? controller.traceabilityStatusValue.reason
      : undefined;
  if (failure !== undefined) {
    return {
      kind: "failed",
      message: `Saved config, but live apply failed: ${failure}`,
      transports,
    };
  }

  // A degraded channel is still serving (transport self-recovering, harness alive),
  // so it counts as running for the "is anything serving?" check.
  const hasServingChannel = statusEntries.some(
    ([, status]) => status.kind === "running" || status.kind === "degraded",
  );
  if (!hasServingChannel && statuses.some((status) => status.kind === "waiting_for_config")) {
    return {
      kind: "waiting_for_config",
      message: "Saved config, but no agent channel is running yet.",
      transports,
    };
  }

  if (transports.length === 0) {
    return {
      kind: "applied",
      message: "Saved config and reloaded with no active agent channels.",
      transports,
    };
  }

  return {
    kind: "applied",
    message: `Saved config and reloaded ${transports.join(", ")}.`,
    transports,
  };
}

export function activeTransports(controller: ChannelsControllerPort): readonly string[] {
  const transports: string[] = [];
  for (const driver of controller.drivers) {
    const kind = controller.statuses.get(driver.id)?.kind;
    // A degraded channel is still an active transport (self-recovering, serving).
    if (kind === "running" || kind === "degraded") {
      transports.push(driver.id);
    }
  }
  return transports;
}

/**
 * What this process loaded for ProcessJobs, from its own startup state only.
 * A store that is not proven running is `unknown` or `degraded`, never "off".
 */
export function loadedBackground(controller: Pick<ChannelsControllerPort, "preparedProcessJobs" | "processJobsService" | "processJobsDegradation">): LoadedBackground {
  const prepared = controller.preparedProcessJobs;
  if (prepared === undefined) return controller.processJobsDegradation === undefined ? { state: "unknown" } : { state: "degraded" };
  const { settings, protectionPosture } = prepared;
  const limits = { enabled: settings.enabled, maxActivePerConversation: settings.maxActivePerConversation, maxConcurrent: settings.maxConcurrent,
    unprotectedState: protectionPosture.suppressSyntheticSandbox };
  if (!settings.enabled) return { state: "off", ...limits };
  const service = controller.processJobsService;
  if (service !== undefined) return { state: service.health.state === "ok" ? "running" : "degraded", ...limits };
  return { state: controller.processJobsDegradation === undefined ? "unknown" : "degraded", ...limits };
}

/**
 * The boundary the running agent's own commands get, as its model runtime
 * computes it: the configured sandbox, or native protection synthesized for
 * retained process-job state, with that boundary's engine. Blocked when the
 * boundary is unavailable or its engine is missing.
 */
export function antigravityDiscoverySandbox(controller: Pick<ChannelsControllerPort, "processJobsRegistry" | "processJobsProtectionPosture" | "agentRootOwnership" | "sandboxEngineFor">,
  coreConfig: MonoAgentConfig): AntigravityDiscoverySandbox {
  if (controller.agentRootOwnership === undefined || controller.sandboxEngineFor === undefined) return { blocked: true };
  try { return runningBoundary(controller as Required<typeof controller>, coreConfig); } catch { return { blocked: true }; }
}

function runningBoundary(controller: Pick<Required<ChannelsControllerPort>, "processJobsRegistry" | "processJobsProtectionPosture" | "agentRootOwnership" | "sandboxEngineFor">,
  coreConfig: MonoAgentConfig): AntigravityDiscoverySandbox {
  const registry = controller.processJobsRegistry ?? failedProcessJobsRootRegistryProtection(controller.agentRootOwnership.agentRoot);
  const posture = controller.processJobsProtectionPosture ?? resolveProcessJobsProtectionPosture({
    settings: { enabled: false, unsafeAllowUnprotectedState: false }, registry, coreConfig });
  const boundary = effectiveSandboxBoundary({ config: coreConfig, posture, protectedRoots: processJobsProtectionPolicyRoots(registry) });
  if (boundary.blocked) return { blocked: true };
  const engine = boundary.requiresEngine ? controller.sandboxEngineFor({ ...coreConfig, ...(boundary.policy === undefined ? {} : { sandbox: boundary.policy }) }) : undefined;
  if (boundary.requiresEngine && engine === undefined) return { blocked: true };
  return { blocked: false, ...(boundary.policy === undefined ? {} : { policy: boundary.policy }), ...(engine === undefined ? {} : { engine }) };
}
