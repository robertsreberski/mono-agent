import { createHash } from "node:crypto";
import { lstat, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { snapshot, unchanged, privateTemp, protectBackup, sameStagedFile, stagedTemp, verifyArchive } from "./settings-json-files.js";
import { syncDirectory } from "./sync-directory.js";
import { withSettingsJsonLock } from "./settings-json-lock.js";
export { withSettingsJsonLock } from "./settings-json-lock.js";
import type { SettingsJson } from "./types.js";
import { findDuplicateJsonKeyPaths, readSettingsJson, SettingsJsonError } from "./json-read.js";

export interface GuardedSettingsJsonWrite {
  readonly expectedVersion: string;
  /** One-off migration: retain the exact prior bytes privately instead of rotating Settings Undo. */
  readonly archivePrevious?: (backup: string) => void;
  /** Must validate the entire rebuilt candidate, not just the owned patch. No runtime starts. */
  readonly validate: (candidate: SettingsJson, candidatePath: string) => Promise<void>;
  /** Synchronous dependency check immediately before publication, including Undo. */
  readonly assertBeforePublish?: () => void;
  /**
   * Asynchronous evidence check under the writer lock, for state another
   * writer owns. The config, the backup slot and the folder are checked again
   * after it, before the rename. That writer is not coordinated: a change it
   * makes between this check and the rename is a race with no timing bound.
   */
  readonly verifyBeforePublish?: () => Promise<void>;
  /** Opt-in commit fence. Cancellation before the last rename rolls back the staged backup. */
  readonly commit?: {
    readonly signal: AbortSignal;
    /** Durably checkpoint intended digests, before replacing the backup or config. */
    readonly beforeBackup?: (evidence: { readonly version: string; readonly backupDigest: string }) => Promise<void>;
    /** Synchronous fence immediately before the final rename. */
    readonly beforePublish?: () => void;
    /** Observe the exact publication even if subsequent durability/cleanup fails. Must not throw. */
    readonly onPublished: (publication: {
      readonly version: string;
      readonly backupDigest: string;
      /** Ephemeral identity of the staged inode that became the config. */
      readonly fileIdentity: { readonly dev: bigint; readonly ino: bigint };
    }) => void;
  };
  /** Fixed, content-free audit line; never pass config values or paths. */
  readonly log?: (message: string) => void;
}
const digest = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const refuse = (): never => { throw new SettingsJsonError("unsafe_config_write", "Configuration write refused; inspect the config and backup in the owner terminal."); };
const conflict = (): never => { throw new SettingsJsonError("config_conflict", "Configuration changed; refresh the preview."); };

/** Opt-in optimistic, private-backup publication. Legacy patch semantics stay unchanged. */
export async function writeGuardedSettingsJson(
  path: string, candidate: (existing: SettingsJson) => SettingsJson, guard: GuardedSettingsJsonWrite,
): Promise<{ readonly version: string }> {
  path = resolve(path);
  const directoryPath = dirname(path);
  const directoryIdentity = await lstat(directoryPath);
  const assertDirectory = async (): Promise<void> => {
    const current = await lstat(directoryPath);
    if (!current.isDirectory() || current.dev !== directoryIdentity.dev || current.ino !== directoryIdentity.ino
      || (current.mode & 0o022) !== 0 || (process.getuid !== undefined && current.uid !== process.getuid())
      || await realpath(directoryPath) !== directoryPath) refuse();
  };
  await assertDirectory();
  return await withSettingsJsonLock(path, async () => {
    const before = await snapshot(path);
    const version = before === undefined ? "" : digest(before.bytes);
    if (version !== guard.expectedVersion) conflict();
    const source = await readSettingsJson(path);
    if (source.version !== version) conflict();
    if (source.duplicateKeyPaths.length > 0) refuse();
    const rebuilt = candidate(source.json);
    const serialized = `${JSON.stringify(rebuilt, null, 2)}\n`;
    if (findDuplicateJsonKeyPaths(serialized).length > 0) refuse();
    const resultHash = digest(serialized);
    // Ignore secret-bearing candidate temps before they exist, not only before backup publication.
    await protectBackup(path, guard.commit?.signal, guard.archivePrevious !== undefined);
    const stagedConfig = await stagedTemp(path, serialized);
    const temp = stagedConfig.path;
    try {
      await guard.validate(rebuilt, temp);
      guard.commit?.signal.throwIfAborted();
      await unchanged(path, before);
      if (guard.archivePrevious) {
        if (!before || (before.mode & 0o022) !== 0 || guard.commit) return refuse();
        const archive = await stagedTemp(path, before.bytes, true);
        try {
          await verifyArchive(archive.path);
          await syncDirectory(directoryPath);
          await guard.verifyBeforePublish?.();
          await assertDirectory();
          const copy = await snapshot(archive.path);
          if (!copy?.bytes.equals(before.bytes) || (copy.mode & 0o777) !== 0o600 || !await sameStagedFile(archive.path, archive.identity)) conflict();
          if (!await sameStagedFile(temp, stagedConfig.identity) || (await snapshot(temp))?.bytes.toString() !== serialized) conflict();
          await unchanged(path, before);
          guard.assertBeforePublish?.();
          guard.archivePrevious(archive.path);
        } catch (error) {
          // Only remove our unreported staging file, not a replacement by another writer.
          if (await sameStagedFile(archive.path, archive.identity)) await unlink(archive.path);
          throw error;
        }
        await rename(temp, path);
        await syncDirectory(directoryPath);
        return { version: resultHash };
      }
      await protectBackup(path, guard.commit?.signal);
      const backupPath = `${path}.bak`;
      const backupBefore = await snapshot(backupPath);
      const backup = `${JSON.stringify({ version: 1, previousMissing: before === undefined, previousBase64: (before?.bytes ?? Buffer.alloc(0)).toString("base64"), intendedSha256: resultHash })}\n`;
      const backupDigest = guard.commit === undefined ? undefined : digest(backup);
      if (backupDigest !== undefined) {
        await guard.commit?.beforeBackup?.({ version: resultHash, backupDigest });
        guard.commit?.signal.throwIfAborted();
      }
      const staged = await stagedTemp(path, backup);
      const backupTemp = staged.path;
      try { await unchanged(backupPath, backupBefore); await rename(backupTemp, backupPath); }
      finally { await unlink(backupTemp).catch(() => undefined); }
      // The slot is this transaction's only while it is still the inode it
      // staged, with the bytes it wrote: identical bytes from another writer
      // are not ownership.
      const ownsSlot = async () => {
        const slot = await snapshot(backupPath).catch(() => undefined);
        // Identity last: a replacement before or during the read shows here.
        return slot !== undefined && slot.bytes.equals(Buffer.from(backup)) && await sameStagedFile(backupPath, staged.identity);
      };
      let published = false;
      try {
        await assertDirectory();
        await unchanged(path, before);
        // Check immediately before rename. Uncooperative editors can still race this
        // final await; the .bak envelope retains the prior bytes for recovery.
        const fileIdentity = guard.commit === undefined ? undefined : await lstat(temp, { bigint: true });
        if (guard.verifyBeforePublish !== undefined) {
          await guard.verifyBeforePublish();
          // Terminal editors do not take the lock: check every file again after the await.
          await assertDirectory();
          await unchanged(path, before);
          if (!await ownsSlot()) conflict();
        }
        guard.commit?.signal.throwIfAborted();
        guard.assertBeforePublish?.();
        guard.commit?.beforePublish?.();
        guard.commit?.signal.throwIfAborted();
        await rename(temp, path);
        published = true;
        if (fileIdentity !== undefined && backupDigest !== undefined) {
          try { guard.commit?.onPublished({ version: resultHash, backupDigest, fileIdentity: { dev: fileIdentity.dev, ino: fileIdentity.ino } }); }
          catch { /* committed */ }
        }
        await syncDirectory(directoryPath);
      } catch (error) {
        // A save that never publishes its config must not leave a slot for
        // bytes no file ever had. Once the rename commits, the new envelope
        // stays: the published config keeps its matching Undo slot.
        if (!published) {
          let restoreTemp: string | undefined;
          try {
            // Stage the prior slot's copy first, so the ownership check is the
            // last step before the slot is replaced or deleted. Roll back only
            // a slot this transaction still owns; one another writer changed
            // or replaced is left as found and reported here. Terminal editors
            // do not take the lock: a write between this final check and the
            // rename or unlink is a remaining race with no timing guarantee.
            if (backupBefore !== undefined) restoreTemp = await privateTemp(path, backupBefore.bytes);
            if (!await ownsSlot()) {
              try { guard.log?.("Configuration save refused; the backup slot changed outside this save and was left as found."); } catch { /* diagnostic only */ }
            } else if (restoreTemp === undefined) {
              await unlink(backupPath).catch(() => undefined);
            } else {
              await rename(restoreTemp, backupPath);
            }
            await syncDirectory(directoryPath);
          } catch { /* Best effort: the throw below reports the save failure. */ }
          finally { if (restoreTemp !== undefined) await unlink(restoreTemp).catch(() => undefined); }
        }
        throw error;
      }
    } finally { await unlink(temp).catch(() => undefined); }
    // Logging must not turn a committed write into a reported failure.
    try { guard.log?.("Capability configuration saved; activation requires a fresh start."); } catch { /* committed */ }
    return { version: resultHash };
  }, guard.commit?.signal);
}

/** The single private backup slot published by a guarded console save. */
export interface SettingsJsonBackup {
  readonly version: 1;
  readonly previousMissing: boolean;
  readonly previousBase64: string;
  readonly intendedSha256: string;
}

export type SettingsJsonBackupRead =
  | { readonly status: "missing" }
  | { readonly status: "corrupt" }
  | { readonly status: "unreadable" }
  | { readonly status: "ok"; readonly backup: SettingsJsonBackup };

const BACKUP_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Read-only backup inspection for Undo eligibility. Absent, malformed and unreadable slots degrade only the Undo action, never the Enable actions. */
export function readSettingsJsonBackup(path: string, exact: true): Promise<
  Exclude<SettingsJsonBackupRead, { status: "ok" }> | (Extract<SettingsJsonBackupRead, { status: "ok" }> & { readonly digest: string })
>;
export function readSettingsJsonBackup(path: string): Promise<SettingsJsonBackupRead>;
export async function readSettingsJsonBackup(path: string, exact?: true): Promise<SettingsJsonBackupRead | (Extract<SettingsJsonBackupRead, { status: "ok" }> & { readonly digest?: string })> {
  const backupPath = `${resolve(path)}.bak`;
  let raw: string;
  let exactDigest: string | undefined;
  if (exact) {
    try {
      const prior = await snapshot(backupPath);
      if (prior === undefined) return { status: "missing" };
      if ((prior.mode & 0o777) !== 0o600) return { status: "unreadable" };
      raw = prior.bytes.toString("utf8");
      if (!Buffer.from(raw).equals(prior.bytes)) return { status: "corrupt" };
      exactDigest = digest(prior.bytes);
      if (findDuplicateJsonKeyPaths(raw).length > 0) return { status: "corrupt" };
    } catch { return { status: "unreadable" }; }
  } else {
    try {
      const stat = await lstat(backupPath);
      if (!stat.isFile()) return { status: "unreadable" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
      return { status: "unreadable" };
    }
    try {
      raw = await readFile(backupPath, "utf8");
    } catch {
      return { status: "unreadable" };
    }
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Not a backup envelope.");
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || typeof record.previousMissing !== "boolean"
      || typeof record.previousBase64 !== "string" || !BACKUP_BASE64_RE.test(record.previousBase64)
      || record.previousBase64.length % 4 !== 0
      || typeof record.intendedSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(record.intendedSha256)
      || Object.keys(record).some((key) => !["version", "previousMissing", "previousBase64", "intendedSha256"].includes(key))) {
      throw new Error("Not a backup envelope.");
    }
    return { status: "ok", ...(exactDigest === undefined ? {} : { digest: exactDigest }), backup: { version: 1, previousMissing: record.previousMissing, previousBase64: record.previousBase64, intendedSha256: record.intendedSha256 } };
  } catch {
    return { status: "corrupt" };
  }
}

/**
 * One-level Undo: publish the exact prior bytes through the guarded protocol,
 * then consume the backup slot so an Undo is never itself undoable. The fence
 * (current bytes must still hash to the backup's intended result) is checked by
 * the caller during preview and rechecked here under the writer lock.
 */
export async function restoreGuardedSettingsJson(
  path: string, prior: Buffer, guard: Omit<GuardedSettingsJsonWrite, "commit"> & {
    /** Optional digest of the exact reviewed backup envelope, not of its decoded prior config. */
    readonly expectedBackupDigest?: string;
  },
): Promise<{ readonly version: string }> {
  path = resolve(path);
  const directoryPath = dirname(path);
  const directoryIdentity = await lstat(directoryPath);
  const assertDirectory = async (): Promise<void> => {
    const current = await lstat(directoryPath);
    if (!current.isDirectory() || current.dev !== directoryIdentity.dev || current.ino !== directoryIdentity.ino
      || (current.mode & 0o022) !== 0 || (process.getuid !== undefined && current.uid !== process.getuid())
      || await realpath(directoryPath) !== directoryPath) refuse();
  };
  await assertDirectory();
  return await withSettingsJsonLock(path, async () => {
    const before = await snapshot(path);
    const version = before === undefined ? "" : digest(before.bytes);
    if (version !== guard.expectedVersion) conflict();
    const source = await readSettingsJson(path);
    if (source.version !== version) conflict();
    if (source.duplicateKeyPaths.length > 0) refuse();
    const backupPath = `${path}.bak`;
    const reviewedBackup = guard.expectedBackupDigest === undefined ? undefined : await snapshot(backupPath);
    if (guard.expectedBackupDigest !== undefined
      && (reviewedBackup === undefined || digest(reviewedBackup.bytes) !== guard.expectedBackupDigest)) conflict();
    const text = prior.toString("utf8");
    let candidate: unknown;
    try {
      candidate = text.trim().length === 0 ? {} : JSON.parse(text);
    } catch { refuse(); }
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) refuse();
    if (findDuplicateJsonKeyPaths(text.trim().length === 0 ? "{}" : text).length > 0) refuse();
    const resultHash = digest(prior);
    // Ignore secret-bearing candidate temps before they exist, not only before backup publication.
    await protectBackup(path);
    const temp = await privateTemp(path, prior);
    try {
      await guard.validate(candidate as SettingsJson, temp);
      await unchanged(path, before);
      await protectBackup(path);
      const backupBefore = reviewedBackup ?? await snapshot(backupPath);
      await assertDirectory();
      await unchanged(path, before);
      await unchanged(backupPath, backupBefore);
      if (guard.verifyBeforePublish !== undefined) {
        await guard.verifyBeforePublish();
        // Terminal editors do not take the lock: check every file again after the await.
        await assertDirectory();
        await unchanged(path, before);
        await unchanged(backupPath, backupBefore);
      }
      // Publish first: a failed rename leaves the config and the slot
      // untouched, so Undo stays usable and the failure is a definite
      // refusal, never an uncertain outcome.
      guard.assertBeforePublish?.();
      try {
        await rename(temp, path);
      } catch {
        conflict();
      }
      // The rename committed, so the restore definitely published: finish
      // best-effort and report success, never uncertainty. The slot is
      // consumed when possible; a leftover slot stays stale-fenced, which
      // still refuses a redo.
      try { await syncDirectory(directoryPath); } catch { /* Durability best-effort; the restore already published. */ }
      try {
        await unlink(backupPath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        });
      } catch { /* Stale-fenced leftover; the fence keeps Undo one-level. */ }
      try { await syncDirectory(directoryPath); } catch { /* Durability best-effort; the restore already published. */ }
    } finally { await unlink(temp).catch(() => undefined); }
    // Logging must not turn a committed restore into a reported failure.
    try { guard.log?.("Capability configuration saved; activation requires a fresh start."); } catch { /* committed */ }
    return { version: resultHash };
  });
}
