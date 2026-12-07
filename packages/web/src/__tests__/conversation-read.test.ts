import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { readConversation } from "../conversation-read.js";

it("uses message creation time for a complete turn whose start time is absent", () => {
  // The current store schema declares turns.started_at NOT NULL. A nullable
  // fixture verifies the browser-compatible fallback if a historical row lacks it.
  const db = new DatabaseSync(":memory:");
  const sourceId = "fixture-source", conversationId = randomUUID();
  const scope = { sourceId, threadId: randomUUID(), turnId: randomUUID() };
  try {
    db.exec(`CREATE TABLE threads(id TEXT, source_id TEXT, trigger_kind TEXT);
      CREATE TABLE turns(id TEXT, thread_id TEXT, status TEXT, assistant_message_id TEXT, started_at TEXT, finished_at TEXT);
      CREATE TABLE messages(id TEXT, thread_id TEXT, turn_id TEXT, role TEXT, status TEXT, created_at TEXT, cron_suppressed INTEGER, parts_json TEXT);
      CREATE TABLE attachments(message_id TEXT, thread_id TEXT);
      CREATE INDEX turns_by_thread_started ON turns(thread_id, started_at);
      CREATE INDEX messages_by_turn ON messages(turn_id);`);
    db.prepare("INSERT INTO threads VALUES (?, ?, NULL)").run(conversationId, sourceId);
    const user = randomUUID(), first = randomUUID(), second = randomUUID(), turn = randomUUID();
    db.prepare("INSERT INTO turns VALUES (?, ?, 'complete', ?, NULL, '2001-01-03')").run(turn, conversationId, first);
    db.prepare("INSERT INTO turns VALUES (?, ?, 'complete', ?, '2001-01-04', '2001-01-04')").run("wake", conversationId, second);
    const add = db.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, 'complete', ?, 0, ?)");
    add.run(user, conversationId, turn, "user", "2001-01-01", '[{"type":"text","text":"Question"}]');
    add.run(first, conversationId, turn, "assistant", "2001-01-02", '[{"type":"text","text":"Answer"}]');
    add.run(second, conversationId, "wake", "assistant", "2001-01-04", '[{"type":"scheduled-wake"},{"type":"text","text":"Update"}]');
    const latest = readConversation(db, scope, { conversationId, limit: 1 });
    expect(latest).toMatchObject({ messages: [{ id: second }], olderCursor: expect.any(String) });
    const earlier = readConversation(db, scope, { conversationId, cursor: latest.olderCursor });
    expect(earlier).toMatchObject({ messages: [{ id: first }], olderCursor: expect.any(String), newerCursor: expect.any(String) });
    expect(readConversation(db, scope, { conversationId, cursor: earlier.olderCursor })).toMatchObject({ messages: [{ id: user }] });
    expect(readConversation(db, scope, { conversationId, cursor: earlier.newerCursor })).toMatchObject({ messages: [{ id: second }] });
  } finally { db.close(); }
});
