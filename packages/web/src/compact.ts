import { randomUUID } from "node:crypto";
import { chmod, lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { WebConsoleError } from "./errors.js";
import { acquireWebStateLease, resolveWebStatePaths, prepareWebStatePaths, type WebStatePathOptions, type WebStatePaths } from "./state-paths.js";
import { WebStore } from "./store.js";
import { WEB_STORAGE_SCHEMA_VERSION } from "./store-migrations.js";
import { ToolPayloadStore, volumeFreeBytes } from "./tool-payload-store.js";

const COMPACT_PREFIX = "state.sqlite.compact-";
/** Exactly the names this module writes: the prefix and a v4 UUID. Nothing else is ever removed. */
const COMPACT_COPY_NAME = /^state\.sqlite\.compact-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** Slack on top of the live pages a `VACUUM INTO` copy needs: SQLite's own overhead plus the WAL. */
const COMPACT_HEADROOM_BYTES = 256 * 1024 * 1024;
const COMPACT_SIZE_FACTOR = 1.1;

export interface CompactWebStateOptions extends WebStatePathOptions {
  /** Report sizes and the space check only; change nothing. */
  readonly dryRun?: boolean;
  /** Test seam: free bytes on the state volume. */
  readonly freeSpaceImpl?: (path: string) => Promise<number>;
  /** Test seam: injected clock for the store. */
  readonly clock?: () => Date;
}

export interface WebStateFileSizes {
  /** `state.sqlite` plus its `-wal`. */
  readonly stateBytes: number;
  /** `tool-payloads.sqlite` plus its `-wal`. */
  readonly toolPayloadBytes: number;
}

export interface CompactWebStateResult {
  readonly dryRun: boolean;
  /**
   * The schema version. On a dry run it is read from the database file
   * header, which reflects the last checkpoint: when `uncheckpointedWal` is
   * set, committed changes (even a newer schema) may still be in the WAL.
   */
  readonly schemaVersion: number;
  readonly uncheckpointedWal?: true;
  readonly before: WebStateFileSizes;
  readonly after?: WebStateFileSizes;
  /** Bytes the compaction copy needs free, and what the volume has. */
  readonly requiredFreeBytes: number;
  readonly freeBytes: number;
  /** Messages the backfill rewrote before compaction. */
  readonly backfilledMessages: number;
  readonly removedPayloadBodies: number;
  readonly removedLeftovers: number;
}

/**
 * Shrink `state.sqlite` offline, after moving any remaining large tool
 * payloads into `tool-payloads.sqlite`.
 *
 * Operator-run only (`mono-agent web compact`); never at service startup. The
 * service lease is held throughout, so this refuses while the console runs. A
 * `VACUUM INTO` copy is written beside the database, verified, and renamed over
 * it, so a crash at any point leaves either the old file or the new one; a
 * leftover copy is removed by the next run. Refuses when the volume cannot
 * hold the copy.
 */
export async function compactWebState(options: CompactWebStateOptions = {}): Promise<CompactWebStateResult> {
  const resolved = resolveWebStatePaths(options);
  if (await lstat(resolved.database).catch(() => undefined) === undefined) {
    throw new WebConsoleError("web_state_missing", `No web state database at ${resolved.database}.`, 404);
  }
  const freeSpace = options.freeSpaceImpl ?? volumeFreeBytes;
  if (options.dryRun === true) return await dryRun(resolved, freeSpace);
  const paths = await prepareWebStatePaths(options);
  const lease = await acquireWebStateLease(paths);
  try {
    const removedLeftovers = await removeLeftoverCopies(paths);
    const before = await fileSizes(paths);
    // Refuse before writing anything: the payload file grows during the
    // backfill, and the copy needs room for every live page of the database.
    await assertSpace(paths, freeSpace, (database) => requiredFreeBytes(database));

    const store = await WebStore.openPrepared(paths, options.clock === undefined ? {} : { clock: options.clock });
    let backfilledMessages = 0;
    let removedPayloadBodies = 0;
    try {
      for (;;) {
        const batch = store.backfillToolPayloads();
        backfilledMessages += batch.rewritten;
        if (batch.done) break;
      }
      // Rows that settled after the persisted cursor passed them.
      for (let cursor = 0; ;) {
        const batch = store.backfillToolPayloads({ cursor });
        backfilledMessages += batch.rewritten;
        if (batch.done) break;
        cursor = batch.cursor;
      }
      // Offline: the lease excludes every other writer, so a body found
      // unreferenced after a completed checkpoint can go in the same pass.
      removedPayloadBodies = store.collectToolPayloadGarbage({ graceMs: 0, untilDone: true }).deleted;
    } finally {
      store.close();
    }

    const copy = join(paths.root, `${COMPACT_PREFIX}${randomUUID()}`);
    const source = new DatabaseSync(paths.database, { timeout: 5_000 });
    let schemaVersion: number;
    let required: number;
    let free: number;
    try {
      source.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      schemaVersion = userVersion(source);
      if (schemaVersion !== WEB_STORAGE_SCHEMA_VERSION) {
        throw new WebConsoleError("unsupported_storage_schema", `Web state schema ${schemaVersion} is not ${WEB_STORAGE_SCHEMA_VERSION}.`, 500);
      }
      required = requiredFreeBytes(source);
      free = await freeSpace(paths.root);
      if (free < required) throw insufficientSpace(required, free);
      const expected = rowCounts(source);
      try {
        source.prepare("VACUUM INTO ?").run(copy);
        await chmod(copy, 0o600);
        verifyCopy(copy, schemaVersion, expected);
      } catch (error) {
        await unlink(copy).catch(() => undefined);
        throw error;
      }
    } finally {
      source.close();
    }
    // The checkpoint emptied the WAL and the last connection removed it; a
    // non-empty one would mean another writer, so never rename over it.
    const wal = await lstat(`${paths.database}-wal`).catch(() => undefined);
    if (wal !== undefined && wal.size > 0) {
      await unlink(copy).catch(() => undefined);
      throw new WebConsoleError("web_service_running", "The web state database changed during compaction.", 409);
    }
    await unlink(`${paths.database}-wal`).catch(() => undefined);
    await unlink(`${paths.database}-shm`).catch(() => undefined);
    await rename(copy, paths.database);
    await syncDirectory(paths.root);

    const payloads = ToolPayloadStore.open(paths.toolPayloadDatabase);
    try {
      payloads.incrementalVacuum();
      payloads.checkpoint();
    } finally {
      payloads.close();
    }
    return {
      dryRun: false, schemaVersion, before, after: await fileSizes(paths), requiredFreeBytes: required, freeBytes: free,
      backfilledMessages, removedPayloadBodies, removedLeftovers,
    };
  } finally {
    await lease.release();
  }
}

function userVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}

/** Live pages of the database, with slack: an upper bound on the size of its `VACUUM INTO` copy. */
function requiredFreeBytes(database: DatabaseSync): number {
  const pages = Number((database.prepare("PRAGMA page_count").get() as { page_count: number }).page_count);
  const free = Number((database.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
  const size = Number((database.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
  return Math.ceil((pages - free) * size * COMPACT_SIZE_FACTOR) + COMPACT_HEADROOM_BYTES;
}

async function assertSpace(
  paths: WebStatePaths,
  freeSpace: (path: string) => Promise<number>,
  measure: (database: DatabaseSync) => number,
): Promise<void> {
  const database = new DatabaseSync(paths.database, { readOnly: true });
  let required: number;
  try {
    required = measure(database);
  } finally {
    database.close();
  }
  const free = await freeSpace(paths.root);
  if (free < required) throw insufficientSpace(required, free);
}

function insufficientSpace(required: number, free: number): WebConsoleError {
  return new WebConsoleError(
    "insufficient_space",
    `Compaction needs ${formatBytes(required)} free on the state volume; ${formatBytes(free)} is available.`,
    507,
  );
}

function formatBytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

const COUNTED_TABLES = ["messages", "threads", "turns", "tool_payload_refs", "attachments"] as const;

function rowCounts(database: DatabaseSync): Record<string, number> {
  return Object.fromEntries(COUNTED_TABLES.map((table) =>
    [table, Number((database.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n)]));
}

function verifyCopy(path: string, version: number, expected: Record<string, number>): void {
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    const check = copy.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown> | undefined;
    const counts = rowCounts(copy);
    if (check === undefined || !Object.values(check).includes("ok") || userVersion(copy) !== version
      || COUNTED_TABLES.some((table) => counts[table] !== expected[table])) {
      throw new WebConsoleError("storage_corrupt", "The compacted copy did not verify; the original database is unchanged.", 500);
    }
  } finally {
    copy.close();
  }
}

async function removeLeftoverCopies(paths: WebStatePaths): Promise<number> {
  let removed = 0;
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  for (const name of await readdir(paths.root)) {
    if (!COMPACT_COPY_NAME.test(name)) continue;
    const path = join(paths.root, name);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || (currentUid !== undefined && info.uid !== currentUid)) {
      throw new WebConsoleError("invalid_state_root", `Refusing to remove unexpected web state data: ${path}`, 409);
    }
    await unlink(path);
    removed += 1;
  }
  return removed;
}

async function fileSizes(paths: WebStatePaths): Promise<WebStateFileSizes> {
  const size = async (path: string) => (await lstat(path).catch(() => undefined))?.size ?? 0;
  return {
    stateBytes: await size(paths.database) + await size(`${paths.database}-wal`),
    toolPayloadBytes: await size(paths.toolPayloadDatabase) + await size(`${paths.toolPayloadDatabase}-wal`),
  };
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Sizes and the initial space estimate, read without changing anything: no
 * state preparation, no permission repair, and the main database is never
 * opened through SQLite (which may create `-wal`/`-shm` files). The figures
 * come from the SQLite file header. The service lease is still taken -- a
 * transient lock on the existing `lease.sqlite`, released before returning,
 * which writes nothing -- so the report describes a stopped console.
 *
 * The space figure is an INITIAL ESTIMATE: the real run first moves payloads
 * into `tool-payloads.sqlite` and re-checks before copying, and may still
 * refuse then.
 */
async function dryRun(
  paths: WebStatePaths,
  freeSpace: (path: string) => Promise<number>,
): Promise<CompactWebStateResult> {
  if (await lstat(paths.leaseDatabase).catch(() => undefined) === undefined) {
    throw new WebConsoleError(
      "invalid_state_root",
      `The web state at ${paths.root} has no lease.sqlite, so a dry run cannot prove the console is stopped. `
        + "Start the console once (or run `mono-agent web compact` without --dry-run, which prepares the state) and retry.",
      409,
    );
  }
  const lease = await acquireWebStateLease(paths);
  try {
    const header = await readSqliteHeader(paths.database);
    const wal = (await lstat(`${paths.database}-wal`).catch(() => undefined))?.size ?? 0;
    const live = Math.max(0, header.pageCount - header.freelistCount) * header.pageSize + wal;
    return {
      dryRun: true,
      schemaVersion: header.userVersion,
      ...(wal > 0 ? { uncheckpointedWal: true as const } : {}),
      before: await fileSizes(paths),
      requiredFreeBytes: Math.ceil(live * COMPACT_SIZE_FACTOR) + COMPACT_HEADROOM_BYTES,
      freeBytes: await freeSpace(paths.root),
      backfilledMessages: 0,
      removedPayloadBodies: 0,
      removedLeftovers: 0,
    };
  } finally {
    await lease.release();
  }
}

async function readSqliteHeader(path: string): Promise<{ pageSize: number; pageCount: number; freelistCount: number; userVersion: number }> {
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(100);
    const { bytesRead } = await handle.read(header, 0, 100, 0);
    if (bytesRead < 100 || header.toString("latin1", 0, 16) !== "SQLite format 3\0") {
      throw new WebConsoleError("storage_corrupt", "The web state database header is unreadable.", 500);
    }
    const rawPageSize = header.readUInt16BE(16);
    return {
      pageSize: rawPageSize === 1 ? 65_536 : rawPageSize,
      pageCount: header.readUInt32BE(28),
      freelistCount: header.readUInt32BE(36),
      userVersion: header.readInt32BE(60),
    };
  } finally {
    await handle.close();
  }
}
