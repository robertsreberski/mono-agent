import { bindBrowserIntent } from "../channels/browser-intent.js";
import { bindBrowserReadiness } from "../channels/browser-readiness.js";
import { createBrowserReadiness } from "../request-tools/browser-readiness.js";
import { browserCommandSelection } from "../request-tools/browser-command.js";
import { messagingConfig, messagingToolConfig } from "../channels/loaded-messaging.js";
import { protectSandboxRoots } from "@mono-agent/turn/host/sandbox";
import { compactionPreviewCredentialDirectory } from "@mono-agent/channel-operator";
import { observeMonoToolRosterDuring } from "@mono-agent/turn/host";
import { observeSettingsToolRoster } from "../tools/settings-tool-roster.js";
import { createHistoryRuntimeExtension } from "../request-tools/history.js";
import { DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES } from "@mono-agent/config";
import { effectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { createSuggestRepliesService, isSuggestRepliesToolAllowed } from "../request-tools/suggest-replies.js";
import { trackResponderActivity, type WorkerActivityTracker } from "../durable-state/worker-activity.js";
import { createProviderUsageRuntimeExtension } from "../providers/provider-usage-tool.js";
import { readJsonSection, readSettingsJson, type ProviderUsageOperator } from "@mono-agent/contracts";
import { createSetAgentLogoRuntimeExtension, isSetAgentLogoToolAllowed } from "../request-tools/agent-logo.js";
import { createConsoleProjectsRuntimeExtension } from "../request-tools/console-projects.js";
import { createSharedBrowserRuntimeExtension } from "../request-tools/shared-browser.js";
import { createAgentEntryRuntimeExtension } from "../request-tools/agent-entry.js";
import { createComputerUseDispatchBinding, createComputerUseRuntimeExtension } from "../request-tools/computer-use.js";
import { dirname, join, resolve } from "node:path";

import type { MonoAgentConfig } from "@mono-agent/config";
import type { AgentResponder } from "@mono-agent/contracts";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import type { MonoRuntimeLike, RuntimeModelReference, SandboxEngine } from "@mono-agent/turn/host/types";

import type { BackgroundSnapshot } from "../service/background/background-snapshot.js";

import { resolveAppArtifactDir, resolveAppTraceRegistryDir, resolveGlobalTraceRegistryDir } from "../composition/app-config.js";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import {
  createConfiguredAgentResponderForApp,
  DEFAULT_HISTORY_MAX_MESSAGES,
} from "../composition/configured-agent.js";
import { createConfiguredAgentRuntimeForApp } from "../composition/configured-runtime.js";
import type { ConfiguredAgentSessionEvent } from "../composition/configured-agent-options.js";
import type { createConfiguredMemory } from "../composition/configured-memory.js";
import {
  adapterSendToolNames,
  requestSuppressesInteractionTools,
  resolveAdapterSendToolsSettings,
} from "../delivery/send-tools/adapter-send-tools.js";
import { createAdapterSendToolsRuntimeExtension } from "../delivery/send-tools/host-extension.js";
import {
  createSetConversationTitleRuntimeExtension,
  isSetConversationTitleToolAllowed,
} from "../request-tools/conversation-title.js";
import { clearSessionsSandboxPolicy, composeRuntimeOptionExtensions, type RuntimeOptionsExtension } from "../composition/runtime-option-extensions.js";
import { createRestartProposalService, isProposeRestartToolAllowed } from "../service/restart/restart-proposal.js";
import type { TuiRestartAuthority } from "@mono-agent/channel-operator";
import { isRetiredProjectSkillName } from "../skills/project-skills.js";
import {
  createReplyArtifactService,
  isPublishReplyFileToolAllowed,
  replyArtifactStorageBudgetFor,
} from "../artifacts/reply-artifacts.js";
import {
  createMcpAppService,
  DEFAULT_MCP_APP_AUDIT_STORAGE_MAX_BYTES,
} from "../mcp-apps/mcp-apps.js";
import { createReplyPartBudget } from "../delivery/reply-part-budget.js";
import {
  createRequestModelOverrideRuntimeExtension,
  requestModelOverrideRoutesOnlyPiNative,
} from "../composition/request-model-override.js";
import { resolvePostedMessageIndexPath } from "../delivery/posted-message-index.js";
import { configuredRuntimeFallbackModels, runtimeUsesFallbackRouter } from "../composition/runtime-routes.js";
import { isNotifyDestinationConversationId } from "../delivery/notify-destinations.js";
import { createSlackPostedReplyHistory } from "../delivery/posted-reply-history.js";
import {
  isInteractionToolName,
  historyToolRouteSupport,
  reasonOf,
  runtimeRouteSupportsMcpApps,
} from "./app-controller-utils.js";
import type { ChannelId, MonoAgentAppLogger } from "../channels/types.js";
import { loadContinuationSettings } from "../continuations/continuation-config.js";
import type { InteractionBridgeHandle } from "../mcp/interaction-bridge.js";
import type { ContinuationServiceHandle } from "../continuations/continuation-service.js";
import type { MemoryRetrievalService } from "../memory/memory-retrieval.js";
import type { SeenNotifyDestinationCache } from "../delivery/seen-conversations.js";
import { agentArtifactDerivedRoots } from "../artifacts/agent-artifact-paths.js";

import type { ProcessJobsServiceHandle } from "../process-jobs/process-jobs-service.js";
import type { AgentRootOwnership } from "../durable-state/agent-root-coordinator.js";
import {
  attestProcessJobsRootRegistrySnapshot,
  failedProcessJobsRootRegistryProtection,
  processJobsProtectionPolicyRoots,
  type ProcessJobsRootRegistrySnapshot,
} from "../process-jobs/process-jobs-root-registry.js";
import {
  resolveProcessJobsProtectionPosture,
  type ProcessJobsProtectionPosture,
} from "../process-jobs/process-jobs-protection.js";
import type { ProviderAuthObservationTracker } from "../providers/provider-auth-observations.js";
import { bindProcessJobWakeContextToResponder } from "../process-jobs/process-jobs-context.js";

type ConfiguredMemory = Awaited<ReturnType<typeof createConfiguredMemory>>;

export interface ResponderControllerPort {
  readonly activityTracker?: WorkerActivityTracker;
  readonly backgroundSnapshot?: BackgroundSnapshot | undefined;
  readonly cwd: string;
  readonly configPath: string;
  readonly configReadPath: string;
  readonly loadedChannelConfigs?: ReadonlyMap<ChannelId, unknown>;
  readonly privateRuntimePaths?: import("../composition/app-config.js").PrivateBackgroundRuntimePaths | undefined;
  readonly env: Record<string, string | undefined>;
  readonly logger: MonoAgentAppLogger | undefined;
  readonly runtime: MonoRuntimeLike | undefined;
  readonly activeRuntimes: MonoRuntimeLike[];
  readonly interactionBridge: InteractionBridgeHandle | undefined;
  readonly continuationService: ContinuationServiceHandle | undefined;
  readonly processJobsService: ProcessJobsServiceHandle | undefined;
  readonly processJobsStateDir: string | undefined;
  readonly agentRootOwnership: AgentRootOwnership;
  readonly processJobsRegistry: ProcessJobsRootRegistrySnapshot | undefined;
  readonly processJobsProtectionPosture?: ProcessJobsProtectionPosture | undefined;
  readonly seenNotifyDestinations: SeenNotifyDestinationCache;
  readonly providerAuthObservations?: ProviderAuthObservationTracker;
  readonly restartAuthority?: TuiRestartAuthority | undefined;
  providerUsageFor?(config: MonoAgentConfig): ProviderUsageOperator;
  sandboxEngineFor(coreConfig: MonoAgentConfig): SandboxEngine | undefined;
  memoryStore(coreConfig: MonoAgentConfig): Promise<ConfiguredMemory>;
  ensureSharedMemoryRetrieval(
    coreConfig: MonoAgentConfig,
    store: ConfiguredMemory,
  ): MemoryRetrievalService | undefined;
  reportMemoryRecallStatus(coreConfig: MonoAgentConfig, service: MemoryRetrievalService | undefined): boolean;
  adapterSendToolsRuntimeOptions(coreConfig: MonoAgentConfig): Promise<{
    readonly createExtension?: (
      suppressInteractionTools: (metadata: Record<string, unknown> | undefined) => boolean,
    ) => RuntimeOptionsExtension;
    readonly blockingToolNames: readonly string[];
  }>;
  requestModelOverrideRuntimeOptions(
    coreConfig: MonoAgentConfig,
  ): {
    readonly extension: RuntimeOptionsExtension;
    readonly compactionEndpoint: (model: string, context1M?: boolean) => Promise<Awaited<ReturnType<ReturnType<typeof createRequestModelOverrideRuntimeExtension>>>["runtimeOptions"]>;
    readonly targetsProcessJobsPiNative: (metadata: Record<string, unknown> | undefined) => boolean;
  };
  buildRuntimeForModel(
    coreConfig: MonoAgentConfig,
  ): (model: RuntimeModelReference) => MonoRuntimeLike;
  observabilityContext(): Promise<{
    readonly sourceId?: string;
    readonly sourceLabel?: string;
    readonly configPath?: string;
  }>;
  recordSessionEvent(event: ConfiguredAgentSessionEvent, coreConfig: MonoAgentConfig): void;
}

/**
 * The channel whose conversations the reader already owns a session boundary
 * for. `tui` is the compatibility-named gui/operator channel behind the web
 * console and other maintained operator clients: each console thread has a permanent conversation id and an
 * explicit "new thread" action, so a daily bucket on top of it just severs a
 * live conversation at midnight — the next morning's follow-up woke with no
 * transcript and had to reconstruct it through History runs scope.
 */
const SELF_BOUNDED_CHANNEL_ID = "tui";

/** @internal deterministic composition contract used by focused tests. */
export function replyArtifactStorageMaxBytesForMcpApps(
  mcpAppsEnabled: boolean,
  maxStorageBytes: number | "unlimited" = DEFAULT_REPLY_FILE_STORAGE_MAX_BYTES,
): number | "unlimited" {
  if (maxStorageBytes === "unlimited" || !mcpAppsEnabled) return maxStorageBytes;
  if (maxStorageBytes <= DEFAULT_MCP_APP_AUDIT_STORAGE_MAX_BYTES) {
    throw new RangeError("artifacts.replyFiles.maxStorageBytes must exceed the MCP App audit reserve (1048576 bytes) when MCP Apps are enabled.");
  }
  return maxStorageBytes - DEFAULT_MCP_APP_AUDIT_STORAGE_MAX_BYTES;
}

/** The rollover policy this channel's responder runs under. */
export function sessionRolloverForChannel(
  channelId: ChannelId | undefined,
  configured: MonoAgentConfig["runtime"]["session"]["rollover"],
): MonoAgentConfig["runtime"]["session"]["rollover"] {
  return channelId === SELF_BOUNDED_CHANNEL_ID ? "none" : configured;
}

/** Whether `telegram.projects.enabled` is set; an unreadable config reads as off. */
async function telegramProjectsConfigured(configPath: string): Promise<boolean> {
  try {
    const projects = readJsonSection((await readSettingsJson(configPath)).json, "telegram").projects;
    return typeof projects === "object" && projects !== null && (projects as Record<string, unknown>).enabled === true;
  } catch {
    return false;
  }
}

export async function buildResponder(
  controller: ResponderControllerPort,
  coreConfig: MonoAgentConfig,
  channelId?: ChannelId,
  processJobConversationScheme?: string,
): Promise<AgentResponder> {
  const processJobsRegistry = controller.processJobsRegistry
    ?? failedProcessJobsRootRegistryProtection(controller.agentRootOwnership.agentRoot);
  const processJobsProtectionPosture = controller.processJobsProtectionPosture
    ?? resolveProcessJobsProtectionPosture({
      settings: { enabled: false, unsafeAllowUnprotectedState: false },
      registry: processJobsRegistry,
      coreConfig,
    });
  const processJobsProtectedRoots = processJobsProtectionPolicyRoots(processJobsRegistry);
  const boundary = effectiveSandboxBoundary({ config: coreConfig,
    posture: processJobsProtectionPosture, protectedRoots: processJobsProtectedRoots, registeredRootCount: processJobsRegistry.kind === "ready" ? processJobsRegistry.roots.length : 0 });
  // Private handoff bytes are not reply payloads or model inputs. Protect the
  // active registry and its machine-wide rendezvous under existing native policy.
  const traceRegistry = await resolveAppTraceRegistryDir({ cwd: controller.cwd, configPath: controller.configReadPath, env: controller.env });
  const previewPrivateRoots = [...new Set([traceRegistry, resolveGlobalTraceRegistryDir(controller.env)].map(compactionPreviewCredentialDirectory))];
  const policy = boundary.policy?.mode === "native" ? protectSandboxRoots(boundary.policy, previewPrivateRoots) : boundary.policy;
  const modelBoundaryConfig = policy === undefined ? coreConfig : { ...coreConfig, sandbox: policy };
  const sandboxEngine = boundary.requiresEngine ? controller.sandboxEngineFor(modelBoundaryConfig) : undefined;
  const sessionRollover = sessionRolloverForChannel(channelId, coreConfig.runtime.session.rollover);
  const runtime = controller.runtime ?? createConfiguredAgentRuntimeForApp({
    config: modelBoundaryConfig,
    cwd: controller.cwd,
    ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
  }, {
    suppressSandboxEngine: !boundary.requiresEngine,
    configPath: controller.configPath,
  });
  if (!controller.activeRuntimes.includes(runtime)) {
    controller.activeRuntimes.push(runtime);
  }
  const memoryBackend = await controller.memoryStore(coreConfig);
  const memoryRetrieval = controller.ensureSharedMemoryRetrieval(coreConfig, memoryBackend);
  const memory = memoryRetrieval ?? memoryBackend;
  controller.reportMemoryRecallStatus(coreConfig, memoryRetrieval);
  const adapterSendTools = await controller.adapterSendToolsRuntimeOptions(coreConfig);
  const historyToolSupport = historyToolRouteSupport();
  const replyPartBudget = createReplyPartBudget();
  const suggestedReplies = isSuggestRepliesToolAllowed(coreConfig.tools)
    ? createSuggestRepliesService({ budget: replyPartBudget }) : undefined;
  const restartProposals = isProposeRestartToolAllowed(coreConfig.tools)
    ? createRestartProposalService({
        authority: controller.restartAuthority,
        budget: replyPartBudget,
      })
    : undefined;
  const mcpAppsEnabled = runtimeRouteSupportsMcpApps(coreConfig);
  const replyArtifactStorage = replyArtifactStorageBudgetFor(
    coreConfig.artifacts.dir,
    replyArtifactStorageMaxBytesForMcpApps(mcpAppsEnabled, coreConfig.artifacts.replyFiles?.maxStorageBytes),
  );
  const artifactDerivedRoots = agentArtifactDerivedRoots(coreConfig.artifacts.dir);
  const continuationStateDir = (await loadContinuationSettings({
    cwd: controller.cwd,
    configPath: controller.configReadPath,
    env: controller.env,
  })).stateDir;
  const replyArtifactPrivateRoots = [
    resolve(controller.cwd, ".mono-agent"),
    controller.configPath,
    controller.configReadPath,
    coreConfig.context.identityPath,
    coreConfig.context.soulPath,
    coreConfig.context.skillsRoot,
    coreConfig.memory?.path,
    coreConfig.tools.mcpConfigPath,
    coreConfig.providers?.piAuthPath,
    coreConfig.runtime.session.root,
    coreConfig.traceability.registryDir,
    ...previewPrivateRoots,
    continuationStateDir,
    ...processJobsProtectedRoots,
    artifactDerivedRoots.history,
  ].filter((path): path is string => path !== undefined);
  const replyArtifacts = createReplyArtifactService({
    artifactDir: coreConfig.artifacts.dir,
    workspace: coreConfig.runtime.workspace,
    privateRoots: replyArtifactPrivateRoots,
    retentionDays: coreConfig.artifacts.retention.maxAgeDays,
    ...(coreConfig.artifacts.replyFiles === undefined ? {} : { maxFileBytes: coreConfig.artifacts.replyFiles.maxFileBytes }),
    replyPartBudget,
    storageBudget: replyArtifactStorage,
    ...(controller.logger === undefined ? {} : { logger: controller.logger }),
  });
  const mcpApps = mcpAppsEnabled
    ? createMcpAppService({
        artifactDir: coreConfig.artifacts.dir,
        retentionDays: coreConfig.artifacts.retention.maxAgeDays,
        replyPartBudget,
        storageBudget: replyArtifactStorage,
        ...(coreConfig.artifacts.replyFiles === undefined ? {} : { aggregateStorageMaxBytes: coreConfig.artifacts.replyFiles.maxStorageBytes }),
      })
    : undefined;
  const mcpAppsBase = mcpApps?.createExtension;
  const conversationTitleBase = isSetConversationTitleToolAllowed(coreConfig.tools)
    ? createSetConversationTitleRuntimeExtension()
    : undefined;
  const replyArtifactsBase = isPublishReplyFileToolAllowed(coreConfig.tools)
    ? replyArtifacts.createExtension
    : undefined;
  const historyExtension = createHistoryRuntimeExtension({
    historyRoot: resolve(coreConfig.artifacts.dir, "..", "history"), artifactDir: coreConfig.artifacts.dir, policy: coreConfig.tools,
    scopeRollovers: { said: sessionRollover ?? coreConfig.runtime.session.rollover ?? "none",
      tools: coreConfig.runtime.session.rollover ?? "none", runs: coreConfig.runtime.session.rollover ?? "none" },
    capabilities: { said: coreConfig.runtime.session.continuity?.enabled !== false && historyToolSupport.said,
      tools: historyToolSupport.tools, runs: historyToolSupport.runs },
    onUnavailable: () => controller.logger?.warn?.("History endpoint could not start; retained evidence is unavailable this run."),
  });
  // Always active: a no-op for interactive turns (which carry no cron/webhook
  // metadata), it applies the per-trigger model/effort override otherwise.
  const requestModelOverride = controller.requestModelOverrideRuntimeOptions(modelBoundaryConfig);
  const adapterSendToolsExtension = adapterSendTools.createExtension?.(requestSuppressesInteractionTools);
  const observabilityContext = await controller.observabilityContext();
  const datedConversationSearch = coreConfig.memory?.mode === "bujo" && coreConfig.memory.backend === "bujo" && coreConfig.tools.conversationSearch?.datedSnippets === true;
  const loadedChannels = controller.loadedChannelConfigs;
  const consoleProjectsExtension = observabilityContext.sourceId === undefined ? undefined : createConsoleProjectsRuntimeExtension({
    sourceId: observabilityContext.sourceId, policy: coreConfig.tools,
    channelProjects: loadedChannels === undefined ? await telegramProjectsConfigured(controller.configReadPath)
      : () => messagingConfig(loadedChannels).telegram?.projects?.enabled === true,
    datedSnippets: datedConversationSearch,
    readConversation: coreConfig.tools.conversationRead?.enabled === true,
    onUnavailable: () => { controller.logger?.warn?.(datedConversationSearch ? "conversation_search_unavailable" : "Console project tools could not authenticate the active turn; tools are unavailable."); },
  });
  // Same app boundary, plus the stable request-time clear-sessions and
  // peer overlays. Never substitute host execution for an unavailable engine.
  const clearPolicy = clearSessionsSandboxPolicy({ cwd: controller.agentRootOwnership.agentRoot,
    ...(policy === undefined ? {} : { sandboxPolicy: policy }), suppressSyntheticSandbox: processJobsProtectionPosture.suppressSyntheticSandbox });
  const root = dirname(coreConfig.artifacts.dir);
  const checkedPolicy = clearPolicy && processJobsProtectedRoots.length && Object.keys(coreConfig.peers ?? {}).length
    ? protectSandboxRoots(clearPolicy, [join(root, "peer-threads"), join(root, "acp-peer-handoff")]) : clearPolicy ?? policy;
  const configuredBrowserCommand = coreConfig.tools.web?.fetch?.browserCommand;
  const sharedBrowserExtension = observabilityContext.sourceId === undefined ? undefined : createSharedBrowserRuntimeExtension({
    sourceId: observabilityContext.sourceId, policy: coreConfig.tools,
    ...(checkedPolicy === undefined ? {} : { sandboxPolicy: checkedPolicy }),
    ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
    // Exactly as authored: an omitted command keeps the default selection.
    ...(configuredBrowserCommand === undefined ? {} : { browserCommand: configuredBrowserCommand }),
    workspace: coreConfig.runtime.workspace,
    onUnavailable: (reason) => { controller.logger?.warn?.("Shared Chrome or Use Computer is unavailable for this web turn.", { reason }); },
    computer: createComputerUseDispatchBinding({ config: coreConfig, env: controller.env }),
    // A neutral owner message may offer one browser (isolated or negotiated
    // shared Chrome) and the configured desktop driver, each confirmed live.
    agentEntry: createAgentEntryRuntimeExtension({
      sourceId: observabilityContext.sourceId, config: coreConfig, ...(controller.env === undefined ? {} : { env: controller.env }), policy: coreConfig.tools,
      ...(checkedPolicy === undefined ? {} : { sandboxPolicy: checkedPolicy }),
      ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
      ...(configuredBrowserCommand === undefined ? {} : { browserCommand: configuredBrowserCommand }),
      workspace: coreConfig.runtime.workspace,
      onUnavailable: (reason) => { controller.logger?.warn?.("Agent-started browser is unavailable for this web turn.", { reason }); },
    }),
  });
  // Only the web operator responder decides built-in desktop exposure per
  // request; every other channel keeps the configured static server.
  const computerUseExtension = channelId === "tui" ? createComputerUseRuntimeExtension({
    config: coreConfig, env: controller.env,
    ...(controller.logger?.warn === undefined ? {} : { onWarning: (message: string) => { controller.logger?.warn?.(message); } }),
  }) : undefined;
  const conversationTitleExtension = conversationTitleBase;
  const mcpAppsExtension = mcpAppsBase;
  const replyArtifactsExtension = replyArtifactsBase;
  const usage = controller.providerUsageFor?.(coreConfig);
  const runtimeOptionsForRequest = composeRuntimeOptionExtensions([
    usage === undefined ? undefined : createProviderUsageRuntimeExtension(usage, coreConfig.tools),
    conversationTitleExtension,
    observabilityContext.sourceId === undefined || !isSetAgentLogoToolAllowed(coreConfig.tools) ? undefined
      : createSetAgentLogoRuntimeExtension({ sourceId: observabilityContext.sourceId, policy: coreConfig.tools,
        workspace: coreConfig.runtime.workspace, privateRoots: [...replyArtifactPrivateRoots, coreConfig.artifacts.dir] }),
    restartProposals?.extension,
    suggestedReplies?.extension,
    consoleProjectsExtension,
    mcpAppsExtension,
    replyArtifactsExtension,
    adapterSendToolsExtension,
    requestModelOverride.extension,
  ]);
  // The override factory is needed whenever the ROUTER is active, not merely
  // when backups exist: the router freezes the model chain, so an override must
  // run on a runtime whose chain has it as primary. A primary configured for
  // same-model retries gets a retry-only chain and is therefore routed too —
  // keying this off configured backups alone silently ran per-trigger overrides
  // on the chain primary instead of the requested model. Only a genuinely
  // unrouted runtime honors the per-run model directly.
  const runtimeForModel = runtimeUsesFallbackRouter(coreConfig.runtime)
    || coreConfig.subagents?.definitions?.some((role) => role.choicePolicy?.choices.some((entry) => entry.source === "native"))
    ? controller.buildRuntimeForModel(modelBoundaryConfig)
    : undefined;
  const retiredSelectedSkills = coreConfig.context.selectedSkills.filter(isRetiredProjectSkillName);
  if (retiredSelectedSkills.length > 0) {
    controller.logger?.warn?.(
      "Retired project skill selection ignored; remove it from context.selectedSkills or MONO_AGENT_SELECTED_SKILLS.",
      { skills: retiredSelectedSkills },
    );
  }
  const postedReplyHistory = createSlackPostedReplyHistory({
    maxMessages: DEFAULT_HISTORY_MAX_MESSAGES,
    ...(coreConfig.runtime.session.rollover === undefined
      ? {}
      : { rollover: coreConfig.runtime.session.rollover }),
    ...(coreConfig.runtime.session.rolloverTimezone === undefined
      ? {}
      : { rolloverTimezone: coreConfig.runtime.session.rolloverTimezone }),
  });
  const responder = await createConfiguredAgentResponderForApp({

    config: modelBoundaryConfig,
    cwd: controller.cwd,
    // The host's resolved environment is authoritative for credential checks;
    // falling back to process.env would hide a secret supplied only here.
    env: controller.env,
    runtime,
    ...(runtimeForModel === undefined ? {} : { runtimeForModel }),
    ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
    ...(memory !== undefined && { memory }),
    ...(controller.interactionBridge === undefined ? {} : { turnHistoryEnricher: controller.interactionBridge }),
    ...(controller.interactionBridge === undefined ? {} : { progressCapabilityIssuer: controller.interactionBridge }),
    ...(controller.continuationService === undefined
      ? {}
      : { continuationCapabilityIssuer: controller.continuationService }),
    ...(runtimeOptionsForRequest === undefined ? {} : { runtimeOptionsForRequest }),
    // Resolve only the model endpoint and context policy: the composed turn extension also
    // allocates tools and request-scoped resources, which compaction must not run.
    runtimeOptionsForManualCompaction: async (model: string, context1M?: boolean) => {
      const runtimeOptions = await requestModelOverride.compactionEndpoint(model, context1M);
      return {
        context1MModels: runtimeOptions?.context1MModels,
        customProvider: runtimeOptions?.customProvider,
        customModel: runtimeOptions?.customModel,
        modelCapabilities: runtimeOptions?.modelCapabilities,
        isPrivateProvider: runtimeOptions?.isPrivateProvider,
      };
    },
    onMemoryRememberUnavailable: (error) => {
      controller.logger?.warn?.(
        "Remember tool endpoint could not start; durable memory writes are unavailable this run.",
        { error: error instanceof Error ? error.message : String(error) },
      );
    },
    onMemoryRecallUnavailable: (error) => {
      controller.logger?.warn?.(
        "MemoryRecall tool endpoint could not start; continuing without the explicit tool.",
        { error: reasonOf(error) },
      );
    },
    onMemoryJournalUnavailable: () => {
      controller.logger?.warn?.(
        "MemoryJournal tool endpoint could not start; continuing without chronological memory browsing.",
      );
    },
    onMemoryWarning: (message) => {
      controller.logger?.warn?.(message);
    },
    onToolHistoryWarning: (message) => {
      controller.logger?.warn?.(message);
    },
    ...(controller.logger?.warn === undefined ? {} : {
      onComputerUseWarning: (message: string) => { controller.logger?.warn?.(message); },
    }),
    // Preserve per-app trace-source identity and config-path correlation.
    observabilityContext,
    onSessionEvent: (event) => controller.recordSessionEvent(event, coreConfig),
  }, {
    historyExtension: historyExtension ?? null,
    ...(channelId === "tui" && sharedBrowserExtension ? { browserExtension: sharedBrowserExtension } : {}),
    ...(computerUseExtension === undefined ? {} : { computerUseExtension }),
    processJobs: {
      registry: processJobsRegistry,
      service: controller.processJobsService,
      channelId,
      ...(processJobConversationScheme === undefined
        ? {}
        : { conversationScheme: processJobConversationScheme }),
      protectionPosture: processJobsProtectionPosture,
      routesOnlyPiNative: requestModelOverride.targetsProcessJobsPiNative,
    },
    // Only the responder's own bucketing changes. History runs scope above keeps the
    // CONFIGURED policy on purpose: it strips `#YYYY-MM-DD` only under `daily`,
    // and dropping that here would hide every run this console thread already
    // recorded under a dated id from the un-dated id it now runs as.
    ...(sessionRollover === undefined ? {} : { sessionRollover }),
    wrapHistoryStore: postedReplyHistory.wrapHistoryStore,
    // Follow the local JSONL source of truth, not outer exporter work:
    // exporter start/finish may still be pending after the summary commits.
    onRunArtifactCommitted: ({ phase, runId, conversationId, summary }) => {
      if (isNotifyDestinationConversationId(conversationId)) {
        controller.seenNotifyDestinations.invalidate();
      }
      if (phase === "started") controller.providerAuthObservations?.runStarted(runId);
      else if (summary !== undefined) controller.providerAuthObservations?.observe(summary);
    },
  });
  const replyResponder = replyArtifacts.wrapResponder(responder);
  const suggestedReplyResponder = suggestedReplies === undefined ? replyResponder : suggestedReplies.wrapResponder(replyResponder);
  const proposedReplyResponder = restartProposals === undefined ? suggestedReplyResponder : restartProposals.wrapResponder(suggestedReplyResponder);
  const richReplyResponder = postedReplyHistory.wrapResponder(
    mcpApps === undefined ? proposedReplyResponder : mcpApps.wrapResponder(proposedReplyResponder),
  );
  const wakeResponder = bindProcessJobWakeContextToResponder(richReplyResponder);
  const observed = channelId !== "tui" ? wakeResponder : { ...wakeResponder,
    respond: (...args: Parameters<typeof wakeResponder.respond>) => observeMonoToolRosterDuring(
      (names) => observeSettingsToolRoster(coreConfig, names), () => wakeResponder.respond(...args)),
  };
  const finalResponder = controller.activityTracker === undefined ? observed : trackResponderActivity(observed, controller.activityTracker);
  if (channelId === "tui" && observabilityContext.sourceId) {
    if (sharedBrowserExtension && !boundary.blocked) {
      bindBrowserIntent(finalResponder, observabilityContext.sourceId, { configured: coreConfig.tools.computerUse !== undefined },
        (reason) => { controller.logger?.warn?.("Agent-started access was not confirmed; this web turn continues without it.", { reason }); });
    }
    bindBrowserReadiness(finalResponder, createBrowserReadiness({
      sourceId: observabilityContext.sourceId, policy: coreConfig.tools,
      ...browserCommandSelection(configuredBrowserCommand), workspace: coreConfig.runtime.workspace,
      ...(checkedPolicy === undefined ? {} : { sandboxPolicy: checkedPolicy }),
      ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
      async acquire() {
        if (boundary.blocked || (checkedPolicy?.mode === "native" && !sandboxEngine)) throw new Error();
        const snapshot = await attestProcessJobsRootRegistrySnapshot(processJobsRegistry, coreConfig.runtime.workspace);
        const lease = controller.agentRootOwnership.coordinator.acquireRequestLease(snapshot.generation);
        try {
          await attestProcessJobsRootRegistrySnapshot(snapshot, coreConfig.runtime.workspace);
          return lease;
        } catch (error) { lease.releaseAfterSettlement(); throw error; }
      },
    }));
  }
  return finalResponder;
}

export function requestModelOverrideRuntimeOptions(
  controller: ResponderControllerPort,
  coreConfig: MonoAgentConfig,
): {
  readonly extension: RuntimeOptionsExtension;
  readonly compactionEndpoint: (model: string, context1M?: boolean) => Promise<Awaited<ReturnType<ReturnType<typeof createRequestModelOverrideRuntimeExtension>>>["runtimeOptions"]>;
  readonly targetsProcessJobsPiNative: (metadata: Record<string, unknown> | undefined) => boolean;
} {
  const options = {
    ...(controller.logger === undefined ? {} : { logger: controller.logger }),
    baseModel: coreConfig.runtime.model,
    ...(coreConfig.runtime.context1MModels === undefined ? {} : { context1MModels: coreConfig.runtime.context1MModels }),
    ...(configuredRuntimeFallbackModels(coreConfig.runtime).length === 0
      ? {}
      : { fallbackModels: configuredRuntimeFallbackModels(coreConfig.runtime) }),
    ...((coreConfig.runtime.fallbacks?.length ?? 0) === 0
      ? {}
      : { fallbackRoutes: coreConfig.runtime.fallbacks }),
    ...(coreConfig.runtime.effort === undefined ? {} : { baseEffort: coreConfig.runtime.effort }),
    ...(coreConfig.providers?.local === undefined ? {} : { localProviders: coreConfig.providers.local }),
  };
  const extension = createRequestModelOverrideRuntimeExtension(options);
  return {
    extension: async (input) => extension({ request: input.request }),
    compactionEndpoint: async (model, context1M) => (await extension({ request: { metadata: { web: { model, ...(context1M === undefined ? {} : { context1M }) } } } })).runtimeOptions,
    targetsProcessJobsPiNative: (metadata) => requestModelOverrideRoutesOnlyPiNative(metadata, options),
  };
}

export function buildRuntimeForModel(
  controller: ResponderControllerPort,
  coreConfig: MonoAgentConfig,
): (model: RuntimeModelReference) => MonoRuntimeLike {
  const cache = new Map<string, MonoRuntimeLike>();
  const registry = controller.processJobsRegistry
    ?? failedProcessJobsRootRegistryProtection(controller.agentRootOwnership.agentRoot);
  const posture = controller.processJobsProtectionPosture ?? resolveProcessJobsProtectionPosture({
    settings: { enabled: false, unsafeAllowUnprotectedState: false }, registry, coreConfig });
  const boundary = effectiveSandboxBoundary({ config: coreConfig, posture,
    protectedRoots: processJobsProtectionPolicyRoots(registry) });
  const suppressSandboxEngine = !boundary.requiresEngine;
  const sandboxEngine = suppressSandboxEngine ? undefined : controller.sandboxEngineFor({
    ...coreConfig, ...(boundary.policy === undefined ? {} : { sandbox: boundary.policy }) });
  return (model) => {
    const key = modelReferenceKey(model);
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const runtime = createConfiguredAgentRuntimeForApp({
      config: coreConfig,
      cwd: controller.cwd,
      model,
      ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
    }, {
      suppressSandboxEngine,
      configPath: controller.configPath,
    });
    cache.set(key, runtime);
    controller.activeRuntimes.push(runtime);
    return runtime;
  };
}

export async function adapterSendToolsRuntimeOptions(controller: ResponderControllerPort, coreConfig: MonoAgentConfig): Promise<{
  readonly createExtension?: (
    suppressInteractionTools: (metadata: Record<string, unknown> | undefined) => boolean,
  ) => RuntimeOptionsExtension;
  readonly blockingToolNames: readonly string[];
}> {
  const input: MonoAgentAppConfigInput = { env: controller.env, cwd: controller.cwd, configPath: controller.configReadPath,
    ...(controller.privateRuntimePaths === undefined ? {} : { privateRuntimePaths: controller.privateRuntimePaths }) };
  const bridgeEnv = controller.interactionBridge?.env();
  const appOwnedInteraction = controller.interactionBridge === undefined || bridgeEnv === undefined
    ? undefined
    : {
        bridgeUrl: controller.interactionBridge.url,
        bridgeToken: controller.interactionBridge.token,
        timeoutMs: bridgeEnv.MONO_AGENT_ASK_USER_TIMEOUT_MS === "none"
          ? null
          : Number(bridgeEnv.MONO_AGENT_ASK_USER_TIMEOUT_MS),
      };
  const load = () => controller.loadedChannelConfigs === undefined ? undefined : messagingConfig(controller.loadedChannelConfigs);
  const resolveSettings = (loaded = load()) => resolveAdapterSendToolsSettings(input, {
    allowedTools: coreConfig.tools.allowedTools,
    disallowedTools: coreConfig.tools.disallowedTools,
    logger: controller.logger,
    suppressInteractionTools: false,
    ...(loaded === undefined ? {} : { loaded }),
    ...(appOwnedInteraction === undefined ? {} : { interaction: appOwnedInteraction }),
  });
  const settings = await resolveSettings();
  if (settings === undefined && controller.loadedChannelConfigs === undefined) {
    return { blockingToolNames: [] };
  }
  const toolNames = settings === undefined ? [] : adapterSendToolNames(settings);
  const blockingToolNames = toolNames.filter((name) => !isInteractionToolName(name));
  controller.logger?.info?.("Adapter send tools enabled.", { tools: toolNames });
  // Forward the posted-message index path so `SlackSendMessage` links each post
  // back to the producing conversation (so a later in-thread reply resumes it).
  const indexPath = resolvePostedMessageIndexPath(await resolveAppArtifactDir(input));
  const createExtension = (
    suppressInteractionTools: (metadata: Record<string, unknown> | undefined) => boolean,
  ): RuntimeOptionsExtension => async (requestInput) => {
    const loaded = load();
    const active = loaded === undefined ? settings : await resolveSettings(loaded);
    const activeTools = active === undefined ? [] : adapterSendToolNames(active);
    const effectiveToolNames = suppressInteractionTools(requestInput.request.metadata) ? activeTools.filter((name) => !isInteractionToolName(name)) : activeTools;
    const runOutputRoot = active?.telegram?.sendTools?.pathScope === "run-output" ? agentArtifactDerivedRoots(coreConfig.artifacts.dir).outbound : undefined;
    if (effectiveToolNames.length === 0) {
      return { runtimeOptions: {}, cleanup: async () => {} };
    }
    const effectiveInteraction = effectiveToolNames.some(isInteractionToolName)
      ? active?.askUser
      : undefined;
    return await createAdapterSendToolsRuntimeExtension(
      controller.configReadPath,
      controller.cwd,
      effectiveToolNames,
      indexPath,
      effectiveInteraction,
      runOutputRoot,
      controller.interactionBridge,
      active?.telegram?.projects === true,
      loaded === undefined ? undefined : messagingToolConfig({
        ...(loaded.slack !== undefined && effectiveToolNames.includes("SlackSendMessage") ? { slack: loaded.slack } : {}),
        ...(loaded.telegram !== undefined && effectiveToolNames.some((name) => name === "TelegramSendMessage" || name === "TelegramSendFile") ? { telegram: loaded.telegram } : {}),
      }),
    )(requestInput);
  };
  return { createExtension, blockingToolNames };
}
