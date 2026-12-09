import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

/**
 * TypeScript twin of `acquireBuildLock`/`releaseBuildLock` in
 * scripts/lib/build-provenance.mjs (wire-compatible; pinned by a cross-test):
 * `<repo>/.mono-agent-build.lock`, created O_EXCL|O_NOFOLLOW 0600, holding
 * exactly `{"schemaVersion":1,"pid":<pid>}\n`. Release proves the same inode
 * is still at the path before unlinking it. A foreign or legacy lock is never
 * removed on PID evidence alone: it is reported, not repaired. The one
 * exception is `reclaimAbandonedBuildLock`: update apply removing the lock
 * of the very root build it started and killed (proven by creation time,
 * wire format and a dead writer PID).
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

/** The exact lock bytes both twins write. */
function lockRecord(pid: number): string {
  return `${JSON.stringify({ schemaVersion: 1, pid })}\n`;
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
    // writeFileSync loops until every byte is written (a short write never leaves a truncated lock).
    writeFileSync(fd, lockRecord(process.pid), "utf8");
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

export type BuildLockReclaim =
  | { readonly state: "absent" }
  | { readonly state: "reclaimed"; readonly pid: number }
  | { readonly state: "kept"; readonly detail: string };

/**
 * Update apply only, after it killed the process group of the root build it
 * started: remove the lock THAT build left, and nothing else. The lock must
 * be the scripts' wire format (`{"schemaVersion":1,"pid":N}`), created no
 * earlier than this build step started, and its writer PID must be proven
 * gone (ESRCH; waited for up to `waitMs`, since a killed group dies
 * asynchronously). The same inode must still be at the path when it is
 * unlinked. Any other lock is kept and reported.
 */
export async function reclaimAbandonedBuildLock(repo: string, input: {
  readonly createdAtOrAfterMs: number;
  readonly waitMs?: number;
  readonly isAlive?: (pid: number) => boolean | undefined;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<BuildLockReclaim> {
  const path = buildLockPath(repo);
  const isAlive = input.isAlive ?? probeAlive;
  const sleep = input.sleep ?? (async (ms: number) => { await new Promise((resolve) => { setTimeout(resolve, ms); }); });
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? { state: "absent" } : { state: "kept", detail: "the build lock cannot be opened safely" };
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_LOCK_BYTES)) return { state: "kept", detail: "the build lock is not a small regular file" };
    // Exactly what acquireBuildLock (either twin) creates: owner-only, single-link, ours.
    if (stat.nlink !== 1n || (stat.mode & 0o7777n) !== 0o600n
      || (typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid()))) {
      return { state: "kept", detail: "the build lock does not have the lock's own metadata" };
    }
    // Birth time where the filesystem records it (APFS), else the change time; 2 s of timestamp slack.
    const createdMs = Number((stat.birthtimeNs > 0n ? stat.birthtimeNs : stat.ctimeNs) / 1_000_000n);
    if (createdMs < input.createdAtOrAfterMs - 2_000) return { state: "kept", detail: "the build lock predates this update's build" };
    const buffer = Buffer.alloc(MAX_LOCK_BYTES);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    let record: { schemaVersion?: unknown; pid?: unknown };
    try { record = JSON.parse(buffer.subarray(0, length).toString("utf8")) as typeof record; } catch {
      return { state: "kept", detail: "the build lock is a legacy or foreign file" };
    }
    const pid = record?.pid;
    if (typeof record !== "object" || record === null || record.schemaVersion !== 1 || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0
      // Byte-exact canonical record: no extra keys, other order or other spacing.
      || buffer.subarray(0, length).toString("utf8") !== lockRecord(pid)) {
      return { state: "kept", detail: "the build lock is a legacy or foreign file" };
    }
    const deadline = Date.now() + (input.waitMs ?? 5_000);
    for (;;) {
      const alive = isAlive(pid);
      if (alive === false) break;
      if (alive === undefined) return { state: "kept", detail: `the build lock's process ${String(pid)} cannot be probed` };
      if (Date.now() >= deadline) return { state: "kept", detail: `the build lock's process ${String(pid)} is still running` };
      await sleep(100);
    }
    const named = lstatSync(path, { bigint: true });
    if (!named.isFile() || named.dev !== stat.dev || named.ino !== stat.ino) return { state: "kept", detail: "the build lock was replaced meanwhile" };
    unlinkSync(path);
    syncDirectory(repo);
    return { state: "reclaimed", pid };
  } catch (error) {
    return { state: "kept", detail: `the build lock could not be removed (${error instanceof Error ? error.message : String(error)})` };
  } finally {
    closeSync(fd);
  }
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
