import { captureTriggerInputFingerprint, type SettingsTriggerInputs } from "./settings-trigger-inputs.js";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import {
  AgentSettingsError, type AgentSettingsSaveAndRestartContext, type AgentSettingsSaveAndRestartInput,
  type AgentSettingsSaveAndRestartResult, type TuiHeldRestartPreparation, type TuiRestartAuthority,
} from "@mono-agent/channel-operator";
import { withSettingsJsonLock, type GuardedSettingsJsonWrite } from "@mono-agent/contracts";
import {
  assertBackgroundInputVersionsUnchanged, fingerprintBackgroundRegularFile,
} from "../service/background/background-snapshot.js";
import type { BackgroundLifecycleTarget } from "../service/launchd/launchd-lifecycle-lock.js";
import { withManagedSettingsLifecycle } from "../service/launchd/managed-settings-lifecycle.js";
import {
  managedSettingsOperationWriter, readManagedSettingsOperation, type ManagedSettingsBinding, type ManagedSettingsSave,
} from "../service/launchd/managed-settings-operation.js";

const ADMISSION_MS = 25_000;
const PREPARATION_MS = 8_500;
const PUBLICATION_MS = 1_500;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
type FileIdentity = Readonly<Pick<BigIntStats, "dev" | "ino">>;
export const managedSettingsDigest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const conflict = () => new AgentSettingsError("agent_settings_conflict");
const unavailable = () => new AgentSettingsError("agent_settings_unavailable");
const unknown = () => new AgentSettingsError("agent_settings_outcome_unknown");

export interface ManagedSettingsRestartWorker {
  readonly target: BackgroundLifecycleTarget;
  readonly authority: TuiRestartAuthority;
  readonly loadProofKey: () => Promise<Buffer>;
  /** Prove this is still the exact cached live worker/helper and the loaded startup snapshot. */
  verifyBinding(binding: ManagedSettingsBinding, signal: AbortSignal): Promise<() => void>;
}

/** A non-detaching deadline: slow I/O or preflight may outlive the budget, but
 *  cannot begin a late publication. The owner waits for lock/staging cleanup. */
function deadline(parent: AbortSignal, at: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, Math.ceil(at - performance.now())));
  timer.unref();
  const signal = AbortSignal.any([parent, controller.signal]);
  return { signal, expired: () => signal.aborted || performance.now() >= at, stop: () => clearTimeout(timer) };
}

export async function saveAndRestartManagedSettings(input: {
  readonly worker: ManagedSettingsRestartWorker;
  readonly sourceId: string;
  readonly configPath: string;
  readonly reviewedRevision: string;
  readonly reviewExpires: number;
  readonly changeCount: number;
  readonly request: AgentSettingsSaveAndRestartInput;
  readonly reviewVersion?: 2;
  readonly context: AgentSettingsSaveAndRestartContext;
  readonly current: () => boolean;
  readonly save: (commit: NonNullable<GuardedSettingsJsonWrite["commit"]>, proposed: (triggers: SettingsTriggerInputs) => void) => Promise<void>;
}): Promise<AgentSettingsSaveAndRestartResult> {
  const { worker, request, context, configPath } = input;
  const prepareHeld = worker.authority.prepareHeld?.bind(worker.authority);
  if (prepareHeld === undefined) throw new AgentSettingsError("agent_settings_unsupported");
  const start = performance.now();
  const admission = deadline(context.signal, start + ADMISSION_MS);
  const id = request.operationId;
  const cancelled = () => admission.expired() || !input.current();
  let afterCleanup: (() => void) | undefined;
  const result = await withManagedSettingsLifecycle(worker.target, async (held): Promise<AgentSettingsSaveAndRestartResult> => {
    const record = await readManagedSettingsOperation(worker.target).catch(() => { throw unavailable(); });
    if (cancelled() || record?.operationId !== id || record.phase !== "prepared" || record.abandoned || record.holdSuperseded) throw conflict();
    const b = record.binding;
    if (b.reviewVersion !== input.reviewVersion || b.sourceId !== input.sourceId || b.configPath !== configPath
      || b.process.pid !== request.process.pid || b.process.startedAt !== request.process.startedAt
      || b.revision !== input.reviewedRevision || b.receiptDigest !== managedSettingsDigest(request.receipt)
      || Date.parse(b.expiresAt) > input.reviewExpires || Date.now() >= Date.parse(b.expiresAt)) throw conflict();
    const assertStartupInputs = await worker.verifyBinding(b, admission.signal).catch(() => { throw conflict(); });
    const reviewCurrent = () => !cancelled() && Date.now() < Date.parse(b.expiresAt);
    if (!reviewCurrent()) throw conflict();
    await managedSettingsOperationWriter.checkpoint(held, id, { phase: "saving" }).catch(() => { throw unavailable(); });
    const checkpoint = async (update: Parameters<typeof managedSettingsOperationWriter.checkpoint>[2]) => {
      try { await managedSettingsOperationWriter.checkpoint(held, id, update); return true; } catch { return false; }
    };
    let committed: { configDigest: string; backupDigest: string; savedAt: string; fileIdentity: FileIdentity } | undefined;
    let proposed: SettingsTriggerInputs | undefined;
    let failed = false;
    let saveError: unknown;
    try {
      await input.save({ signal: admission.signal,
        beforeBackup: async ({ version, backupDigest }) => {
          if (!reviewCurrent()) throw conflict();
          await managedSettingsOperationWriter.checkpoint(held, id, { phase: "save_intent", intent: {
            configDigest: version, backupDigest, changeCount: input.changeCount,
          } }).catch(() => { throw unavailable(); });
        },
        beforePublish: () => {
          assertStartupInputs();
          if (!reviewCurrent()) throw conflict();
        },
        onPublished: ({ version, backupDigest, fileIdentity }) => {
          committed = { configDigest: version, backupDigest, fileIdentity, savedAt: new Date().toISOString() };
        },
      }, (triggers) => { proposed = triggers; });
    } catch (error) { failed = true; saveError = error; }
    if (committed === undefined) {
      if (!await checkpoint({ phase: "save_not_done" })) throw unknown();
      // A guarded writer in this process knows it never reached the rename commit.
      if (saveError instanceof AgentSettingsError) throw saveError;
      if (admission.signal.aborted && saveError === admission.signal.reason) throw conflict();
      throw saveError;
    }
    const { fileIdentity, ...saved } = committed;
    return await finishSaved({ ...saved, changeCount: input.changeCount }, fileIdentity, failed);

    async function finishSaved(save: ManagedSettingsSave, fileIdentity: FileIdentity, writeFailed: boolean): Promise<AgentSettingsSaveAndRestartResult> {
      const answer = (restart: AgentSettingsSaveAndRestartResult["restart"]): AgentSettingsSaveAndRestartResult => ({
        version: 1, process: request.process, operationId: id,
        save: { kind: "committed", savedAt: save.savedAt, changeCount: save.changeCount }, restart,
      });
      // This fingerprint is derived from the exact published bytes AND file incarnation.
      const expectedConfigFingerprint = await configFingerprint(worker, configPath, save.configDigest, fileIdentity).catch(() => undefined);
      const expectedTriggerInputsFingerprint = proposed === undefined ? undefined
        : await worker.loadProofKey().then((key) => captureTriggerInputFingerprint(proposed!, key)).catch(() => undefined);
      if (!await checkpoint({ phase: "saved", save: { ...save,
        ...(expectedConfigFingerprint === undefined ? {} : { expectedConfigFingerprint }),
        ...(expectedTriggerInputsFingerprint === undefined ? {} : { expectedTriggerInputsFingerprint }),
      } })) {
        return answer("not_requested");
      }
      if (writeFailed || admission.expired() || !input.current()) return answer("not_requested");
      if (expectedConfigFingerprint === undefined || expectedTriggerInputsFingerprint === undefined) {
        await checkpoint({ phase: "restart_preparation_refused" });
        return answer("refused");
      }
      const prepAt = performance.now();
      const prep = deadline(context.signal, Math.min(prepAt + PREPARATION_MS, start + ADMISSION_MS + PREPARATION_MS));
      let preparation: TuiHeldRestartPreparation | undefined;
      try {
        preparation = await prepareHeld!(held, prep.signal);
        if (prep.expired() || !input.current()) return answer("not_requested");
        prep.stop();
        if (preparation === undefined || preparation.configFingerprint !== expectedConfigFingerprint) {
          await checkpoint({ phase: "restart_preparation_refused" });
          return answer("refused");
        }
        const publication = deadline(context.signal, Math.min(performance.now() + PUBLICATION_MS, start + ADMISSION_MS + PREPARATION_MS + PUBLICATION_MS));
        let restart: AgentSettingsSaveAndRestartResult["restart"] = "not_requested";
        let finalCheckpoint: { phase: "restart_refused" } | { phase: "restart_accepted"; latchId: string } | undefined;
        try {
          await withSettingsJsonLock(configPath, async () => {
            const versions = await savedFileVersions(configPath, save);
            if (publication.expired() || !input.current()) return;
            if (!await checkpoint({ phase: "dispatch_started", startedAt: new Date().toISOString(), expectedConfigFingerprint })) {
              // A post-rename I/O failure may have left a visible dispatch marker.
              restart = "refused";
              finalCheckpoint = { phase: "restart_refused" };
              return;
            }
            // Durable intent precedes acceptance. Recheck AFTER the awaited record write;
            // no further await is allowed between this fence and latch acceptance.
            let fenced = false;
            try {
              proposed!.assertCurrent();
              assertBackgroundInputVersionsUnchanged(versions);
              fenced = !publication.expired() && input.current();
            } catch { /* A definitive refusal, not an unknown acknowledgement. */ }
            if (!fenced) {
              restart = "refused";
              finalCheckpoint = { phase: "restart_refused" };
              return;
            }
            restart = "unknown";
            const accepted = preparation!.accept();
            if (accepted.kind === "accepted") {
              restart = "accepted";
              finalCheckpoint = { phase: "restart_accepted", latchId: accepted.operationId };
              afterCleanup = () => context.onAccepted(() => worker.authority.beginStop(accepted.operationId));
            } else {
              restart = "refused";
              finalCheckpoint = { phase: "restart_refused" };
            }
          }, publication.signal);
        } catch {
          if (restart === "not_requested" && !publication.expired()) {
            await checkpoint({ phase: "restart_preparation_refused" });
            restart = "refused";
          }
        } finally { publication.stop(); }
        if (finalCheckpoint !== undefined) await checkpoint(finalCheckpoint);
        return answer(restart);
      } catch {
        if (prep.expired() || !input.current()) return answer("not_requested");
        await checkpoint({ phase: "restart_preparation_refused" });
        return answer("refused");
      } finally { prep.stop(); await preparation?.dispose().catch(() => undefined); }
    }
  }, { onAcquireError: unavailable }).finally(() => { admission.stop(); afterCleanup?.(); });
  if (result === undefined) throw conflict();
  return result;
}

async function configFingerprint(worker: ManagedSettingsRestartWorker, path: string, digest: string, identity: FileIdentity): Promise<string> {
  const proofKey = await worker.loadProofKey();
  const { bytes, version } = await readPublished(path, digest, MAX_CONFIG_BYTES);
  if (version.dev !== identity.dev || version.ino !== identity.ino) throw conflict();
  return fingerprintBackgroundRegularFile({ path, label: "config", bytes, version, proofKey });
}

async function savedFileVersions(path: string, save: ManagedSettingsSave) {
  const bak = `${path}.bak`;
  const [config, backup] = await Promise.all([
    readPublished(path, save.configDigest, MAX_CONFIG_BYTES), readPublished(bak, save.backupDigest, 3 * MAX_CONFIG_BYTES / 2),
  ]);
  return [{ path, version: config.version }, { path: bak, version: backup.version }];
}

async function readPublished(path: string, digest: string, max: number): Promise<{ bytes: Buffer; version: BigIntStats }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const version = await file.stat({ bigint: true });
    if (!version.isFile() || version.size > BigInt(max) || version.nlink !== 1n || (version.mode & 0o777n) !== 0o600n
      || (process.getuid !== undefined && version.uid !== BigInt(process.getuid()))) throw conflict();
    const bytes = Buffer.alloc(Number(version.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw conflict();
      offset += bytesRead;
    }
    const after = await lstat(path, { bigint: true });
    if (version.ino !== after.ino || version.dev !== after.dev || version.ctimeNs !== after.ctimeNs || version.mtimeNs !== after.mtimeNs
      || version.mode !== after.mode || version.size !== after.size || version.nlink !== after.nlink || managedSettingsDigest(bytes) !== digest) throw conflict();
    return { bytes, version };
  } finally { await file.close(); }
}
