import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

import { listTraceSources } from "@mono-agent/observability";

import type { RunningSource } from "./inventory.js";

/**
 * Running-build evidence for the update inventory. The trace registry is a
 * shared, possibly overridden directory, so the update layer pre-validates it
 * instead of changing the shared reader for other callers: the directory and
 * every manifest must be owned by this user and not group/world-writable,
 * manifests must be regular single-link files under a size cap, and the scan
 * stops at an entry budget. Anything else yields no evidence (the running
 * build is then `unknown`), never an error.
 *
 * Known limitation: a crashed generation's PID can be reused before the new
 * generation publishes its manifest; the PID + config binding cannot rule
 * that out. A later apply verifies with stronger proof at restart.
 */

const MAX_DIRECTORY_ENTRIES = 512;
const MAX_MANIFESTS = 256;
const MAX_MANIFEST_BYTES = 64 * 1024;
const SOURCE_FILE = /^[A-Za-z0-9._-]+\.json$/u;

function ownerPrivateEnough(stats: { readonly uid: number; readonly mode: number }, uid: number): boolean {
  return stats.uid === uid && (stats.mode & 0o022) === 0;
}

async function acceptedManifest(directory: string, name: string, uid: number): Promise<boolean> {
  let handle;
  try {
    handle = await open(join(directory, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stats = await handle.stat();
    return stats.isFile() && stats.nlink === 1 && stats.size > 0 && stats.size <= MAX_MANIFEST_BYTES && ownerPrivateEnough(stats, uid);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Live trace sources whose manifests pass the update layer's ownership checks; undefined when the registry is unusable. */
export async function readTrustedTraceSources(registryDir: string, uid: number): Promise<readonly RunningSource[] | undefined> {
  try {
    const directory = await lstat(registryDir);
    if (!directory.isDirectory() || !ownerPrivateEnough(directory, uid)) return undefined;
    const names = await readdir(registryDir);
    if (names.length > MAX_DIRECTORY_ENTRIES) return undefined;
    const candidates = names.filter((name) => SOURCE_FILE.test(name)).slice(0, MAX_MANIFESTS);
    const accepted = new Set<string>();
    for (const name of candidates) {
      if (await acceptedManifest(registryDir, name, uid)) accepted.add(name);
    }
    if (accepted.size === 0) return [];
    const listed = await listTraceSources({ registryDir });
    return listed.sources.filter((source) => accepted.has(`${source.sourceId}.json`));
  } catch {
    return undefined;
  }
}
