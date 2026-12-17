import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  validateWebStorageShape,
  runWebStorageMigrations,
  validateWebStorageMigrationRegistry,
  WEB_STORAGE_MIGRATIONS,
  WEB_STORAGE_SCHEMA_VERSION,
  type WebStorageMigration,
} from "../store-migrations.js";
import { WebStore } from "../store.js";
import { prepareWebStatePaths } from "../state-paths.js";
import * as migrationsModule from "../store-migrations.js";
import { fakeProcessJob, temporaryRoot } from "./helpers.js";
import { seedLegacyStorage, seedLegacySilentCron } from "./fixtures/storage-layouts.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function seeded(version: number, sequenced17 = false): Promise<string> {
  const root = await temporaryRoot("web-migration-");
  roots.push(root);
  const stateDir = join(root, "state");
  await prepareWebStatePaths({ stateDir });
  const database = new DatabaseSync(join(stateDir, "state.sqlite"));
  try {
    database.exec("BEGIN IMMEDIATE");
    seedLegacyStorage(database, Math.min(version, 18), sequenced17);
    if (version === 19) {
      database.exec(`
        ALTER TABLE messages ADD COLUMN cron_suppressed INTEGER NOT NULL DEFAULT 0 CHECK (cron_suppressed IN (0,1));
        PRAGMA user_version = 19;
      `);
    }
    database.exec("COMMIT");
  } finally { database.close(); }
  return stateDir;
}

function schema(database: DatabaseSync): unknown {
  const tables = ["branch_operations", "external_conversations", "external_tool_operations", "tags", "thread_tags", "pending_project_memberships", "console_tool_operations", "agents", "threads", "projects", "turns", "messages", "live_inputs", "web_submissions", "cron_reply_operations", "attachments", "notification_deliveries", "monitor_wake_deliveries", "agent_run_overrides"];
  return tables.map((table) => ({
    table,
    // ALTER appends columns, so physical column ordinal is not a shape claim.
    columns: (database.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
      .map(({ cid: _cid, ...column }) => column).sort((a, b) => String(a.name).localeCompare(String(b.name))),
    foreignKeys: database.prepare(`PRAGMA foreign_key_list(${table})`).all(),
  }));
}

const historical = [...Array.from({ length: 21 }, (_, version) => ({ version, sequenced17: false })),
  { version: 17, sequenced17: true }];

describe("web storage migration history", () => {
  it.each(["valid", "invalid-state", "missing-message", "thread-mismatch", "non-array-parts", "no-job-part",
    "duplicate-job-parts", "job-id-mismatch"] as const)("backfills legacy cards transactionally (shape=%s)", async (shape) => {
    const stateDir = await seeded(18);
    (await WebStore.open({ stateDir })).close();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    const thread = db.prepare("SELECT id, source_id FROM threads LIMIT 1").get() as { id: string; source_id: string };
    // Deliberately seed a corrupt retained reference on this private fixture;
    // production initialization re-enables foreign keys before migration.
    if (shape === "missing-message") db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`DROP INDEX process_job_cards_by_state; DROP INDEX process_job_cards_by_thread;
      ALTER TABLE process_job_cards DROP COLUMN state;
      ALTER TABLE process_job_cards DROP COLUMN completed_at; PRAGMA user_version = 32;`);
    db.prepare(`INSERT INTO threads (id, source_id, conversation_id, title, created_at, updated_at)
      VALUES ('other-thread', ?, 'web:other-thread', 'Other thread', 'now', 'now')`).run(thread.source_id);
    // Cross the batch boundary, with a malformed final card to prove earlier
    // batches and ALTERs roll back, not just the offending row.
    for (let index = 0; index < 130; index++) {
      const job = fakeProcessJob({ jobId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        conversationId: `web:${thread.id}`, state: index % 2 ? "succeeded" : "running" });
      const malformed = index === 129 && shape !== "valid";
      const part = { type: "process-job", job: malformed && shape === "invalid-state" ? { ...job, state: "bogus" }
        : malformed && shape === "job-id-mismatch" ? { ...job, jobId: "99999999-9999-4999-8999-999999999999" } : job };
      const parts = JSON.stringify(malformed && shape === "non-array-parts" ? part
        : malformed && shape === "no-job-part" ? [{ type: "text", text: "not a job" }]
          : malformed && shape === "duplicate-job-parts" ? [part, part] : [part]);
      if (!(malformed && shape === "missing-message")) {
        db.prepare(`INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status)
          VALUES (?, ?, 'assistant', ?, 'now', 'now', ?)`).run(`legacy-card-${index}`,
            malformed && shape === "thread-mismatch" ? "other-thread" : thread.id, parts,
            malformed && shape === "non-array-parts" ? "running" : "complete");
      }
      db.prepare(`INSERT INTO process_job_cards (source_id, job_id, delivery_key, thread_id, message_id,
        projection_sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'unused', 'now', 'now')`)
        .run(thread.source_id, job.jobId, job.wake.deliveryKey, thread.id, `legacy-card-${index}`);
    }
    const before = db.prepare("SELECT id, thread_id, status, parts_json FROM messages ORDER BY id").all();
    const beforeCards = db.prepare("SELECT * FROM process_job_cards ORDER BY rowid").all();
    db.close();
    if (shape !== "valid") {
      await expect(WebStore.open({ stateDir })).rejects.toThrow("migration 33 (process-job-state-projection) failed");
      const failed = new DatabaseSync(join(stateDir, "state.sqlite"));
      expect(failed.prepare("PRAGMA user_version").get()).toEqual({ user_version: 32 });
      const columns = failed.prepare("PRAGMA table_info(process_job_cards)").all().map((row) => row.name);
      expect(columns).not.toContain("state");
      expect(columns).not.toContain("completed_at");
      expect(failed.prepare("SELECT * FROM process_job_cards ORDER BY rowid").all()).toEqual(beforeCards);
      expect(failed.prepare("SELECT id, thread_id, status, parts_json FROM messages ORDER BY id").all()).toEqual(before);
      failed.close();
    } else {
      for (let reopen = 0; reopen < 2; reopen++) {
        (await WebStore.open({ stateDir })).close();
        const migrated = new DatabaseSync(join(stateDir, "state.sqlite"));
        expect(migrated.prepare("SELECT state, count(*) AS n FROM process_job_cards GROUP BY state ORDER BY state").all())
          .toEqual([{ state: "running", n: 65 }, { state: "succeeded", n: 65 }]);
        expect(migrated.prepare("SELECT count(*) AS n FROM process_job_cards WHERE completed_at IS NOT NULL").get()).toEqual({ n: 65 });
        expect(migrated.prepare("SELECT id, thread_id, status, parts_json FROM messages ORDER BY id").all()).toEqual(before);
        expect(() => migrated.prepare("UPDATE process_job_cards SET state = 'bogus'").run()).toThrow();
        migrated.close();
      }
    }
  });

  it("upgrades schema 30 without inventing an origin for old turns and retains new origins on reopen", async () => {
    const stateDir = await seeded(18);
    (await WebStore.open({ stateDir })).close();
    const legacy = new DatabaseSync(join(stateDir, "state.sqlite"));
    legacy.exec("ALTER TABLE turns DROP COLUMN cancel_origin; PRAGMA user_version = 30");
    legacy.close();
    (await WebStore.open({ stateDir })).close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(database.prepare("SELECT cancel_origin FROM turns").all()).toEqual(expect.arrayContaining([expect.objectContaining({ cancel_origin: null })]));
      database.exec("UPDATE turns SET cancel_origin = 'user-stop'");
      expect(() => database.exec("UPDATE turns SET cancel_origin = 'escape'")).toThrow();
    } finally { database.close(); }
    (await WebStore.open({ stateDir })).close();
    const reopened = new DatabaseSync(join(stateDir, "state.sqlite"));
    try { expect(reopened.prepare("SELECT cancel_origin FROM turns").all()).toEqual(expect.arrayContaining([expect.objectContaining({ cancel_origin: "user-stop" })])); }
    finally { reopened.close(); }
  });

  it("upgrades schema 29 with an unset read watermark and asserts its current-version shape", async () => {
    const stateDir = await seeded(18);
    const current = await WebStore.open({ stateDir });
    current.close();
    const legacy = new DatabaseSync(join(stateDir, "state.sqlite"));
    legacy.exec("ALTER TABLE threads DROP COLUMN read_revision; UPDATE threads SET revision = 7; PRAGMA user_version = 29");
    legacy.close();
    const migrated = await WebStore.open({ stateDir });
    try { expect(migrated.getThread("fixture-thread")).toMatchObject({ revision: 7, readRevision: 0 }); }
    finally { migrated.close(); }
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(database.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
      expect(() => database.exec("UPDATE threads SET read_revision = -1")).toThrow();
      expect(() => database.exec("UPDATE threads SET read_revision = revision + 1")).toThrow();
      database.exec("UPDATE threads SET read_revision = revision; UPDATE threads SET revision = revision + 1");
      expect(database.prepare("SELECT revision, read_revision FROM threads WHERE id = 'fixture-thread'").get())
        .toMatchObject({ revision: 8, read_revision: 7 });
      expect(() => database.exec("UPDATE threads SET revision = read_revision - 1")).toThrow();
      database.exec("ALTER TABLE threads DROP COLUMN read_revision; ALTER TABLE threads ADD COLUMN read_revision TEXT");
      expect(() => validateWebStorageShape(database)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { database.close(); }
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
  });

  it("rolls back the watermark migration when an existing revision cannot satisfy its default", async () => {
    const stateDir = await seeded(18);
    const store = await WebStore.open({ stateDir });
    store.close();
    const legacy = new DatabaseSync(join(stateDir, "state.sqlite"));
    legacy.exec("ALTER TABLE threads DROP COLUMN read_revision; UPDATE threads SET revision = -1; PRAGMA user_version = 29");
    legacy.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: "storage_corrupt", message: "Web storage migration 30 (conversation-read-watermark) failed.",
    });
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(database.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 29 });
      expect(database.prepare("PRAGMA table_info(threads)").all().some((column) => column.name === "read_revision")).toBe(false);
      expect(database.prepare("SELECT revision FROM threads WHERE id = 'fixture-thread'").get()).toMatchObject({ revision: -1 });
    } finally { database.close(); }
  });

  it("rejects a current-schema watermark column missing its revision upper bound", async () => {
    const stateDir = await seeded(18);
    const store = await WebStore.open({ stateDir });
    store.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      database.exec(`ALTER TABLE threads DROP COLUMN read_revision;
        ALTER TABLE threads ADD COLUMN read_revision INTEGER NOT NULL DEFAULT 0 CHECK (read_revision >= 0)`);
      expect(() => validateWebStorageShape(database)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { database.close(); }
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
  });

  it("rejects retained watermarks beyond the conversation revision even when the current DDL is intact", async () => {
    const stateDir = await seeded(18);
    const store = await WebStore.open({ stateDir });
    store.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      database.exec("PRAGMA ignore_check_constraints = ON; UPDATE threads SET read_revision = revision + 1; PRAGMA ignore_check_constraints = OFF");
      expect(() => validateWebStorageShape(database)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { database.close(); }
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
  });

  it.each(historical)("preserves real layout $version (sequenced17=$sequenced17) and reopens", async ({ version, sequenced17 }) => {
    const stateDir = await seeded(version, sequenced17);
    const freshDir = await seeded(0);
    const fresh = await WebStore.open({ stateDir: freshDir });
    fresh.close();
    const reference = new DatabaseSync(join(freshDir, "state.sqlite"), { readOnly: true });
    let expectedShape: unknown;
    try { expectedShape = schema(reference); } finally { reference.close(); }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      try {
        if (version > 0) expect(store.getMessage("fixture-message")).toMatchObject({
          parts: [{ type: "text", text: "Retained answer" }],
          seq: version >= 18 || sequenced17 ? 7 : 0,
        });
      } finally { store.close(); }
      const database = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(database.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        expect(schema(database)).toEqual(expectedShape);
        expect(database.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
        expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        if (version > 0) {
          expect(database.prepare("SELECT id, message_id FROM attachments").get())
            .toMatchObject({ id: "fixture-attachment", message_id: "fixture-message" });
          expect(database.prepare("SELECT text FROM turns WHERE id = 'fixture-turn'").get()).toMatchObject({ text: "Retained answer" });
          expect(database.prepare("SELECT body FROM message_search WHERE message_search MATCH 'Retained'").get()).toMatchObject({ body: "Retained answer" });
        }
        if (version >= 2) expect(database.prepare("SELECT payload_sha256 FROM notification_deliveries").get()).toMatchObject({ payload_sha256: "a".repeat(64) });
        if (version >= 11) expect(database.prepare("SELECT run_model, run_effort FROM threads").get()).toMatchObject({ run_model: "provider/retained", run_effort: "high" });
        if (version >= 13) expect(database.prepare("SELECT payload_sha256, state, disposition FROM monitor_wake_deliveries").get()).toMatchObject({ payload_sha256: "b".repeat(64), state: "completed", disposition: "steered" });
        if (version >= 17) expect(database.prepare("SELECT model, effort FROM agent_run_overrides").get()).toMatchObject({ model: "provider/retained", effort: "high" });
        if (version > 0) expect(database.prepare(`
          SELECT requested_model, requested_effort, effective_effort, routing_json
          FROM turns WHERE id = 'fixture-turn'
        `).get()).toEqual({
          requested_model: null,
          requested_effort: null,
          effective_effort: null,
          routing_json: '{"transitions":[],"retries":[]}',
        });
      } finally { database.close(); }
    }
  });

  it.each([1, 4, 13, 15, 17])("can apply the real eligible steps twice inside the upgrade from %i", async (version) => {
    const stateDir = await seeded(version);
    const originalRun = runWebStorageMigrations;
    vi.spyOn(migrationsModule, "runWebStorageMigrations").mockImplementation((context) => {
      originalRun(context);
      originalRun(context);
    });
    const store = await WebStore.open({ stateDir });
    try { expect(store.getMessage("fixture-message")?.parts).toEqual([{ type: "text", text: "Retained answer" }]); }
    finally { store.close(); }
  });

  it("retains an existing Monitor projection during legacy FK repair and a repeated eligible open", async () => {
    const stateDir = await seeded(13);
    const projection = JSON.stringify({ legacy: "opaque retained projection" });
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("ALTER TABLE monitor_wake_deliveries ADD COLUMN projection_json TEXT");
    database.prepare("UPDATE monitor_wake_deliveries SET projection_json = ?").run(projection);
    database.close();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      store.close();
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"));
      try {
        expect(inspected.prepare("SELECT projection_json FROM monitor_wake_deliveries").get()).toMatchObject({ projection_json: projection });
        if (attempt === 0) inspected.exec("PRAGMA user_version = 13");
      } finally { inspected.close(); }
    }
  });

  it("rejects an invalid registry before bootstrap creates tables", async () => {
    const stateDir = await seeded(0);
    const validate = validateWebStorageMigrationRegistry;
    vi.spyOn(migrationsModule, "validateWebStorageMigrationRegistry").mockImplementation(() => validate([]));
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt", message: "Invalid web storage migration registry." });
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try { expect(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]); }
    finally { database.close(); }
  });

  it.each([
    { sql: "CREATE INDEX messages_by_thread ON messages(created_at)", message: "Web storage migration postconditions failed." },
    { sql: "DROP TABLE agent_run_overrides; CREATE TABLE agent_run_overrides (source_id TEXT PRIMARY KEY, model TEXT, effort TEXT, updated_at TEXT NOT NULL)", message: "Web storage migration 42 (context-1m-selection) failed." },
  ])("rejects current-version index/FK drift: $sql", async ({ sql, message }) => {
    const stateDir = await seeded(18);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec(sql);
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt", message });
  });

  it("rolls back earlier steps and bootstrap when a later step fails without leaking its error", async () => {
    const stateDir = await seeded(15);
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("ALTER TABLE messages ADD COLUMN seq")) throw new Error("private stored content");
      return exec.call(this, sql);
    });
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: "storage_corrupt", message: "Web storage migration 18 (message-sequence-repair) failed.",
    });
    vi.restoreAllMocks();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(database.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 15 });
      expect(database.prepare("PRAGMA table_info(agents)").all()).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "discovered" })]));
      expect(database.prepare("SELECT name FROM sqlite_master WHERE name = 'agent_run_overrides'").get()).toBeUndefined();
      expect(database.prepare("SELECT COUNT(*) AS count FROM messages").get()).toMatchObject({ count: 1 });
    } finally { database.close(); }
    const store = await WebStore.open({ stateDir });
    store.close();
  });

  it.each([WEB_STORAGE_SCHEMA_VERSION + 1, -1])("rejects unsupported/invalid version %i before bootstrap", async (version) => {
    const stateDir = await seeded(0);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec(`PRAGMA user_version = ${version}`);
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: version === WEB_STORAGE_SCHEMA_VERSION + 1 ? "unsupported_storage_schema" : "storage_corrupt",
    });
    const inspected = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(inspected.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
      expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: version });
    } finally { inspected.close(); }
  });

  it("rejects a current stamp lacking seq instead of pretending it ran the repair", async () => {
    const stateDir = await seeded(17);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("PRAGMA user_version = 21");
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt", message: "Web storage migration postconditions failed." });
  });

  it("rejects a schema-21 stamp lacking route-attribution columns", async () => {
    const stateDir = await seeded(19);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("PRAGMA user_version = 21");
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: "storage_corrupt",
      message: "Web storage migration postconditions failed.",
    });
  });

  it("migrates schema 21 by adding a nullable live-input dispatch marker", async () => {
    const stateDir = await seeded(0);
    const initial = await WebStore.open({ stateDir });
    initial.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("ALTER TABLE live_inputs DROP COLUMN dispatch_started_at; PRAGMA user_version = 21");
    database.close();

    const migrated = await WebStore.open({ stateDir });
    migrated.close();
    const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    try {
      expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
      expect(inspected.prepare("PRAGMA table_info(live_inputs)").all()).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "dispatch_started_at", type: "TEXT", notnull: 0 }),
      ]));
    } finally { inspected.close(); }
  });

  it("migrates schema 22 by provisioning the guarded submission ledger and reopens", async () => {
    const stateDir = await seeded(0);
    const initial = await WebStore.open({ stateDir });
    initial.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("DROP TABLE web_submissions; PRAGMA user_version = 22");
    database.close();

    const migrated = await WebStore.open({ stateDir });
    migrated.close();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reopened = await WebStore.open({ stateDir });
      reopened.close();
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        expect(inspected.prepare("PRAGMA table_info(web_submissions)").all()).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "thread_id", type: "TEXT", notnull: 1 }),
          expect.objectContaining({ name: "submission_id", type: "TEXT", notnull: 1 }),
          expect.objectContaining({ name: "payload_sha256", type: "TEXT", notnull: 1 }),
        ]));
      } finally { inspected.close(); }
    }
  });

  const readIndexes = {
    messages_by_turn: ["turn_id"],
    turns_by_thread_started: ["thread_id", "started_at"],
  } as const;
  function indexColumns(database: DatabaseSync, index: string): string[] {
    return (database.prepare(`PRAGMA index_info(${index})`).all() as Array<{ name: string }>).map((column) => column.name);
  }

  it.each([
    "DROP INDEX messages_by_turn; CREATE INDEX messages_by_turn ON messages(thread_id)",
    "DROP INDEX turns_by_thread_started; CREATE INDEX turns_by_thread_started ON turns(started_at, thread_id)",
  ])("rejects a schema-24 stamp whose read index drifted: %s", async (sql) => {
    const stateDir = await seeded(0);
    const initial = await WebStore.open({ stateDir });
    initial.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec(sql);
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: "storage_corrupt", message: "Web storage migration postconditions failed.",
    });
  });

  it("migrates schema 23 by adding the thread read indexes and reopens idempotently", async () => {
    const stateDir = await seeded(0);
    const initial = await WebStore.open({ stateDir });
    initial.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("DROP INDEX messages_by_turn; DROP INDEX turns_by_thread_started; PRAGMA user_version = 23");
    database.close();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      try { expect(store.getThread("fixture-thread")).toBeUndefined(); } finally { store.close(); }
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        for (const [index, columns] of Object.entries(readIndexes)) expect(indexColumns(inspected, index)).toEqual(columns);
        expect(inspected.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
      } finally { inspected.close(); }
    }
  });

  it("serves the run-state lookups from the thread read indexes on a fresh store", async () => {
    const stateDir = await seeded(0);
    const store = await WebStore.open({ stateDir });
    store.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    try {
      for (const [index, columns] of Object.entries(readIndexes)) expect(indexColumns(database, index)).toEqual(columns);
      const plan = (sql: string): string => (database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((row) => row.detail).join("\n");
      expect(plan("SELECT * FROM turns WHERE thread_id = 'x' ORDER BY started_at DESC, rowid DESC LIMIT 1"))
        .toContain("USING INDEX turns_by_thread_started (thread_id=?)");
      expect(plan("SELECT 1 FROM messages m WHERE m.turn_id = 'x' AND m.role = 'user'"))
        .toContain("USING INDEX messages_by_turn (turn_id=?)");
    } finally { database.close(); }
  });

  it("migrates a legacy database to conversation projects and reopens idempotently", async () => {
    const stateDir = await seeded(20);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      try {
        expect(store.getProject("missing")).toBeUndefined();
        expect(store.listProjects("fixture-agent")).toEqual([]);
      } finally { store.close(); }
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        expect(inspected.prepare("PRAGMA table_info(projects)").all()).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "id", type: "TEXT", pk: 1 }),
          expect.objectContaining({ name: "source_id", type: "TEXT", notnull: 1 }),
          expect.objectContaining({ name: "name", type: "TEXT", notnull: 1 }),
          expect.objectContaining({ name: "context", type: "TEXT", notnull: 1 }),
          expect.objectContaining({ name: "revision", type: "INTEGER", notnull: 1 }),
        ]));
        expect(inspected.prepare("PRAGMA table_info(threads)").all()).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "project_id", type: "TEXT", notnull: 0 }),
        ]));
        expect(indexColumns(inspected, "projects_by_source"))
          .toEqual(["source_id", "archived_at", "updated_at", "id"]);
        expect(indexColumns(inspected, "threads_by_project"))
          .toEqual(["project_id", "archived_at", "updated_at", "id"]);
        const keys = inspected.prepare("PRAGMA foreign_key_list(threads)").all() as Array<{
          from: string; table: string; to: string; on_delete: string;
        }>;
        expect(keys).toEqual(expect.arrayContaining([
          expect.objectContaining({ from: "project_id", table: "projects", to: "id", on_delete: "SET NULL" }),
        ]));
        // The retained fixture conversation belongs to no project.
        expect(inspected.prepare("SELECT project_id FROM threads WHERE id = 'fixture-thread'").get())
          .toMatchObject({ project_id: null });
      } finally { inspected.close(); }
    }
  });

  it("migrates schema 24 by provisioning cron Reply operations and reopens idempotently", async () => {
    const stateDir = await seeded(0);
    const initial = await WebStore.open({ stateDir });
    initial.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("DROP TABLE cron_reply_operations; PRAGMA user_version = 24");
    database.close();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      store.close();
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        expect(inspected.prepare("PRAGMA table_info(cron_reply_operations)").all()).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: "operation_id", type: "TEXT", notnull: 0 }),
          expect.objectContaining({ name: "snapshot_text", type: "TEXT", notnull: 0 }),
          expect.objectContaining({ name: "state", type: "TEXT", notnull: 1 }),
        ]));
        expect(indexColumns(inspected, "cron_reply_operations_one_pending_run"))
          .toEqual(["source_id", "job_id", "run_id"]);
      } finally { inspected.close(); }
    }
  });

  it("rolls the stamp and the read indexes back together when migration 24 fails", async () => {
    const stateDir = await seeded(0);
    const initial = await WebStore.open({ stateDir });
    initial.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("DROP INDEX messages_by_turn; DROP INDEX turns_by_thread_started; PRAGMA user_version = 23");
    database.close();
    const prepare = DatabaseSync.prototype.prepare;
    let failures = 0;
    vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === "PRAGMA index_info(messages_by_turn)" && failures++ === 0) throw new Error("private stored content");
      return prepare.call(this, sql);
    });
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: "storage_corrupt", message: "Web storage migration 24 (thread-read-indexes) failed.",
    });
    vi.restoreAllMocks();
    const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    try {
      expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 23 });
      expect(inspected.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('messages_by_turn', 'turns_by_thread_started')").all()).toEqual([]);
    } finally { inspected.close(); }
    const recovered = await WebStore.open({ stateDir });
    recovered.close();
  });
});

describe("external conversation projects migration", () => {
  it("opens a schema-37 store with its projects and chats unchanged and no channel conversations", async () => {
    const stateDir = await seeded(18);
    const store = await WebStore.open({ stateDir });
    const thread = store.listThreadsPage({ sourceId: "fixture-agent", archived: false }).threads[0]
      ?? store.createThread("fixture-agent");
    const project = store.createProject({ sourceId: "fixture-agent", name: "Existing", context: "Keep me." });
    store.patchThread(thread.id, { projectId: project.id });
    const before = { project: store.getProject(project.id), thread: store.getThread(thread.id) };
    store.close();
    const legacy = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      // The exact schema-37 layout: v38 only adds these tables and indexes.
      legacy.exec(`DROP INDEX external_conversations_one_per_project; DROP INDEX external_conversations_by_source;
        DROP INDEX external_tool_operations_by_age; DROP TABLE external_conversations; DROP TABLE external_tool_operations;
        PRAGMA user_version = 37;`);
    } finally { legacy.close(); }
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.getProject(project.id)).toEqual(before.project);
      expect(reopened.getProject(project.id)).not.toHaveProperty("external");
      expect(reopened.getThread(thread.id)).toEqual(before.thread);
      expect(reopened.listExternalConversations("fixture-agent", { limit: 50 })).toEqual([]);
    } finally { reopened.close(); }
    const database = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    try {
      expect(database.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
      expect(database.prepare("SELECT COUNT(*) AS count FROM external_conversations").get()).toEqual({ count: 0 });
    } finally { database.close(); }
  });

  it("refuses a binding index that no longer fences one conversation per project", async () => {
    const stateDir = await seeded(18);
    (await WebStore.open({ stateDir })).close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      database.exec(`DROP INDEX external_conversations_one_per_project;
        CREATE INDEX external_conversations_one_per_project ON external_conversations(project_id)`);
      expect(() => validateWebStorageShape(database)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { database.close(); }
  });
});

it("upgrades schema 48 queues without Use Computer and records it only as a non-steerable choice", async () => {
  const stateDir = await seeded(18);
  const store = await WebStore.open({ stateDir });
  store.replaceAgents([{ sourceId: "fixture-agent", label: "Fixture", status: "online", supportsAttachments: false, models: [], runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } }, updatedAt: new Date().toISOString() }]);
  const thread = store.createThread("fixture-agent");
  const original = store.reserveLiveInput(thread.id, "Existing input");
  store.close();
  const db = new DatabaseSync(join(stateDir, "state.sqlite"));
  try { db.exec("ALTER TABLE live_inputs DROP COLUMN computer_use; PRAGMA user_version = 48"); } finally { db.close(); }
  const upgraded = await WebStore.open({ stateDir });
  const inspect = new DatabaseSync(join(stateDir, "state.sqlite"));
  try {
    expect(inspect.prepare("SELECT computer_use FROM live_inputs WHERE id = ?").get(original.input.id)).toEqual({ computer_use: null });
    expect(() => inspect.prepare("UPDATE live_inputs SET computer_use = 2").run()).toThrow();
    const first = upgraded.promoteNextQueuedLiveInput(thread.id)!;
    expect(first.computerUse).toBeUndefined();
    const next = upgraded.reserveLiveInput(thread.id, "Next", undefined, "Next", undefined, true);
    // A Use Computer message is never steered into a running turn.
    expect(upgraded.markLiveInputDispatchStarted(next.input.id, first.turnId)).toBe(false);
    upgraded.queueLiveInput(next.input.id);
    upgraded.completeTurn(first.turnId, "Done");
    const promoted = upgraded.promoteNextQueuedLiveInput(thread.id);
    expect(promoted?.computerUse).toBe(true);
    expect(promoted?.browserMode).toBeUndefined();
  } finally { inspect.close(); upgraded.close(); }
});

it("upgrades schema 47 queues as off and permits only explicit positive modes", async () => {
  const stateDir = await seeded(18);
  const store = await WebStore.open({ stateDir });
  store.replaceAgents([{ sourceId: "fixture-agent", label: "Fixture", status: "online", supportsAttachments: false, models: [], runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } }, updatedAt: new Date().toISOString() }]);
  const thread = store.createThread("fixture-agent");
  const original = store.reserveLiveInput(thread.id, "Existing input");
  store.close();
  const db = new DatabaseSync(join(stateDir, "state.sqlite"));
  try { db.exec("ALTER TABLE live_inputs DROP COLUMN browser_mode; PRAGMA user_version = 47"); } finally { db.close(); }
  const upgraded = await WebStore.open({ stateDir });
  const inspect = new DatabaseSync(join(stateDir, "state.sqlite"));
  try {
    expect(inspect.prepare("SELECT browser_mode FROM live_inputs WHERE id = ?").get(original.input.id)).toEqual({ browser_mode: null });
    expect(() => inspect.prepare("UPDATE live_inputs SET browser_mode = 'unknown'").run()).toThrow();
    const first = upgraded.promoteNextQueuedLiveInput(thread.id)!;
    expect(first.browserMode).toBeUndefined();
    const next = upgraded.reserveLiveInput(thread.id, "Next", undefined, "Next", "isolated");
    expect(upgraded.markLiveInputDispatchStarted(next.input.id, first.turnId)).toBe(false);
    upgraded.queueLiveInput(next.input.id);
    upgraded.completeTurn(first.turnId, "Done");
    expect(upgraded.promoteNextQueuedLiveInput(thread.id)?.browserMode).toBe("isolated");
  } finally { inspect.close(); upgraded.close(); }
});

describe("conversation branches migration", () => {
  async function version49(): Promise<string> {
    const stateDir = await seeded(18);
    (await WebStore.open({ stateDir })).close();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      db.exec(`DROP TABLE branch_operations; DROP INDEX threads_by_parent;
        ALTER TABLE threads DROP COLUMN parent_thread_id;
        ALTER TABLE threads DROP COLUMN branch_anchor_message_id;
        ALTER TABLE threads DROP COLUMN branch_anchor_turn_id;
        ALTER TABLE threads DROP COLUMN branch_origin;
        ALTER TABLE threads DROP COLUMN archived_with_parent;
        PRAGMA user_version = 49;`);
    } finally { db.close(); }
    return stateDir;
  }

  it("preserves v49 history, defaults and validates the new columns and indexes", async () => {
    const stateDir = await version49();
    (await WebStore.open({ stateDir })).close();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: WEB_STORAGE_SCHEMA_VERSION });
      expect(db.prepare("SELECT * FROM threads WHERE id = 'fixture-thread'").get()).toMatchObject({
        parent_thread_id: null, branch_anchor_message_id: null, branch_anchor_turn_id: null, branch_origin: null, archived_with_parent: 0,
      });
      expect(db.prepare("SELECT text FROM turns WHERE id = 'fixture-turn'").get()).toEqual({ text: "Retained answer" });
      validateWebStorageShape(db);
      db.exec("ALTER TABLE threads DROP COLUMN branch_anchor_turn_id");
      expect(() => validateWebStorageShape(db)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { db.close(); }
  });

  it("rolls back v50 additions and stamp on failure", async () => {
    const stateDir = await version49();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    db.exec("CREATE TABLE branch_dispatch(id TEXT)");
    db.close();
    await expect(WebStore.open({ stateDir })).rejects.toThrow("migration 50 (conversation-branches) failed");
    const check = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 49 });
      expect(check.prepare("SELECT * FROM threads").get()).not.toHaveProperty("parent_thread_id");
      expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name='branch_operations'").get()).toBeUndefined();
    } finally { check.close(); }
  });
});

/** Drops exactly what migration 53 adds, leaving the main-shaped v52 layout. */
function downgradeInboxTargets(db: DatabaseSync): void {
  db.exec(`ALTER TABLE push_events DROP COLUMN message_id;
    ALTER TABLE push_events DROP COLUMN tool_call_id;
    PRAGMA user_version = 52;`);
}

/** Drops exactly what migrations 52 and 53 add, leaving the main-shaped v51 layout (or v50 with console time gone too). */
function downgradeInbox(db: DatabaseSync, version: 50 | 51): void {
  downgradeInboxTargets(db);
  db.exec(`DROP INDEX push_events_by_created;
    DROP INDEX process_job_wake_deliveries_held;
    ALTER TABLE push_events DROP COLUMN thread_revision;
    ALTER TABLE push_events DROP COLUMN preview;
    ALTER TABLE push_events DROP COLUMN inbox_hidden;
    ALTER TABLE push_events DROP COLUMN question_index;
    PRAGMA user_version = 51;`);
  if (version === 50) db.exec(`DROP TABLE console_time_device_minutes; DROP TABLE console_time_devices;
    DROP TABLE console_time_threads; DROP TABLE console_time_minutes; PRAGMA user_version = 50;`);
}

describe("notification inbox migration", () => {
  it.each([50, 51] as const)("upgrades v%i: adds inbox-only push event columns and lists legacy rows by their push body", async (version) => {
    const stateDir = await seeded(18);
    (await WebStore.open({ stateDir })).close();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      downgradeInbox(db, version);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
      db.exec(`UPDATE agents SET discovered = 1;
        INSERT INTO push_events (id, logical_key, kind, thread_id, source_id, title, body, tag, topic, expires_at, created_at)
        VALUES ('legacy-event', 'turn:fixture-turn:terminal', 'response.ready', 'fixture-thread', 'fixture-agent',
          'Retained thread', 'Retained answer', 'mono-agent-thread-fixture-thread', 'topic', '2026-08-02T00:01:00.000Z', '2026-08-01T00:01:00.000Z');`);
    } finally { db.close(); }
    const store = await WebStore.open({ stateDir, clock: () => new Date("2026-08-02T00:00:00.000Z") });
    try {
      expect(store.listInbox().items).toEqual([{
        id: "legacy-event", kind: "reply", threadId: "fixture-thread", sourceId: "fixture-agent",
        title: "Retained thread", preview: "Retained answer", createdAt: "2026-08-01T00:01:00.000Z",
        // The retained row's key names its turn, and the turn its reply.
        messageId: "fixture-message",
      }]);
      expect(store.consoleTimeTracking().state).toBe("off");
    } finally { store.close(); }
    const check = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 53 });
      expect(check.prepare("SELECT thread_revision, preview, inbox_hidden, question_index, message_id, tool_call_id FROM push_events").get())
        .toEqual({ thread_revision: null, preview: null, inbox_hidden: 0, question_index: null, message_id: "fixture-message", tool_call_id: null });
      validateWebStorageShape(check);
      check.exec("DROP INDEX push_events_by_created");
      expect(() => validateWebStorageShape(check)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { check.close(); }
  });

  it("keeps v51 console time history, tracking state and devices when it adds the Inbox", async () => {
    const root = await temporaryRoot("web-migration-");
    roots.push(root);
    const stateDir = join(root, "state");
    const clock = { now: new Date("2026-11-02T09:00:00.000Z") };
    const store = await WebStore.open({ stateDir, clock: () => clock.now });
    store.replaceAgents([{ sourceId: "agent-one", label: "Agent", status: "online", supportsAttachments: true,
      runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } }, updatedAt: clock.now.toISOString() }]);
    const thread = store.createThread("agent-one");
    const { epoch } = store.changeConsoleTimeTracking("enable", false);
    clock.now = new Date("2026-11-02T12:00:00.000Z");
    const device = "b".repeat(32);
    store.consoleTimeDevice({ epoch: epoch!, device, name: "Fictional laptop" });
    store.recordConsoleTime({ epoch: epoch!, device, segments: [{
      start: Date.parse("2026-11-02T10:00:00.000Z"), end: Date.parse("2026-11-02T10:30:00.000Z"), threadId: thread.id }] });
    const query = { date: "2026-11-02", days: 1, timeZone: "UTC" };
    const report = store.consoleTimeReport(query);
    expect(report.totals.seconds).toBe(1_800);
    store.close();
    const tables = ["console_time_minutes", "console_time_threads", "console_time_devices", "console_time_device_minutes"];
    const rows = (db: DatabaseSync) => tables.map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    let before: unknown;
    try {
      downgradeInbox(db, 51);
      before = rows(db);
    } finally { db.close(); }
    const upgraded = await WebStore.open({ stateDir, clock: () => clock.now });
    try {
      expect(upgraded.consoleTimeTracking()).toMatchObject({ state: "on", epoch });
      expect(upgraded.consoleTimeReport(query)).toEqual(report);
      expect(upgraded.listInbox().items).toEqual([]);
    } finally { upgraded.close(); }
    const check = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 53 });
      expect(rows(check)).toEqual(before);
      validateWebStorageShape(check);
    } finally { check.close(); }
  });
});

describe("inbox message target migration", () => {
  it("upgrades v52: records only provable targets for retained rows", async () => {
    const root = await temporaryRoot("web-migration-");
    roots.push(root);
    const stateDir = join(root, "state");
    let now = new Date("2026-11-02T09:00:00.000Z");
    const tick = () => { now = new Date(now.getTime() + 1_000); };
    const store = await WebStore.open({ stateDir, clock: () => now });
    store.replaceAgents([{ sourceId: "agent-one", label: "Agent", status: "online", supportsAttachments: true,
      runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } }, updatedAt: now.toISOString() }]);
    const ask = (threadId: string, interactionId: string) => store.recordAskNotification({
      interactionId, threadId, sourceId: "agent-one", title: "❓ Trip", body: "Needs your answer: Which day?",
      preview: "Which day?", questionIndex: 0, expiresAt: "2026-11-03T09:00:00.000Z",
    });
    const planning = store.createThread("agent-one");
    const first = store.beginTurn({ threadId: planning.id, text: "First", attachmentIds: [] });
    tick();
    store.completeTurn(first.turnId, "The first fictional answer.");
    tick();
    const asked = store.beginTurn({ threadId: planning.id, text: "Plan", attachmentIds: [] });
    tick();
    ask(planning.id, "ask-proved");
    tick();
    store.completeTurn(asked.turnId, "Booked.");
    tick();
    const other = store.createThread("agent-one");
    const unproved = store.beginTurn({ threadId: other.id, text: "Other", attachmentIds: [] });
    tick();
    ask(other.id, "ask-unproved");
    tick();
    store.failTurn(unproved.turnId, { message: "Cancelled", cancelled: true });
    tick();
    const hook = store.completeNotification(store.reserveNotification({
      sourceId: "agent-one", triggerKind: "webhook", deliveryKey: "fictional-hook", text: "Hook result.",
    }));
    store.close();

    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      downgradeInboxTargets(db);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 52 });
      // The answered call records its interaction in its canonical result; the
      // other conversation's message holds a call for a different one.
      const call = (toolCallId: string, interactionId: string) => JSON.stringify([
        { type: "tool-call", toolCallId, toolName: "mcp__interaction__AskUser", status: "complete",
          structuredResult: { ok: true, structuredContent: { interactionId, answered: true } } },
        { type: "text", text: "Booked." },
      ]);
      db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(call("call-proved", "ask-proved"), asked.assistantMessageId);
      db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(call("call-unproved", "ask-something-else"), unproved.assistantMessageId);
      // A receipt is stamped from its own clock read, before the row it records:
      // a few milliseconds apart within one transaction. Only the digest matters.
      db.prepare(`UPDATE notification_deliveries SET completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', completed_at, '-0.004 seconds')
        WHERE delivery_key = 'fictional-hook'`).run();
      expect(db.prepare(`SELECT d.completed_at < e.created_at AS earlier FROM notification_deliveries d, push_events e
        WHERE d.delivery_key = 'fictional-hook' AND e.logical_key LIKE 'web-new:%'`).get()).toEqual({ earlier: 1 });
    } finally { db.close(); }

    const upgraded = await WebStore.open({ stateDir, clock: () => now });
    try {
      const targets = upgraded.listInbox().items.map((item) => [item.kind, item.messageId, item.toolCallId]);
      expect(targets).toEqual([
        ["reply", hook.messageId, undefined],
        ["question", undefined, undefined],
        ["reply", asked.assistantMessageId, undefined],
        ["question", asked.assistantMessageId, "call-proved"],
        ["reply", first.assistantMessageId, undefined],
      ]);
    } finally { upgraded.close(); }
    const check = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 53 });
      validateWebStorageShape(check);
      check.exec("ALTER TABLE push_events DROP COLUMN tool_call_id");
      expect(() => validateWebStorageShape(check)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    } finally { check.close(); }
  });
});

describe("notification inbox migration of settled wake replies", () => {
  it("hides only verified silent wake replies, not acknowledged visible ones", async () => {
    const root = await temporaryRoot("web-migration-");
    roots.push(root);
    const stateDir = join(root, "state");
    let now = new Date("2026-09-05T10:00:00Z");
    const store = await WebStore.open({ stateDir, clock: () => now });
    store.replaceAgents([{ sourceId: "agent-one", label: "Agent", status: "online", supportsAttachments: true,
      runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } }, updatedAt: now.toISOString() }]);
    store.registerWebPushSubscription({ endpoint: "https://push.example.test/opaque", p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url"),
      auth: Buffer.alloc(16, 7).toString("base64url"), siteOrigin: "https://console.example.test", keyFingerprint: "test" });
    const wake = (text: string, jobId: string) => {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Continue", attachmentIds: [] });
      const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded", jobId });
      const input = { sourceId: "agent-one", threadId: thread.id, jobId: job.jobId, deliveryKey: job.wake.deliveryKey };
      store.upsertProcessJobCard({ ...input, processJob: job });
      store.reserveProcessJobWake(input);
      store.associateProcessJobWakeTurn(input.deliveryKey, turn.turnId);
      store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: text }]);
      store.completeTurn(turn.turnId, text);
      store.completeProcessJobWake({ ...input, disposition: "steered", turnId: turn.turnId });
      return { thread, turn };
    };
    const silent = wake("NOTHING_TO_REPORT", "11111111-1111-4111-8111-111111111111");
    const visible = wake("The fictional build finished.", "22222222-2222-4222-8222-222222222222");
    // A focused console acknowledged the visible reply: its delivery is suppressed too.
    const event = store.webPushEventByLogicalKey(`turn:${visible.turn.turnId}:terminal`)!;
    store.close();
    const db = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      db.prepare("UPDATE push_deliveries SET status = 'suppressed' WHERE event_id = ?").run(event.id);
      // The v51 layout: no Inbox columns, so nothing was ever hidden.
      downgradeInbox(db, 51);
    } finally { db.close(); }
    now = new Date("2026-09-05T10:00:10Z");
    const upgraded = await WebStore.open({ stateDir, clock: () => now });
    try {
      expect(upgraded.listInbox().items.map((item) => item.threadId)).toEqual([visible.thread.id]);
      expect(upgraded.listInbox().items.map((item) => item.threadId)).not.toContain(silent.thread.id);
    } finally { upgraded.close(); }
  });
});

describe("named migration registry", () => {
  const step = (version: number, name: string): WebStorageMigration => ({ version, name, up: vi.fn() });
  it("is immutable and derives schema 53 from its last step", () => {
    expect(WEB_STORAGE_SCHEMA_VERSION).toBe(53);
    expect(WEB_STORAGE_SCHEMA_VERSION).toBe(WEB_STORAGE_MIGRATIONS.at(-1)?.version);
    expect(Object.isFrozen(WEB_STORAGE_MIGRATIONS)).toBe(true);
    expect(WEB_STORAGE_MIGRATIONS.every(Object.isFrozen)).toBe(true);
  });
  it.each([
    [], [step(1, "one"), step(1, "two")], [step(2, "two"), step(1, "one")],
    [step(1, "same"), step(2, "same")], [step(1, "")], [step(1, " ")],
    [step(0, "zero")], [step(1.5, "fraction")],
  ])("rejects invalid registry before invoking a step: %j", (...input) => {
    // Vitest spreads array table rows; reconstruct the registry.
    const migrations = input as WebStorageMigration[];
    expect(() => validateWebStorageMigrationRegistry(migrations)).toThrow("Invalid web storage migration registry.");
    for (const migration of migrations) expect(migration.up).not.toHaveBeenCalled();
  });

  it("keeps original-version dispatch and guarded column steps repeatable", async () => {
    const stateDir = await seeded(18);
    const store = await WebStore.open({ stateDir });
    store.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    const cron = vi.fn();
    const monitor = vi.fn();
    const search = vi.fn();
    const context = { database, originalVersion: 1, migrateCronChannels: cron, migrateMonitorWakeDeliveries: monitor, refreshMessageSearch: () => {}, backfillMessageSearch: search, suppressSilentCronHistory: vi.fn() };
    try {
      database.exec("BEGIN IMMEDIATE");
      runWebStorageMigrations(context);
      runWebStorageMigrations(context);
      expect(cron).toHaveBeenCalledTimes(2);
      expect(monitor).not.toHaveBeenCalled();
      expect(search).toHaveBeenCalledTimes(2);
      runWebStorageMigrations({ ...context, originalVersion: 13 });
      expect(monitor).toHaveBeenCalledTimes(1);
      runWebStorageMigrations({ ...context, originalVersion: 18 });
      expect(monitor).toHaveBeenCalledTimes(1);
      expect(database.isTransaction).toBe(true);
      expect(database.prepare("SELECT seq FROM messages").get()).toMatchObject({ seq: 7 });
      database.exec("ROLLBACK");
    } finally { database.close(); }
  });
});


describe("migration 19 silent history", () => {
  it("preserves a real v18 mixed history, receipts and attachments and advances each affected revision once", async () => {
    const stateDir = await seeded(18);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    seedLegacySilentCron(database);
    seedLegacySilentCron(database, "second-silent");
    seedLegacySilentCron(database, "failed", { status: "failed" });
    seedLegacySilentCron(database, "real", { text: "Real answer", messageText: "Real answer" });
    seedLegacySilentCron(database, "ambiguous", { fieldsTruncated: ["text"] });
    seedLegacySilentCron(database, "delivered", { delivered: true });
    seedLegacySilentCron(database, "retained-content", { messageText: "Notification answer" });
    const before = database.prepare("SELECT revision, updated_at FROM threads").get() as { revision: number; updated_at: string };
    database.close();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      expect(store.getMessage("legacy-silent")).toBeUndefined();
      expect(store.getMessage("delivered")!.parts).not.toContainEqual(expect.objectContaining({
        type: "telemetry", event: "cron_run", data: expect.objectContaining({ silent: true }),
      }));
      expect(store.getThreadDetail("fixture-thread")!.messages.map((message) => message.id).sort()).toEqual([
        "fixture-message", "failed", "real", "ambiguous", "delivered", "retained-content",
      ].sort());
      store.close();
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"));
      try {
        expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        expect(inspected.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(inspected.prepare("SELECT revision, updated_at FROM threads").get()).toEqual({ ...before, revision: before.revision + 1 });
        expect(inspected.prepare("SELECT seq, cron_suppressed FROM messages WHERE id = 'legacy-silent'").get()).toEqual({ seq: 9, cron_suppressed: 1 });
        expect(inspected.prepare("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 8 });
        expect(inspected.prepare("SELECT COUNT(*) AS count FROM attachments").get()).toEqual({ count: 1 });
        expect(inspected.prepare("SELECT COUNT(*) AS count FROM monitor_wake_deliveries").get()).toEqual({ count: 1 });
        expect(inspected.prepare("SELECT COUNT(*) AS count FROM notification_deliveries").get()).toEqual({ count: 2 });
      } finally { inspected.close(); }
    }
  });

  it("rolls the new column, all marker writes and the version back on invalid stored cron text", async () => {
    const stateDir = await seeded(18);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    for (let index = 0; index < 105; index += 1) seedLegacySilentCron(database, `silent-${index}`);
    seedLegacySilentCron(database, "invalid", { text: 42 });
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt", message: "Web storage migration 19 (silent-cron-projections) failed." });
    const inspected = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 18 });
      expect(inspected.prepare("PRAGMA table_info(messages)").all()).not.toContainEqual(expect.objectContaining({ name: "cron_suppressed" }));
      expect(inspected.prepare("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 107 });
    } finally { inspected.close(); }
  });
});


describe("conversation tags migration", () => {
  it("upgrades a real v27 database to the current schema, preserves content, validates shape, and reopens", async () => {
    const stateDir = await seeded(0);
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec(await readFile(new URL("./fixtures/storage-v27.sql", import.meta.url), "utf8"));
    expect(database.prepare("PRAGMA user_version").get()).toEqual({ user_version: 27 });
    expect(database.prepare("SELECT name FROM sqlite_master WHERE name IN ('tags', 'thread_tags')").all()).toEqual([]);
    database.close();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = await WebStore.open({ stateDir });
      const thread = store.listThreadsPage({ sourceId: "v27-agent", archived: false }).threads[0]!;
      expect(thread.tagIds).toEqual(attempt === 0 ? [] : [store.listTags("v27-agent")[0]!.id]);
      expect(store.getThreadDetail(thread.id)?.messages.map((message) => message.parts)).toContainEqual([{ type: "text", text: "Retained question" }]);
      expect(store.listProjects("v27-agent")[0]?.name).toBe("Retained project");
      expect(store.getThreadDetail(thread.id)?.messages.flatMap((m) => m.parts).some((p) => p.type === "conversation-marker")).toBe(false);
      const migrated = new DatabaseSync(join(stateDir, "state.sqlite"));
      expect(migrated.prepare("SELECT name FROM sqlite_master WHERE name IN ('project_transitions', 'model_transitions')").all()).toEqual([]);
      migrated.close();
      if (attempt === 0) store.patchThread(thread.id, { tagIds: [store.createTag({ sourceId: "v27-agent", name: "planning", color: "green" }).id] });
      store.close();
      const inspected = new DatabaseSync(join(stateDir, "state.sqlite"));
      expect(inspected.prepare("PRAGMA user_version").get()).toEqual({ user_version: WEB_STORAGE_SCHEMA_VERSION });
      expect(() => validateWebStorageShape(inspected)).not.toThrow();
      expect((inspected.prepare("PRAGMA index_info(thread_tags_by_tag)").all() as Array<{ name: string }>).map((row) => row.name)).toEqual(["tag_id", "thread_id"]);
      expect(inspected.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      inspected.close();
    }
  });

  it("rejects schema 29 when thread_tags_by_tag is missing", async () => {
    const stateDir = await seeded(0);
    const store = await WebStore.open({ stateDir }); store.close();
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("DROP INDEX thread_tags_by_tag");
    expect(() => validateWebStorageShape(database)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
    database.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
  });
});


it.each([
  ["unique constraint", /,\s*UNIQUE\(source_id, name\)/u],
  ["case-insensitive collation", / COLLATE NOCASE/u],
])("rejects tags without their %s", async (_label, missing) => {
  const stateDir = await seeded(0);
  const store = await WebStore.open({ stateDir }); store.close();
  const database = new DatabaseSync(join(stateDir, "state.sqlite"));
  const { sql } = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'tags'").get() as { sql: string };
  expect(sql).toMatch(missing);
  database.exec(`DROP TABLE tags; ${sql.replace(missing, "")}`);
  expect(() => validateWebStorageShape(database)).toThrowError(expect.objectContaining({ code: "storage_corrupt" }));
  database.close();
  await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
});

describe("web recovery observation migration", () => {
  it("adds a nullable observation to an existing schema-39 database without erasing the dispatch generation", async () => {
    const stateDir = await seeded(18);
    const store = await WebStore.open({ stateDir });
    const thread = store.createThread("fixture-agent");
    store.close();
    const legacy = new DatabaseSync(join(stateDir, "state.sqlite"));
    const turnId = "retained-turn";
    try {
      legacy.prepare(`INSERT INTO turns (id, thread_id, status, text, assistant_message_id,
        started_at, finished_at, error_code, error_message, dispatch_started_at, dispatch_generation)
        VALUES (?, ?, 'failed', 'request', 'retained-answer', '2026-01-01', '2026-01-02',
          'agent_connection_lost', 'Connection ended.', '2026-01-01', 'generation-old')`)
        .run(turnId, thread.id);
      legacy.prepare(`INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status)
        VALUES ('retained-answer', ?, ?, 'assistant', '[]', '2026-01-01', '2026-01-02', 'failed')`)
        .run(thread.id, turnId);
      legacy.exec("ALTER TABLE turns DROP COLUMN web_recovery_generation_confirmed_at; PRAGMA user_version = 39;");
    } finally { legacy.close(); }
    const migrated = await WebStore.open({ stateDir });
    try {
      const db = new DatabaseSync(join(stateDir, "state.sqlite"));
      try {
        expect(db.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
        expect(db.prepare(`SELECT dispatch_generation, web_recovery_generation_confirmed_at
          FROM turns WHERE id = ?`).get(turnId)).toMatchObject({
          dispatch_generation: "generation-old", web_recovery_generation_confirmed_at: null,
        });
      } finally { db.close(); }
      expect(migrated.reconcileParentInterruptions("fixture-agent", "generation-new")).toHaveLength(1);
    } finally { migrated.close(); }
  });
});
