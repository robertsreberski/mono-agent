import { constants as fsConstants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import type { RunningSource } from "./inventory.js";

/**
 * Running-build evidence for the update inventory. The trace registry is a
 * shared, possibly overridden directory, so the update layer reads it itself
 * instead of changing the shared reader for other callers:
 *
 * - the directory must be owned by this user and not group/world-writable,
 *   and it is iterated with `opendir` up to an entry budget;
 * - each manifest is opened once (`O_NOFOLLOW`), checked on that descriptor
 *   (regular, single link, owner, not group/world-writable, size cap) and
 *   parsed from the bytes read through that same descriptor;
 * - the parsed `sourceId` must equal the file's basename, so a rejected or
 *   foreign file cannot claim an accepted source.
 *
 * Only the fields the inventory needs are parsed (schema, sourceId, status,
 * heartbeat, pid, config path, metadata). Anything else yields no evidence
 * (the running build is then `unknown`), never an error.
 *
 * Known limitation: a crashed generation's PID can be reused before the new
 * generation publishes its manifest; the PID + config binding cannot rule
 * that out. A later apply verifies with stronger proof at restart.
 */

const MAX_DIRECTORY_ENTRIES = 512;
const MAX_MANIFESTS = 256;
const MAX_MANIFEST_BYTES = 64 * 1024;
/** Same heartbeat window as the shared trace-source reader. */
const STALE_AFTER_MS = 30_000;
const SOURCE_FILE = /^([A-Za-z0-9._-]+)\.json$/u;

function ownerPrivateEnough(stats: { readonly uid: number; readonly mode: number }, uid: number): boolean {
  return stats.uid === uid && (stats.mode & 0o022) === 0;
}

async function readValidatedManifest(path: string, uid: number): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1 || stats.size <= 0 || stats.size > MAX_MANIFEST_BYTES || !ownerPrivateEnough(stats, uid)) {
      return undefined;
    }
    const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > MAX_MANIFEST_BYTES) return undefined;
    }
    return buffer.subarray(0, length).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The inventory's view of one manifest, or undefined when it is not a usable trace-source manifest. */
export function parseRunningSource(text: string, expectedSourceId: string, now: number): RunningSource | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const manifest = value as Readonly<Record<string, unknown>>;
  if (manifest.schema !== "agent-runtime.trace-source.v1" || manifest.sourceId !== expectedSourceId) return undefined;
  const status = manifest.status;
  if (status !== "running" && status !== "stopped" && status !== "failed") return undefined;
  if (typeof manifest.updatedAt !== "string") return undefined;
  const updatedAtMs = Date.parse(manifest.updatedAt);
  const stale = status === "running" && Number.isFinite(updatedAtMs) && now - updatedAtMs > STALE_AFTER_MS;
  const pid = typeof manifest.pid === "number" && Number.isInteger(manifest.pid) && manifest.pid > 0 ? manifest.pid : undefined;
  const configPath = typeof manifest.configPath === "string" && isAbsolute(manifest.configPath) ? resolve(manifest.configPath) : undefined;
  const metadata = typeof manifest.metadata === "object" && manifest.metadata !== null && !Array.isArray(manifest.metadata)
    ? manifest.metadata as Readonly<Record<string, unknown>> : undefined;
  return {
    health: status === "running" ? (stale ? "stale" : "running") : status,
    ...(pid === undefined ? {} : { pid }),
    ...(configPath === undefined ? {} : { configPath }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

/** Live trace sources whose manifests pass the update layer's checks; undefined when the registry is unusable. */
export async function readTrustedTraceSources(
  registryDir: string,
  uid: number,
  now: () => number = Date.now,
): Promise<readonly RunningSource[] | undefined> {
  let directory;
  try {
    const stats = await lstat(registryDir);
    if (!stats.isDirectory() || !ownerPrivateEnough(stats, uid)) return undefined;
    directory = await opendir(registryDir);
    const sources: RunningSource[] = [];
    let entries = 0;
    let manifests = 0;
    for await (const entry of directory) {
      entries += 1;
      if (entries > MAX_DIRECTORY_ENTRIES) return undefined;
      const sourceId = SOURCE_FILE.exec(entry.name)?.[1];
      if (sourceId === undefined || sourceId.includes("..")) continue;
      manifests += 1;
      if (manifests > MAX_MANIFESTS) return undefined;
      const text = await readValidatedManifest(join(registryDir, entry.name), uid);
      const source = text === undefined ? undefined : parseRunningSource(text, sourceId, now());
      if (source !== undefined) sources.push(source);
    }
    return sources;
  } catch {
    return undefined;
  } finally {
    // `for await` closes the directory on completion; an early return closes it here.
    await directory?.close().catch(() => undefined);
  }
}
