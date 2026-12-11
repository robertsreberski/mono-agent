import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { syncDirectory } from "@mono-agent/contracts";
export { syncDirectory } from "@mono-agent/contracts";
import { dirname, join } from "node:path";
export async function ensureOwnerOnlyDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`Continuation state path is not a real directory: ${path}`);
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`Continuation state directory is not owned by the current user: ${path}`);
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    await chmod(path, 0o700);
    const repaired = await lstat(path);
    if ((repaired.mode & 0o077) !== 0) {
      throw new Error(`Continuation state directory permissions are not owner-only: ${path}`);
    }
  }
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function assertOwnerOnlyRegularFile(path: string, label: string): Promise<void> {
  const info = await lstat(path);
  assertOwnerOnlySingleLinkStats(info, path, label);
}

function assertOwnerOnlySingleLinkStats(info: Stats, path: string, label: string): void {
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`${label} is not a regular file: ${path}`);
  if (info.nlink !== 1) throw new Error(`${label} must have exactly one filesystem link: ${path}`);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`${label} is not owned by the current user: ${path}`);
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`${label} permissions are not owner-only: ${path}`);
  }
}

export async function readBoundedOwnerOnlyFile(path: string, maxBytes: number, label: string): Promise<string> {
  return (await readBoundedOwnerOnlyFileWithStats(path, maxBytes, label)).text;
}

export async function readBoundedOwnerOnlyFileWithStats(
  path: string,
  maxBytes: number,
  label: string,
): Promise<{ readonly text: string; readonly bytes: number }> {
  const pathInfo = await lstat(path);
  assertOwnerOnlySingleLinkStats(pathInfo, path, label);
  const flags = fsConstants.O_RDONLY
    | (process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, flags);
    const before = await handle.stat();
    assertOwnerOnlySingleLinkStats(before, path, label);
    if (before.dev !== pathInfo.dev || before.ino !== pathInfo.ino) {
      throw new Error(`${label} changed identity while it was opened: ${path}`);
    }
    if (before.size > maxBytes) {
      throw new Error(`${label} exceeds its ${String(maxBytes)} byte safety limit: ${path}`);
    }
    const body = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < body.length) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    assertOwnerOnlySingleLinkStats(after, path, label);
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
      || offset !== before.size) {
      throw new Error(`${label} changed while it was being read: ${path}`);
    }
    return { text: body.toString("utf8"), bytes: body.byteLength };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean { return isObject(error) && error.code === "ENOENT"; }

export async function writeJsonAtomic(path: string, value: unknown, syncParent = true, maxBytes = Number.MAX_SAFE_INTEGER): Promise<void> {
  const body = `${JSON.stringify(value, null, 2)}\n`;
  await writeAtomicBody(path, body, maxBytes, syncParent);
}

export async function writeTextAtomic(path: string, body: string, maxBytes: number): Promise<void> {
  await writeAtomicBody(path, body, maxBytes, true);
}

/**
 * Atomic (temporary file + rename) and owner-only, but not durable: no fsync
 * of the file or its directory. For advisory files a reader may find stale or
 * missing after a crash, and whose writer must never wait on the disk.
 */
export async function writeJsonAtomicAdvisory(path: string, value: unknown, maxBytes: number): Promise<void> {
  await writeAtomicBody(path, `${JSON.stringify(value)}\n`, maxBytes, false, false);
}

async function writeAtomicBody(path: string, body: string, maxBytes: number, syncParent: boolean, durable = true): Promise<void> {
  if (Buffer.byteLength(body, "utf8") > maxBytes) {
    throw new Error(`Durable continuation file exceeds its ${String(maxBytes)} byte safety limit: ${path}`);
  }
  const temporary = join(
    dirname(path),
    `.${createHash("sha256").update(path).digest("hex").slice(0, 12)}-${process.pid}-${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(body, "utf8");
    if (durable) await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, path);
    if (process.platform !== "win32") await chmod(path, 0o600);
    if (syncParent) await syncDirectory(dirname(path));
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
