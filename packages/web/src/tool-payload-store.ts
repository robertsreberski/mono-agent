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
  created_at TEXT NOT NULL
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
        CREATE INDEX IF NOT EXISTS payloads_by_created ON payloads(created_at, digest);
        PRAGMA user_version = ${TOOL_PAYLOAD_STORE_SCHEMA_VERSION};
        COMMIT;`);
    }
    const ddl = this.database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payloads'").get() as { sql: string } | undefined;
    if (ddl?.sql !== `CREATE TABLE payloads ${PAYLOADS_SHAPE}`) {
      throw new WebConsoleError("storage_corrupt", "Tool payload store has an invalid shape.", 500);
    }
  }

  has(digest: string): boolean {
    return this.database.prepare("SELECT 1 FROM payloads WHERE digest = ?").get(digest) !== undefined;
  }

  /**
   * Store every body not already present, in ONE durable transaction.
   *
   * Callers write the message row (and its reference rows) only after this
   * returns, which is what makes the two-file write crash-safe.
   */
  putMany(bodies: ReadonlyMap<string, string>, now: string): number {
    if (bodies.size === 0) return 0;
    const exists = this.database.prepare("SELECT 1 FROM payloads WHERE digest = ?");
    const insert = this.database.prepare(`INSERT OR IGNORE INTO payloads (digest, encoding, chars, stored_bytes, body, created_at)
      VALUES (?, 'gzip', ?, ?, ?, ?)`);
    let written = 0;
    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const [digest, text] of bodies) {
        if (exists.get(digest) !== undefined) continue;
        if (payloadDigest(text) !== digest) throw new Error("Tool payload digest mismatch.");
        const body = gzipSync(Buffer.from(text, "utf8"));
        written += Number(insert.run(digest, text.length, body.length, body, now).changes);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
    return written;
  }

  /** The verified text of one body; a missing or damaged body is an explicit error. */
  get(digest: string): string {
    const row = this.database.prepare("SELECT encoding, chars, body FROM payloads WHERE digest = ?").get(digest) as
      { encoding: string; chars: number; body: Uint8Array } | undefined;
    if (row === undefined || row.encoding !== "gzip") throw toolPayloadUnavailable();
    let text: string;
    try {
      text = gunzipSync(row.body).toString("utf8");
    } catch {
      throw toolPayloadUnavailable();
    }
    if (text.length !== row.chars || payloadDigest(text) !== digest) throw toolPayloadUnavailable();
    return text;
  }

  /**
   * One batch of garbage collection: bodies older than `createdBefore` that no
   * reference names. `referenced` answers from the main database; the check
   * and the delete run in one synchronous call, so no write can name a body
   * between the two.
   */
  collectGarbageBatch(input: {
    readonly createdBefore: string;
    readonly after?: { readonly createdAt: string; readonly digest: string };
    readonly limit: number;
    readonly referenced: (digests: readonly string[]) => ReadonlySet<string>;
  }): { readonly scanned: number; readonly deleted: number; readonly next?: { readonly createdAt: string; readonly digest: string } } {
    const rows = (input.after === undefined
      ? this.database.prepare(`SELECT digest, created_at FROM payloads WHERE created_at < ?
          ORDER BY created_at, digest LIMIT ?`).all(input.createdBefore, input.limit)
      : this.database.prepare(`SELECT digest, created_at FROM payloads WHERE created_at < ?
          AND (created_at > ? OR (created_at = ? AND digest > ?))
          ORDER BY created_at, digest LIMIT ?`).all(
        input.createdBefore, input.after.createdAt, input.after.createdAt, input.after.digest, input.limit,
      )) as Array<{ digest: string; created_at: string }>;
    if (rows.length === 0) return { scanned: 0, deleted: 0 };
    const referenced = input.referenced(rows.map((row) => row.digest));
    const doomed = rows.filter((row) => !referenced.has(row.digest)).map((row) => row.digest);
    let deleted = 0;
    if (doomed.length > 0) {
      deleted = Number(this.database.prepare("DELETE FROM payloads WHERE digest IN (SELECT value FROM json_each(?))")
        .run(JSON.stringify(doomed)).changes);
    }
    const last = rows.at(-1)!;
    return {
      scanned: rows.length,
      deleted,
      ...(rows.length < input.limit ? {} : { next: { createdAt: last.created_at, digest: last.digest } }),
    };
  }

  /** Return free pages to the filesystem without copying the file. */
  incrementalVacuum(): void {
    this.database.exec("PRAGMA incremental_vacuum;");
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
