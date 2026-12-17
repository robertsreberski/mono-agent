import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { parseProcessJobProjection } from "@mono-agent/contracts";

import { AGENT_LOGO_MAX_BYTES } from "./agent-logo.js";
import { WebConsoleError } from "./errors.js";
import { isAskUserToolName } from "./run-activity.js";

/** Bootstrap and transaction ownership stay with WebStore.initialize. */
export interface WebStorageMigrationContext {
  readonly database: DatabaseSync;
  readonly originalVersion: number;
  readonly migrateCronChannels: () => void;
  readonly migrateMonitorWakeDeliveries: () => void;
  readonly suppressSilentCronHistory: () => void;
  readonly backfillMessageSearch: () => void;
  readonly refreshMessageSearch: () => void;
}

const AGENT_LOGOS_SHAPE = `(
      source_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(source_id) ON DELETE CASCADE,
      mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp')),
      digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
      bytes BLOB NOT NULL CHECK (typeof(bytes) = 'blob' AND length(bytes) BETWEEN 1 AND ${AGENT_LOGO_MAX_BYTES})
    ) STRICT`;

const TOOL_PAYLOAD_REFS_SHAPE = `(
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY (message_id, digest)
    ) WITHOUT ROWID`;

const TOOL_PAYLOAD_BACKFILL_SHAPE = `(
      id INTEGER PRIMARY KEY CHECK (id = 1),
      after_rowid INTEGER NOT NULL DEFAULT 0 CHECK (after_rowid >= 0),
      completed_at TEXT
    )`;

/**
 * Console time: UTC minute rows with a 12-bit mask of active 5-second slots,
 * and the subset ever claimed by a conversation (kept after it is deleted).
 */
export const CONSOLE_TIME_MINUTES_SHAPE = `(
      minute INTEGER PRIMARY KEY CHECK (minute >= 0),
      mask INTEGER NOT NULL CHECK (mask BETWEEN 1 AND 4095),
      claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed BETWEEN 0 AND 4095)
    ) STRICT`;

/** Disjoint per-conversation slots; deleting a conversation leaves its time in the console total. */
export const CONSOLE_TIME_THREADS_SHAPE = `(
      minute INTEGER NOT NULL CHECK (minute >= 0),
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      mask INTEGER NOT NULL CHECK (mask BETWEEN 1 AND 4095),
      PRIMARY KEY (minute, thread_id)
    ) STRICT, WITHOUT ROWID`;

/**
 * Named browser profiles. Only a salted SHA-256 of the profile's random key is
 * kept (the salt rotates when history is deleted), with the owner's name.
 */
export const CONSOLE_TIME_DEVICES_SHAPE = `(
      id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id >= 1),
      key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64),
      name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
      created_minute INTEGER NOT NULL CHECK (created_minute >= 0),
      last_minute INTEGER NOT NULL CHECK (last_minute >= created_minute)
    ) STRICT`;

/** Each device's own slots per minute; device 0 is browsers without a device key. */
export const CONSOLE_TIME_DEVICE_MINUTES_SHAPE = `(
      minute INTEGER NOT NULL CHECK (minute >= 0),
      device_id INTEGER NOT NULL CHECK (device_id >= 0),
      mask INTEGER NOT NULL CHECK (mask BETWEEN 1 AND 4095),
      PRIMARY KEY (minute, device_id)
    ) STRICT, WITHOUT ROWID`;

export const BRANCH_THREAD_COLUMNS = {
  parent_thread_id: "TEXT REFERENCES threads(id) ON DELETE SET NULL",
  branch_anchor_message_id: "TEXT",
  branch_anchor_turn_id: "TEXT",
  branch_origin: "TEXT CHECK (branch_origin IN ('user','agent'))",
  archived_with_parent: "INTEGER NOT NULL DEFAULT 0 CHECK (archived_with_parent IN (0,1))",
} as const;

// Also present during legacy bootstrap: pre-v50 recovery can project active turns.
export const BRANCH_OPERATIONS_DDL = `CREATE TABLE IF NOT EXISTS branch_operations (
  thread_id TEXT PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES agents(source_id),
  parent_thread_id TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('user','agent')),
  created_by_turn_id TEXT,
  tool_operation_id TEXT UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK (mode IN ('summary','transcript','empty')),
  state TEXT NOT NULL CHECK (state IN ('pending','dispatched','ready','failed','unknown')),
  failure_reason TEXT,
  boundary_json TEXT NOT NULL CHECK (json_valid(boundary_json)),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)
    AND coalesce(octet_length(json_extract(evidence_json,'$.ownerText')),0) <= 4096
    AND coalesce(octet_length(json_extract(evidence_json,'$.brief')),0) <= 4096),
  snapshot_text TEXT CHECK (octet_length(snapshot_text) <= 32768),
  snapshot_sha256 TEXT,
  snapshot_bytes INTEGER CHECK (snapshot_bytes BETWEEN 0 AND 32768),
  accounting_json TEXT,
  dispatch_started_at TEXT,
  completed_at TEXT,
  initial_message TEXT CHECK (length(initial_message) BETWEEN 1 AND 4000),
  task_state TEXT NOT NULL CHECK (task_state IN ('none','pending','claimed','admitted','held','cancelled','expired','uncertain')),
  task_turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
  task_deadline TEXT,
  task_held_reason TEXT,
  task_approved_at TEXT,
  task_started_at TEXT,
  task_finished_at TEXT,
  task_last_outcome TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;`;

/**
 * Mirrors `hasWakeReplyContent` over stored parts. Set-based: the completed
 * receipts are read once and each names at most one event through the unique
 * `logical_key`, instead of probing every receipt for every stored event.
 */
export const HIDE_VERIFIED_SILENT_WAKE_REPLIES_SQL = `
  UPDATE push_events SET inbox_hidden = 1
  WHERE kind = 'response.ready' AND inbox_hidden = 0
    AND logical_key IN (
      SELECT 'turn:' || t.id || ':terminal' FROM process_job_wake_deliveries j
      JOIN turns t ON t.id = j.turn_id
      JOIN messages m ON m.id = t.assistant_message_id
      WHERE j.state = 'completed' AND t.status = 'complete'
        AND CASE WHEN json_valid(m.parts_json) AND json_type(m.parts_json) = 'array' THEN NOT EXISTS (
          SELECT 1 FROM json_each(m.parts_json) p
          WHERE (json_extract(p.value, '$.type') = 'text'
              AND trim(coalesce(json_extract(p.value, '$.text'), ''), ' ' || char(9, 10, 11, 12, 13)) <> '')
            OR json_extract(p.value, '$.type') IN ('attachment', 'mcp_app', 'restart_proposal', 'reply_options', 'failure')
        ) ELSE 0 END
    )`;

/** The logical key of a completed `web:new` delivery's response push. */
export function notificationPushLogicalKey(sourceId: string, deliveryKey: string): string {
  const hash = createHash("sha256");
  for (const value of [sourceId, deliveryKey]) hash.update(value).update("\0");
  return `web-new:${hash.digest("hex").slice(0, 32)}`;
}

/**
 * The AskUser interaction id a stored tool call records, wherever the runtime
 * nested it in its canonical result. Depth-bounded; never guessed.
 */
export function storedAskInteractionId(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.interactionId === "string" && record.interactionId.trim().length > 0) return record.interactionId;
  for (const key of ["structuredContent", "data", "result", "value"]) {
    const nested = storedAskInteractionId(record[key], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * Records, for Inbox rows retained from before schema 53, the message each
 * one is about -- only where stored facts prove it:
 *
 * - a turn's terminal row names its turn in its key, and the turn names its
 *   reply message;
 * - a `web:new` row's key is a digest of its delivery, whose completed
 *   receipt names the message it wrote;
 * - a question's key is its AskUser interaction, and the tool call that a
 *   finished interaction recorded names it. Only the conversation's last
 *   assistant message at the question is read, and only an exact match counts.
 *
 * Every association must also name a message still in the row's own
 * conversation. Each read is keyed or bounded to retained rows: no transcript
 * scan, no text or time matching.
 */
function backfillInboxTargets(database: DatabaseSync): void {
  database.exec(`UPDATE push_events SET message_id = (
      SELECT t.assistant_message_id FROM turns t
      JOIN messages m ON m.id = t.assistant_message_id AND m.thread_id = push_events.thread_id
      WHERE t.id = substr(push_events.logical_key, 6, length(push_events.logical_key) - 14)
    )
    WHERE message_id IS NULL AND thread_id IS NOT NULL
      AND kind IN ('response.ready', 'run.failed', 'run.interrupted')
      AND logical_key LIKE 'turn:%:terminal'`);

  const setTarget = database.prepare(`UPDATE push_events SET message_id = ?, tool_call_id = ?
    WHERE id = ? AND message_id IS NULL
      AND EXISTS (SELECT 1 FROM messages m WHERE m.id = ? AND m.thread_id = push_events.thread_id)`);

  const automations = database.prepare(`SELECT id, logical_key, thread_id FROM push_events
    WHERE message_id IS NULL AND thread_id IS NOT NULL AND kind = 'response.ready' AND logical_key LIKE 'web-new:%'`)
    .all() as Array<{ id: string; logical_key: string; thread_id: string }>;
  const byThread = new Map<string, Map<string, string>>();
  for (const row of automations) {
    const keys = byThread.get(row.thread_id) ?? new Map<string, string>();
    keys.set(row.logical_key, row.id);
    byThread.set(row.thread_id, keys);
  }
  // The conversation's completed receipts through its partial thread index,
  // streamed rather than collected, stopping once every row is matched. Only
  // the key digest decides: a receipt is stamped before its row in the same
  // transaction, so no time bound is a proof (and one would miss rows).
  const receipts = database.prepare(`SELECT source_id, delivery_key, message_id FROM notification_deliveries
    WHERE thread_id = ? AND completed_at IS NOT NULL AND message_id IS NOT NULL`);
  for (const [threadId, keys] of byThread) {
    for (const receipt of receipts.iterate(threadId) as Iterable<{ source_id: string; delivery_key: string; message_id: string }>) {
      const key = notificationPushLogicalKey(receipt.source_id, receipt.delivery_key);
      const eventId = keys.get(key);
      if (eventId === undefined) continue;
      setTarget.run(receipt.message_id, null, eventId, receipt.message_id);
      keys.delete(key);
      if (keys.size === 0) break;
    }
  }

  const questions = database.prepare(`SELECT id, logical_key, thread_id, created_at FROM push_events
    WHERE message_id IS NULL AND thread_id IS NOT NULL AND kind = 'input.required' AND logical_key LIKE 'ask:%'`)
    .all() as Array<{ id: string; logical_key: string; thread_id: string; created_at: string }>;
  const candidate = database.prepare(`SELECT id, parts_json FROM messages
    WHERE thread_id = ? AND role = 'assistant' AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`);
  for (const question of questions) {
    const interactionId = question.logical_key.slice("ask:".length);
    const message = candidate.get(question.thread_id, question.created_at) as { id: string; parts_json: string } | undefined;
    if (message === undefined || interactionId.length === 0) continue;
    let parts: unknown;
    try { parts = JSON.parse(message.parts_json); } catch { continue; }
    if (!Array.isArray(parts)) continue;
    const call = parts.find((part: unknown) => {
      if (part === null || typeof part !== "object") return false;
      const record = part as Record<string, unknown>;
      return record.type === "tool-call" && typeof record.toolName === "string" && isAskUserToolName(record.toolName)
        && typeof record.toolCallId === "string" && record.toolCallId.length > 0
        && (storedAskInteractionId(record.structuredResult) ?? storedAskInteractionId(record.result)) === interactionId;
    }) as { toolCallId: string } | undefined;
    if (call !== undefined) setTarget.run(message.id, call.toolCallId, question.id, message.id);
  }
}

export interface WebStorageMigration {
  readonly version: number;
  readonly name: string;
  readonly up: (context: WebStorageMigrationContext) => void;
}

function columns(database: DatabaseSync, table: string): Set<string> {
  return new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
    .map((column) => column.name));
}

/** All identifiers and definitions passed here are source-owned constants. */
function addColumn(database: DatabaseSync, table: string, name: string, definition: string): void {
  if (!columns(database, table).has(name)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function assertColumns(database: DatabaseSync, table: string, required: readonly string[]): void {
  const actual = columns(database, table);
  if (required.some((name) => !actual.has(name))) throw new Error("Missing migration column.");
}

/** Exact column order; `index_info` cannot see sort direction, so no index here uses DESC. */
function assertIndex(database: DatabaseSync, index: string, expected: readonly string[]): void {
  const actual = (database.prepare(`PRAGMA index_info(${index})`).all() as Array<{ name: string }>).map((column) => column.name);
  if (actual.join(",") !== expected.join(",")) throw new Error("Invalid migration index.");
}

function assertWakeScheduleShape(database: DatabaseSync): void {
  assertColumns(database, "wake_schedules", ["thread_id", "source_id", "schedule_id", "generation", "revision", "definition_json", "kind", "state", "next_due_at", "last_outcome", "created_at", "updated_at"]);
  assertColumns(database, "wake_occurrences", ["id", "thread_id", "schedule_id", "generation", "scheduled_at", "message", "state", "reason", "claimed_at", "turn_id"]);
  assertIndex(database, "wake_schedules_due", ["state", "next_due_at"]);
  assertIndex(database, "wake_occurrences_pending", ["thread_id", "state", "scheduled_at"]);
  const scheduleDdl = (database.prepare("SELECT sql FROM sqlite_master WHERE name = 'wake_schedules'").get() as { sql: string }).sql;
  const occurrenceDdl = (database.prepare("SELECT sql FROM sqlite_master WHERE name = 'wake_occurrences'").get() as { sql: string }).sql;
  const foreignKey = (table: string, from: string, target: string, to: string): boolean =>
    (database.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
      from: string; table: string; to: string; on_delete: string;
    }>).some((key) => key.from === from && key.table === target && key.to === to && key.on_delete === "CASCADE");
  const occurrenceForeignKey = (database.prepare("PRAGMA foreign_key_list(wake_occurrences)").all() as Array<{
    from: string; table: string; to: string; on_delete: string;
  }>).some((key) => key.from === "thread_id" && key.table === "wake_schedules" && key.to === "thread_id" && key.on_delete === "CASCADE");
  const uniqueOccurrence = (database.prepare("PRAGMA index_list(wake_occurrences)").all() as Array<{
    name: string; unique: number;
  }>).some((index) => index.unique === 1 && (database.prepare(`PRAGMA index_info(${index.name})`).all() as Array<{ name: string }>)
    .map((column) => column.name).join(",") === "schedule_id,generation,scheduled_at");
  if (!foreignKey("wake_schedules", "thread_id", "threads", "id") || !foreignKey("wake_schedules", "source_id", "agents", "source_id")
    || !occurrenceForeignKey || !uniqueOccurrence
    || !/thread_id\s+TEXT\s+PRIMARY\s+KEY\s+REFERENCES\s+threads\(id\)\s+ON\s+DELETE\s+CASCADE/iu.test(scheduleDdl)
    || !/source_id\s+TEXT\s+NOT\s+NULL\s+REFERENCES\s+agents\(source_id\)\s+ON\s+DELETE\s+CASCADE/iu.test(scheduleDdl)
    || !/schedule_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/iu.test(scheduleDdl)
    || !/thread_id\s+TEXT\s+NOT\s+NULL\s+REFERENCES\s+wake_schedules\(thread_id\)\s+ON\s+DELETE\s+CASCADE/iu.test(occurrenceDdl)
    || !/UNIQUE\s*\(schedule_id,\s*generation,\s*scheduled_at\)/iu.test(occurrenceDdl)) {
    throw new Error("Invalid wake schedule ledger constraints.");
  }
}

/** Read-path lookup indexes; bootstrap DDL creates them, so the step only asserts them. */
const THREAD_READ_INDEXES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["messages_by_turn", ["turn_id"]],
  ["turns_by_thread_started", ["thread_id", "started_at"]],
];

// Versions 1, 3, 4, 7, 8 and 13 were bootstrap-only layouts. Keep their DDL in
// initialize, before these fixups; never invent or renumber a historical step.
export const WEB_STORAGE_MIGRATIONS: readonly WebStorageMigration[] = Object.freeze(([
  { version: 2, name: "thread-trigger-kind", up: ({ database, originalVersion }) => {
    // This was deliberately == 1, not < 2: fresh bootstrap already has it.
    if (originalVersion === 1) addColumn(database, "threads", "trigger_kind", "TEXT CHECK (trigger_kind IN ('cron', 'webhook'))");
  } },
  { version: 5, name: "cron-channel-adoption", up: ({ migrateCronChannels }) => migrateCronChannels() },
  { version: 6, name: "cron-overview-truncation", up: ({ database }) => {
    addColumn(database, "cron_overviews", "jobs_truncated", "INTEGER NOT NULL DEFAULT 0 CHECK (jobs_truncated IN (0, 1))");
  } },
  { version: 9, name: "message-search-backfill", up: ({ backfillMessageSearch }) => backfillMessageSearch() },
  { version: 10, name: "attachment-origin", up: ({ database }) => {
    addColumn(database, "attachments", "origin", "TEXT NOT NULL DEFAULT 'upload' CHECK (origin IN ('upload', 'reply'))");
  } },
  { version: 11, name: "thread-run-overrides", up: ({ database }) => {
    addColumn(database, "threads", "run_model", "TEXT");
    addColumn(database, "threads", "run_effort", "TEXT");
  } },
  { version: 12, name: "agent-providers", up: ({ database }) => {
    addColumn(database, "agents", "providers_json", "TEXT");
  } },
  { version: 14, name: "monitor-delivery-tombstones", up: ({ originalVersion, migrateMonitorWakeDeliveries }) => {
    if (originalVersion === 13) migrateMonitorWakeDeliveries();
  } },
  { version: 15, name: "monitor-delivery-projection", up: ({ database }) => {
    addColumn(database, "monitor_wake_deliveries", "projection_json", "TEXT");
  } },
  { version: 16, name: "agent-discovery-presence", up: ({ database }) => {
    addColumn(database, "agents", "discovered", "INTEGER NOT NULL DEFAULT 1 CHECK (discovered IN (0, 1))");
  } },
  { version: 17, name: "agent-run-overrides", up: ({ database }) => {
    // This table is created by the unchanged bootstrap DDL, including upgrades.
    assertColumns(database, "agent_run_overrides", ["source_id", "model", "effort", "updated_at"]);
  } },
  { version: 18, name: "message-sequence-repair", up: ({ database }) => {
    // Two shipped schema-17 layouts exist; never reset an existing sequence.
    addColumn(database, "messages", "seq", "INTEGER NOT NULL DEFAULT 0");
  } },
  { version: 19, name: "silent-cron-projections", up: ({ database, suppressSilentCronHistory }) => {
    addColumn(database, "messages", "cron_suppressed", "INTEGER NOT NULL DEFAULT 0 CHECK (cron_suppressed IN (0,1))");
    suppressSilentCronHistory();
  } },
  { version: 20, name: "agent-provider-auth-capability", up: ({ database }) => {
    addColumn(database, "agents", "supports_provider_auth", "INTEGER NOT NULL DEFAULT 0 CHECK (supports_provider_auth IN (0, 1))");
  } },
  { version: 21, name: "turn-route-attribution", up: ({ database }) => {
    addColumn(database, "turns", "requested_model", "TEXT");
    addColumn(database, "turns", "requested_effort", "TEXT");
    addColumn(database, "turns", "effective_effort", "TEXT");
    addColumn(database, "turns", "routing_json", "TEXT NOT NULL DEFAULT '{\"transitions\":[],\"retries\":[]}'");
  } },
  { version: 22, name: "live-input-dispatch-marker", up: ({ database }) => {
    addColumn(database, "live_inputs", "dispatch_started_at", "TEXT");
  } },
  { version: 23, name: "web-submission-ledger", up: ({ database }) => {
    assertColumns(database, "web_submissions", [
      "thread_id", "submission_id", "payload_sha256", "outcome", "reason", "message_id", "turn_id", "input_id", "created_at",
    ]);
  } },
  { version: 24, name: "thread-read-indexes", up: ({ database }) => {
    // latestRunState scans turns by thread and probes messages by turn for
    // every mapped thread; without these, long histories dominate list/detail.
    for (const [index, expected] of THREAD_READ_INDEXES) assertIndex(database, index, expected);
  } },
  { version: 25, name: "cron-reply-operations", up: ({ database }) => {
    assertColumns(database, "cron_reply_operations", [
      "operation_id", "source_id", "job_id", "run_id", "thread_id", "conversation_id",
      "provenance_message_id", "result_message_id", "idempotency_key", "state", "snapshot_kind",
      "snapshot_text", "snapshot_sha256", "title", "run_model", "run_effort", "canonical_status",
      "failure_reason", "created_at", "completed_at", "failed_at", "tombstoned_at",
    ]);
  } },
  { version: 26, name: "conversation-projects", up: ({ database }) => {
    // The unchanged bootstrap DDL creates this table, including upgrades; the
    // step only asserts it before wiring the membership column and indexes.
    assertColumns(database, "projects", [
      "id", "source_id", "name", "context", "created_at", "updated_at", "archived_at", "revision",
    ]);
    addColumn(database, "threads", "project_id", "TEXT REFERENCES projects(id) ON DELETE SET NULL");
    database.exec(`CREATE INDEX IF NOT EXISTS projects_by_source
      ON projects(source_id, archived_at, updated_at, id)`);
    database.exec(`CREATE INDEX IF NOT EXISTS threads_by_project
      ON threads(project_id, archived_at, updated_at, id)`);
  } },
  { version: 27, name: "project-turn-boundaries", up: ({ database }) => {
    addColumn(database, "projects", "color", "TEXT NOT NULL DEFAULT 'default' CHECK (color IN ('default','blue','purple','amber','rose'))");
    addColumn(database, "turns", "project_context_json", "TEXT");
    database.exec(`
      CREATE TABLE IF NOT EXISTS console_tool_operations (
        operation_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
        payload_sha256 TEXT NOT NULL,
        result_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_project_memberships (
        thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id),
        turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS project_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        after_message_id TEXT,
        turn_id TEXT,
        before_json TEXT NOT NULL,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS project_transitions_by_thread ON project_transitions(thread_id, id);
    `);
  } },
  { version: 28, name: "model-transitions", up: ({ database }) => {
    // The membership sidecar's shape, for the selected route: immutable rows
    // anchored after a settled message. A separate table rather than a `kind`
    // column on the project one, because each carries its own before/after
    // identity and the project rows are already a served contract.
    database.exec(`
      CREATE TABLE IF NOT EXISTS model_transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        after_message_id TEXT,
        turn_id TEXT,
        before_json TEXT NOT NULL,
        after_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS model_transitions_by_thread ON model_transitions(thread_id, id);
    `);
  } },
  { version: 29, name: "conversation-tags", up: ({ database }) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES agents(source_id) ON DELETE CASCADE,
        name TEXT NOT NULL COLLATE NOCASE,
        color TEXT NOT NULL DEFAULT 'default' CHECK (color IN ('default','blue','purple','amber','rose','green','teal','red')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        UNIQUE(source_id, name)
      );
      CREATE TABLE IF NOT EXISTS thread_tags (
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY(thread_id, tag_id)
      );
      CREATE INDEX IF NOT EXISTS thread_tags_by_tag ON thread_tags(tag_id, thread_id);
    `);
  } },
  { version: 30, name: "conversation-read-watermark", up: ({ database }) => {
    addColumn(database, "threads", "read_revision", "INTEGER NOT NULL DEFAULT 0 CHECK (read_revision >= 0 AND read_revision <= revision)");
  } },
  { version: 31, name: "turn-cancel-origin", up: ({ database }) => {
    addColumn(database, "turns", "cancel_origin", "TEXT CHECK (cancel_origin IN ('user-stop', 'client-disconnect', 'client-reconnect', 'service-shutdown', 'api'))");
  } },
  { version: 32, name: "transcript-markers", up: ({ database }) => {
    database.exec("DROP TABLE IF EXISTS model_transitions; DROP TABLE IF EXISTS project_transitions;");
    addColumn(database, "turns", "conversation_markers_json", "TEXT");
    addColumn(database, "turns", "dispatch_started_at", "TEXT");
  } },
  { version: 33, name: "process-job-state-projection", up: ({ database }) => {
    addColumn(database, "process_job_cards", "state", "TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','starting','running','succeeded','failed','timed_out','cancelled','spawn_failed','queue_expired','interrupted'))");
    addColumn(database, "process_job_cards", "completed_at", "TEXT");
    // Bounded keyset batches of cards, never a scan of transcript blobs. The
    // enclosing initialization transaction rolls back DDL and all earlier
    // batches together if even one canonical card is invalid.
    const page = database.prepare(`SELECT rowid AS ordinal, job_id, thread_id, message_id
      FROM process_job_cards WHERE rowid > ? ORDER BY rowid LIMIT 128`);
    const message = database.prepare("SELECT thread_id, parts_json FROM messages WHERE id = ?");
    const update = database.prepare("UPDATE process_job_cards SET state = ?, completed_at = ? WHERE rowid = ?");
    let after = 0;
    while (true) {
      const cards = page.all(after) as Array<{ ordinal: number; job_id: string; thread_id: string; message_id: string }>;
      if (cards.length === 0) break;
      for (const card of cards) {
        const row = message.get(card.message_id) as { thread_id: string; parts_json: string } | undefined;
        if (row === undefined || row.thread_id !== card.thread_id) throw new Error("Invalid retained job reference.");
        const parts: unknown = JSON.parse(row.parts_json);
        if (!Array.isArray(parts)) throw new Error("Invalid retained job parts.");
        const jobs = parts.filter((part) => part?.type === "process-job");
        if (jobs.length !== 1) throw new Error("Invalid retained job count.");
        const job = parseProcessJobProjection(jobs[0].job);
        if (job.jobId !== card.job_id) throw new Error("Invalid retained job identity.");
        update.run(job.state, job.timestamps.completedAt ?? null, card.ordinal);
        after = card.ordinal;
      }
    }
    database.exec(`CREATE INDEX IF NOT EXISTS process_job_cards_by_state ON process_job_cards(state, thread_id);
      CREATE INDEX IF NOT EXISTS process_job_cards_by_thread ON process_job_cards(thread_id);`);
  } },
  { version: 34, name: "precomputed-message-search", up: ({ database, refreshMessageSearch }) => {
    database.exec("DROP TRIGGER IF EXISTS message_search_update; DROP TRIGGER IF EXISTS message_search_settle;");
    refreshMessageSearch();
  } },
  { version: 35, name: "restart-operations", up: ({ database }) => {
    assertColumns(database, "restart_operations", [
      "id", "source_id", "generation", "operation_id", "requested_at", "deadline", "stage", "outcome",
      "reason", "uncertain", "approximate_running_turns",
    ]);
    assertIndex(database, "restart_operations_one_active_source", ["source_id"]);
    const index = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'restart_operations_one_active_source'")
      .get() as { sql: string } | undefined;
    if (!/\bUNIQUE\s+INDEX\b/iu.test(index?.sql ?? "") || !/\bWHERE\s+outcome\s+IS\s+NULL\b/iu.test(index?.sql ?? "")) {
      throw new Error("Invalid active-restart uniqueness fence.");
    }
  } },
  { version: 36, name: "restart-proposal-bindings", up: ({ database }) => {
    assertColumns(database, "restart_proposal_bindings", ["message_id", "part_id", "thread_id", "source_id", "generation", "operation_id"]);
    assertIndex(database, "restart_proposal_bindings_by_source", ["source_id", "generation"]);
  } },
  { version: 37, name: "conversation-wake-schedules", up: ({ database }) => {
    assertWakeScheduleShape(database);
  } },
  { version: 38, name: "external-conversation-projects", up: ({ database }) => {
    // Additive only: channel conversations (Telegram forum topics) mirrored one
    // way into projects, and receipts for console tools called from their
    // turns. Nothing existing is rewritten, so an older database opens with
    // its projects, threads and receipts unchanged.
    database.exec(`
      CREATE TABLE IF NOT EXISTS external_conversations (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES agents(source_id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK (channel IN ('telegram')),
        external_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('topic', 'main')),
        chat_label TEXT,
        topic_label TEXT,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'closed', 'gone')),
        state_at TEXT NOT NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        project_auto_named INTEGER NOT NULL DEFAULT 1 CHECK (project_auto_named IN (0, 1)),
        detached_at TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(source_id, channel, external_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS external_conversations_one_per_project
        ON external_conversations(project_id) WHERE project_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS external_conversations_by_source
        ON external_conversations(source_id, last_seen_at);
      CREATE TABLE IF NOT EXISTS external_tool_operations (
        operation_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES agents(source_id) ON DELETE CASCADE,
        scope_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        payload_sha256 TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS external_tool_operations_by_age ON external_tool_operations(created_at);
    `);
  } },
  { version: 39, name: "parent-turn-interruptions", up: ({ database }) => {
    addColumn(database, "turns", "dispatch_generation", "TEXT");
    database.exec(`CREATE TABLE IF NOT EXISTS parent_turn_interruptions (
      source_id TEXT NOT NULL REFERENCES agents(source_id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
      wake_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('pending', 'attempted', 'completed', 'expired')),
      associated_turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      deadline TEXT NOT NULL,
      PRIMARY KEY(source_id, turn_id)
    );
    CREATE INDEX IF NOT EXISTS parent_turn_interruptions_due ON parent_turn_interruptions(source_id, state);`);
  } },
  { version: 40, name: "web-recovery-generation-observation", up: ({ database }) => {
    // Preserve the original dispatch generation even when first discovery
    // proves a startup-interrupted turn belonged to the still-running agent.
    addColumn(database, "turns", "web_recovery_generation_confirmed_at", "TEXT");
  } },
  { version: 41, name: "turn-reply-disposition", up: ({ database }) => {
    addColumn(database, "turns", "reply_disposition", "TEXT CHECK (reply_disposition IN ('silent', 'visible'))");
  } },
  { version: 42, name: "context-1m-selection", up: ({ database }) => {
    const ddl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_run_overrides'").get() as { sql: string };
    if (!ddl.sql.includes("context_1m IS NOT NULL")) {
      const keys = database.prepare("PRAGMA foreign_key_list(agent_run_overrides)").all() as Array<{ from: string; table: string; on_delete: string }>;
      if (!keys.some((key) => key.from === "source_id" && key.table === "agents" && key.on_delete === "CASCADE")) throw new Error("Invalid defaults foreign key.");
      addColumn(database, "agent_run_overrides", "context_1m", "INTEGER CHECK (context_1m IS NULL OR context_1m IN (0,1))");
      database.exec(`CREATE TABLE agent_run_overrides_context_1m (
        source_id TEXT PRIMARY KEY REFERENCES agents(source_id) ON DELETE CASCADE,
        model TEXT, effort TEXT, context_1m INTEGER CHECK (context_1m IS NULL OR context_1m IN (0,1)), updated_at TEXT NOT NULL,
        CHECK (model IS NOT NULL OR effort IS NOT NULL OR context_1m IS NOT NULL)
      );
      INSERT INTO agent_run_overrides_context_1m SELECT source_id, model, effort, context_1m, updated_at FROM agent_run_overrides;
      DROP TABLE agent_run_overrides;
      ALTER TABLE agent_run_overrides_context_1m RENAME TO agent_run_overrides;`);
    }
    for (const [table, column] of [
      ["threads", "run_context_1m"], ["agent_run_overrides", "context_1m"],
      ["cron_reply_operations", "run_context_1m"], ["turns", "context_1m"], ["live_inputs", "context_1m"],
    ] as const) addColumn(database, table, column, `INTEGER CHECK (${column} IS NULL OR ${column} IN (0,1))`);
  } },
  { version: 43, name: "process-job-wake-admission-fence", up: ({ database }) => {
    addColumn(database, "process_job_wake_deliveries", "attempt_token", "TEXT");
  } },
  { version: 44, name: "usage-analytics-range-index", up: ({ database }) => {
    database.exec("CREATE INDEX IF NOT EXISTS messages_usage_range ON messages(thread_id, created_at, id)");
  } },
  { version: 45, name: "managed-settings-restart-reservation", up: ({ database }) => {
    addColumn(database, "restart_operations", "kind", "TEXT NOT NULL DEFAULT 'restart' CHECK (kind IN ('restart', 'settings-save-restart', 'settings-undo-restart'))");
    addColumn(database, "restart_operations", "parent_operation_id", "TEXT REFERENCES restart_operations(id)");
  } },
  { version: 46, name: "agent-logos", up: ({ database }) => {
    database.exec(`CREATE TABLE IF NOT EXISTS agent_logos ${AGENT_LOGOS_SHAPE}`);
  } },
  { version: 47, name: "tool-payload-refs", up: ({ database }) => {
    // DDL only. Moving existing payloads out of `parts_json` is a bounded
    // background backfill, never a step inside this one open transaction.
    database.exec(`CREATE TABLE IF NOT EXISTS tool_payload_refs ${TOOL_PAYLOAD_REFS_SHAPE};
      CREATE INDEX IF NOT EXISTS tool_payload_refs_by_digest ON tool_payload_refs(digest);
      CREATE TABLE IF NOT EXISTS tool_payload_backfill ${TOOL_PAYLOAD_BACKFILL_SHAPE};
      INSERT OR IGNORE INTO tool_payload_backfill (id, after_rowid, completed_at) VALUES (1, 0, NULL);`);
  } },
  { version: 48, name: "queued-browser-mode", up: ({ database }) => {
    addColumn(database, "live_inputs", "browser_mode", "TEXT CHECK (browser_mode IN ('shared','isolated'))");
  } },
  // Records that this queued message chose Use Computer. Never a grant: only
  // the live in-memory dispatch fence can send it.
  { version: 49, name: "queued-computer-use", up: ({ database }) => {
    addColumn(database, "live_inputs", "computer_use", "INTEGER CHECK (computer_use IN (1))");
  } },
  { version: 50, name: "conversation-branches", up: ({ database }) => {
    for (const [name, definition] of Object.entries(BRANCH_THREAD_COLUMNS)) addColumn(database, "threads", name, definition);
    database.exec(`${BRANCH_OPERATIONS_DDL}
      CREATE INDEX IF NOT EXISTS threads_by_parent ON threads(parent_thread_id, archived_at, updated_at, id);
      CREATE INDEX IF NOT EXISTS branch_dispatch ON branch_operations(state, created_at);
      CREATE INDEX IF NOT EXISTS branch_tasks ON branch_operations(source_id, task_state, created_at);
      CREATE INDEX IF NOT EXISTS branch_task_turn ON branch_operations(task_turn_id);
      CREATE INDEX IF NOT EXISTS branch_children ON branch_operations(parent_thread_id, created_by_turn_id);`);
  } },
  // Opt-in console time tracking. DDL only; nothing is recorded until the owner turns it on.
  { version: 51, name: "console-time", up: ({ database }) => {
    database.exec(`CREATE TABLE IF NOT EXISTS console_time_minutes ${CONSOLE_TIME_MINUTES_SHAPE};
      CREATE TABLE IF NOT EXISTS console_time_threads ${CONSOLE_TIME_THREADS_SHAPE};
      CREATE INDEX IF NOT EXISTS console_time_threads_by_thread ON console_time_threads(thread_id, minute);
      CREATE TABLE IF NOT EXISTS console_time_devices ${CONSOLE_TIME_DEVICES_SHAPE};
      CREATE TABLE IF NOT EXISTS console_time_device_minutes ${CONSOLE_TIME_DEVICE_MINUTES_SHAPE};`);
  } },
  // The Inbox reads logical notifications from the push outbox's event table,
  // which now records every eligible event whether or not a device subscribed.
  // Delivery rows stay the only push state; these columns are Inbox-only.
  { version: 52, name: "notification-inbox", up: ({ database }) => {
    addColumn(database, "push_events", "thread_revision", "INTEGER");
    addColumn(database, "push_events", "preview", "TEXT");
    addColumn(database, "push_events", "inbox_hidden", "INTEGER NOT NULL DEFAULT 0 CHECK (inbox_hidden IN (0,1))");
    addColumn(database, "push_events", "question_index", "INTEGER");
    database.exec("CREATE INDEX IF NOT EXISTS push_events_by_created ON push_events(created_at, id)");
    database.exec(`CREATE INDEX IF NOT EXISTS process_job_wake_deliveries_held ON process_job_wake_deliveries(turn_id)
      WHERE state = 'accepted' AND turn_id IS NOT NULL`);
    // A process-job wake reply that a host-certified wake later settled as
    // silent was already repaired in the transcript and its push suppressed.
    // Hide exactly those: a verified wake association whose stored answer has
    // no visible reply content. Delivery suppression alone is not evidence --
    // a foreground acknowledgement suppresses visible replies too.
    database.exec(HIDE_VERIFIED_SILENT_WAKE_REPLIES_SQL);
  } },
  // The message each Inbox row is about, so opening a row lands on it rather
  // than on the conversation's latest message. Inbox-only, like migration 52.
  { version: 53, name: "inbox-message-target", up: ({ database }) => {
    addColumn(database, "push_events", "message_id", "TEXT");
    addColumn(database, "push_events", "tool_call_id", "TEXT");
    backfillInboxTargets(database);
  } },
] satisfies WebStorageMigration[]).map((step) => Object.freeze(step)));

export const WEB_STORAGE_SCHEMA_VERSION = WEB_STORAGE_MIGRATIONS.at(-1)!.version;

/** Called before bootstrap DDL, and by the runner for direct internal callers. */
export function validateWebStorageMigrationRegistry(
  migrations: readonly WebStorageMigration[] = WEB_STORAGE_MIGRATIONS,
): void {
  const names = new Set<string>();
  let previous = 0;
  if (migrations.length === 0) throw invalidRegistry();
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version <= previous
      || !/^[a-z][a-z0-9-]*$/u.test(migration.name) || names.has(migration.name)
      || typeof migration.up !== "function") throw invalidRegistry();
    previous = migration.version;
    names.add(migration.name);
  }
}

function invalidRegistry(): WebConsoleError {
  return new WebConsoleError("storage_corrupt", "Invalid web storage migration registry.", 500);
}

export function runWebStorageMigrations(
  context: WebStorageMigrationContext,
  migrations: readonly WebStorageMigration[] = WEB_STORAGE_MIGRATIONS,
): void {
  validateWebStorageMigrationRegistry(migrations);
  for (const migration of migrations) {
    if (context.originalVersion >= migration.version) continue;
    try {
      migration.up(context);
    } catch {
      // SQLite/adapter errors may contain stored text. Only identify our step.
      throw new WebConsoleError("storage_corrupt", `Web storage migration ${migration.version} (${migration.name}) failed.`, 500);
    }
  }
  validateWebStorageShape(context.database);
}

/** Validate effects, not just the scalar stamp, including current-version opens. */
export function validateWebStorageShape(database: DatabaseSync): void {
  try {
    const required: Readonly<Record<string, readonly string[]>> = {
      agents: ["cron_read", "cron_actions", "ask_by_id", "providers_json", "discovered", "supports_provider_auth"],
      threads: ["trigger_kind", "run_model", "run_effort", "run_context_1m", "project_id", "read_revision", ...Object.keys(BRANCH_THREAD_COLUMNS)],
      branch_operations: ["thread_id", "source_id", "parent_thread_id", "origin", "created_by_turn_id", "tool_operation_id",
        "idempotency_key", "mode", "state", "failure_reason", "boundary_json", "evidence_json", "snapshot_text",
        "snapshot_sha256", "snapshot_bytes", "accounting_json", "dispatch_started_at", "completed_at", "initial_message",
        "task_state", "task_turn_id", "task_deadline", "task_held_reason", "task_approved_at", "task_started_at",
        "task_finished_at", "task_last_outcome", "created_at", "updated_at"],
      console_tool_operations: ["operation_id", "thread_id", "turn_id", "payload_sha256", "result_json"],
      pending_project_memberships: ["thread_id", "project_id", "turn_id"],
      external_conversations: [
        "id", "source_id", "channel", "external_key", "kind", "chat_label", "topic_label", "state", "state_at",
        "project_id", "project_auto_named", "detached_at", "first_seen_at", "last_seen_at", "updated_at",
      ],
      external_tool_operations: ["operation_id", "source_id", "scope_key", "turn_key", "payload_sha256", "result_json", "created_at"],
      tags: ["id", "source_id", "name", "color", "created_at", "updated_at", "revision"],
      thread_tags: ["thread_id", "tag_id", "created_at"],
      projects: ["color", "source_id", "name", "context", "created_at", "updated_at", "archived_at", "revision"],
      cron_overviews: ["jobs_truncated"],
      attachments: ["origin"],
      monitor_wake_deliveries: ["projection_json", "thread_id", "payload_sha256"],
      notification_deliveries: ["message_id", "job_id", "run_id"],
      push_events: ["thread_revision", "preview", "inbox_hidden", "question_index", "message_id", "tool_call_id"],
      agent_run_overrides: ["source_id", "model", "effort", "context_1m", "updated_at"],
      restart_operations: ["id", "source_id", "generation", "operation_id", "requested_at", "deadline", "stage", "outcome", "reason", "uncertain", "approximate_running_turns", "kind", "parent_operation_id"],
      restart_proposal_bindings: ["message_id", "part_id", "thread_id", "source_id", "generation", "operation_id"],
      messages: ["seq", "cron_suppressed"],
      message_search_writes: ["message_id"],
      process_job_cards: ["state", "completed_at"],
      parent_turn_interruptions: ["source_id", "turn_id", "thread_id", "message_id", "wake_key", "state", "associated_turn_id", "created_at", "deadline"],
      turns: ["reply_disposition", "dispatch_generation", "web_recovery_generation_confirmed_at", "conversation_markers_json", "dispatch_started_at", "cancel_origin", "project_context_json", "requested_model", "requested_effort", "effective_effort", "routing_json"],
      live_inputs: ["dispatch_started_at", "browser_mode", "computer_use"],
      web_submissions: [
        "thread_id", "submission_id", "payload_sha256", "outcome", "reason", "message_id", "turn_id", "input_id", "created_at",
      ],
      cron_reply_operations: [
        "operation_id", "source_id", "job_id", "run_id", "thread_id", "conversation_id",
        "idempotency_key", "state", "snapshot_kind", "snapshot_text", "snapshot_sha256",
      ],
    };
    assertIndex(database, "threads_by_parent", ["parent_thread_id", "archived_at", "updated_at", "id"]);
    assertIndex(database, "branch_dispatch", ["state", "created_at"]);
    assertIndex(database, "branch_tasks", ["source_id", "task_state", "created_at"]);
    assertIndex(database, "branch_task_turn", ["task_turn_id"]);
    assertIndex(database, "branch_children", ["parent_thread_id", "created_by_turn_id"]);
    for (const [table, names] of Object.entries(required)) assertColumns(database, table, names);
    for (const [table, column] of [["threads", "run_context_1m"], ["agent_run_overrides", "context_1m"], ["cron_reply_operations", "run_context_1m"], ["turns", "context_1m"], ["live_inputs", "context_1m"]] as const) {
      assertColumns(database, table, [column]);
      const metadata = (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number }>).find((entry) => entry.name === column);
      if (metadata?.type !== "INTEGER" || metadata.notnull !== 0
        || database.prepare(`SELECT 1 FROM ${table} WHERE ${column} IS NOT NULL AND ${column} NOT IN (0,1) LIMIT 1`).get() !== undefined) throw new Error("Invalid nullable context selection.");
    }
    const mode = (database.prepare("PRAGMA table_info(live_inputs)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>)
      .find(column => column.name === "browser_mode");
    const queueDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'live_inputs'").get() as { sql: string };
    if (mode?.type !== "TEXT" || mode.notnull !== 0 || mode.dflt_value !== null
      || !queueDdl.sql.includes("browser_mode TEXT CHECK (browser_mode IN ('shared','isolated'))")
      || database.prepare("SELECT 1 FROM live_inputs WHERE browser_mode IS NOT NULL AND browser_mode NOT IN ('shared','isolated') LIMIT 1").get()) {
      throw new Error("Invalid queued browser mode.");
    }
    const computer = (database.prepare("PRAGMA table_info(live_inputs)").all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>)
      .find(column => column.name === "computer_use");
    if (computer?.type !== "INTEGER" || computer.notnull !== 0 || computer.dflt_value !== null
      || !queueDdl.sql.includes("computer_use INTEGER CHECK (computer_use IN (1))")
      || database.prepare("SELECT 1 FROM live_inputs WHERE computer_use IS NOT NULL AND computer_use <> 1 LIMIT 1").get()) {
      throw new Error("Invalid queued Use Computer choice.");
    }
    const overrideDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_run_overrides'").get() as { sql: string };
    if (!overrideDdl.sql.includes("context_1m IS NOT NULL")) throw new Error("Invalid flag-only default constraint.");
    assertWakeScheduleShape(database);
    const logoDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_logos' AND type = 'table'").get();
    if (logoDdl?.sql !== `CREATE TABLE agent_logos ${AGENT_LOGOS_SHAPE}`) throw new Error("Invalid agent logo storage shape.");
    const refsDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'tool_payload_refs' AND type = 'table'").get();
    if (refsDdl?.sql !== `CREATE TABLE tool_payload_refs ${TOOL_PAYLOAD_REFS_SHAPE}`) throw new Error("Invalid tool payload reference shape.");
    for (const [table, shape] of [["console_time_minutes", CONSOLE_TIME_MINUTES_SHAPE], ["console_time_threads", CONSOLE_TIME_THREADS_SHAPE],
      ["console_time_devices", CONSOLE_TIME_DEVICES_SHAPE], ["console_time_device_minutes", CONSOLE_TIME_DEVICE_MINUTES_SHAPE]] as const) {
      const ddl = database.prepare("SELECT sql FROM sqlite_master WHERE name = ? AND type = 'table'").get(table);
      if (ddl?.sql !== `CREATE TABLE ${table} ${shape}`) throw new Error("Invalid console time storage shape.");
    }
    const backfillDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'tool_payload_backfill' AND type = 'table'").get();
    if (backfillDdl?.sql !== `CREATE TABLE tool_payload_backfill ${TOOL_PAYLOAD_BACKFILL_SHAPE}`
      || database.prepare("SELECT 1 FROM tool_payload_backfill WHERE id = 1").get() === undefined) throw new Error("Invalid tool payload backfill cursor.");
    if (database.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('model_transitions', 'project_transitions')").get() !== undefined) throw new Error("Legacy transition tables remain.");
    const readRevision = (database.prepare("PRAGMA table_info(threads)").all() as Array<{
      name: string; type: string; notnull: number; dflt_value: string | null;
    }>).find((column) => column.name === "read_revision");
    const threadDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'threads'").get() as { sql: string };
    const branchDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'branch_operations' AND type = 'table'").get();
    if (branchDdl?.sql !== BRANCH_OPERATIONS_DDL.replace(" IF NOT EXISTS", "").slice(0, -1)
      || Object.entries(BRANCH_THREAD_COLUMNS).some(([column, definition]) => !threadDdl.sql.includes(`${column} ${definition}`))) {
      throw new Error("Invalid branch storage shape.");
    }
    if (readRevision?.type !== "INTEGER" || readRevision.notnull !== 1 || readRevision.dflt_value !== "0"
      || !/CHECK\s*\(read_revision\s*>=\s*0\s+AND\s+read_revision\s*<=\s*revision\)/iu.test(threadDdl.sql)
      || database.prepare("SELECT 1 FROM threads WHERE read_revision < 0 OR read_revision > revision LIMIT 1").get() !== undefined) {
      throw new Error("Invalid conversation read watermark.");
    }
    const tagDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'tags'").get() as { sql: string };
    if (!/UNIQUE\s*\(\s*source_id\s*,\s*name\s*\)/iu.test(tagDdl.sql)
      || !/\bname\s+TEXT\s+NOT\s+NULL\s+COLLATE\s+NOCASE\b/iu.test(tagDdl.sql)) {
      throw new Error("Invalid tag name uniqueness.");
    }
    const cardState = (database.prepare("PRAGMA table_info(process_job_cards)").all() as Array<{
      name: string; type: string; notnull: number;
    }>).find((column) => column.name === "state");
    const cardDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'process_job_cards'").get() as { sql: string };
    if (cardState?.type !== "TEXT" || cardState.notnull !== 1
      || !cardDdl.sql.includes("CHECK (state IN ('queued','starting','running','succeeded','failed','timed_out','cancelled','spawn_failed','queue_expired','interrupted'))")) {
      throw new Error("Invalid process-job state projection.");
    }
    const seq = (database.prepare("PRAGMA table_info(messages)").all() as Array<{
      name: string; type: string; notnull: number; dflt_value: string | null;
    }>).find((column) => column.name === "seq");
    if (seq?.type !== "INTEGER" || seq.notnull !== 1 || seq.dflt_value !== "0") throw new Error("Invalid sequence column.");
    const suppressed = (database.prepare("PRAGMA table_info(messages)").all() as Array<{
      name: string; type: string; notnull: number; dflt_value: string | null;
    }>).find((column) => column.name === "cron_suppressed");
    const messageDdl = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'messages'").get() as { sql: string };
    if (suppressed?.type !== "INTEGER" || suppressed.notnull !== 1 || suppressed.dflt_value !== "0"
      || !/CHECK\s*\(cron_suppressed\s+IN\s*\(0,\s*1\)\)/iu.test(messageDdl.sql)
      || database.prepare("SELECT 1 FROM messages WHERE cron_suppressed NOT IN (0,1) LIMIT 1").get() !== undefined) {
      throw new Error("Invalid cron suppression column.");
    }
    const routing = (database.prepare("PRAGMA table_info(turns)").all() as Array<{
      name: string; type: string; notnull: number; dflt_value: string | null;
    }>).find((column) => column.name === "routing_json");
    if (routing?.type !== "TEXT" || routing.notnull !== 1
       || routing.dflt_value !== `'${JSON.stringify({ transitions: [], retries: [] })}'`) {
      throw new Error("Invalid routing column.");
    }
    const dispatchStartedAt = (database.prepare("PRAGMA table_info(live_inputs)").all() as Array<{
      name: string; type: string; notnull: number;
    }>).find((column) => column.name === "dispatch_started_at");
    if (dispatchStartedAt?.type !== "TEXT" || dispatchStartedAt.notnull !== 0) {
      throw new Error("Invalid live-input dispatch marker.");
    }
    assertColumns(database, "process_job_wake_deliveries", ["attempt_token"]);
    for (const [index, expected] of [
      ["messages_by_thread", ["thread_id", "created_at"]],
      ["messages_usage_range", ["thread_id", "created_at", "id"]],
      ["process_job_cards_by_state", ["state", "thread_id"]],
      ["process_job_cards_by_thread", ["thread_id"]],
      ["cron_run_messages_by_order", ["source_id", "job_id", "ordered_at", "sequence", "run_id"]],
      ["monitor_wake_deliveries_by_thread", ["thread_id", "created_at"]],
      ["notification_deliveries_by_thread", ["thread_id"]],
      ["push_events_by_created", ["created_at", "id"]],
      ["process_job_wake_deliveries_held", ["turn_id"]],
      ...THREAD_READ_INDEXES,
      ["cron_reply_operations_one_pending_run", ["source_id", "job_id", "run_id"]],
      ["thread_tags_by_tag", ["tag_id", "thread_id"]],
      ["restart_operations_one_active_source", ["source_id"]],
      ["restart_proposal_bindings_by_source", ["source_id", "generation"]],
      ["projects_by_source", ["source_id", "archived_at", "updated_at", "id"]],
      ["threads_by_project", ["project_id", "archived_at", "updated_at", "id"]],
      ["external_conversations_one_per_project", ["project_id"]],
      ["external_conversations_by_source", ["source_id", "last_seen_at"]],
      ["tool_payload_refs_by_digest", ["digest"]],
      ["console_time_threads_by_thread", ["thread_id", "minute"]],
    ] as const) assertIndex(database, index, expected);
    const bindingIndex = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'external_conversations_one_per_project'")
      .get() as { sql: string } | undefined;
    if (!/\bUNIQUE\s+INDEX\b/iu.test(bindingIndex?.sql ?? "") || !/\bWHERE\s+project_id\s+IS\s+NOT\s+NULL\b/iu.test(bindingIndex?.sql ?? "")) {
      throw new Error("Invalid external conversation binding fence.");
    }
    const heldWakeIndex = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'process_job_wake_deliveries_held'")
      .get() as { sql: string } | undefined;
    if (!/\bWHERE\s+state\s*=\s*'accepted'\s+AND\s+turn_id\s+IS\s+NOT\s+NULL\s*$/iu.test(heldWakeIndex?.sql ?? "")) {
      throw new Error("Invalid held wake index.");
    }
    const restartIndex = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'restart_operations_one_active_source'")
      .get() as { sql: string } | undefined;
    if (!/\bUNIQUE\s+INDEX\b/iu.test(restartIndex?.sql ?? "")
      || !/\bWHERE\s+outcome\s+IS\s+NULL\b/iu.test(restartIndex?.sql ?? "")) {
      throw new Error("Invalid active-restart uniqueness fence.");
    }
    for (const [table, from, target, onDelete] of [
      ["agent_run_overrides", "source_id", "agents", "CASCADE"],
      ["agent_logos", "source_id", "agents", "CASCADE"],
      ["tags", "source_id", "agents", "CASCADE"],
      ["thread_tags", "thread_id", "threads", "CASCADE"],
      ["thread_tags", "tag_id", "tags", "CASCADE"],
      ["projects", "source_id", "agents", "CASCADE"],
      ["threads", "project_id", "projects", "SET NULL"],
      ["messages", "turn_id", "turns", "CASCADE"],
      ["attachments", "message_id", "messages", "CASCADE"],
      ["monitor_wake_deliveries", "thread_id", "threads", "SET NULL"],
      ["monitor_wake_deliveries", "turn_id", "turns", "SET NULL"],
      ["cron_run_messages", "message_id", "messages", "CASCADE"],
      ["web_submissions", "thread_id", "threads", "CASCADE"],
      ["restart_proposal_bindings", "message_id", "messages", "CASCADE"],
      ["restart_proposal_bindings", "thread_id", "threads", "CASCADE"],
      ["restart_proposal_bindings", "source_id", "agents", "CASCADE"],
      ["external_conversations", "source_id", "agents", "CASCADE"],
      ["external_conversations", "project_id", "projects", "SET NULL"],
      ["external_tool_operations", "source_id", "agents", "CASCADE"],
      ["tool_payload_refs", "message_id", "messages", "CASCADE"],
      ["console_time_threads", "thread_id", "threads", "CASCADE"],
    ] as const) {
      const keys = database.prepare(`PRAGMA foreign_key_list(${table})`).all() as Array<{
        from: string; table: string; to: string; on_delete: string;
      }>;
      if (!keys.some((key) => key.from === from && key.table === target && key.to === (target === "agents" ? "source_id" : "id")
        && key.on_delete === onDelete)) throw new Error("Invalid migration foreign key.");
    }
    if (database.prepare("PRAGMA foreign_key_check").all().length > 0) throw new Error("Invalid retained reference.");
  } catch {
    throw new WebConsoleError("storage_corrupt", "Web storage migration postconditions failed.", 500);
  }
}
