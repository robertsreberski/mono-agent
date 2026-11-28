import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

/**
 * TypeScript twin of `acquireBuildLock`/`releaseBuildLock` in
 * scripts/lib/build-provenance.mjs (wire-compatible; pinned by a cross-test):
 * `<repo>/.mono-agent-build.lock`, created O_EXCL|O_NOFOLLOW 0600, holding
 * exactly `{"schemaVersion":1,"pid":<pid>}\n`. Release proves the same inode
 * is still at the path before unlinking it. A foreign or legacy lock is never
 * removed on PID evidence alone: it is reported, not repaired.
 */
export const BUILD_LOCK_FILENAME = ".mono-agent-build.lock";
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const MAX_LOCK_BYTES = 256;

export interface BuildLockHandle {
  readonly fd: number;
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  released: boolean;
}

export type BuildLockInspection =
  | { readonly state: "absent" }
  | { readonly state: "held"; readonly pid: number; readonly pidAlive: boolean | undefined }
  | { readonly state: "unprovable"; readonly detail: string };

export class BuildLockBusyError extends Error {
  constructor(readonly inspection: BuildLockInspection) {
    super(describeBuildLock(inspection));
    this.name = "BuildLockBusyError";
  }
}

export function buildLockPath(repo: string): string {
  return join(repo, BUILD_LOCK_FILENAME);
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
  try {
    if (!fstatSync(fd).isDirectory()) throw new Error("unsafe build directory");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function acquireBuildLock(repo: string): BuildLockHandle {
  const path = buildLockPath(repo);
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") throw new BuildLockBusyError(inspectBuildLock(repo));
    throw error;
  }
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, `${JSON.stringify({ schemaVersion: 1, pid: process.pid })}\n`);
    fsyncSync(fd);
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o777n) !== 0o600n) throw new Error("unsafe build lock");
    syncDirectory(repo);
    return { fd, path, dev: stat.dev, ino: stat.ino, released: false };
  } catch (error) {
    try { closeSync(fd); } catch { /* preserve the original error */ }
    try { unlinkSync(path); syncDirectory(repo); } catch { /* preserve the original error */ }
    throw error;
  }
}

export function releaseBuildLock(repo: string, lock: BuildLockHandle): void {
  if (lock.released) throw new Error("invalid build lock handle");
  lock.released = true;
  let releaseError: unknown;
  try {
    const open = fstatSync(lock.fd, { bigint: true });
    const named = lstatSync(lock.path, { bigint: true });
    if (!named.isFile() || named.dev !== open.dev || named.ino !== open.ino || open.dev !== lock.dev || open.ino !== lock.ino) {
      throw new Error("build lock identity changed");
    }
    unlinkSync(lock.path);
    syncDirectory(repo);
  } catch (error) {
    releaseError = error;
  } finally {
    try { closeSync(lock.fd); } catch (error) { releaseError ??= error; }
  }
  if (releaseError !== undefined) throw releaseError instanceof Error ? releaseError : new Error(String(releaseError));
}

/** Diagnostics only: never used to decide removal. */
export function inspectBuildLock(repo: string, isAlive: (pid: number) => boolean | undefined = probeAlive): BuildLockInspection {
  const path = buildLockPath(repo);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "ENOENT" ? { state: "absent" } : { state: "unprovable", detail: "the build lock cannot be opened safely" };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_LOCK_BYTES) return { state: "unprovable", detail: "the build lock is not a small regular file" };
    const buffer = Buffer.alloc(MAX_LOCK_BYTES);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    let value: unknown;
    try { value = JSON.parse(buffer.subarray(0, length).toString("utf8")) as unknown; } catch {
      return { state: "unprovable", detail: "the build lock is a legacy or foreign file" };
    }
    const record = value as { schemaVersion?: unknown; pid?: unknown };
    if (typeof value !== "object" || value === null || record.schemaVersion !== 1
      || typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
      return { state: "unprovable", detail: "the build lock is a legacy or foreign file" };
    }
    return { state: "held", pid: record.pid, pidAlive: isAlive(record.pid) };
  } finally {
    closeSync(fd);
  }
}

function probeAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "ESRCH" ? false : undefined;
  }
}

/** Owner-facing diagnostic; the lock is never removed automatically. */
export function describeBuildLock(inspection: BuildLockInspection): string {
  switch (inspection.state) {
    case "absent":
      return "No build lock is present.";
    case "held":
      return inspection.pidAlive === false
        ? `A build lock names process ${String(inspection.pid)}, which is no longer running. If no build is running, remove .mono-agent-build.lock from the checkout and run \`pnpm run build\` once.`
        : `A build is in progress (process ${String(inspection.pid)}). Wait for it to finish, then retry.`;
    case "unprovable":
      return `A build lock is present but ${inspection.detail.replace(/^the build lock /u, "it ")}. Check that no build is running, remove .mono-agent-build.lock from the checkout and run \`pnpm run build\` once.`;
  }
}
