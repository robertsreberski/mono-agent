import { dirname } from "node:path";
import { listTraceSources, type TraceSourceListItem } from "@mono-agent/observability";
import { resolveGlobalTraceRegistryDir } from "../../composition/app-config.js";
import { backgroundSnapshotFromMetadata, decodeBackgroundSnapshot, sameBackgroundCoreSnapshot, type BackgroundSnapshot } from "../background/background-snapshot.js";
import { loadedTriggerProofMatches } from "../background/loaded-trigger-proof.js";
import { launchdWorkerInfo } from "./launchd-worker.js";
import type { LaunchctlRunner } from "./launchd.js";
import { managedSettingsLifecycleTarget } from "./managed-settings-lifecycle.js";
import { managedSettingsOperationWriter, readManagedSettingsOperation, type ManagedSettingsOperation } from "./managed-settings-operation.js";
import { inspectManagedSettingsTarget } from "./managed-settings-target.js";

interface ReadyIncarnation {
  readonly sourceId: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly snapshot: BackgroundSnapshot;
}

/** A ready trace alone is not authority: the caller also verifies the loaded job. */
export function managedSettingsReadyTrace(source: TraceSourceListItem | undefined): ReadyIncarnation | undefined {
  if (source?.health !== "running" || source.pid === undefined || source.configPath === undefined
    || (source.metadata?.lifecycle as { startupCompleted?: unknown } | undefined)?.startupCompleted !== true) return undefined;
  const snapshot = backgroundSnapshotFromMetadata(source.metadata);
  if (snapshot?.configPath !== source.configPath) return undefined;
  return { sourceId: source.sourceId, pid: source.pid, startedAt: source.startedAt, snapshot };
}

/** Undo may resume a process parked at the barrier before the restore was published. */
export async function managedSettingsReconnectId(record: ManagedSettingsOperation, ready: ReadyIncarnation, home: string): Promise<string | undefined> {
  const startedAt = Date.parse(ready.startedAt);
  if ((record.phase !== "restart_accepted" && record.phase !== "dispatch_started") || record.reconnected !== undefined
    || ready.sourceId !== record.binding.sourceId || ready.snapshot.configPath !== record.binding.configPath
    || (ready.pid === record.binding.process.pid && startedAt === Date.parse(record.binding.process.startedAt))
    || !Number.isFinite(startedAt)) return undefined;
  const restore = record.restore;
  if (restore !== undefined && restore.phase !== "restore_not_done") {
    if ((restore.phase !== "start_dispatched" && restore.phase !== "start_accepted")
      || ready.snapshot.configFingerprint !== restore.expectedConfigFingerprint) return undefined;
    const prior = decodeBackgroundSnapshot(record.binding.loadedSnapshot);
    return await loadedTriggerProofMatches(ready.snapshot, ready, prior.triggerInputsFingerprint, home) ? restore.operationId : undefined;
  }
  if (startedAt < Date.parse(record.dispatch.startedAt) || ready.snapshot.configFingerprint !== record.save.expectedConfigFingerprint) return undefined;
  return await loadedTriggerProofMatches(ready.snapshot, ready, record.save.expectedTriggerInputsFingerprint, home) ? record.operationId : undefined;
}

/** Ready witness only. No work is dispatched, and lifecycle is already owned. */
export async function attestManagedSettingsReady(input: {
  readonly held: object;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly ready?: ReadyIncarnation;
  /** Only the explicit owner command that just approved and started this job may supply this. */
  readonly ownerApprovedSnapshot?: BackgroundSnapshot;
  readonly loadSources?: () => Promise<readonly TraceSourceListItem[]>;
}): Promise<boolean> {
  const target = managedSettingsLifecycleTarget(input.held);
  const record = await readManagedSettingsOperation(target);
  if (record === undefined || record.reconnected !== undefined || (record.phase !== "dispatch_started" && record.phase !== "restart_accepted")) return false;
  const loadSources = input.loadSources ?? (async () => (await listTraceSources({ registryDir: resolveGlobalTraceRegistryDir(process.env) })).sources);
  const ready = input.ready ?? managedSettingsReadyTrace((await loadSources()).find((source) => source.sourceId === record.binding.sourceId));
  if (ready === undefined) return false;
  const home = dirname(dirname(target.paths.logDir));
  const reconnectId = await managedSettingsReconnectId(record, ready, home);
  if (reconnectId === undefined) return false;
  const worker = await launchdWorkerInfo(input.runner, target.label, input.uid, { home });
  if (!worker.loaded || worker.relaunchOnFailure !== true || worker.workerPid !== ready.pid || worker.definition === undefined) return false;
  if (worker.definition.configPath !== record.binding.configPath || worker.definition.cwd !== record.binding.cwd) return false;
  const identity = await inspectManagedSettingsTarget({ target, definition: worker.definition, runner: input.runner, uid: input.uid, signal: AbortSignal.timeout(3_000) });
  if (identity.definitionDigest !== record.binding.definitionDigest || identity.runtimeDigest !== record.binding.runtimeDigest
    || identity.helperDigest !== record.binding.helperDigest) {
    // Explicit start/restart may republish the loaded job with newly approved
    // argv/runtime. The owner command still holds the lifecycle lock, and the
    // new loaded definition and its ready worker must both prove that exact
    // snapshot in addition to the retained operation's fingerprint check.
    const approved = input.ownerApprovedSnapshot;
    if (approved === undefined || !sameBackgroundCoreSnapshot(ready.snapshot, approved)
      || !sameBackgroundCoreSnapshot(decodeBackgroundSnapshot(worker.definition.expectedBackgroundSnapshot), approved)) return false;
  }
  await managedSettingsOperationWriter.attest(input.held, record.operationId, reconnectId);
  return true;
}
