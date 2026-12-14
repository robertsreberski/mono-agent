import type { BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";

import { WEB_LAUNCHD_LABEL } from "../launchd/launchd.js";
import { filesystemLifecycleLockLocation } from "../launchd/launchd-lifecycle-lock.js";
import { managedWebPaths } from "./web-maintenance-paths.js";

/**
 * The managed console's lifecycle, observed read-only. Every command that
 * changes the managed console (install, restart and stop, the updater's
 * cut-over and the log-maintenance helper) holds the web lifecycle lock for
 * its whole transition: from before it publishes the service record and
 * launches a worker, through the worker's readiness and any rollback, until
 * it accepts the result. A worker launched by such a command therefore sees
 * the lock until its fate is decided.
 *
 * This only looks: it never creates, takes, reclaims, waits in line for or
 * writes anything there, so it can neither delay a lifecycle command nor a
 * console's start or stop.
 */
export type WebLifecycleObservation =
  /**
   * No lifecycle command holds the lock. `stamp` changes whenever any lock in
   * the console's locks directory is taken or released (or the directory
   * appears), so two equal stamps mean no transition began or ended between.
   */
  | { readonly kind: "quiet"; readonly stamp: string }
  /** A lifecycle command holds the lock (or a dead one left it behind). */
  | { readonly kind: "held" }
  /** The lock's place is not what the lifecycle commands make it: nothing can be concluded. */
  | { readonly kind: "unverified" };

const QUIET_WITHOUT_LOCKS = "no locks directory";

const ownDirectory = (info: BigIntStats, uid: number, forbidden: number): boolean =>
  info.isDirectory() && !info.isSymbolicLink() && Number(info.uid) === uid && (Number(info.mode) & forbidden) === 0;

const stampOf = (info: BigIntStats): string => [info.dev, info.ino, info.mtimeNs, info.ctimeNs].map(String).join(":");

async function lstatOrUndefined(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Observe the managed console's lifecycle lock under `home`, exactly where its lifecycle commands take it. */
export async function observeWebLifecycle(home: string, uid: number): Promise<WebLifecycleObservation> {
  const { managedRoot, locksDir, lockDir } = filesystemLifecycleLockLocation({ label: WEB_LAUNCHD_LABEL, paths: managedWebPaths(home).launchd });
  try {
    // The console's own state directory: it runs from it, so it is there, its owner's, and nobody else may write it.
    const root = await lstatOrUndefined(managedRoot);
    if (root === undefined || !ownDirectory(root, uid, 0o022)) return { kind: "unverified" };
    const locks = await lstatOrUndefined(locksDir);
    // No locks directory: no lock was ever taken here; taking one creates it first.
    if (locks === undefined) return { kind: "quiet", stamp: QUIET_WITHOUT_LOCKS };
    if (!ownDirectory(locks, uid, 0o077)) return { kind: "unverified" };
    const lock = await lstatOrUndefined(lockDir);
    if (lock !== undefined) return ownDirectory(lock, uid, 0o077) ? { kind: "held" } : { kind: "unverified" };
    // The directory as read before the lock's absence: a lock taken or released since changes it.
    return { kind: "quiet", stamp: stampOf(locks) };
  } catch {
    return { kind: "unverified" };
  }
}
