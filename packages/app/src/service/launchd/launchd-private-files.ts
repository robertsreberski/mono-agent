import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import process from "node:process";

/** Secure one account-owned launchd state directory without following links. */
export async function ensureOwnerPrivateLaunchdDirectory(path: string): Promise<void> {
  const parent = dirname(path);
  const parentDetails = await lstat(parent);
  assertOwnerDirectory(parentDetails, parent, "LaunchAgent parent");
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  const parentAfter = await lstat(parent);
  assertOwnerDirectory(parentAfter, parent, "LaunchAgent parent");
  if (!sameFilesystemIdentity(parentDetails, parentAfter)) {
    throw new Error(`LaunchAgent parent ${parent} changed while ${path} was created.`);
  }
  const handle = await open(
    path,
    fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
  );
  try {
    const before = await handle.stat();
    assertOwnerDirectory(before, path, "LaunchAgent directory");
    await handle.chmod(0o700);
    const secured = await handle.stat();
    if (!sameFilesystemIdentity(before, secured)) {
      throw new Error(`LaunchAgent directory ${path} changed while it was secured.`);
    }
    assertOwnerDirectory(secured, path, "LaunchAgent directory");
    if ((secured.mode & 0o077) !== 0) {
      throw new Error(`LaunchAgent directory ${path} must be owner-only.`);
    }
    const current = await lstat(path);
    if (!sameFilesystemIdentity(secured, current)) {
      throw new Error(`LaunchAgent directory ${path} changed while it was secured.`);
    }
  } finally {
    await handle.close();
  }
}

/**
 * Create a missing launchd StandardOutPath/StandardErrorPath file owner-only
 * (0600) before the job is bootstrapped. Otherwise launchd creates it with its
 * default 0644, the next recovery-helper pass classifies it as needing a
 * permission repair, and that repair stops and restarts the service (even a
 * busy one) once shortly after its first start (#1523). An existing file's
 * mode is left to scheduled maintenance (it owns the repair), but the file
 * must already be safe to write through: a regular file of the current user
 * with exactly one link. A symlink, another non-file, a foreign-owned file or
 * a hard link is refused.
 */
export async function ensureOwnerPrivateLaunchdLogFile(path: string): Promise<void> {
  let handle;
  try {
    handle = await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    const existing = await lstat(path);
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error(`LaunchAgent log ${path} must be a regular file.`);
    if (typeof process.getuid === "function" && existing.uid !== process.getuid()) {
      throw new Error(`LaunchAgent log ${path} is not owned by the current user.`);
    }
    if (existing.nlink !== 1) throw new Error(`LaunchAgent log ${path} must have exactly one link.`);
    return;
  }
  try {
    // Independent of the process umask.
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
}

function assertOwnerDirectory(details: Stats, path: string, description: string): void {
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`${description} ${path} must be a real directory.`);
  }
  if (typeof process.getuid === "function" && details.uid !== process.getuid()) {
    throw new Error(`${description} ${path} is not owned by the current user.`);
  }
}

function sameFilesystemIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}
