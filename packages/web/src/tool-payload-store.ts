import { chmodSync, lstatSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { WebConsoleError } from "./errors.js";
import { payloadDigest, toolPayloadUnavailable } from "./tool-payloads.js";

/** Schema of `tool-payloads.sqlite`, independent of the main web state schema. */
export const TOOL_PAYLOAD_STORE_SCHEMA_VERSION = 1;

const PAYLOADS_SHAPE = `(
  digest TEXT PRIMARY KEY CHECK (length(digest) = 64),
  encoding TEXT NOT NULL CHECK (encoding IN ('gzip')),
  chars INTEGER NOT NULL CHECK (chars > 0),
  stored_bytes INTEGER NOT NULL CHECK (stored_bytes >= 0),
  body BLOB NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  unreferenced_since TEXT,
  mark_epoch INTEGER CHECK (mark_epoch IS NULL OR mark_epoch > 0),
  CHECK ((unreferenced_since IS NULL) = (mark_epoch IS NULL))
)`;

const META_SHAPE = `(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`;

export interface ToolPayloadStoreStats {
  readonly bodies: number;
  readonly storedBytes: number;
}

/**
 * Full tool payload bodies, content-addressed by the sha-256 of their
 * serialized text and gzip-compressed.
 *
 * A separate file from `state.sqlite` so the main database stays small enough
 * to scan, back up and compact; the main database only holds a bounded
 * preview plus a `tool_payload_refs` row per (message, body). The ordering rule
 * that keeps the two files consistent is: a body commits here (durably,
 * `synchronous = FULL`) before the message row that names it commits there. A
 * crash in between leaves an unreferenced body, which garbage collection
 * removes after a grace period -- never a reference without its body.
 */
export class ToolPayloadStore {
  readonly path: string;
  private readonly database: DatabaseSync;
  private closed = false;

  private constructor(path: string, database: DatabaseSync) {
    this.path = path;
    this.database = database;
  }

  /** Opens (creating when absent) an owner-private payload store. */
  static open(path: string): ToolPayloadStore {
    const existing = lstatOrUndefined(path);
    if (existing !== undefined && (!existing.isFile() || existing.isSymbolicLink())) {
      throw new WebConsoleError("invalid_state_database", "Tool payload database must be a regular file.", 409);
    }
    const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (existing !== undefined && currentUid !== undefined && existing.uid !== currentUid) {
      throw new WebConsoleError("invalid_state_owner", "Tool payload database is not owned by the current user.", 409);
    }
    const database = new DatabaseSync(path, { timeout: 5_000 });
    const store = new ToolPayloadStore(path, database);
    try {
      store.initialize();
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        try {
          chmodSync(file, 0o600);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return store;
    } catch (error) {
      store.close();
      if (error instanceof WebConsoleError) throw error;
      throw new WebConsoleError("storage_corrupt", "Unable to initialize the tool payload store.", 500);
    }
  }

  private initialize(): void {
    // auto_vacuum only takes effect before the first table exists, so it is
    // set ahead of the DDL; deleted bodies are then reclaimed page by page with
    // `incremental_vacuum` instead of a full-file copy.
    const version = (this.database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version > TOOL_PAYLOAD_STORE_SCHEMA_VERSION) {
      throw new WebConsoleError(
        "unsupported_storage_schema",
        `Tool payload schema ${version} is newer than supported schema ${TOOL_PAYLOAD_STORE_SCHEMA_VERSION}.`,
        500,
      );
    }
    if (version === 0) this.database.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    this.database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    if (version === 0) {
      this.database.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS payloads ${PAYLOADS_SHAPE};
        CREATE INDEX IF NOT EXISTS payloads_gc ON payloads(digest, unreferenced_since, mark_epoch);
        CREATE TABLE IF NOT EXISTS meta ${META_SHAPE};
        PRAGMA user_version = ${TOOL_PAYLOAD_STORE_SCHEMA_VERSION};
        COMMIT;`);
    }
    const ddl = this.database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payloads'").get() as { sql: string } | undefined;
    const meta = this.database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() as { sql: string } | undefined;
    if (ddl?.sql !== `CREATE TABLE payloads ${PAYLOADS_SHAPE}` || meta?.sql !== `CREATE TABLE meta ${META_SHAPE}`) {
      throw new WebConsoleError("storage_corrupt", "Tool payload store has an invalid shape.", 500);
    }
  }

  /**
   * Pair this file with the main database's sealing key. The first open
   * records the key's fingerprint; every later open must present the same
   * key, so a `state.sqlite` restored from another backup (a different,
   * well-formed key) is refused instead of silently trusting nothing.
   */
  bindKeyFingerprint(fingerprint: string, options: { readonly replace: boolean }): "matched" | "mismatched" {
    return this.write(() => {
      // `replace` only when the main database names no body: nothing sealed
      // under the old key survives, so its bodies are plain orphans.
      this.database.prepare(`INSERT INTO meta (key, value) VALUES ('seal_key_fingerprint', ?)
        ON CONFLICT(key) DO ${options.replace ? "UPDATE SET value = excluded.value" : "NOTHING"}`).run(fingerprint);
      const stored = (this.database.prepare("SELECT value FROM meta WHERE key = 'seal_key_fingerprint'").get() as { value: string }).value;
      return stored === fingerprint ? "matched" : "mismatched";
    });
  }

  /**
   * Start a garbage-collection batch: a new, durable mark generation. Marks
   * stamped with it can only be deleted by a LATER batch.
   */
  nextMarkEpoch(): number {
    return this.write(() => {
      this.database.prepare(`INSERT INTO meta (key, value) VALUES ('gc_epoch', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`).run();
      return Number((this.database.prepare("SELECT value FROM meta WHERE key = 'gc_epoch'").get() as { value: string }).value);
    });
  }

  has(digest: string): boolean {
    return this.database.prepare("SELECT 1 FROM payloads WHERE digest = ?").get(digest) !== undefined;
  }

  /**
   * Store every body not already present, in ONE durable transaction.
   *
   * A body that is already present is REUSED: its age restarts and any
   * "unreferenced since" mark is cleared, in the same transaction, so garbage
   * collection -- which only deletes a body still marked, under that mark's
   * own timestamp -- can never remove it between this call and the commit of
   * the row that names it. Callers write the message row (and its reference
   * rows) only after this returns, which is what makes the two-file write
   * crash-safe.
   */
  putMany(bodies: ReadonlyMap<string, string>, now: string): number {
    if (bodies.size === 0) return 0;
    const reuse = this.database.prepare("UPDATE payloads SET last_used_at = ?, unreferenced_since = NULL, mark_epoch = NULL WHERE digest = ?");
    const insert = this.database.prepare(`INSERT INTO payloads (digest, encoding, chars, stored_bytes, body, created_at, last_used_at)
      VALUES (?, 'gzip', ?, ?, ?, ?, ?)`);
    return this.write(() => {
      let written = 0;
      for (const [digest, text] of bodies) {
        if (Number(reuse.run(now, digest).changes) > 0) continue;
        if (payloadDigest(text) !== digest) throw new Error("Tool payload digest mismatch.");
        const body = gzipSync(Buffer.from(text, "utf8"));
        written += Number(insert.run(digest, text.length, body.length, body, now, now).changes);
      }
      return written;
    });
  }

  /**
   * Mark bodies as used again (a reference row is about to name them).
   * Returns the digests that are not stored at all.
   */
  touch(digests: Iterable<string>, now: string): string[] {
    const reuse = this.database.prepare("UPDATE payloads SET last_used_at = ?, unreferenced_since = NULL, mark_epoch = NULL WHERE digest = ?");
    return this.write(() => [...digests].filter((digest) => Number(reuse.run(now, digest).changes) === 0));
  }

  /** The verified text of one body; a missing or damaged body -- data or metadata -- is an explicit error. */
  get(digest: string): string {
    try {
      const row = this.database.prepare("SELECT encoding, chars, body FROM payloads WHERE digest = ?").get(digest) as
        { encoding: string; chars: number; body: Uint8Array } | undefined;
      if (row === undefined || row.encoding !== "gzip") throw toolPayloadUnavailable();
      const text = gunzipSync(row.body).toString("utf8");
      if (text.length !== row.chars || payloadDigest(text) !== digest) throw toolPayloadUnavailable();
      return text;
    } catch {
      // Row conversion (an out-of-range integer, a non-blob body), gunzip and
      // verification failures all mean the same thing to a reader.
      throw toolPayloadUnavailable();
    }
  }

  /** One page of the garbage-collection walk, in digest order after `after` (an index-only read). */
  scan(after: string, limit: number): Array<{ readonly digest: string; readonly unreferencedSince: string | null; readonly markEpoch: number | null }> {
    return (this.database.prepare(`SELECT digest, unreferenced_since, mark_epoch FROM payloads WHERE digest > ?
      ORDER BY digest LIMIT ?`).all(after, limit) as Array<{ digest: string; unreferenced_since: string | null; mark_epoch: number | null }>)
      .map((row) => ({ digest: row.digest, unreferencedSince: row.unreferenced_since, markEpoch: row.mark_epoch === null ? null : Number(row.mark_epoch) }));
  }

  /**
   * Apply one garbage-collection decision batch atomically: clear the mark of
   * bodies found referenced, mark newly unreferenced ones with `epoch`, and
   * delete the listed bodies only if each still carries EXACTLY the mark it
   * was scanned with. A reuse since the scan clears the mark, so that body
   * survives; a mark from this batch can never be listed.
   */
  collect(input: {
    readonly referenced: readonly string[];
    readonly unreferenced: readonly string[];
    readonly now: string;
    readonly epoch: number;
    readonly delete?: ReadonlyArray<{ readonly digest: string; readonly markEpoch: number }>;
  }): { readonly marked: number; readonly deleted: number } {
    return this.write(() => {
      if (input.referenced.length > 0) {
        this.database.prepare(`UPDATE payloads SET unreferenced_since = NULL, mark_epoch = NULL
          WHERE digest IN (SELECT value FROM json_each(?)) AND unreferenced_since IS NOT NULL`).run(JSON.stringify(input.referenced));
      }
      let deleted = 0;
      const remove = this.database.prepare("DELETE FROM payloads WHERE digest = ? AND mark_epoch = ? AND mark_epoch < ?");
      for (const candidate of input.delete ?? []) {
        deleted += Number(remove.run(candidate.digest, candidate.markEpoch, input.epoch).changes);
      }
      const marked = input.unreferenced.length === 0 ? 0 : Number(this.database.prepare(`UPDATE payloads
        SET unreferenced_since = ?, mark_epoch = ?
        WHERE digest IN (SELECT value FROM json_each(?)) AND unreferenced_since IS NULL`)
        .run(input.now, input.epoch, JSON.stringify(input.unreferenced)).changes);
      return { marked, deleted };
    });
  }

  private write<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }

  /** Return free pages to the filesystem without copying the file; `pages` caps the work. */
  incrementalVacuum(pages?: number): void {
    if (pages === undefined) this.database.exec("PRAGMA incremental_vacuum;");
    else this.database.exec(`PRAGMA incremental_vacuum(${String(Math.max(1, Math.floor(pages)))});`);
  }

  checkpoint(): void {
    this.database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  }

  stats(): ToolPayloadStoreStats {
    const row = this.database.prepare("SELECT count(*) AS bodies, coalesce(sum(stored_bytes), 0) AS bytes FROM payloads").get() as
      { bodies: number; bytes: number };
    return { bodies: Number(row.bodies), storedBytes: Number(row.bytes) };
  }

  /** Test seam: every stored digest. */
  digests(): string[] {
    return (this.database.prepare("SELECT digest FROM payloads ORDER BY digest").all() as Array<{ digest: string }>).map((row) => row.digest);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }
}

function lstatOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Bytes an unprivileged writer can still use on the volume holding `path`. */
export async function volumeFreeBytes(path: string): Promise<number> {
  const stats = await statfs(path);
  return Number(stats.bavail) * Number(stats.bsize);
}
