import { messagingConfig } from "../channels/loaded-messaging.js";
import { recoverConfiguredUpkeepAccounting } from "../composition/configured-tool-history.js";
import { agentArtifactDerivedRoots } from "../artifacts/agent-artifact-paths.js";
import { resolve } from "node:path";
import { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import type { MonoAgentConfig } from "@mono-agent/config";
import type { NotifyDeliveryContext } from "@mono-agent/contracts";
import type { MonoRuntimeLike, SandboxEngine } from "@mono-agent/turn/host/types";
import {
  DEFAULT_MEMORY_FORGET_BACKUP_MAX_AGE_DAYS,
  DEFAULT_MEMORY_FORGET_BACKUP_MAX_COUNT,
} from "@mono-agent/memory/bujo";
import { deliverWebNotification } from "@mono-agent/web";

import { loadAppCoreConfig, resolveAppArtifactDir } from "../composition/app-config.js";
import type { MonoAgentAppConfigInput } from "../composition/app-config.js";
import { createConfiguredAgentRuntimeForApp } from "../composition/configured-runtime.js";
import type { createConfiguredMemory } from "../composition/configured-memory.js";
import { routeProactiveNotification } from "../delivery/proactive-notify.js";
import type { NotifyDeliveryResult } from "../channels/types.js";
import { startMemoryRituals } from "../memory/memory-rituals.js";
import type { RunningRituals } from "../memory/memory-rituals.js";
import { startArtifactRetentionScheduler } from "../artifacts/artifact-retention.js";
import type { RunningArtifactRetentionScheduler } from "../artifacts/artifact-retention.js";
import { resolveNotifyDestinations } from "../delivery/notify-destinations.js";
import type { NotifyDestination } from "../delivery/notify-destinations.js";
import { reasonOf } from "./app-controller-utils.js";
import type { ChannelDriver, ChannelId, MonoAgentAppLogger, RunningChannel } from "../channels/types.js";
import type { SeenNotifyDestinationCache } from "../delivery/seen-conversations.js";
import type { ProcessJobsProtectionPosture } from "../process-jobs/process-jobs-protection.js";

type ConfiguredMemory = Awaited<ReturnType<typeof createConfiguredMemory>>;

interface NotifyControllerPort {
  readonly logger: MonoAgentAppLogger | undefined;
  readonly running: Map<ChannelId, RunningChannel>;
  /** Registered drivers, so a destination SCHEME resolves to the id its owner runs under. */
  readonly drivers: readonly ChannelDriver[];
  observabilityContext(): Promise<{
    readonly sourceId?: string;
    readonly sourceLabel?: string;
    readonly configPath?: string;
  }>;
}

interface DestinationsControllerPort {
  readonly env: Record<string, string | undefined>;
  readonly cwd: string;
  readonly configReadPath: string;
  readonly privateRuntimePaths?: import("../composition/app-config.js").PrivateBackgroundRuntimePaths | undefined;
  readonly logger: MonoAgentAppLogger | undefined;
  readonly running: Map<ChannelId, RunningChannel>;
  readonly seenNotifyDestinations: SeenNotifyDestinationCache;
  readonly loadedChannelConfigs?: ReadonlyMap<ChannelId, unknown>;
}

interface MaintenanceControllerPort extends NotifyControllerPort, DestinationsControllerPort {
  readonly runtime: MonoRuntimeLike | undefined;
  readonly activeRuntimes: MonoRuntimeLike[];
  readonly processJobsProtectionPosture?: ProcessJobsProtectionPosture | undefined;
  stopped: boolean;
  memoryRituals: RunningRituals | undefined;
  artifactRetentionScheduler: RunningArtifactRetentionScheduler | undefined;
  artifactRetentionGeneration: number;
  rememberSelectedSkills(coreConfig: MonoAgentConfig): void;
  sandboxEngineFor(coreConfig: MonoAgentConfig): SandboxEngine | undefined;
  memoryStore(coreConfig: MonoAgentConfig): Promise<ConfiguredMemory>;
  stopArtifactRetentionScheduler(): void;
  reconcileStaleRunsOnce(artifactDir: string): Promise<void>;
}

export async function startMemoryRitualsIfConfigured(controller: MaintenanceControllerPort, reason: string): Promise<void> {
  if (controller.stopped) {
    return;
  }
  let coreConfig: MonoAgentConfig;
  try {
    const input: MonoAgentAppConfigInput = { env: controller.env, cwd: controller.cwd, configPath: controller.configReadPath,
        ...(controller.privateRuntimePaths === undefined ? {} : { privateRuntimePaths: controller.privateRuntimePaths }) };
    coreConfig = await loadAppCoreConfig(input);
    controller.rememberSelectedSkills(coreConfig);
  } catch {
    // Config not ready yet — consolidation will start on the next applyConfigChange.
    return;
  }

  if (coreConfig.memory?.mode !== "bujo") {
    return;
  }

  const boundary = await inspectEffectiveSandboxBoundary(coreConfig, { cwd: controller.cwd,
    configPath: controller.configReadPath, env: controller.env });
  const sandboxEngine = boundary.requiresEngine ? controller.sandboxEngineFor({ ...coreConfig,
    ...(boundary.policy === undefined ? {} : { sandbox: boundary.policy }) }) : undefined;
  const runtime = controller.runtime ?? createConfiguredAgentRuntimeForApp({
    config: coreConfig,
    cwd: controller.cwd,
    ...(sandboxEngine === undefined ? {} : { sandboxEngine }),
  }, {
    suppressSandboxEngine: !boundary.requiresEngine,
  });
  if (!controller.activeRuntimes.includes(runtime)) {
    controller.activeRuntimes.push(runtime);
  }
  const store = await controller.memoryStore(coreConfig);
  // Duck-type: only bujo-tier BujoMemoryStore has consolidate().
  // Cast through unknown to bypass the MemoryStore contract's type mismatch.
  const storeAsAny = store as unknown as Record<string, unknown>;
  if (
    store === undefined ||
    typeof storeAsAny["consolidate"] !== "function" ||
    typeof storeAsAny["tier"] !== "function"
  ) {
    controller.logger?.info?.("Memory consolidation scheduler skipped — store does not support consolidate().", { reason });
    return;
  }

  const bujoStore = store as unknown as {
    tier(): string;
    consolidate(): Promise<unknown>;
  };

  // `memory.mode` is "bujo", but the store derives the runtime tier from its options: without a
  // `memory.llm` it downgrades to "journal", where startMemoryRituals is a no-op. Don't claim the
  // scheduler started in that case — log an accurate skip instead.
  const tier = bujoStore.tier();
  if (tier !== "bujo") {
    controller.logger?.info?.(
      "Memory consolidation scheduler skipped — configured bujo mode resolved to the journal tier because memory.llm is missing.",
      { reason, tier },
    );
    return;
  }

  controller.memoryRituals = startMemoryRituals({
    store: bujoStore,
    ...(coreConfig.memory.consolidation !== undefined && { consolidation: coreConfig.memory.consolidation }),
    ...(controller.logger !== undefined && {
      logger: {
        info: (m: string) => controller.logger?.info?.(m),
        warn: (m: string) => controller.logger?.warn?.(m),
      },
    }),
  });

  controller.logger?.info?.("Memory consolidation scheduler started.", { reason, mode: "bujo" });
}

export function stopMemoryRituals(controller: MaintenanceControllerPort): void {
  const rituals = controller.memoryRituals;
  if (rituals === undefined) {
    return;
  }
  controller.memoryRituals = undefined;
  try {
    rituals.stop();
  } catch (error) {
    controller.logger?.warn?.("Memory consolidation scheduler did not stop cleanly.", {
      reason: reasonOf(error),
    });
    return;
  }
  controller.logger?.info?.("Memory consolidation scheduler stopped.");
}

export function restartArtifactRetentionScheduler(controller: MaintenanceControllerPort, artifactDir: string, reason: string): void {
  controller.stopArtifactRetentionScheduler();
  const generation = ++controller.artifactRetentionGeneration;
  void (async () => {
    let coreConfig: MonoAgentConfig;
    try {
      const input: MonoAgentAppConfigInput = { env: controller.env, cwd: controller.cwd, configPath: controller.configReadPath,
        ...(controller.privateRuntimePaths === undefined ? {} : { privateRuntimePaths: controller.privateRuntimePaths }) };
      coreConfig = await loadAppCoreConfig(input);
      controller.rememberSelectedSkills(coreConfig);
    } catch (error) {
      controller.logger?.warn?.("Artifact retention scheduler skipped until core config loads.", { reason: reasonOf(error) });
      void controller.reconcileStaleRunsOnce(artifactDir);
      return;
    }
    if (controller.stopped || generation !== controller.artifactRetentionGeneration) {
      return;
    }
    controller.artifactRetentionScheduler = startArtifactRetentionScheduler({
      artifactDir,
      retention: coreConfig.artifacts.retention,
      memoryRetention: coreConfig.artifacts.memoryRetention,
      ...(coreConfig.memory === undefined ? {} : { memoryRoot: coreConfig.memory.path }),
      ...(controller.logger === undefined ? {} : { logger: controller.logger }),
      beforeFirstRun: async () => {
        try {
          await recoverConfiguredUpkeepAccounting(agentArtifactDerivedRoots(coreConfig.artifacts.dir).history, resolve(artifactDir, "tool-output"), message => controller.logger?.warn?.(message));
        } catch { controller.logger?.warn?.("Upkeep accounting degraded: startup recovery unavailable."); }
        await controller.reconcileStaleRunsOnce(artifactDir);
      },
    });
    controller.logger?.info?.("Artifact retention scheduler started.", {
      reason,
      artifactDir,
      agent: {
        maxAgeDays: coreConfig.artifacts.retention.maxAgeDays,
        maxCount: coreConfig.artifacts.retention.maxCount,
        dryRun: coreConfig.artifacts.retention.dryRun,
      },
      memory: {
        maxAgeDays: coreConfig.artifacts.memoryRetention.maxAgeDays,
        maxCount: coreConfig.artifacts.memoryRetention.maxCount,
        dryRun: coreConfig.artifacts.memoryRetention.dryRun,
      },
      forgetBackups: coreConfig.memory === undefined
        ? { enabled: false }
        : {
            enabled: true,
            memoryRoot: coreConfig.memory.path,
            maxAgeDays: DEFAULT_MEMORY_FORGET_BACKUP_MAX_AGE_DAYS,
            maxCount: DEFAULT_MEMORY_FORGET_BACKUP_MAX_COUNT,
            dryRun: coreConfig.artifacts.memoryRetention.dryRun,
          },
    });
  })();
}

export function stopArtifactRetentionScheduler(controller: MaintenanceControllerPort): void {
  controller.artifactRetentionGeneration += 1;
  const scheduler = controller.artifactRetentionScheduler;
  if (scheduler === undefined) {
    return;
  }
  controller.artifactRetentionScheduler = undefined;
  try {
    scheduler.stop();
  } catch (error) {
    controller.logger?.warn?.("Artifact retention scheduler did not stop cleanly.", {
      reason: reasonOf(error),
    });
    return;
  }
  controller.logger?.info?.("Artifact retention scheduler stopped.");
}

export async function notifyDestination(
  controller: NotifyControllerPort,
  conversationId: string,
  text: string,
  options?: { readonly verbatim?: boolean; readonly deliveryKey?: string; readonly deliveryContext?: NotifyDeliveryContext },
  sourceChannelId?: ChannelId,
): Promise<NotifyDeliveryResult> {
  if (conversationId === "web:new") {
    if (sourceChannelId !== "cron" && sourceChannelId !== "webhook") {
      return {
        delivered: false,
        code: "unsupported_web_notification_source",
        reason: "web:new is available only to cron and webhook notification channels.",
        retryable: false,
      };
    }
    if (options?.verbatim !== true || options.deliveryKey === undefined) {
      return {
        delivered: false,
        code: "invalid_web_notification",
        reason: "web:new requires verbatim delivery with a stable delivery key.",
        retryable: false,
      };
    }
    if (
      sourceChannelId === "cron"
      && (
        options.deliveryContext?.kind !== "cron"
        || !isCanonicalCronDelivery(
          options.deliveryContext.jobId,
          options.deliveryContext.runId,
          options.deliveryKey,
        )
      )
    ) {
      return {
        delivered: false,
        code: "invalid_cron_notification_identity",
        reason: "New cron web notifications require structured jobId/runId identity matching the delivery key.",
        retryable: false,
      };
    }
    try {
      const { sourceId } = await controller.observabilityContext();
      if (sourceId === undefined) {
        return {
          delivered: false,
          code: "missing_source_id",
          reason: "The agent has no stable source id for web notification delivery.",
          retryable: false,
        };
      }
      const delivered = await deliverWebNotification({
        sourceId,
        triggerKind: sourceChannelId,
        deliveryKey: options.deliveryKey,
        text,
        ...(options.deliveryContext?.kind === "cron"
          ? { jobId: options.deliveryContext.jobId, runId: options.deliveryContext.runId }
          : {}),
      });
      controller.logger?.info?.("Web notification conversation delivered.", {
        sourceId,
        triggerKind: sourceChannelId,
        threadId: delivered.threadId,
        duplicate: delivered.duplicate,
      });
      return { delivered: true, code: delivered.duplicate ? "duplicate" : "delivered" };
    } catch (error) {
      const code = typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "web_notification_failed";
      const reason = reasonOf(error);
      controller.logger?.warn?.("Web notification conversation was not delivered.", {
        triggerKind: sourceChannelId,
        code,
        reason,
      });
      return { delivered: false, code, reason, retryable: false };
    }
  }
  if (conversationId.startsWith("web:")) {
    return {
      delivered: false,
      code: "unsupported_web_destination",
      reason: "The only supported web notification destination is web:new.",
      retryable: false,
    };
  }
  const result = await routeProactiveNotification({
    conversationId,
    text,
    running: controller.running,
    // A plugin channel may run under a custom id while owning a fixed
    // conversation scheme; the driver list is what maps one to the other.
    drivers: controller.drivers,
    ...(options?.verbatim === undefined ? {} : { verbatim: options.verbatim }),
    ...(options?.deliveryKey === undefined ? {} : { deliveryKey: options.deliveryKey }),
    ...(options?.deliveryContext === undefined ? {} : { deliveryContext: options.deliveryContext }),
    ...(controller.logger === undefined ? {} : { logger: controller.logger }),
  });
  // Make the delivery outcome inspectable (the failure cases already warn inside
  // the router / channel hooks; log the success path too so a notify is auditable).
  if (result.delivered) {
    controller.logger?.info?.("Proactive notification delivered.", { conversationId });
  }
  return result;
}

function isCanonicalCronDelivery(jobId: string, runId: string, deliveryKey: string): boolean {
  const prefix = `cron:${encodeURIComponent(jobId)}:`;
  if (!runId.startsWith(prefix)) return false;
  const identity = runId.slice(prefix.length);
  const manual = /^(.*):m([1-9][0-9]*)$/u.exec(identity);
  const timestamp = manual?.[1] ?? identity;
  if (timestamp.length === 0 || Number.isNaN(Date.parse(timestamp))) return false;
  return deliveryKey === `${runId}:success`
    || new RegExp(`^${escapeRegExp(runId)}:failure:[^:]+$`, "u").test(deliveryKey);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export async function listNotifyDestinations(controller: DestinationsControllerPort): Promise<readonly NotifyDestination[]> {
  const input: MonoAgentAppConfigInput = { env: controller.env, cwd: controller.cwd, configPath: controller.configReadPath,
        ...(controller.privateRuntimePaths === undefined ? {} : { privateRuntimePaths: controller.privateRuntimePaths }) };
  const artifactDir = await resolveAppArtifactDir(input);
  const seenDestinations = await controller.seenNotifyDestinations.list(artifactDir);
  return await resolveNotifyDestinations({
    loaded: messagingConfig(controller.loadedChannelConfigs ?? new Map()),
    artifactDir,
    seenDestinations,
    isRunning: (id) => controller.running.has(id),
  });
}
