import type { BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, opendir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AGENT_SETTINGS_FIELD_IDS, isAgentSettingsOperationId } from "@mono-agent/channel-operator";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import { z } from "zod";
import { readBoundedOwnerOnlyFile, syncDirectory } from "../../durable-state/private-files.js";
import { isBackgroundOperationalEnvName } from "../background/background-environment.js";
import { decodeBackgroundSnapshot } from "../background/background-snapshot.js";
import type { BackgroundLifecycleTarget } from "./launchd-lifecycle-lock.js";
import { deriveLaunchdLabel, launchdPathsFor } from "./launchd.js";
import { ensureOwnerPrivateLaunchdDirectory } from "./launchd-private-files.js";
import { managedSettingsLifecycleTarget } from "./managed-settings-lifecycle.js";

const SCHEMA = "managed-settings-operation.v1";
const MAX_BYTES = 32 * 1024;
const WAITING_MS = 120_000;
export const MANAGED_SETTINGS_HOLD_MS = 24 * 60 * 60 * 1000;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const field = z.string().min(1).max(1024).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const date = z.iso.datetime({ precision: 3 }).refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const path = z.string().max(4096).refine((value) => isAbsolute(value) && resolve(value) === value && !/[\p{Cc}\p{Cf}]/u.test(value));
const fingerprint = z.string().regex(/^file-v2:\d+:\d+:-?\d+:-?\d+:[0-7]+:[a-f0-9]{64}$/u).max(256);
const operationId = z.string().refine(isAgentSettingsOperationId);

// No secrets, config bytes, or raw receipts are retained. The optional closed
// non-secret boot environment lets the owner validate after both plists are removed.
const binding = z.strictObject({
  sourceId: field, configPath: path, cwd: path,
  definitionDigest: digest, runtimeDigest: digest, helperDigest: digest,
  workerVersion: z.literal(1), helperVersion: z.literal(1),
  process: z.strictObject({ pid: z.number().int().positive(), startedAt: date }),
  revision: digest, receiptDigest: digest, expiresAt: date, holdUntil: date.optional(),
  bootEnvironment: z.record(z.string().refine(isBackgroundOperationalEnvName), z.string().max(4096).regex(/^[^\p{Cc}]*$/u))
    .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 8192).optional(),
  loadedSnapshot: z.string().min(1).max(16_384),
});
export type ManagedSettingsBinding = z.infer<typeof binding>;
const restore = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("restoring"), operationId, intendedConfigDigest: digest }),
  z.strictObject({ phase: z.literal("restore_not_done"), operationId }),
  z.strictObject({ phase: z.literal("restored"), operationId, restoredAt: date, expectedConfigFingerprint: fingerprint.optional() }),
  z.strictObject({ phase: z.literal("start_dispatched"), operationId, restoredAt: date, expectedConfigFingerprint: fingerprint, startedAt: date }),
  z.strictObject({ phase: z.enum(["start_accepted", "start_refused"]), operationId, restoredAt: date, expectedConfigFingerprint: fingerprint, startedAt: date }),
]);
const base = { schema: z.literal(SCHEMA), label: field, operationId, binding,
  abandoned: z.literal(true).optional(),
  holdSuperseded: z.literal(true).optional(),
  reconnected: z.strictObject({ operationId, verifiedAt: date }).optional(),
  restore: restore.optional(),
};
// The live worker owns these checkpoints. Only the exact `.bak` envelope is retained on disk.
const save = z.strictObject({
  configDigest: digest, backupDigest: digest, savedAt: date,
  changeCount: z.number().int().min(1).max(AGENT_SETTINGS_FIELD_IDS.length),
});
const intent = save.pick({ configDigest: true, backupDigest: true, changeCount: true });
const attestedSave = save.extend({ expectedConfigFingerprint: fingerprint });
const dispatch = z.strictObject({ startedAt: date, waitingUntil: date });
const schema = z.discriminatedUnion("phase", [
  z.strictObject({ ...base, phase: z.literal("prepared") }),
  z.strictObject({ ...base, phase: z.literal("saving"), intent: intent.optional() }),
  z.strictObject({ ...base, phase: z.literal("save_not_done") }),
  z.strictObject({ ...base, phase: z.literal("saved"), save: save.extend({ expectedConfigFingerprint: fingerprint.optional() }) }),
  z.strictObject({ ...base, phase: z.literal("restart_preparation_refused"), save: save.extend({ expectedConfigFingerprint: fingerprint.optional() }) }),
  z.strictObject({ ...base, phase: z.literal("dispatch_started"), save: attestedSave, dispatch }),
  z.strictObject({ ...base, phase: z.literal("restart_refused"), save: attestedSave, dispatch }),
  z.strictObject({ ...base, phase: z.literal("restart_accepted"), save: attestedSave, dispatch, latchId: operationId }),
]);
// Restore and reconnect checkpoint writers belong to the offline controller / CLI in PR B.
export type ManagedSettingsOperation = z.infer<typeof schema>;
export type ManagedSettingsSave = z.infer<typeof save>;
type Phase = ManagedSettingsOperation["phase"];
type WorkerCheckpoint =
  | { readonly phase: "saving" | "save_not_done" }
  | { readonly phase: "save_intent"; readonly intent: z.infer<typeof intent> }
  | { readonly phase: "saved"; readonly save: ManagedSettingsSave & { readonly expectedConfigFingerprint?: string } }
  | { readonly phase: "dispatch_started"; readonly expectedConfigFingerprint: string; readonly startedAt: string }
  | { readonly phase: "restart_preparation_refused" | "restart_refused" }
  | { readonly phase: "restart_accepted"; readonly latchId: string };

const unavailable = () => new Error("Managed settings operation state is unavailable.");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function decode(value: unknown, label: string): ManagedSettingsOperation {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw unavailable();
  // Older binaries used `abandoned` both for prepared-request cancellation
  // and explicit terminal lifecycle supersession. Only prepared used it as
  // cancellation, so honor the narrower hold-only meaning for later phases.
  const { abandoned, ...valid } = parsed.data;
  const result: ManagedSettingsOperation = abandoned === undefined ? valid : valid.phase === "prepared"
    ? { ...valid, abandoned } : { ...valid, holdSuperseded: true };
  if (result.label !== label || deriveLaunchdLabel(result.binding.configPath) !== label
    || decodeBackgroundSnapshot(result.binding.loadedSnapshot).configPath !== result.binding.configPath
    || ("dispatch" in result && (Date.parse(result.dispatch.waitingUntil) !== Date.parse(result.dispatch.startedAt) + WAITING_MS
      || result.dispatch.startedAt < result.save.savedAt))) throw unavailable();
  return result;
}

function locations(target: BackgroundLifecycleTarget) {
  if (!/^com\.mono-agent\.[a-z0-9-]+$/u.test(target.label)) throw unavailable();
  const root = resolve(dirname(target.paths.logDir));
  const directory = join(root, "managed-settings-operations");
  return { root, directory, file: join(directory, `${target.label}.json`) };
}

async function directoryVersions({ root, directory }: ReturnType<typeof locations>) {
  const versions = [];
  for (const path of [root, directory]) {
    const info = await lstat(path, { bigint: true }).catch((error: unknown) => { if (!missing(error)) throw error; });
    if (info === undefined) return undefined;
    if (!info.isDirectory() || (info.mode & 0o077n) !== 0n || (process.getuid !== undefined && info.uid !== BigInt(process.getuid()))
      || await realpath(path) !== path) throw unavailable();
    versions.push([info.dev, info.ino]);
  }
  return versions;
}

async function inspect(target: BackgroundLifecycleTarget) {
  const paths = locations(target);
  const directories = await directoryVersions(paths);
  if (directories === undefined) return { paths, directories };
  const before = await lstat(paths.file, { bigint: true }).catch((error: unknown) => { if (!missing(error)) throw error; });
  if (before === undefined) return { paths, directories };
  if ((before.mode & 0o777n) !== 0o600n) throw unavailable();
  const text = await readBoundedOwnerOnlyFile(paths.file, MAX_BYTES, "Managed settings operation");
  const after = await lstat(paths.file, { bigint: true });
  if (!isDeepStrictEqual(fileVersion(before), fileVersion(after)) || !isDeepStrictEqual(directories, await directoryVersions(paths))
    || findDuplicateJsonKeyPaths(text).length !== 0) throw unavailable();
  return { paths, directories, version: fileVersion(after), record: decode(JSON.parse(text), target.label) };
}

function fileVersion(s: BigIntStats) {
  return [s.dev, s.ino, s.mode, s.size, s.ctimeNs, s.mtimeNs, s.nlink, s.uid];
}

/** Safe read for status. Unknown schemas and insecure or corrupt records are not absence. */
export async function readManagedSettingsOperation(target: BackgroundLifecycleTarget): Promise<ManagedSettingsOperation | undefined> {
  try { return (await inspect(target)).record; } catch { throw unavailable(); }
}

/** App controller only. Replacing an existing operation requires its exact retained ID/phase. */
async function prepare(held: object, input: {
  readonly operationId: string;
  readonly binding: ManagedSettingsBinding;
  readonly expected?: { readonly operationId: string; readonly phase: Phase };
}): Promise<void> {
  await publish(held, (current, label) => {
    if (current?.operationId !== input.expected?.operationId || current?.phase !== input.expected?.phase
      || current?.operationId === input.operationId) throw unavailable();
    return { schema: SCHEMA, label, operationId: input.operationId, binding: input.binding, phase: "prepared" };
  });
}

/** Worker only. No path back to prepared, and no retry after dispatch-start. */
async function checkpoint(held: object, id: string, checkpoint: WorkerCheckpoint): Promise<void> {
  await publish(held, (record) => {
    if (record?.operationId !== id) throw unavailable();
    switch (checkpoint.phase) {
      case "saving":
        if (record.phase === "prepared") return { ...record, phase: "saving" };
        break;
      case "save_intent":
        if (record.phase === "saving" && record.intent === undefined) return { ...record, intent: checkpoint.intent };
        break;
      case "save_not_done":
        if (record.phase === "saving") return { ...baseRecord(record), phase: "save_not_done" };
        break;
      case "saved":
        if (record.phase === "saving" && record.intent?.configDigest === checkpoint.save.configDigest
          && record.intent.backupDigest === checkpoint.save.backupDigest && record.intent.changeCount === checkpoint.save.changeCount) {
          return { ...baseRecord(record), ...checkpoint };
        }
        break;
      case "restart_preparation_refused":
        if (record.phase === "saved") return { ...record, phase: "restart_preparation_refused" };
        break;
      case "dispatch_started":
        if (record.phase === "saved" && record.save.expectedConfigFingerprint === checkpoint.expectedConfigFingerprint) {
          const startedAt = checkpoint.startedAt >= record.save.savedAt ? checkpoint.startedAt : record.save.savedAt;
          return { ...record, phase: checkpoint.phase, save: { ...record.save, expectedConfigFingerprint: checkpoint.expectedConfigFingerprint },
            dispatch: { startedAt, waitingUntil: new Date(Date.parse(startedAt) + WAITING_MS).toISOString() } };
        }
        break;
      case "restart_refused":
      case "restart_accepted":
        if (record.phase === "dispatch_started") return { ...record, ...checkpoint };
    }
    throw unavailable();
  });
}

function baseRecord({ schema, label, operationId, binding, abandoned, holdSuperseded }: ManagedSettingsOperation) {
  return { schema, label, operationId, binding, ...(abandoned === undefined ? {} : { abandoned }), ...(holdSuperseded === undefined ? {} : { holdSuperseded }) };
}

/** The two writers share the same checked publication but own disjoint fields. */
export const managedSettingsOperationWriter = { prepare, checkpoint, checkpointRestore, attest, abandon, supersede } as const;

async function abandon(held: object, id: string): Promise<void> {
  await publish(held, (record) => {
    if (record?.operationId !== id || record.phase !== "prepared") throw unavailable();
    return { ...record, abandoned: true };
  });
}

/** Explicit terminal lifecycle successfully completed under the same owner. */
async function supersede(held: object, id: string): Promise<void> {
  await publish(held, (record) => {
    if (record?.operationId !== id) throw unavailable();
    return { ...record, holdSuperseded: true };
  });
}

async function checkpointRestore(held: object, id: string, next: z.infer<typeof restore>): Promise<void> {
  await publish(held, (record) => {
    if (record?.operationId !== id || (record.phase !== "dispatch_started" && record.phase !== "restart_accepted") || record.reconnected !== undefined) throw unavailable();
    const prior = record.restore;
    if (((prior === undefined || prior.phase === "restore_not_done") && next.phase === "restoring") || (prior?.operationId === next.operationId &&
      ((prior.phase === "restoring" && (next.phase === "restored" || next.phase === "restore_not_done")) || (prior.phase === "restored" && next.phase === "start_dispatched")
        || (prior.phase === "start_dispatched" && (next.phase === "start_accepted" || next.phase === "start_refused"))))) return { ...record, restore: next };
    throw unavailable();
  });
}

async function attest(held: object, id: string, reconnectId: string): Promise<void> {
  await publish(held, (record) => {
    if (record?.operationId !== id || (record.phase !== "dispatch_started" && record.phase !== "restart_accepted")
      || (record.restore?.phase === "restore_not_done" ? id : record.restore?.operationId ?? id) !== reconnectId || record.reconnected !== undefined) throw unavailable();
    return { ...record, reconnected: { operationId: reconnectId, verifiedAt: new Date().toISOString() } };
  });
}

export function managedSettingsMaintenanceHeld(record: ManagedSettingsOperation | undefined, now = Date.now()): boolean {
  if (record === undefined || record.abandoned || record.holdSuperseded || record.reconnected !== undefined || record.binding.holdUntil === undefined
    || Date.parse(record.binding.holdUntil) <= now) return false;
  return (record.phase === "prepared" && Date.parse(record.binding.expiresAt) > now) || record.phase === "saving" || record.phase === "dispatch_started" || record.phase === "restart_accepted";
}

/** A bounded scan of only canonical, owner-private records. No current discovery needed. */
export async function listManagedSettingsOperations(home: string, requestedLabel?: string): Promise<readonly ManagedSettingsOperation[]> {
  try {
    const locationsForAccount = locations({ label: "com.mono-agent.placeholder", paths: launchdPathsFor("com.mono-agent.placeholder", home) });
    const versions = await directoryVersions(locationsForAccount);
    if (versions === undefined) return [];
    const results: ManagedSettingsOperation[] = [];
    let scanned = 0;
    for await (const entry of await opendir(locationsForAccount.directory)) {
      if (++scanned > 512) throw unavailable();
      const label = /^(com\.mono-agent\.[a-z0-9-]+)\.json$/u.exec(entry.name)?.[1];
      if (label === undefined) continue;
      const record = await readManagedSettingsOperation({ label, paths: launchdPathsFor(label, home) }).catch((error: unknown) => {
        if (label === requestedLabel) throw error;
        return undefined;
      });
      if (record !== undefined) results.push(record);
    }
    if (!isDeepStrictEqual(versions, await directoryVersions(locationsForAccount))) throw unavailable();
    return results;
  } catch { throw unavailable(); }
}

async function publish(held: object, next: (record: ManagedSettingsOperation | undefined, label: string) => ManagedSettingsOperation): Promise<void> {
  try {
    const target = managedSettingsLifecycleTarget(held);
    const paths = locations(target);
    const existing = await inspect(target);
    if (existing.directories === undefined) {
      await ensureOwnerPrivateLaunchdDirectory(paths.directory);
      await syncDirectory(paths.root);
    }
    const before = existing.directories === undefined ? await inspect(target) : existing;
    if (before.directories === undefined) throw unavailable();
    const body = `${JSON.stringify(decode(next(before.record, target.label), target.label))}\n`;
    if (Buffer.byteLength(body) > MAX_BYTES) throw unavailable();
    const temp = join(paths.directory, `.${target.label}-${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await open(temp, "wx", 0o600);
      created = true;
      try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
      const current = await inspect(target);
      if (!isDeepStrictEqual(before.directories, current.directories) || !isDeepStrictEqual(before.version, current.version)
        || !isDeepStrictEqual(before.record, current.record) || managedSettingsLifecycleTarget(held) !== target) throw unavailable();
      await rename(temp, paths.file);
      await syncDirectory(paths.directory);
    } finally { if (created) await rm(temp, { force: true }).catch(() => undefined); }
  } catch { throw unavailable(); }
}
