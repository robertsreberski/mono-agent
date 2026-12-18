import { isDeepStrictEqual } from "node:util";
import { helpersInverseRefused } from "../../setup/settings-helpers.js";
import { record as jsonRecord } from "../../setup/agent-settings-registry.js";
import { listenerGroups, listenerSectionChanged } from "../../setup/settings-listener-policy.js";
import { readLoadedTriggerProof } from "../background/loaded-trigger-proof.js";
import { captureSettingsTriggerInputs, captureTriggerInputFingerprint } from "../../setup/settings-trigger-inputs.js";
import { hasCredentialFence } from "../../setup/channel-credential-fence.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { triggerFolderChanged } from "../../setup/settings-trigger-folders.js";
import { SETTINGS_V2_GROUPS, type AgentSettingsProcess, type SettingsV2Group } from "@mono-agent/channel-operator";
import { readSettingsJson, readSettingsJsonBackup, restoreGuardedSettingsJson, SettingsJsonError, withSettingsJsonLock } from "@mono-agent/contracts";
import { listTraceSources, type TraceSourceListItem } from "@mono-agent/observability";
import type {
  ManagedSettingsStatus, SettingsEligibility, SettingsRecovery, SettingsReconnect, SettingsRestoreReview,
  SettingsRestartDisposition, SettingsSaveRequest, SettingsV2RestoreReview, SettingsV2SaveRequest, WebManagedSettingsController,
} from "@mono-agent/web";
import { evaluateSettingsInverse, parseSettingsDocument } from "../../setup/agent-settings-v2-policy.js";
import { withConfigCandidate } from "../../setup/config-candidate-validation.js";
import { validateMonoAgentFolder } from "../../doctor/doctor.js";
import { managedSettingsDigest } from "../../setup/managed-settings-restart.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { resolveApprovedBackgroundSnapshot, stageApprovedBackgroundSnapshot } from "../background/approved-background-snapshot.js";
import {
  assertBackgroundInputVersionsUnchanged, backgroundSnapshotFromMetadata, captureDurableBackgroundInputs, decodeBackgroundSnapshot,
  encodeBackgroundSnapshot, fingerprintBackgroundRegularFile, sameBackgroundSnapshot,
} from "../background/background-snapshot.js";
import { selectBackgroundOperationalEnvironment } from "../background/background-environment.js";
import { managedBackgroundEnvironment } from "../background/target.js";
import { managedSettingsReadyTrace, managedSettingsReconnectId } from "./managed-settings-reconnect.js";
import { loadBackgroundSnapshotKey } from "../background/background-snapshot-key.js";
import { acquireBackgroundWorkerLease } from "../background/background-worker-lease.js";
import { acquireManagedRuntimePublicationBarrier } from "../managed-runtime/managed-runtime-publication.js";
import { verifyManagedRuntimeLaunch } from "../managed-runtime/background-runtime.js";
import { withManagedSettingsLifecycle } from "./managed-settings-lifecycle.js";
import {
  listManagedSettingsOperations, MANAGED_SETTINGS_HOLD_MS, managedSettingsMaintenanceHeld, managedSettingsOperationWriter,
  readManagedSettingsOperation, type ManagedSettingsOperation,
} from "./managed-settings-operation.js";
import { inspectManagedSettingsTarget } from "./managed-settings-target.js";
import { deriveLaunchdLabel, kickstart, launchdPathsFor, makeLaunchctlRunner, readLaunchdField, serviceTarget, type LaunchctlRunner } from "./launchd.js";
import { launchdWorkerInfo } from "./launchd-worker.js";

const WAIT_MS = 120_000;
const REVIEW_MS = 5 * 60_000;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const NO_RECOVERY = (reason: Extract<SettingsRecovery, { status: "unavailable" }>["reason"]) => ({ status: "unavailable", reason }) as const;
const AVAILABLE = { status: "available" } as const;
const ineligible = (reason: Extract<SettingsEligibility, { available: false }>["reason"]) => ({ available: false, reason }) as const;
const eligible = { available: true } as const;
const readyTrace = (source: TraceSourceListItem | undefined) => source?.health === "running"
  && (source.metadata?.lifecycle as { startupCompleted?: unknown } | undefined)?.startupCompleted === true;
const sameProcess = (left: Pick<TraceSourceListItem, "pid" | "startedAt">, right: AgentSettingsProcess) => left.pid === right.pid && left.startedAt === right.startedAt;
const downReason = (record: ManagedSettingsOperation): ReturnType<typeof NO_RECOVERY> | undefined => {
  if (record.abandoned) return NO_RECOVERY("target_changed");
  if (!("save" in record)) return NO_RECOVERY("no_confirmed_save");
  if (record.phase === "restart_refused" || record.phase === "restart_preparation_refused") return NO_RECOVERY("restart_refused");
  if (record.phase !== "dispatch_started" && record.phase !== "restart_accepted") return NO_RECOVERY("restart_not_attempted");
  if ((record.restore !== undefined && record.restore.phase !== "restore_not_done") || record.reconnected !== undefined) return NO_RECOVERY("already_used");
  return undefined;
};

interface ControllerOptions {
  readonly home?: string;
  readonly registryDir: string;
  readonly runner?: LaunchctlRunner;
  readonly uid?: number;
  readonly clock?: () => number;
  readonly loadSources?: () => Promise<readonly TraceSourceListItem[]>;
  readonly isAlive?: (pid: number) => boolean;
  readonly acquireLease?: typeof acquireBackgroundWorkerLease;
  readonly acquireBarrier?: typeof acquireManagedRuntimePublicationBarrier;
  readonly workerInfo?: typeof launchdWorkerInfo;
  readonly verifyRuntime?: typeof verifyManagedRuntimeLaunch;
  readonly ownerEnv?: Readonly<Record<string, string | undefined>>;
}

/** No paths, snapshots or digests cross the Console port. */
export function createManagedSettingsController(options: ControllerOptions): WebManagedSettingsController & {
  previewOwnerRestore(configPath: string): Promise<{ id: string; sourceId: string; configPath: string; review: SettingsV2RestoreReview } | undefined>;
  restoreForOwner(sourceId: string, id: string, restoreId: string, receipt: string): Promise<SettingsRecovery>;
} {
  const home = options.home ?? accountHomeDirectory();
  const uid = options.uid ?? process.getuid!();
  const runner = options.runner ?? makeLaunchctlRunner(1_200);
  const now = options.clock ?? Date.now;
  const workerInfo = options.workerInfo ?? launchdWorkerInfo;
  const sourceList = options.loadSources ?? (async () => (await listTraceSources({ registryDir: options.registryDir })).sources);
  const isAlive = options.isAlive ?? ((pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; } });
  const target = (label: string) => ({ label, paths: launchdPathsFor(label, home) });
  const getSource = async (id: string) => (await sourceList()).find((source) => source.sourceId === id);
  const recoverySecret = randomBytes(32);
  const unavailable = () => NO_RECOVERY("controller_unavailable");
  // The Automations state each issued review bound, by receipt. It only names
  // why a confirmation is refused; the signed receipt alone decides.
  const reviewedControls = new Map<string, string>();
  const rememberControl = (receipt: string, expires: number, control: string | undefined) => {
    for (const [key] of reviewedControls) if (Number(key.split(".")[0]) <= now()) reviewedControls.delete(key);
    if (control === undefined) return;
    if (reviewedControls.size >= 64) reviewedControls.delete(reviewedControls.keys().next().value!);
    if (expires > now()) reviewedControls.set(receipt, control);
  };

  const lookup = async (sourceId: string, id?: string): Promise<ManagedSettingsOperation | undefined> => {
    // With live discovery we know the exact canonical label and must fail
    // closed if its record is unreadable. Without discovery, match only fully
    // verified records; an undecodable record never authorizes recovery.
    const path = (await getSource(sourceId).catch(() => undefined))?.configPath;
    const knownLabel = path !== undefined && isAbsolute(path) && resolve(path) === path ? deriveLaunchdLabel(path) : undefined;
    const matching = (await listManagedSettingsOperations(home, knownLabel)).filter((row) => row.binding.sourceId === sourceId
      && (id === undefined || row.operationId === id || row.restore?.operationId === id));
    if (matching.length > 1) throw new Error("Ambiguous retained settings target.");
    return matching[0];
  };

  async function definitelyUnloaded(label: string): Promise<boolean> {
    const info = await workerInfo(runner, label, uid, { home }).catch(() => undefined);
    return info?.loaded === false;
  }

  async function canonicalBinding(record: ManagedSettingsOperation): Promise<boolean> {
    return await realpath(record.binding.configPath).catch(() => undefined) === record.binding.configPath
      && await realpath(record.binding.cwd).catch(() => undefined) === record.binding.cwd;
  }

  async function observe(label: string, signal = AbortSignal.timeout(4_000)) {
    const t = target(label);
    const raw = await runner(["print", serviceTarget(label, uid)]);
    const info = await workerInfo(runner, label, uid, { home }, raw);
    if (!info.loaded || info.definition === undefined || info.relaunchOnFailure !== true) return undefined;
    const definition = info.definition;
    if (definition.plistPath !== t.paths.plistPath || definition.stdoutPath !== t.paths.stdoutPath || definition.stderrPath !== t.paths.stderrPath
      || resolve(definition.configPath) !== definition.configPath || deriveLaunchdLabel(definition.configPath) !== label) return undefined;
    const anchor = { label, managedRoot: dirname(t.paths.logDir), configPath: definition.configPath,
      encodedSnapshot: definition.expectedBackgroundSnapshot, launchProof: definition.expectedManagedRuntimeLaunch };
    const identity = await inspectManagedSettingsTarget({ target: t, definition, runner, uid, signal });
    const capture = () => captureDurableBackgroundInputs({ cwd: definition.cwd, configPath: definition.configPath,
      ...(definition.envFile === undefined ? {} : { envFile: definition.envFile }), operationalEnvironment: definition.environment,
    });
    signal.throwIfAborted();
    return { t, raw, info, anchor, identity, definition, capture };
  }
  type Observed = NonNullable<Awaited<ReturnType<typeof observe>>>;
  const matches = (current: Observed, record: ManagedSettingsOperation) => current.definition.configPath === record.binding.configPath
    && current.definition.cwd === record.binding.cwd && Object.entries(current.identity).every(([key, value]) => record.binding[key as keyof typeof current.identity] === value);

  async function verifyLive(sourceId: string, identity: AgentSettingsProcess) {
    const source = await getSource(sourceId);
    if (!readyTrace(source) || source?.configPath === undefined || !isAbsolute(source.configPath)
      || !sameProcess(source, identity)) return { result: ineligible("target_unverified") };
    const configPath = await realpath(source.configPath);
    if (configPath !== source.configPath) return { result: ineligible("target_unverified") };
    if (hasCredentialFence(configPath)) return { result: ineligible("credential_setup_unfinished") };
    const label = deriveLaunchdLabel(configPath);
    let observed: Awaited<ReturnType<typeof observe>>;
    try { observed = await observe(label); } catch { return { result: ineligible("protocol_unavailable") }; }
    if (observed === undefined) return { result: ineligible("not_managed") };
    if (observed.info.workerPid !== identity.pid || !isAlive(identity.pid)) return { result: ineligible("target_unverified") };
    const core = backgroundSnapshotFromMetadata(source.metadata);
    if (core === undefined) return { result: ineligible("target_unverified") };
    const loaded = await readLoadedTriggerProof(core, identity, home);
    const approved = resolveApprovedBackgroundSnapshot(observed.anchor);
    if (loaded.triggerInputsFingerprint === undefined || loaded.triggerInputsRefused
      || !sameBackgroundSnapshot(loaded, approved)) return { result: ineligible("target_unverified") };
    const durable = await observed.capture();
    if (!sameBackgroundSnapshot(durable.snapshot, loaded)) return { result: ineligible("pending_settings") };
    return { result: eligible, observed, loaded, versions: durable.inputVersions };
  }

  async function eligibility(sourceId: string, identity: AgentSettingsProcess): Promise<SettingsEligibility> {
    try {
      const verified = await verifyLive(sourceId, identity);
      if (verified.observed !== undefined && managedSettingsMaintenanceHeld(await readManagedSettingsOperation(verified.observed.t), now())) return ineligible("busy");
      return verified.result;
    } catch { return ineligible("controller_unavailable"); }
  }

  async function prepareSave(sourceId: string, id: string, input: SettingsSaveRequest | SettingsV2SaveRequest): Promise<SettingsEligibility> {
    try {
      const source = await getSource(sourceId);
      if (source?.configPath === undefined || !isAbsolute(source.configPath)) return ineligible("target_unverified");
      const t = target(deriveLaunchdLabel(source.configPath));
      return await withManagedSettingsLifecycle(t, async (held) => {
        const existing = await readManagedSettingsOperation(t);
        if (managedSettingsMaintenanceHeld(existing, now())) return ineligible("busy");
        const proof = await verifyLive(sourceId, input.process);
        if (proof.observed === undefined) return proof.result;
        if (proof.observed.t.label !== t.label || Date.parse(input.expiresAt) <= now()
          || Date.parse(input.expiresAt) > now() + REVIEW_MS) return ineligible("target_unverified");
        assertBackgroundInputVersionsUnchanged(proof.versions);
        await managedSettingsOperationWriter.prepare(held, {
          operationId: id, binding: { sourceId, configPath: proof.observed.definition.configPath, cwd: proof.observed.definition.cwd,
            ...proof.observed.identity, process: input.process, expiresAt: input.expiresAt, revision: input.revision,
            ...(input.version === 2 ? { reviewVersion: 2 as const } : {}),
            receiptDigest: managedSettingsDigest(input.receipt), workerVersion: 1, helperVersion: 1,
            bootEnvironment: selectBackgroundOperationalEnvironment(proof.observed.definition.environment),
            loadedSnapshot: encodeBackgroundSnapshot(proof.loaded), holdUntil: new Date(now() + MANAGED_SETTINGS_HOLD_MS).toISOString() },
          ...(existing === undefined ? {} : { expected: { operationId: existing.operationId, phase: existing.phase } }),
        });
        return eligible;
      }) ?? ineligible("busy");
    } catch { return ineligible("controller_unavailable"); }
  }

  function positivelyDown(record: ManagedSettingsOperation, observed: Observed): boolean {
    return observed.info.workerPid === undefined && observed.info.pid === undefined && !isAlive(record.binding.process.pid)
      && ["not running", "waiting", "exited"].includes(readLaunchdField(observed.raw.stdout, "state") ?? "");
  }

  async function status(sourceId: string, id?: string): Promise<ManagedSettingsStatus | null> {
    const record = await lookup(sourceId, id);
    if (record === undefined) return null;
    // Keep historical operation reads, but don't label a newer file as loaded
    // based on an older verified Save & restart (for example after Save only).
    if (id === undefined && "save" in record && record.restore === undefined && record.reconnected?.operationId === record.operationId
      && (await readSettingsJson(record.binding.configPath).catch(() => undefined))?.version !== record.save.configDigest) return null;
    let restore: ManagedSettingsStatus["restore"];
    const priorRestore = record.restore;
    let reconnect: SettingsReconnect | undefined;
    let waitingUntil: string | undefined;
    let recovery = downReason(record) ?? AVAILABLE;
    if (priorRestore !== undefined) {
      restore = { id: priorRestore.operationId, kind: priorRestore.phase === "restoring" ? "unknown" : priorRestore.phase === "restore_not_done" ? "not_done" : "restored",
        ...("restoredAt" in priorRestore ? { restoredAt: priorRestore.restoredAt } : {}),
        start: priorRestore.phase === "start_accepted" ? "accepted" : priorRestore.phase === "start_refused" ? "refused" : priorRestore.phase === "start_dispatched" ? "unknown" : "not_requested" };
    }
    if ("dispatch" in record) {
      const restoreDispatch = priorRestore !== undefined && "startedAt" in priorRestore ? priorRestore : undefined;
      const relaunchId = restoreDispatch?.operationId ?? record.operationId;
      waitingUntil = restoreDispatch === undefined ? record.dispatch.waitingUntil : new Date(Date.parse(restoreDispatch.startedAt) + WAIT_MS).toISOString();
      reconnect = record.reconnected?.operationId === relaunchId ? "verified"
        : record.phase !== "restart_refused" && now() < Date.parse(waitingUntil) ? "waiting" : "not_confirmed";
      if (reconnect !== "verified" && (record.phase !== "restart_refused" || restoreDispatch !== undefined)) {
        const current = await observe(record.label).catch(() => undefined);
        if (current !== undefined && matches(current, record)) {
          const ready = managedSettingsReadyTrace(await getSource(sourceId).catch(() => undefined));
          const back = ready !== undefined && ready.pid === current.info.workerPid ? managedSettingsReconnectId(record, ready) : undefined;
          if (back === relaunchId) {
            await withManagedSettingsLifecycle(current.t, async (held) => {
              await managedSettingsOperationWriter.attest(held, record.operationId, relaunchId);
              reconnect = "verified";
            }).catch(() => undefined);
          } else if (positivelyDown(record, current)) reconnect = "not_running";
        } else if (recovery.status === "available") {
          recovery = NO_RECOVERY("target_changed");
          // After a successful owner stop the Console cannot start this job.
          // Offer a terminal *check*, not authorization: the terminal repeats
          // the proofs and must also acquire the publication barrier and lease.
          if (current === undefined && record.holdSuperseded && !isAlive(record.binding.process.pid)
            && await definitelyUnloaded(record.label) && await canonicalBinding(record)) {
            reconnect = "not_confirmed";
            const bytes = await restoreInputs(record).catch(() => NO_RECOVERY("backup_invalid"));
            recovery = "status" in bytes ? bytes : NO_RECOVERY("owner_restore_only");
          }
        }
      }
      if (recovery.status === "available") {
        if (reconnect === "verified") recovery = NO_RECOVERY("already_used");
        else if (!managedSettingsMaintenanceHeld(record, now())) recovery = NO_RECOVERY("hold_expired");
        else if (reconnect !== "not_running") recovery = NO_RECOVERY("down_unverified");
        else {
          const bytes = await restoreInputs(record).catch(() => NO_RECOVERY("backup_invalid"));
          if ("status" in bytes) recovery = bytes;
        }
      }
      if (restore !== undefined && restoreDispatch !== undefined) {
        restore = { ...restore, reconnect, waitingUntil };
        // The original Save remains, but cannot borrow the restored revision's proof.
        waitingUntil = record.dispatch.waitingUntil;
        reconnect = "not_running";
      }
    }
    const restart: SettingsRestartDisposition = record.phase === "restart_accepted" ? "accepted" : record.phase === "dispatch_started" ? "unknown"
      : record.phase === "restart_refused" || record.phase === "restart_preparation_refused" ? "refused" : "not_requested";
    return { id: record.operationId, ...(record.binding.reviewVersion === 2 ? { reviewVersion: 2 as const } : {}), save: "save" in record ? { kind: "committed", savedAt: record.save.savedAt, changeCount: record.save.changeCount }
      : { kind: record.phase === "saving" ? "unknown" : "not_done" }, restart,
      ...(reconnect === undefined ? {} : { reconnect }), ...(waitingUntil === undefined ? {} : { waitingUntil }),
      ...(restore === undefined ? {} : { restore }), recovery };
  }

  async function restoreInputs(record: ManagedSettingsOperation) {
    if (!("save" in record)) return NO_RECOVERY("no_confirmed_save");
    const path = record.binding.configPath;
    const currentStat = await lstat(path);
    if (!currentStat.isFile() || currentStat.nlink !== 1 || currentStat.size > MAX_CONFIG_BYTES) return NO_RECOVERY("config_changed");
    const active = await readSettingsJson(path);
    if (active.version !== record.save.configDigest || active.duplicateKeyPaths.length) return NO_RECOVERY("config_changed");
    const size = await lstat(`${path}.bak`).catch(() => undefined);
    if (size === undefined) return NO_RECOVERY("backup_missing");
    if (!size.isFile() || size.size > MAX_CONFIG_BYTES * 1.5) return NO_RECOVERY("backup_invalid");
    const slot = await readSettingsJsonBackup(path, true);
    if (slot.status !== "ok" || slot.backup.previousMissing) return NO_RECOVERY("backup_invalid");
    if (slot.digest !== record.save.backupDigest || slot.backup.intendedSha256 !== record.save.configDigest) return NO_RECOVERY("backup_changed");
    const prior = Buffer.from(slot.backup.previousBase64, "base64");
    const snapshot = decodeBackgroundSnapshot(record.binding.loadedSnapshot);
    if (snapshot.triggerInputsFingerprint === undefined || snapshot.triggerInputsRefused || record.save.expectedTriggerInputsFingerprint === undefined) return NO_RECOVERY("target_changed");
    const [, ino, n, mtime, ctime, mode] = snapshot.configFingerprint.split(":");
    if (ino === undefined || n === undefined || mtime === undefined || ctime === undefined || mode === undefined || prior.length > MAX_CONFIG_BYTES) return NO_RECOVERY("prior_invalid");
    const proofKey = await loadBackgroundSnapshotKey(path, { homeDir: home });
    const version = { dev: 0n, ino: BigInt(ino), size: BigInt(n), mtimeNs: BigInt(mtime), ctimeNs: BigInt(ctime), mode: BigInt(`0o${mode}`) };
    if (fingerprintBackgroundRegularFile({ path, label: "config", bytes: prior, version, proofKey }) !== snapshot.configFingerprint) return NO_RECOVERY("prior_invalid");
    return { prior, active: active.json, priorJson: parseSettingsDocument(prior), snapshot, proofKey, activeTriggerFingerprint: record.save.expectedTriggerInputsFingerprint, priorDigest: managedSettingsDigest(prior) };
  }

  function token(record: ManagedSettingsOperation, expires: number, priorDigest: string, owner: boolean, version: 1 | 2, review: unknown) {
    return createHmac("sha256", recoverySecret).update(JSON.stringify([record.operationId, record.binding, "save" in record ? record.save : null,
      priorDigest, record.restore?.operationId, expires, owner, version, review])).digest("hex");
  }

  async function withQuiescence<T>(record: ManagedSettingsOperation, owner: boolean, work: (
    current: ManagedSettingsOperation, observed: Observed | undefined, releaseWorker: () => Promise<void>, held: object,
  ) => Promise<T>): Promise<T | ReturnType<typeof NO_RECOVERY>> {
    return await withManagedSettingsLifecycle(target(record.label), async (held) => {
      const current = await readManagedSettingsOperation(target(record.label));
      if (current === undefined || current.operationId !== record.operationId
        || !await canonicalBinding(current)) return NO_RECOVERY("target_changed");
      const reason = downReason(current);
      if (reason !== undefined) return reason;
      if (!owner && !managedSettingsMaintenanceHeld(current, now())) return NO_RECOVERY("hold_expired");
      const barrier = await (options.acquireBarrier ?? acquireManagedRuntimePublicationBarrier)({ label: current.label, managedRoot: dirname(target(current.label).paths.logDir) });
      if (barrier === undefined) return NO_RECOVERY("busy");
      let lease: Awaited<ReturnType<typeof acquireBackgroundWorkerLease>>;
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        try { await lease?.release(); } finally { await barrier.release(); }
      };
      try {
        const stopAt = performance.now() + 2_000;
        do {
          lease = await (options.acquireLease ?? acquireBackgroundWorkerLease)(current.binding.configPath, { homeDir: home });
          if (lease !== undefined) break;
          await sleep(100);
        } while (performance.now() < stopAt);
        if (lease === undefined) return NO_RECOVERY("worker_running");
        const observed = await observe(current.label).catch(() => undefined);
        if (observed === undefined) {
          if (!owner) return NO_RECOVERY("target_changed");
          // Owner restore is file-only. A failed look at a live or ambiguous
          // job is not bootout evidence; require a definitive unloaded result.
          if (!await definitelyUnloaded(current.label)) return NO_RECOVERY("target_changed");
        } else if (!matches(observed, current)) return NO_RECOVERY("target_changed");
        // A live PID in the cached job can be parked at the barrier. A live
        // original incarnation or a positively ready replacement cannot be recovered.
        const incoming = await getSource(current.binding.sourceId).catch(() => undefined);
        if (isAlive(current.binding.process.pid) || (incoming?.pid !== undefined && incoming.configPath === current.binding.configPath
          && readyTrace(incoming) && isAlive(incoming.pid))) return NO_RECOVERY("worker_running");
        return await work(current, observed, release, held);
      } finally { await release(); }
    }) ?? NO_RECOVERY("busy");
  }

  function captureForRestore(record: ManagedSettingsOperation, observed: Observed | undefined) {
    if (observed !== undefined) return observed.capture();
    const snapshot = decodeBackgroundSnapshot(record.binding.loadedSnapshot);
    // Prior records without a retained non-secret boot environment remain
    // usable if the terminal can reconstruct the exact attested environment.
    return captureDurableBackgroundInputs({ cwd: record.binding.cwd, configPath: record.binding.configPath,
      envFile: snapshot.dotenvPath, operationalEnvironment: record.binding.bootEnvironment ?? managedBackgroundEnvironment(options.ownerEnv ?? process.env),
    });
  }

  type RestoreInputs = Exclude<Awaited<ReturnType<typeof restoreInputs>>, { status: "unavailable" }>;
  type RestoreCapture = Awaited<ReturnType<typeof captureForRestore>>;
  const matchNonConfigInputs = (snapshot: RestoreCapture["snapshot"], inputs: RestoreInputs) =>
    sameBackgroundSnapshot({ ...snapshot, configFingerprint: inputs.snapshot.configFingerprint,
      triggerInputsFingerprint: inputs.snapshot.triggerInputsFingerprint! }, inputs.snapshot);
  const matchActiveInputs = (snapshot: RestoreCapture["snapshot"], inputs: RestoreInputs) =>
    matchNonConfigInputs(snapshot, inputs) && snapshot.triggerInputsFingerprint === inputs.activeTriggerFingerprint;
  const reviewEvidence = ({ inverse, triggerFingerprint, activeFingerprint }: NonNullable<Awaited<ReturnType<typeof assessRestore>>>) =>
    [activeFingerprint, triggerFingerprint, ...(inverse.kind === "legacy" ? [] : [inverse.dependencies, inverse.effects])];
  async function assessRestore(record: ManagedSettingsOperation, inputs: RestoreInputs, durable: RestoreCapture, version: 1 | 2) {
    const environment = durable.environment;
    const inverse = await evaluateSettingsInverse(inputs.active, inputs.priorJson, {
      cwd: record.binding.cwd, configPath: record.binding.configPath, env: environment, durableEnvironment: { env: environment, fingerprint: JSON.stringify([durable.snapshot.dotenvFingerprint, durable.snapshot.operationalEnvironmentFingerprint]) }, getuid: () => uid, desktopHome: environment.HOME ?? home,
    }, version === 1 ? { legacy: true } : {});
    if (inverse.kind === "requires-v2-review" || (inverse.kind === "reviewed" && inverse.issues.length > 0)) return undefined;
    const triggers = await captureSettingsTriggerInputs({ cwd: record.binding.cwd, env: environment, json: inputs.priorJson });
    const triggerFingerprint = captureTriggerInputFingerprint(triggers, inputs.proofKey);
    if (triggerFingerprint !== inputs.snapshot.triggerInputsFingerprint) return undefined;
    return { inverse, triggers, triggerFingerprint, activeFingerprint: durable.snapshot.triggerInputsFingerprint };
  }
  function restoreValidation(record: ManagedSettingsOperation, candidate: string, durable: RestoreCapture, { inverse, triggers }: NonNullable<Awaited<ReturnType<typeof assessRestore>>>, provenance?: string) {
    return validateMonoAgentFolder({ cwd: record.binding.cwd, configPath: candidate,
      durableConfigPath: record.binding.configPath, env: durable.environment, builtInChannelsOnly: true, allowFilesystemWrites: false,
      triggerConfigs: triggers.configs, liveness: false, subprocessProbes: false,
      ...(inverse.kind === "reviewed" ? { attestedSettingsFiles: inverse.files, retainedSettingsBindings: inverse.retained } : {}),
      ...(provenance === undefined ? {} : { verifiedRuntimeProvenanceDetail: provenance }) });
  }
  async function preview(record: ManagedSettingsOperation, owner: boolean, version: 1): Promise<SettingsRestoreReview>;
  async function preview(record: ManagedSettingsOperation, owner: boolean, version: 2, groups?: readonly SettingsV2Group[], subagents?: boolean): Promise<SettingsV2RestoreReview>;
  async function preview(record: ManagedSettingsOperation, owner: boolean, version: 1 | 2,
    groups: readonly SettingsV2Group[] = [], subagents = false): Promise<SettingsRestoreReview | SettingsV2RestoreReview> {
    try {
      return await withQuiescence(record, owner, async (current, observed) => {
        if (hasCredentialFence(current.binding.configPath)) return NO_RECOVERY("credential_setup_unfinished");
        const inputs = await restoreInputs(current);
        if ("status" in inputs || !("save" in current)) return "status" in inputs ? inputs : NO_RECOVERY("no_confirmed_save");
        const durable = await captureForRestore(current, observed);
        if (!matchActiveInputs(durable.snapshot, inputs)) return NO_RECOVERY("target_changed");
        const assessment = await assessRestore(current, inputs, durable, version).catch(() => undefined);
        if (assessment === undefined) return NO_RECOVERY("prior_invalid");
        // A console restore never changes the trusted-host gate, and needs separate negotiation for ProcessJobs and subagent semantics.
        if (!owner && helpersInverseRefused(inputs.active, inputs.priorJson, groups.includes("helpers"), subagents)) return NO_RECOVERY("owner_restore_only");
        if (version === 2) {
          const report = await withConfigCandidate(inputs.prior, (path) => restoreValidation(current, path, durable, assessment));
          if (!report.structurallyValid) return NO_RECOVERY("prior_invalid");
        }
        assessment.triggers.assertCurrent();
        if (assessment.inverse.kind === "reviewed") assessment.inverse.assertTriggerFoldersCurrent();
        assertBackgroundInputVersionsUnchanged(durable.inputVersions);
        const full = assessment.inverse.kind === "reviewed" ? assessment.inverse.effects : [];
        const effects = full.filter(({ channel, start }) => start !== undefined ? groups.includes("trigger-folders") : channel === undefined || groups.includes(channel));
        if ((effects.length !== full.length || version === 2 && (listenerGroups.some((group) => !groups.includes(group)
          && listenerSectionChanged(group, inputs.active, inputs.priorJson)) || !groups.includes("cron") && !isDeepStrictEqual(jsonRecord(inputs.active.cron)?.jobs, jsonRecord(inputs.priorJson.cron)?.jobs)
          || !groups.includes("webhook-endpoints") && !isDeepStrictEqual(jsonRecord(inputs.active.webhook)?.endpoints, jsonRecord(inputs.priorJson.webhook)?.endpoints)
          || !groups.includes("trigger-folders") && (["cron", "webhook"] as const).some((kind) => triggerFolderChanged(kind, inputs.active, inputs.priorJson))))
          && !effects.some(({ code }) => code === "other-config-restored")) effects.push({ code: "other-config-restored" });
        const expires = now() + REVIEW_MS;
        const receipt = `${expires}.${token(current, expires, inputs.priorDigest, owner, version, [...reviewEvidence(assessment), groups, subagents])}`;
        rememberControl(receipt, expires, assessment.inverse.kind === "reviewed" ? assessment.inverse.cronControl?.evidence : undefined);
        return { status: "ready", receipt,
          expiresAt: new Date(expires).toISOString(), savedAt: current.save.savedAt,
          ...(version === 2 ? { version, effects } : {}) } as const;
      });
    } catch { return unavailable(); }
  }

  async function execute(sourceId: string, id: string, nextId: string, receipt: string, owner: boolean, version: 1 | 2,
    reserve?: () => boolean, groups: readonly SettingsV2Group[] = [], subagents = false): Promise<SettingsRecovery> {
    try {
      const record = await lookup(sourceId, id);
      if (record === undefined || record.operationId !== id) return NO_RECOVERY("target_changed");
      return await withQuiescence(record, owner, async (current, observed, releaseWorker, held) => {
        if (hasCredentialFence(current.binding.configPath)) return NO_RECOVERY("credential_setup_unfinished");
        const inputs = await restoreInputs(current);
        if ("status" in inputs || !("save" in current)) return "status" in inputs ? inputs : NO_RECOVERY("no_confirmed_save");
        const prior = inputs.prior;
        const [expiry, signature] = receipt.split(".");
        const expires = Number(expiry);
        if (!/^\d{13}\.[a-f0-9]{64}$/u.test(receipt) || signature === undefined || expires <= now() || expires > now() + REVIEW_MS) return NO_RECOVERY("review_expired");
        const durable = await captureForRestore(current, observed);
        const assessment = await assessRestore(current, inputs, durable, version).catch(() => undefined);
        if (assessment === undefined) return NO_RECOVERY("prior_invalid");
        if (!owner && helpersInverseRefused(inputs.active, inputs.priorJson, groups.includes("helpers"), subagents)) return NO_RECOVERY("owner_restore_only");
        const expected = token(current, expires, inputs.priorDigest, owner, version, [...reviewEvidence(assessment), groups, subagents]);
        if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
          // Still refused. A receipt this controller issued, whose bound Automations
          // state differs from the current one, names that change to a console that
          // reviewed Scheduled jobs; anything else is an expired review.
          const bound = reviewedControls.get(receipt);
          const fresh = assessment.inverse.kind === "reviewed" ? assessment.inverse.cronControl?.evidence : undefined;
          return NO_RECOVERY(bound !== undefined && bound !== fresh && (groups.includes("cron") || groups.includes("trigger-folders")) ? "automations_changed" : "review_expired");
        }
        if (!matchActiveInputs(durable.snapshot, inputs)) return NO_RECOVERY("target_changed");
        const runtime = observed === undefined ? undefined : await (options.verifyRuntime ?? verifyManagedRuntimeLaunch)({ currentCliPath: observed.definition.cliPath, launchProof: observed.anchor.launchProof, homeDir: home });
        let checkpointed = false;
        let refusal: ReturnType<typeof NO_RECOVERY> | undefined;
        // Automations owns pause state. A console that reviewed Scheduled jobs
        // is told it changed; another caller is asked to review again.
        const automationsChanged = NO_RECOVERY((groups.includes("cron") || groups.includes("trigger-folders")) ? "automations_changed" : "review_expired");
        const reviewedControl = assessment.inverse.kind === "reviewed" ? assessment.inverse.cronControl?.evidence : undefined;
        let lastChecked = assessment;
        try {
          const assertBoth = () => {
            assessment.triggers.assertCurrent();
            if (assessment.inverse.kind === "reviewed") assessment.inverse.assertTriggerFoldersCurrent();
            assertBackgroundInputVersionsUnchanged(durable.inputVersions);
          };
          await restoreGuardedSettingsJson(current.binding.configPath, prior, { expectedVersion: current.save.configDigest, expectedBackupDigest: current.save.backupDigest,
          // After the last recheck, re-read Automations' state under the settings
          // lock, immediately before the rename.
          verifyBeforePublish: async () => {
            const control = lastChecked.inverse.kind === "reviewed" ? lastChecked.inverse.cronControl : undefined;
            if (control === undefined) return;
            if (await control.recheck().catch(() => undefined) !== reviewedControl) { refusal = automationsChanged; throw new Error("Automations state changed after review."); }
          },
          assertBeforePublish: () => {
            if (hasCredentialFence(current.binding.configPath)) {
              refusal = NO_RECOVERY("credential_setup_unfinished"); throw new Error("Token setup is unfinished.");
            }
            try { assertBoth(); }
            catch (error) { refusal = NO_RECOVERY("config_changed"); throw error; }
          },
          validate: async (_json, candidate) => {
            const recheck = async () => {
              if (hasCredentialFence(current.binding.configPath)) {
                refusal = NO_RECOVERY("credential_setup_unfinished"); throw new Error("Token setup is unfinished.");
              }
              const fresh = await restoreInputs(current);
              const liveDurable = await captureForRestore(current, observed);
              const checked = "status" in fresh || !matchActiveInputs(liveDurable.snapshot, fresh) ? undefined : await assessRestore(current, fresh, liveDurable, version).catch(() => undefined);
              if (checked !== undefined && checked.inverse.kind === "reviewed" && checked.inverse.cronControl?.evidence !== reviewedControl) {
                refusal = automationsChanged; throw new Error("Automations state changed after review.");
              }
              if (checked === undefined || token(current, expires, inputs.priorDigest, owner, version, [...reviewEvidence(checked), groups, subagents]) !== expected) {
                refusal = NO_RECOVERY("prior_invalid"); throw new Error("Restore review inputs changed.");
              }
              lastChecked = checked;
              return checked;
            };
            const checked = await recheck();
            const report = await restoreValidation(current, candidate, durable, checked, runtime?.provenanceDetail);
            await recheck();
            if (!report.structurallyValid || now() >= expires) {
              refusal = NO_RECOVERY(report.structurallyValid ? "review_expired" : "prior_invalid");
              throw new Error("Restore refused before publication.");
            }
            assertBoth();
            // Transfer the shared Web reservation only after a fresh quiescence
            // and receipt check. A forged/expired preview cannot release it.
            if (reserve !== undefined && !reserve()) {
              refusal = NO_RECOVERY("busy");
              throw new Error("Another restart owns this source.");
            }
            // Durable intent follows validation but precedes the only restore rename.
            await managedSettingsOperationWriter.checkpointRestore(held, id, { phase: "restoring", operationId: nextId, intendedConfigDigest: inputs.priorDigest });
            checkpointed = true;
            try { assertBoth(); } catch (error) {
              refusal = NO_RECOVERY("config_changed");
              throw error;
            }
          },
        });
        } catch (error) {
          // These contract refusals, unlike a generic I/O/lock cleanup error,
          // are only produced before the restore rename has landed.
          if (error instanceof SettingsJsonError && (error.code === "config_conflict" || error.code === "unsafe_config_write")) {
            refusal ??= NO_RECOVERY("restore_not_done");
          }
          if (refusal !== undefined && checkpointed) {
            try { await managedSettingsOperationWriter.checkpointRestore(held, id, { phase: "restore_not_done", operationId: nextId }); }
            catch { return unavailable(); }
          }
          return refusal ?? unavailable();
        }
        const restoredAt = new Date(now()).toISOString();
        await managedSettingsOperationWriter.checkpointRestore(held, id, { phase: "restored", operationId: nextId, restoredAt });
        if (owner) return AVAILABLE; // Explicit terminal start/restart is the only next action.
        if (observed === undefined) return NO_RECOVERY("target_changed");
        const fresh = await observed.capture();
        if (!matchNonConfigInputs(fresh.snapshot, inputs) || fresh.snapshot.triggerInputsFingerprint !== inputs.snapshot.triggerInputsFingerprint) return NO_RECOVERY("target_changed");
        const stillLoaded = await observe(current.label).catch(() => undefined);
        if (stillLoaded === undefined || !matches(stillLoaded, current)) return NO_RECOVERY("target_changed");
        const staged = await stageApprovedBackgroundSnapshot(observed.anchor, fresh.snapshot);
        const start = { operationId: nextId, restoredAt, expectedConfigFingerprint: fresh.snapshot.configFingerprint, startedAt: new Date(now()).toISOString() };
        let attempted = false;
        try {
          await withSettingsJsonLock(current.binding.configPath, async () => {
            if ((await readSettingsJson(current.binding.configPath)).version !== inputs.priorDigest) throw new Error("Restored settings changed.");
            assertBackgroundInputVersionsUnchanged(fresh.inputVersions);
            attempted = true;
            await managedSettingsOperationWriter.checkpointRestore(held, id, { ...start, phase: "start_dispatched" });
            assertBackgroundInputVersionsUnchanged(fresh.inputVersions);
            staged.publish();
          });
        } catch {
          if (attempted) await managedSettingsOperationWriter.checkpointRestore(held, id, { ...start, phase: "start_refused" }).catch(() => undefined);
          return NO_RECOVERY("controller_unavailable");
        } finally { await staged.dispose(); }
        await releaseWorker();
        let result: Awaited<ReturnType<typeof kickstart>>;
        try { result = await kickstart(runner, current.label, uid); } catch { return AVAILABLE; }
        // KeepAlive may already have resumed the barrier-parked process. Only
        // positive supervisor refusal with no parked process is definitive.
        if (result.code === 0 || stillLoaded.info.pid === undefined) {
          await managedSettingsOperationWriter.checkpointRestore(held, id, { ...start, phase: result.code === 0 ? "start_accepted" : "start_refused" });
        }
        return AVAILABLE;
      });
    } catch { return unavailable(); }
  }

  return {
    eligibility, prepareSave, status,
    async abandonSave(sourceId, id) {
      const record = await lookup(sourceId, id);
      if (record?.phase === "prepared") await withManagedSettingsLifecycle(target(record.label), (held) => managedSettingsOperationWriter.abandon(held, id));
    },
    async previewRestore(sourceId, id) {
      const record = await lookup(sourceId, id).catch(() => undefined);
      return record === undefined || record.operationId !== id ? NO_RECOVERY("no_confirmed_save") : await preview(record, false, 1);
    },
    restore: (sourceId, id, restoreId, receipt, reserve) => execute(sourceId, id, restoreId, receipt, false, 1, reserve),
    async previewRestoreV2(sourceId, id, groups, subagents) {
      const record = await lookup(sourceId, id).catch(() => undefined);
      return record === undefined || record.operationId !== id ? NO_RECOVERY("no_confirmed_save") : await preview(record, false, 2, groups, subagents);
    },
    restoreV2: (sourceId, id, restoreId, receipt, reserve, groups, subagents) => execute(sourceId, id, restoreId, receipt, false, 2, reserve, groups, subagents),
    async previewOwnerRestore(path) {
      const canonical = await realpath(resolve(path));
      const record = await readManagedSettingsOperation(target(deriveLaunchdLabel(canonical)));
      if (record === undefined || record.binding.configPath !== canonical) return undefined;
      return { id: record.operationId, sourceId: record.binding.sourceId, configPath: canonical, review: await preview(record, true, 2, SETTINGS_V2_GROUPS) };
    },
    restoreForOwner: (sourceId, id, restoreId, receipt) => execute(sourceId, id, restoreId, receipt, true, 2, undefined, SETTINGS_V2_GROUPS),
  };
}
