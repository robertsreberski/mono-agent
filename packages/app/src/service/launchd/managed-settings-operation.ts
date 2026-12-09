import type { BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AGENT_SETTINGS_FIELD_IDS, isAgentSettingsOperationId } from "@mono-agent/channel-operator";
import { findDuplicateJsonKeyPaths } from "@mono-agent/contracts";
import { z } from "zod";
import { readBoundedOwnerOnlyFile, syncDirectory } from "../../durable-state/private-files.js";
import { decodeBackgroundSnapshot } from "../background/background-snapshot.js";
import type { BackgroundLifecycleTarget } from "./launchd-lifecycle-lock.js";
import { deriveLaunchdLabel } from "./launchd.js";
import { ensureOwnerPrivateLaunchdDirectory } from "./launchd-private-files.js";
import { managedSettingsLifecycleTarget } from "./managed-settings-lifecycle.js";

const SCHEMA = "managed-settings-operation.v1";
const MAX_BYTES = 32 * 1024;
const WAITING_MS = 120_000;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const field = z.string().min(1).max(1024).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const date = z.iso.datetime({ precision: 3 }).refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const path = z.string().max(4096).refine((value) => isAbsolute(value) && resolve(value) === value && !/[\p{Cc}\p{Cf}]/u.test(value));
const fingerprint = z.string().regex(/^file-v2:\d+:\d+:-?\d+:-?\d+:[0-7]+:[a-f0-9]{64}$/u).max(256);
const operationId = z.string().refine(isAgentSettingsOperationId);

// The future app controller owns this binding. No secrets, config bytes, environment,
// or raw receipts are retained; identity digests bind exact cached supervisor inputs.
const binding = z.strictObject({
  sourceId: field, configPath: path, cwd: path,
  definitionDigest: digest, runtimeDigest: digest, helperDigest: digest,
  workerVersion: z.literal(1), helperVersion: z.literal(1),
  process: z.strictObject({ pid: z.number().int().positive(), startedAt: date }),
  revision: digest, receiptDigest: digest, expiresAt: date,
  loadedSnapshot: z.string().min(1).max(16_384),
});
export type ManagedSettingsBinding = z.infer<typeof binding>;
const base = { schema: z.literal(SCHEMA), label: field, operationId, binding };
// The live worker owns these checkpoints. Only the exact `.bak` envelope is retained on disk.
const save = z.strictObject({
  configDigest: digest, backupDigest: digest, savedAt: date,
  changeCount: z.number().int().min(1).max(AGENT_SETTINGS_FIELD_IDS.length),
});
const attestedSave = save.extend({ expectedConfigFingerprint: fingerprint });
const dispatch = z.strictObject({ startedAt: date, waitingUntil: date });
const schema = z.discriminatedUnion("phase", [
  z.strictObject({ ...base, phase: z.literal("prepared") }),
  z.strictObject({ ...base, phase: z.literal("saving") }),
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
  | { readonly phase: "saved"; readonly save: ManagedSettingsSave & { readonly expectedConfigFingerprint?: string } }
  | { readonly phase: "dispatch_started"; readonly expectedConfigFingerprint: string; readonly startedAt: string }
  | { readonly phase: "restart_preparation_refused" | "restart_refused" }
  | { readonly phase: "restart_accepted"; readonly latchId: string };

const unavailable = () => new Error("Managed settings operation state is unavailable.");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function decode(value: unknown, label: string): ManagedSettingsOperation {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw unavailable();
  const result = parsed.data;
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
      case "save_not_done":
        if (record.phase === "saving") return { ...record, phase: "save_not_done" };
        break;
      case "saved":
        if (record.phase === "saving") return { ...record, ...checkpoint };
        break;
      case "restart_preparation_refused":
        if (record.phase === "saved") return { ...record, phase: "restart_preparation_refused" };
        break;
      case "dispatch_started":
        if (record.phase === "saved" && record.save.expectedConfigFingerprint === checkpoint.expectedConfigFingerprint) {
          return { ...record, phase: checkpoint.phase, save: { ...record.save, expectedConfigFingerprint: checkpoint.expectedConfigFingerprint },
            dispatch: { startedAt: checkpoint.startedAt, waitingUntil: new Date(Date.parse(checkpoint.startedAt) + WAITING_MS).toISOString() } };
        }
        break;
      case "restart_refused":
      case "restart_accepted":
        if (record.phase === "dispatch_started") return { ...record, ...checkpoint };
    }
    throw unavailable();
  });
}

/** The two writers share the same checked publication but own disjoint fields. */
export const managedSettingsOperationWriter = { prepare, checkpoint } as const;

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
