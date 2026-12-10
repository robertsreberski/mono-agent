import type { Stats } from "node:fs";
import { lstat, mkdir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { managedClonePaths } from "./managed-clone.js";
import { isErrno } from "./policy.js";

/**
 * The managed clone's private reservation. The updater, never a request or a
 * preflight, creates `~/.mono-agent/updates/source` and then `source/repo`,
 * each with an exclusive `mkdir` (owner only), records each directory's
 * `dev:ino` in the journal, and clones into `repo` in place.
 *
 * `mkdir` is the exclusive primitive here: it fails on ANY existing entry
 * (a directory, an empty directory, a file or a symlink) and never replaces
 * anything. There is no rename: Node has no binding for macOS's exclusive
 * rename (`renameatx_np` with `RENAME_EXCL`), and plain `rename` silently
 * replaces an empty directory, so publishing a scratch checkout could
 * clobber one that appeared at `repo`.
 *
 * Cleanup never deletes recursively through the fixed path (a directory
 * can be swapped between any check and a recursive delete). A recorded
 * `repo` (re-proved by identity immediately before) is only renamed aside,
 * inside the recorded `source/`, to `discarded-<operation>`; nothing of it
 * is deleted. `source/` then stays, so the next move refuses until the owner
 * removes it. Only a recorded `source/` holding nothing (the move failed
 * before creating `repo`) is removed, with a non-recursive `rmdir`, which
 * cannot remove anything that has content. A directory created but not yet
 * recorded (the updater stopped in between) is never touched: it is
 * reported, with the same move-aside guidance.
 */

export class HandoffReservationError extends Error {
  constructor(readonly code: "managed-clone-path-unsafe", message: string) {
    super(message);
    this.name = "HandoffReservationError";
  }
}

export interface ReservationPaths {
  readonly source: string;
  readonly repo: string;
}

export function reservationPaths(canonicalHome: string): ReservationPaths {
  const paths = managedClonePaths(canonicalHome);
  return { source: paths.container, repo: paths.repo };
}

export function identityOf(stats: Pick<Stats, "dev" | "ino">): string {
  return `${String(stats.dev)}:${String(stats.ino)}`;
}

const unsafe = (message: string): HandoffReservationError => new HandoffReservationError("managed-clone-path-unsafe", message);

async function ownedPrivateDirectory(path: string, what: string): Promise<Stats> {
  const details = await lstat(path, { bigint: false });
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (!details.isDirectory() || details.isSymbolicLink() || (uid !== undefined && details.uid !== uid) || (details.mode & 0o077) !== 0) {
    throw unsafe(`${what} is not an owner-only directory created by the updater`);
  }
  return details;
}

/** Exclusive `mkdir` (0700) of a path that must not exist in any form. */
async function createExclusively(path: string, what: string): Promise<string> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (isErrno(error, "EEXIST")) throw unsafe(`${what} already exists; the updater never adopts or replaces it`);
    throw unsafe(`${what} could not be created: ${(error as Error).message}`);
  }
  return identityOf(await ownedPrivateDirectory(path, what));
}

/** Step 1 of the move: create `source/` exclusively. Any existing entry (directory, file or symlink) refuses. */
export async function claimSourceContainer(paths: ReservationPaths): Promise<string> {
  return await createExclusively(paths.source, "the managed checkout location");
}

/** Step 2: inside the recorded `source/`, create `repo` exclusively (the checkout is cloned into it in place). */
export async function claimRepo(paths: ReservationPaths, source: string): Promise<string> {
  await verifyDirectory(paths.source, source, "the managed checkout location");
  return await createExclusively(paths.repo, "the managed checkout path");
}

/** Re-prove both recorded directories (and, once recorded, `.git`) are the ones this operation created. */
export async function verifyReservation(paths: ReservationPaths, recorded: { readonly source: string; readonly repo: string }): Promise<void> {
  await verifyDirectory(paths.source, recorded.source, "the managed checkout location");
  await verifyDirectory(paths.repo, recorded.repo, "the managed checkout");
}

async function verifyDirectory(path: string, expected: string, what: string): Promise<void> {
  let details: Stats;
  try {
    details = await ownedPrivateDirectory(path, what);
  } catch (error) {
    if (error instanceof HandoffReservationError) throw error;
    throw unsafe(`${what} is gone or unreadable`);
  }
  if (identityOf(details) !== expected) throw unsafe(`${what} was replaced since the updater created it`);
}

/** What cleanup did with an operation's reservation. */
export type ReservationCleanup =
  | { readonly kind: "absent" }
  /** The recorded, still empty `source/` was removed (non-recursive). */
  | { readonly kind: "removed" }
  /** The recorded checkout was renamed aside; `source/` stays until the owner removes it. */
  | { readonly kind: "set-aside"; readonly detail: string }
  | { readonly kind: "left"; readonly detail: string };

/**
 * Retire exactly what the journal proves this operation created, deleting
 * nothing that can hold content; anything else stays and is reported.
 * `recorded` comes from the journal only.
 */
export async function retireReservation(
  paths: ReservationPaths,
  recorded: { readonly source?: string; readonly repo?: string } | undefined,
  operationId: string,
): Promise<ReservationCleanup> {
  const exists = async (path: string): Promise<Stats | undefined | "unreadable"> => {
    try { return await lstat(path); } catch (error) { return isErrno(error, "ENOENT") ? undefined : "unreadable"; }
  };
  const ownerRemoves = `Remove ${paths.source} (after checking its contents) before moving again`;
  const source = await exists(paths.source);
  if (recorded?.source === undefined) {
    return source === undefined ? { kind: "absent" } : {
      kind: "left",
      detail: `${paths.source} exists but this move did not record creating it (the updater may have stopped right after creating it); it was left in place. ${ownerRemoves}`,
    };
  }
  if (source === undefined) return { kind: "absent" };
  if (source === "unreadable" || !source.isDirectory() || identityOf(source) !== recorded.source) {
    return { kind: "left", detail: `the managed checkout location is not the one this move created; it was left in place. ${ownerRemoves}` };
  }
  const repo = await exists(paths.repo);
  if (repo === undefined) {
    try {
      await rmdir(paths.source);
      return { kind: "removed" };
    } catch (error) {
      if (isErrno(error, "ENOENT")) return { kind: "removed" };
      return { kind: "left", detail: `the managed checkout location holds something this move did not create; it was left in place. ${ownerRemoves}` };
    }
  }
  if (recorded.repo === undefined || repo === "unreadable" || !repo.isDirectory() || identityOf(repo) !== recorded.repo) {
    return { kind: "left", detail: `${paths.repo} is not the checkout this move recorded; it was left in place. ${ownerRemoves}` };
  }
  const aside = join(paths.source, `discarded-${operationId}`);
  if (await exists(aside) !== undefined) {
    return { kind: "left", detail: `${aside} already exists, so the partial checkout was left at ${paths.repo}. ${ownerRemoves}` };
  }
  // Proved by identity immediately before: the checkout this move created. Renamed, never deleted.
  try {
    await rename(paths.repo, aside);
  } catch (error) {
    return { kind: "left", detail: `the partial checkout could not be moved aside (${(error as Error).message}); it was left at ${paths.repo}. ${ownerRemoves}` };
  }
  return { kind: "set-aside", detail: `The partial checkout was moved aside to ${aside}, and nothing was deleted. ${ownerRemoves}` };
}
