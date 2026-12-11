import type { DatabaseSync } from "node:sqlite";

import layouts from "./storage-layouts.json" with { type: "json" };

/**
 * Source-pinned bootstrap table snapshots, deduplicated by version. These are
 * legacy DDL, never a current WebStore downgraded by changing its stamp.
 * Intermediate v5/v13 provenance is recorded explicitly in the JSON fixture.
 * Derived indexes are created by the normal bootstrap; v9+ retains its FTS row.
 */
export function seedLegacyStorage(database: DatabaseSync, version: number, sequenced17 = false): void {
  if (version === 0) return;
  if (!Number.isInteger(version) || version < 1 || version > 20) throw new Error("Unknown fixture version.");
  const tables: Record<string, string> = {};
  for (const layout of layouts) {
    if (layout.version > version) break;
    Object.assign(tables, layout.tables);
  }
  if (version === 17 && sequenced17) {
    // #738's second schema-17 layout: same tables as #736 plus messages.seq.
    tables.messages = tables.messages!.replace("status TEXT NOT NULL );", "status TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0 );");
  }
  for (const sql of Object.values(tables)) database.exec(sql);
  if (version >= 19) {
    database.exec("ALTER TABLE messages ADD COLUMN cron_suppressed INTEGER NOT NULL DEFAULT 0 CHECK (cron_suppressed IN (0,1))");
  }
  if (version >= 20) {
    database.exec("ALTER TABLE agents ADD COLUMN supports_provider_auth INTEGER NOT NULL DEFAULT 0 CHECK (supports_provider_auth IN (0, 1))");
  }
  database.exec(`
    INSERT INTO agents (source_id, label, status, updated_at)
      VALUES ('fixture-agent', 'Fixture agent', 'offline', '2026-08-01T00:00:00.000Z');
    INSERT INTO threads (id, source_id, conversation_id, title, created_at, updated_at)
      VALUES ('fixture-thread', 'fixture-agent', 'web:fixture-thread', 'Retained thread', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z');
    INSERT INTO turns (id, thread_id, status, text, assistant_message_id, started_at, finished_at)
      VALUES ('fixture-turn', 'fixture-thread', 'complete', 'Retained answer', 'fixture-message', '2026-08-01T00:00:00.000Z', '2026-08-01T00:01:00.000Z');
    INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status)
      VALUES ('fixture-message', 'fixture-thread', 'fixture-turn', 'assistant', '[{"type":"text","text":"Retained answer"}]', '2026-08-01T00:01:00.000Z', '2026-08-01T00:01:00.000Z', 'complete');
    INSERT INTO attachments (id, thread_id, message_id, name, content_type, size_bytes, kind, status, storage_name, created_at, updated_at)
      VALUES ('fixture-attachment', 'fixture-thread', 'fixture-message', 'retained.txt', 'text/plain', 0, 'file', 'ready', 'fixture.txt', '2026-08-01T00:00:00.000Z', '2026-08-01T00:00:00.000Z');
  `);
  if (version >= 2) database.exec(`
    INSERT INTO notification_deliveries (source_id, delivery_key, thread_id, trigger_kind, payload_sha256, created_at, completed_at)
      VALUES ('fixture-agent', 'fixture-delivery', 'fixture-thread', 'webhook', '${"a".repeat(64)}', '2026-08-01T00:00:00.000Z', '2026-08-01T00:01:00.000Z');
  `);
  if (version >= 9) database.exec(`
    CREATE VIRTUAL TABLE message_search USING fts5(body, tokenize = 'unicode61 remove_diacritics 2');
    INSERT INTO message_search (rowid, body) SELECT rowid, 'Retained answer' FROM messages;
  `);
  if (version >= 11) database.exec("UPDATE threads SET run_model = 'provider/retained', run_effort = 'high'");
  if (version >= 13) database.exec(`
    INSERT INTO monitor_wake_deliveries (source_id, monitor_id, delivery_key, thread_id, payload_sha256, state, disposition, turn_id, created_at, completed_at)
      VALUES ('fixture-agent', 'fixture-monitor', 'fixture-wake', 'fixture-thread', '${"b".repeat(64)}', 'completed', 'steered', 'fixture-turn', '2026-08-01T00:00:00.000Z', '2026-08-01T00:01:00.000Z');
  `);
  if (version >= 17) database.exec(`
    INSERT INTO agent_run_overrides (source_id, model, effort, updated_at)
      VALUES ('fixture-agent', 'provider/retained', 'high', '2026-08-01T00:00:00.000Z');
  `);
  if (version === 18 || sequenced17) database.exec("UPDATE messages SET seq = 7");
  database.exec(`PRAGMA user_version = ${version}`);
}

/** A real v18 cron projection, including the synthetic message the old store wrote. */
export function seedLegacySilentCron(database: DatabaseSync, id = "legacy-silent", options: {
  readonly text?: unknown; readonly status?: string; readonly fieldsTruncated?: readonly string[];
  readonly messageText?: string; readonly delivered?: boolean;
} = {}): void {
  const at = "2026-08-01T00:00:00.000Z";
  database.prepare(`INSERT OR IGNORE INTO cron_channels (source_id, job_id, thread_id, configured, created_at, updated_at)
    VALUES ('fixture-agent', 'legacy-job', 'fixture-thread', 0, ?, ?)`).run(at, at);
  database.prepare(`INSERT INTO turns (id, thread_id, status, text, assistant_message_id, started_at, finished_at)
    VALUES (?, 'fixture-thread', 'complete', '', ?, ?, ?)`).run(`${id}-turn`, id, at, at);
  database.prepare(`INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status, seq)
    VALUES (?, 'fixture-thread', ?, 'assistant', ?, ?, ?, 'complete', 9)`).run(id, `${id}-turn`, JSON.stringify([
      { type: "text", text: options.messageText ?? "Completed silently (no message was reported)." },
      { type: "telemetry", event: "cron_run", data: { runId: id, status: options.status ?? "succeeded", silent: true } },
    ]), at, at);
  database.prepare(`INSERT INTO cron_run_messages (source_id, job_id, run_id, thread_id, turn_id, message_id, ordered_at, sequence, payload_json, updated_at)
    VALUES ('fixture-agent', 'legacy-job', ?, 'fixture-thread', ?, ?, ?, 1, ?, ?)`).run(id, `${id}-turn`, id, at,
      JSON.stringify({ projection: "summary", runId: id, jobId: "legacy-job", scheduledAt: at, orderedAt: at, sequence: 1,
        trigger: "scheduled", status: options.status ?? "succeeded", text: options.text ?? "NOTHING_TO_REPORT", eventCount: 0,
        ...(options.fieldsTruncated === undefined ? {} : { fieldsTruncated: options.fieldsTruncated }) }), at);
  if (options.delivered) database.prepare(`INSERT INTO notification_deliveries (source_id, delivery_key, thread_id, message_id, trigger_kind, job_id, run_id, payload_sha256, created_at, completed_at)
    VALUES ('fixture-agent', ?, 'fixture-thread', ?, 'cron', 'legacy-job', ?, ?, ?, ?)`).run(id, id, id, "c".repeat(64), at, at);
}

/**
 * A schema-46 web state as the console left it before tool payloads moved out
 * of line: every payload inline in `parts_json`, no reference tables, no
 * `tool-payloads.sqlite`. v47 only ADDS two tables and an index, so the v46
 * layout is the current one without them -- rebuilt here from that rule rather
 * than by re-stamping a current file that still holds them.
 *
 * All content is synthetic. Rows are written raw, exactly as a v46 console
 * stored them; `messages` maps a fixture name to its message id.
 */
export interface V46ToolPayloadFixture {
  readonly threads: { readonly a: string; readonly b: string };
  readonly messages: Readonly<Record<"media" | "delegation" | "running" | "sharedA" | "sharedB", string>>;
  readonly toolCallIds: readonly (readonly [message: string, toolCallId: string])[];
  readonly bodies: { readonly image: string; readonly bash: string; readonly shared: string };
}

export function seedV46ToolPayloads(
  database: DatabaseSync,
  ids: { readonly threads: { readonly a: string; readonly b: string }; readonly messages: V46ToolPayloadFixture["messages"] },
): V46ToolPayloadFixture {
  // Deterministic bytes that look like a PNG body to a base64 reader.
  const pixels = Buffer.alloc(150 * 1024);
  for (let index = 0; index < pixels.length; index += 1) pixels[index] = (index * 131 + (index >> 7) * 17) & 0xff;
  const image = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pixels]).toString("base64");
  const bash = Array.from({ length: 1_200 }, (_, line) => `step ${String(line).padStart(4, "0")}: compiled module-${line % 37}.ts`).join("\n").slice(0, 30_000);
  const json = { rows: Array.from({ length: 170 }, (_, row) => ({ id: row, sku: `item-${row}`, batch: "2042-Q1", inStock: row % 3 !== 0 })) };
  const shared = "shared synthetic report line\n".repeat(1_400);
  const nested = "nested child output\n".repeat(1_000);
  const partial = "partial streamed output\n".repeat(2_200);
  const parts: Record<keyof V46ToolPayloadFixture["messages"], unknown[]> = {
    media: [
      { type: "text", text: "Morgan asked for the chart and the build log." },
      { type: "tool-call", toolCallId: "read-image", toolName: "Read", status: "complete", args: { file_path: "/tmp/chart.png" }, result: { type: "image", data: image, mimeType: "image/png" } },
      { type: "tool-call", toolCallId: "bash-log", toolName: "Bash", status: "complete", args: { command: "make all" }, result: bash },
      { type: "tool-call", toolCallId: "json-rows", toolName: "Exec", status: "complete", args: { command: "query" }, result: json },
    ],
    delegation: [
      { type: "text", text: "Delegated the review for Morgan." },
      { type: "subagent", toolCallId: "agent-call", name: "reviewer", status: "complete", args: { prompt: "Review it" }, result: "Looks fine.",
        calls: [{ toolCallId: "child-bash", toolName: "Bash", status: "complete", args: { command: "npm test" }, result: nested }] },
      { type: "tool-call", toolCallId: "ask", toolName: "AskUser", status: "complete", args: { question: "Which one?", context: "c".repeat(10_240) }, result: "The first." },
      { type: "tool-call", toolCallId: "stalled", toolName: "Bash", status: "running", args: { command: "sleep" }, result: "s".repeat(12_000) },
    ],
    running: [
      { type: "text", text: "Still working for Morgan." },
      { type: "tool-call", toolCallId: "live", toolName: "Bash", status: "running", args: { command: "tail -f" }, result: partial },
    ],
    sharedA: [{ type: "text", text: "First copy of the report." }, { type: "tool-call", toolCallId: "report-a", toolName: "Bash", status: "complete", result: shared }],
    sharedB: [{ type: "text", text: "Second copy of the report." }, { type: "tool-call", toolCallId: "report-b", toolName: "Bash", status: "complete", result: shared }],
  };
  // Raw v46 writes: no seq bump, and the search trigger sees text parts only.
  const update = database.prepare("UPDATE messages SET parts_json = ? WHERE id = ?");
  for (const [name, value] of Object.entries(parts)) update.run(JSON.stringify(value), ids.messages[name as keyof typeof parts]);
  database.prepare("UPDATE messages SET status = 'running' WHERE id = ?").run(ids.messages.running);
  database.exec(`DROP TABLE tool_payload_refs; DROP TABLE tool_payload_backfill; PRAGMA user_version = 46;`);
  return {
    threads: ids.threads,
    messages: ids.messages,
    toolCallIds: [
      [ids.messages.media, "read-image"], [ids.messages.media, "bash-log"], [ids.messages.media, "json-rows"],
      [ids.messages.delegation, "agent-call"], [ids.messages.delegation, "child-bash"], [ids.messages.delegation, "ask"],
      [ids.messages.delegation, "stalled"], [ids.messages.running, "live"],
      [ids.messages.sharedA, "report-a"], [ids.messages.sharedB, "report-b"],
    ],
    bodies: { image, bash, shared },
  };
}
