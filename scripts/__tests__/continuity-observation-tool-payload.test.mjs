import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, realpathSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openSnapshot } from "../lib/continuity-observation-input.mjs";
import { parseParts, statements } from "../lib/continuity-observation-events.mjs";
import { readRecordedSource } from "../lib/continuity-recorded-import.mjs";
import { hasWebToolPayloadRefShape, previewWebToolPayloadPart } from "../lib/continuity-observation-tool-payload.mjs";

const cleanup = [];
afterEach(() => { for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A real current-schema console state, copied to a standalone rollback-journal snapshot. All content is fictional. */
async function payloadSnapshot(version) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "continuity-payload-"))); chmodSync(dir, 0o700); cleanup.push(dir);
  const { WebStore } = await import("../../packages/web/dist/store.js");
  const stateDir = join(dir, "state"), store = await WebStore.open({ stateDir });
  store.replaceAgents([{ sourceId: "fictional-agent", label: "Fictional", status: "online", supportsAttachments: false, models: [], updatedAt: "2042-03-01T09:00:00.000Z" }]);
  const thread = store.createThread("fictional-agent");
  const turn = store.beginTurn({ threadId: thread.id, text: "Read the fictional log.", attachmentIds: [] });
  store.completeTurn(turn.turnId, "Done.");
  store.close();
  const big = "fictional build output\n".repeat(1_000);
  const lookalike = { $monoToolPayload: 1, digest: "d".repeat(64), chars: 9, kind: "text", preview: "not a ref", seal: "e".repeat(64) };
  const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
  raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify([
    { type: "telemetry", event: "runtime_telemetry", data: { type: "runtime_telemetry", kind: "assistant_message_boundary", data: {} } },
    { type: "tool-call", toolCallId: "real", toolName: "Read", args: { path: "fictional.log" }, result: big, status: "complete" },
    { type: "tool-call", toolCallId: "fake", toolName: "Read", args: { path: "other.log" }, result: lookalike, status: "complete" },
  ]), turn.assistantMessageId);
  raw.close();
  const upgraded = await WebStore.open({ stateDir });
  upgraded.backfillToolPayloads();
  upgraded.close();
  const snapshot = join(dir, "web.sqlite"), state = new DatabaseSync(join(stateDir, "state.sqlite"));
  if (version <= 52) state.exec(`
    ALTER TABLE push_events DROP COLUMN message_id;
    ALTER TABLE push_events DROP COLUMN tool_call_id;
    PRAGMA user_version = 52;
  `);
  if (version <= 51) state.exec(`
    DROP INDEX push_events_by_created;
    DROP INDEX process_job_wake_deliveries_held;
    ALTER TABLE push_events DROP COLUMN thread_revision;
    ALTER TABLE push_events DROP COLUMN preview;
    ALTER TABLE push_events DROP COLUMN inbox_hidden;
    ALTER TABLE push_events DROP COLUMN question_index;
    PRAGMA user_version = 51;
  `);
  if (version <= 50) state.exec(`
    DROP TABLE console_time_device_minutes;
    DROP TABLE console_time_devices;
    DROP TABLE console_time_threads;
    DROP TABLE console_time_minutes;
    PRAGMA user_version = 50;
  `);
  if (version <= 49) state.exec(`
    DROP INDEX threads_by_parent;
    DROP TABLE branch_operations;
    ALTER TABLE threads DROP COLUMN parent_thread_id;
    ALTER TABLE threads DROP COLUMN branch_anchor_message_id;
    ALTER TABLE threads DROP COLUMN branch_anchor_turn_id;
    ALTER TABLE threads DROP COLUMN branch_origin;
    ALTER TABLE threads DROP COLUMN archived_with_parent;
    PRAGMA user_version = 49;
  `);
  if (version <= 48) state.exec("ALTER TABLE live_inputs DROP COLUMN computer_use; PRAGMA user_version = 48");
  if (version === 47) state.exec("ALTER TABLE live_inputs DROP COLUMN browser_mode; PRAGMA user_version = 47");
  state.prepare("VACUUM INTO ?").run(snapshot); state.close();
  const copy = new DatabaseSync(snapshot); copy.exec("PRAGMA journal_mode = DELETE"); copy.close();
  const reader = new DatabaseSync(snapshot, { readOnly: true });
  const conversationId = reader.prepare("SELECT conversation_id FROM threads WHERE id = ?").get(thread.id).conversation_id;
  reader.close();
  return { dir, snapshot, messageId: turn.assistantMessageId, conversationId, big, lookalike };
}

it.each([47, 48, 49, 50, 51, 52, 53])("admits a schema-%i snapshot and reads only its genuine stored references as previews", async version => {
  const f = await payloadSnapshot(version);
  const db = openSnapshot(f.snapshot, "web");
  try {
    expect(db.prepare("PRAGMA user_version").get().user_version).toBe(version);
    const stored = JSON.parse(db.prepare("SELECT parts_json FROM messages WHERE id = ?").get(f.messageId).parts_json);
    expect(hasWebToolPayloadRefShape(stored[1].result)).toBe(true);
    const sql = statements(db);
    const { parts, invalid } = parseParts(sql.parts.get(f.messageId), sql.trustFor(f.messageId), sql.refDigests(f.messageId));
    expect(invalid).toBe(0);
    expect(parts[1]).toMatchObject({ result: f.big.slice(0, 4_096), resultTruncated: true, resultBytes: f.big.length });
    // The lookalike is ordinary data: unchanged.
    expect(parts[2].result).toEqual(f.lookalike);
    // Another message's trust does not accept the genuine reference.
    expect(parseParts(sql.parts.get(f.messageId), sql.trustFor("another-message")).parts[1].result).toEqual(stored[1].result);
  } finally { db.close(); }
  const manifest = join(f.dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ schema: "continuity-recorded-manifest-v1", web: f.snapshot, agent: "fictional-agent" }), { mode: 0o600 });
  const { source } = await readRecordedSource(manifest, f.conversationId);
  const real = source.tools.find((tool) => tool.id === "real"), fake = source.tools.find((tool) => tool.id === "fake");
  expect(real.result).toBe(f.big.slice(0, 4_096));
  expect(real.resultRepresentations[0]).toMatchObject({ truncated: true });
  expect(fake.result).toEqual(f.lookalike);
});

it("never treats a shape-only lookalike as a reference without the snapshot key", () => {
  const part = { type: "subagent", toolCallId: "agent", name: "worker", status: "complete", result: { $monoToolPayload: 1, digest: "b".repeat(64), chars: 9, kind: "json", preview: "x", seal: "c".repeat(64) }, calls: [] };
  expect(previewWebToolPayloadPart(part)).toBe(part);
  const { parts } = parseParts({ parts_json: JSON.stringify([part]), oversized: 0 });
  expect(parts[0]).toEqual(part);
});

function withKey(snapshot, value) {
  const db = new DatabaseSync(snapshot);
  if (value === undefined) db.prepare("DELETE FROM settings WHERE key = 'tool_payload_seal_key_v1'").run();
  else db.prepare("UPDATE settings SET value = ? WHERE key = 'tool_payload_seal_key_v1'").run(value);
  db.close();
}

async function importManifest(f) {
  const manifest = join(f.dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ schema: "continuity-recorded-manifest-v1", web: f.snapshot, agent: "fictional-agent" }), { mode: 0o600 });
  return readRecordedSource(manifest, f.conversationId);
}

it.each([
  ["missing", undefined, "WEB_TOOL_PAYLOAD_KEY_MISSING"],
  ["malformed", "short", "WEB_TOOL_PAYLOAD_KEY_MISSING"],
  ["replaced", Buffer.alloc(32, 3).toString("base64url"), "WEB_TOOL_PAYLOAD_KEY_MISMATCH"],
])("refuses a snapshot whose reference key is %s, in both readers", async (_label, value, code) => {
  const f = await payloadSnapshot(53);
  withKey(f.snapshot, value);
  const db = openSnapshot(f.snapshot, "web");
  try {
    if (code === "WEB_TOOL_PAYLOAD_KEY_MISSING") expect(() => statements(db)).toThrow(code);
    else {
      const sql = statements(db);
      expect(() => parseParts(sql.parts.get(f.messageId), sql.trustFor(f.messageId), sql.refDigests(f.messageId))).toThrow(code);
    }
  } finally { db.close(); }
  await expect(importManifest(f)).rejects.toMatchObject({ code });
});
