import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { readBoundedOwnerOnlyFile, syncDirectory } from "../../durable-state/private-files.js";
import { isApplyOperationId } from "./apply-journal.js";
import { managedClonePaths } from "./managed-clone.js";
import { isErrno, updatePaths, verifyUpdateStateChain } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/** An unproved reservation is never adopted, replaced or recursively removed. */
export class HandoffReservationError extends Error {
  constructor(readonly code: "managed-clone-path-unsafe", message: string) {
    super(message);
    this.name = "HandoffReservationError";
  }
}

export interface ReservationPaths {
  readonly state: UpdatePaths;
  readonly source: string;
  readonly repo: string;
  readonly discarded: string;
}

export function reservationPaths(canonicalHome: string): ReservationPaths {
  const state = updatePaths(canonicalHome);
  const paths = managedClonePaths(canonicalHome);
  return { state, source: paths.container, repo: paths.repo, discarded: join(state.directory, "discarded") };
}

export function identityOf(stats: Pick<Stats, "dev" | "ino">): string {
  return `${String(stats.dev)}:${String(stats.ino)}`;
}

const unsafe = (message: string): HandoffReservationError => new HandoffReservationError("managed-clone-path-unsafe", message);

function statIfPresent(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if (!isErrno(error, "ENOENT")) throw error; }
  return undefined;
}

function privateIdentity(details: Stats, what: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (!details.isDirectory() || (uid !== undefined && details.uid !== uid) || (details.mode & 0o077) !== 0) {
    throw unsafe(`${what} is not an owner-only directory`);
  }
  return identityOf(details);
}

function verifyDirectory(path: string, expected: string, what: string): void {
  const details = statIfPresent(path);
  if (details === undefined || privateIdentity(details, what) !== expected) {
    throw unsafe(`${what} is gone or was replaced`);
  }
}

/** Node's rename can replace an empty directory; reserve with exclusive mkdir instead. */
async function createExclusively(path: string, what: string): Promise<string> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (isErrno(error, "EEXIST")) throw unsafe(`${what} already exists; the updater never adopts or replaces it`);
    throw unsafe(`${what} could not be created: ${(error as Error).message}`);
  }
  return privateIdentity(lstatSync(path), what);
}

/** Step 1 of the move: create `source/` exclusively. */
export async function claimSourceContainer(paths: ReservationPaths): Promise<string> {
  return await createExclusively(paths.source, "the managed checkout location");
}

/** Step 2: create `repo` exclusively inside the recorded `source/` and clone in place. */
export async function claimRepo(paths: ReservationPaths, source: string): Promise<string> {
  verifyDirectory(paths.source, source, "the managed checkout location");
  return await createExclusively(paths.repo, "the managed checkout path");
}

export function verifyReservation(paths: ReservationPaths, recorded: { readonly source: string; readonly repo: string }): void {
  verifyDirectory(paths.source, recorded.source, "the managed checkout location");
  verifyDirectory(paths.repo, recorded.repo, "the managed checkout");
}

type SourceLocation = { readonly kind: "free" | "blocked" }
  | { readonly kind: "legacy"; readonly source: string; readonly entries: readonly (readonly [string, string])[] };

function inspectLocation(paths: ReservationPaths): SourceLocation {
  const source = statIfPresent(paths.source);
  if (source === undefined) return { kind: "free" };
  const identity = privateIdentity(source, "the managed checkout location");
  const names = readdirSync(paths.source).sort();
  if (names.length === 0 || !names.every((name) => name.startsWith("discarded-op-") && isApplyOperationId(name.slice("discarded-".length)))) {
    return { kind: "blocked" };
  }
  const entries = names.map((name) => {
    const path = join(paths.source, name);
    const entry = privateIdentity(lstatSync(path), "a legacy discard");
    readdirSync(path); // An unreadable legacy discard is manual, too.
    verifyDirectory(path, entry, "a legacy discard");
    return [name, entry] as const;
  });
  verifyDirectory(paths.source, identity, "the managed checkout location");
  return { kind: "legacy", source: identity, entries };
}

/** Status and preflight share this read-only classification. */
export async function classifySourceLocation(paths: ReservationPaths): Promise<SourceLocation> {
  try {
    await verifyUpdateStateChain(paths.state);
  } catch (error) {
    return { kind: isErrno(error, "ENOENT") ? "free" : "blocked" };
  }
  try { return inspectLocation(paths); } catch { return { kind: "blocked" }; }
}

interface DiscardRoot {
  readonly updates: string;
  readonly discarded: string;
}

async function openDiscardRoot(paths: ReservationPaths): Promise<DiscardRoot> {
  await verifyUpdateStateChain(paths.state);
  const updates = privateIdentity(lstatSync(paths.state.directory), "the update state directory");
  try { await mkdir(paths.discarded, { mode: 0o700 }); } catch (error) { if (!isErrno(error, "EEXIST")) throw error; }
  const discarded = privateIdentity(lstatSync(paths.discarded), "the discard directory");
  await syncDirectory(paths.state.directory);
  return { updates, discarded };
}

function verifyDiscardRoot(paths: ReservationPaths, root: DiscardRoot): void {
  verifyStatePath(paths);
  verifyDirectory(paths.state.directory, root.updates, "the update state directory");
  verifyDirectory(paths.discarded, root.discarded, "the discard directory");
}

/** Confirmed admission only (operation lock). Move the entire old layout in one rename, never prune it. */
export async function prepareSourceLocation(paths: ReservationPaths): Promise<void> {
  await verifyUpdateStateChain(paths.state);
  const location = inspectLocation(paths);
  if (location.kind === "free") return;
  if (location.kind === "blocked") throw unsafe("the managed checkout location is occupied; check its contents and move it aside first");
  const root = await openDiscardRoot(paths);
  const parent = join(paths.discarded, `legacy.${randomUUID()}`);
  verifyDiscardRoot(paths, root);
  const reserved = await createExclusively(parent, "the legacy discard destination");
  // Re-prove the entire snapshot immediately before the single rename. An empty or
  // mixed source, substituted entry, or new child in the destination is manual.
  verifyDiscardRoot(paths, root);
  const current = inspectLocation(paths);
  if (JSON.stringify(current) !== JSON.stringify(location)) throw unsafe("the legacy discard layout changed");
  verifyDirectory(parent, reserved, "the legacy discard destination");
  const destination = join(parent, "source");
  if (statIfPresent(destination) !== undefined) throw unsafe("the legacy discard destination is occupied");
  renameSync(paths.source, destination);
}

const RECEIPT = "reservation.json";
const MAX_RECEIPT_BYTES = 1024;
const RECEIPT_SCHEMA = "mono-agent.handoff-discard.v1";
const IDENTITY = /^\d{1,20}:\d{1,20}$/u;

interface DiscardReceipt {
  readonly schema: typeof RECEIPT_SCHEMA;
  readonly operationId: string;
  readonly source: string;
  readonly repo: string;
  readonly directory: string;
  readonly root: string;
}

async function recordDiscard(directory: string, receipt: DiscardReceipt): Promise<void> {
  const file = await open(join(directory, RECEIPT), "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(receipt)}\n`);
    await file.sync();
  } finally { await file.close(); }
  await syncDirectory(directory);
}

async function readReceipt(paths: ReservationPaths, root: DiscardRoot, operationId: string): Promise<DiscardReceipt> {
  verifyDiscardRoot(paths, root);
  const directory = join(paths.discarded, operationId);
  const identity = privateIdentity(lstatSync(directory), "the discard reservation");
  const data = JSON.parse(await readBoundedOwnerOnlyFile(join(directory, RECEIPT), MAX_RECEIPT_BYTES, "Discard receipt")) as Partial<DiscardReceipt> | null;
  if (data?.schema !== RECEIPT_SCHEMA || data.operationId !== operationId || data.root !== root.discarded || data.directory !== identity
    || typeof data.source !== "string" || !IDENTITY.test(data.source) || typeof data.repo !== "string" || !IDENTITY.test(data.repo)) {
    throw unsafe("the discard destination does not have a matching updater receipt");
  }
  return { ...data, schema: RECEIPT_SCHEMA, operationId, directory: identity, root: root.discarded, source: data.source, repo: data.repo };
}

/** Retire only old, receipt-proven checkouts. Legacy layouts and foreign entries are never pruned. */
async function pruneOlderDiscards(paths: ReservationPaths, root: DiscardRoot, latest: string): Promise<void> {
  verifyDiscardRoot(paths, root);
  for (const id of readdirSync(paths.discarded)) {
    if (id === latest || !isApplyOperationId(id)) continue;
    try {
      const receipt = await readReceipt(paths, root, id);
      const directory = join(paths.discarded, id);
      const repo = join(directory, "repo");
      verifyDiscardRoot(paths, root);
      verifyDirectory(directory, receipt.directory, "the previous discard reservation");
      const entries = readdirSync(directory);
      if (!entries.includes(RECEIPT) || entries.some((entry) => entry !== RECEIPT && entry !== "repo")) continue;
      if (entries.includes("repo")) {
        verifyDirectory(repo, receipt.repo, "the previous discard checkout");
        // Synchronous final checks and removal, so no updater await can intervene.
        rmSync(repo, { recursive: true });
      }
      verifyDiscardRoot(paths, root);
      verifyDirectory(directory, receipt.directory, "the previous discard reservation");
      unlinkSync(join(directory, RECEIPT));
      rmdirSync(directory);
    } catch {
      // A collision, replacement or unreadable receipt is not ours to clean.
    }
  }
}

export type ReservationCleanup =
  | { readonly kind: "absent" | "removed" }
  | { readonly kind: "set-aside" | "left"; readonly detail: string };

type RecordedReservation = { readonly source?: string; readonly repo?: string };

function checkRecordedSource(paths: ReservationPaths, recorded: RecordedReservation | undefined): { source: string | undefined; hasRepo: boolean } {
  if (statIfPresent(paths.source) === undefined) return { source: undefined, hasRepo: false };
  if (recorded?.source === undefined) throw unsafe("the move did not record creating the managed checkout location");
  verifyDirectory(paths.source, recorded.source, "the managed checkout location");
  const repo = statIfPresent(paths.repo);
  if (repo !== undefined && (recorded.repo === undefined || privateIdentity(repo, "the checkout") !== recorded.repo)) {
    throw unsafe("this is not the checkout this move recorded");
  }
  if (readdirSync(paths.source).some((entry) => entry !== "repo")) {
    throw unsafe("the managed checkout location contains unrecorded entries");
  }
  return { source: recorded.source, hasRepo: repo !== undefined };
}

/** Read-only offer for a launchd-proven ended move; cleanup repeats the proof under the lock. */
export async function canRetireSource(paths: ReservationPaths, recorded: RecordedReservation | undefined): Promise<boolean> {
  try {
    await verifyUpdateStateChain(paths.state);
    checkRecordedSource(paths, recorded);
    return true;
  } catch { return false; }
}

/**
 * Caller holds the operation lock and supplies the durable journal's identities.
 * Record the exclusive destination before renaming: either side of the rename
 * (or removal of the emptied source) can be retried against the same evidence.
 * A directory created but not recorded, at either location, stays manual.
 */
export async function retireReservation(
  paths: ReservationPaths,
  recorded: { readonly source?: string; readonly repo?: string } | undefined,
  operationId: string,
): Promise<ReservationCleanup> {
  try {
    await verifyUpdateStateChain(paths.state);
    if (!isApplyOperationId(operationId)) throw unsafe("invalid discard operation id");
    const { source, hasRepo } = checkRecordedSource(paths, recorded);
    let destination: string | undefined;
    if (recorded?.source !== undefined && recorded.repo !== undefined && (hasRepo || statIfPresent(paths.discarded) !== undefined)) {
      const root = await openDiscardRoot(paths);
      const directory = join(paths.discarded, operationId);
      const target = join(directory, "repo");
      verifyDiscardRoot(paths, root);
      if (hasRepo && statIfPresent(directory) === undefined) {
        const identity = await createExclusively(directory, "the discard destination");
        verifyDiscardRoot(paths, root);
        verifyDirectory(directory, identity, "the discard reservation");
        await recordDiscard(directory, {
          schema: RECEIPT_SCHEMA, operationId, directory: identity, root: root.discarded, source: recorded.source, repo: recorded.repo,
        });
        await syncDirectory(paths.discarded);
      }
      if (statIfPresent(directory) !== undefined) {
        const receipt = await readReceipt(paths, root, operationId);
        if (receipt.source !== recorded.source || receipt.repo !== recorded.repo) throw unsafe("the discard receipt does not match this move");
        verifyDiscardRoot(paths, root);
        verifyDirectory(directory, receipt.directory, "the discard reservation");
        if (readdirSync(directory).some((entry) => entry !== RECEIPT && entry !== "repo")) {
          throw unsafe("the discard reservation contains unrecorded entries");
        }
        if (hasRepo) {
          verifyReservation(paths, { source: recorded.source, repo: recorded.repo });
          if (statIfPresent(target) !== undefined) throw unsafe("the discard destination is already occupied");
          renameSync(paths.repo, target);
        }
        verifyDirectory(target, recorded.repo, "the discarded checkout");
        await syncDirectory(directory);
        destination = target;
      } else if (hasRepo) {
        throw unsafe("the discard destination was replaced");
      }
      if (destination !== undefined) {
        if (source !== undefined) removeSource(paths, source);
        // Only after the new discard is in place; a retry after rmdir also gets here.
        await pruneOlderDiscards(paths, root, operationId).catch(() => undefined);
        return { kind: "set-aside", detail: `The partial checkout was moved aside to ${destination}. Retry the move with \`mono-agent update\`` };
      }
    }
    if (source === undefined) return { kind: "absent" };
    removeSource(paths, source);
    return { kind: "removed" };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "left", detail: `The checkout location could not be cleared (${detail}). Check ${paths.source} and the discard destination before retrying` };
  }
}

function verifyStatePath(paths: ReservationPaths): void {
  if (realpathSync(paths.state.directory) !== paths.state.directory) throw unsafe("the update state path was replaced");
}

function removeSource(paths: ReservationPaths, identity: string): void {
  verifyStatePath(paths);
  verifyDirectory(paths.source, identity, "the managed checkout location");
  rmdirSync(paths.source); // Non-recursive: even an unexpected entry that just appeared is kept.
}
