import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { managedClonePaths } from "./managed-clone.js";
import { isErrno } from "./policy.js";

/**
 * The managed clone's private reservation. The updater, never a request or a
 * preflight, creates `~/.mono-agent/updates/source` exclusively (mkdir, owner
 * only), clones into an operation-ID scratch directory inside it and
 * publishes the scratch as `repo` with a no-clobber primitive:
 *
 * 1. claim the name `repo` exclusively with `mkdir` (it fails on ANY
 *    existing entry: a directory, an empty directory, a file or a symlink)
 *    and record the claim's inode;
 * 2. prove `repo` is still exactly that empty claim, then rename the scratch
 *    over it (an atomic replace of the operation's own claim, same volume);
 * 3. prove `repo` is now the scratch's inode.
 *
 * Plain `lstat` + `rename` is not a no-clobber primitive: rename silently
 * replaces an empty directory. A directory rename can never replace a file,
 * a symlink or a non-empty directory (ENOTDIR/ENOTEMPTY), and the only
 * empty directory it may replace is re-proved to be the operation's own
 * claim immediately before. Everything here is identified by `dev:ino` of
 * what this operation created, so recovery removes or adopts exactly that.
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
  readonly scratch: string;
}

export function reservationPaths(canonicalHome: string, operationId: string): ReservationPaths {
  const paths = managedClonePaths(canonicalHome);
  return {
    source: paths.container,
    repo: paths.repo,
    scratch: join(paths.container, `.scratch-${operationId}`),
  };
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

/** Step 1 of the move: create `source/` exclusively. Any existing entry (directory, file or symlink) refuses. */
export async function claimSourceContainer(paths: ReservationPaths): Promise<string> {
  try {
    await mkdir(paths.source, { mode: 0o700 });
  } catch (error) {
    if (isErrno(error, "EEXIST")) throw unsafe("the managed checkout location already exists; the updater never adopts or replaces it");
    throw unsafe(`the managed checkout location could not be created: ${(error as Error).message}`);
  }
  return identityOf(await ownedPrivateDirectory(paths.source, "the managed checkout location"));
}

/** Re-prove `source/` is the directory this operation created. */
export async function verifySourceContainer(paths: ReservationPaths, expected: string): Promise<void> {
  let details: Stats;
  try {
    details = await ownedPrivateDirectory(paths.source, "the managed checkout location");
  } catch (error) {
    if (error instanceof HandoffReservationError) throw error;
    throw unsafe("the managed checkout location is gone or unreadable");
  }
  if (identityOf(details) !== expected) throw unsafe("the managed checkout location was replaced since the updater created it");
}

/** The operation-ID scratch checkout inside the claimed container (exclusive mkdir). */
export async function createScratch(paths: ReservationPaths, source: string): Promise<string> {
  await verifySourceContainer(paths, source);
  try {
    await mkdir(paths.scratch, { mode: 0o700 });
  } catch (error) {
    throw unsafe(isErrno(error, "EEXIST") ? "the operation's scratch checkout already exists" : "the scratch checkout could not be created");
  }
  return identityOf(await ownedPrivateDirectory(paths.scratch, "the scratch checkout"));
}

/**
 * Publish the scratch as `repo` without ever replacing another entry.
 * `afterClaim` is a test seam between the claim and the rename.
 */
export async function publishScratch(
  paths: ReservationPaths,
  identities: { readonly source: string; readonly scratch: string },
  seams: { readonly afterClaim?: () => Promise<void> } = {},
): Promise<string> {
  await verifySourceContainer(paths, identities.source);
  const scratch = await ownedPrivateDirectory(paths.scratch, "the scratch checkout").catch(() => undefined);
  if (scratch === undefined || identityOf(scratch) !== identities.scratch) throw unsafe("the scratch checkout was replaced or removed");
  try {
    await mkdir(paths.repo, { mode: 0o700 });
  } catch (error) {
    if (isErrno(error, "EEXIST")) throw unsafe("something already exists at the managed checkout path; it is never replaced");
    throw unsafe("the managed checkout path could not be claimed");
  }
  const claim = identityOf(await lstat(paths.repo));
  await seams.afterClaim?.();
  if (!await isEmptyDirectory(paths.repo, claim)) throw unsafe("the managed checkout path changed while it was claimed; nothing was replaced");
  await rename(paths.scratch, paths.repo);
  const published = await lstat(paths.repo);
  if (!published.isDirectory() || identityOf(published) !== identities.scratch) {
    throw unsafe("the published checkout is not the scratch the updater built");
  }
  return identityOf(published);
}

/** An empty, real directory (optionally exactly `identity`). */
async function isEmptyDirectory(path: string, identity?: string): Promise<boolean> {
  try {
    const details = await lstat(path);
    return details.isDirectory() && (identity === undefined || identityOf(details) === identity) && (await readdir(path)).length === 0;
  } catch {
    return false;
  }
}

/** What exists of an operation's reservation, by the identities it recorded. */
export type ReservationState =
  | { readonly kind: "absent" }
  | { readonly kind: "ours" }
  | { readonly kind: "foreign"; readonly detail: string };

/**
 * Remove exactly what this operation created: `source/` when it is still the
 * recorded directory and holds nothing but the recorded scratch/`repo` (or
 * the operation's own claim). Anything else is left in place and reported.
 */
export async function removeReservation(
  paths: ReservationPaths,
  recorded: { readonly source: string; readonly scratch?: string; readonly repo?: string },
): Promise<ReservationState> {
  let source: Stats;
  try {
    source = await lstat(paths.source);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "absent" };
    return { kind: "foreign", detail: "the managed checkout location could not be read" };
  }
  if (!source.isDirectory() || identityOf(source) !== recorded.source) {
    return { kind: "foreign", detail: "the managed checkout location is not the one this move created; it was left in place" };
  }
  const entries = await readdir(paths.source);
  for (const name of entries) {
    const path = join(paths.source, name);
    const details = await lstat(path);
    // The operation-ID scratch inside the recorded container is this operation's, recorded or not yet.
    if (path === paths.scratch && details.isDirectory() && (recorded.scratch === undefined || identityOf(details) === recorded.scratch)) continue;
    if (path === paths.repo && details.isDirectory() && identityOf(details) === (recorded.repo ?? recorded.scratch)) continue;
    // A claim left by an interrupted publication is an empty directory: removing it loses nothing.
    if (path === paths.repo && await isEmptyDirectory(paths.repo)) continue;
    return { kind: "foreign", detail: "the managed checkout location holds something this move did not create; it was left in place" };
  }
  await rm(paths.source, { recursive: true, force: true });
  return { kind: "ours" };
}
