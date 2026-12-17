import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { parseConsoleTimeQuery } from "./console-time.js";
import { consoleTimeTracking, readConsoleTimeReport } from "./console-time-store.js";
import type { WebConsoleTimeQuery, WebConsoleTimeReport } from "./contracts.js";
import { WebConsoleError } from "./errors.js";
import { resolveWebStatePaths, type WebStatePathOptions } from "./state-paths.js";
import { WEB_STORAGE_MIGRATIONS, WEB_STORAGE_SCHEMA_VERSION } from "./store-migrations.js";

const CONSOLE_TIME_SCHEMA = WEB_STORAGE_MIGRATIONS.find((step) => step.name === "console-time")!.version;

export interface InspectConsoleTimeOptions extends WebStatePathOptions {
  readonly query: WebConsoleTimeQuery;
  /** Test seam. */
  readonly now?: Date;
}

/**
 * Read-only console time report for `mono-agent web time`. Never takes the
 * service lease, migrates or writes: it opens `state.sqlite` read-only, so it
 * works while the console runs (as a WAL reader) and while it is stopped. A
 * missing database, or one from before time tracking, is an empty off report.
 */
export async function inspectConsoleTime(options: InspectConsoleTimeOptions): Promise<WebConsoleTimeReport> {
  const now = options.now ?? new Date();
  const range = parseConsoleTimeQuery(options.query, now.getTime());
  const { database } = resolveWebStatePaths(options);
  const info = await lstat(database).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const connection = info === undefined ? new DatabaseSync(":memory:") : undefined;
  if (info !== undefined && (!info.isFile() || (info.mode & 0o077) !== 0 || (process.getuid !== undefined && info.uid !== process.getuid())
    || await realpath(dirname(database)) !== dirname(database))) {
    throw new WebConsoleError("invalid_state_database", "Web state database must be an owner-private regular file.", 409);
  }
  const db = connection ?? new DatabaseSync(database, { readOnly: true, timeout: 1_000 });
  try {
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    if (version > WEB_STORAGE_SCHEMA_VERSION) {
      throw new WebConsoleError("unsupported_storage_schema", `Web state schema ${String(version)} is newer than this mono-agent supports; update mono-agent.`, 409);
    }
    if (version < CONSOLE_TIME_SCHEMA) {
      // Before time tracking existed: answer from an empty in-memory layout.
      db.close();
      return emptyReport(range, now);
    }
    db.exec("BEGIN");
    try {
      return readConsoleTimeReport(db, range, consoleTimeTracking(db, now), now);
    } finally {
      db.exec("COMMIT");
    }
  } finally {
    if (db.isOpen) db.close();
  }
}

function emptyReport(range: ReturnType<typeof parseConsoleTimeQuery>, now: Date): WebConsoleTimeReport {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE agents (source_id TEXT PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, name TEXT NOT NULL);
      CREATE TABLE threads (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, project_id TEXT, title TEXT NOT NULL, archived_at TEXT);
      CREATE TABLE console_time_minutes (minute INTEGER PRIMARY KEY, mask INTEGER NOT NULL);
      CREATE TABLE console_time_threads (minute INTEGER NOT NULL, thread_id TEXT NOT NULL, mask INTEGER NOT NULL, PRIMARY KEY (minute, thread_id));
      CREATE TABLE console_time_devices (id INTEGER PRIMARY KEY, key_hash TEXT NOT NULL, name TEXT NOT NULL, created_minute INTEGER NOT NULL, last_minute INTEGER NOT NULL);
      CREATE TABLE console_time_device_minutes (minute INTEGER NOT NULL, device_id INTEGER NOT NULL, mask INTEGER NOT NULL, PRIMARY KEY (minute, device_id));`);
    if (range.filter !== undefined) throw new WebConsoleError("time_scope_not_found", "That agent, project or conversation is not in this console.", 404);
    return readConsoleTimeReport(db, range, consoleTimeTracking(db, now), now);
  } finally {
    db.close();
  }
}
