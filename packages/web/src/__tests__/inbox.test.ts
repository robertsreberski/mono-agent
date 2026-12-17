import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import type { WebAgentSummary, WebEvent } from "../contracts.js";
import { startWebServer } from "../server.js";
import { WebService } from "../service.js";
import { HIDE_VERIFIED_SILENT_WAKE_REPLIES_SQL } from "../store-migrations.js";
import { inboxRowsSql, WebStore } from "../store.js";
import { fakeDiscoveredAgent, fakeProcessJob, operatorFetch, temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

const agent = (sourceId: string, label: string): WebAgentSummary => ({
  sourceId,
  label,
  status: "online",
  supportsAttachments: true,
  runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } },
  updatedAt: "2026-08-13T08:00:00.000Z",
});

async function openStore(clock: () => Date, stateDir?: string): Promise<WebStore> {
  const root = stateDir ?? join(await temporaryRoot(), "state");
  if (stateDir === undefined) cleanup.push(join(root, ".."));
  const store = await WebStore.open({ stateDir: root, clock });
  store.replaceAgents([agent("agent-one", "Morgan"), agent("agent-two", "Avery")]);
  return store;
}

function subscribe(store: WebStore, name: string) {
  const key = Buffer.alloc(65);
  key[0] = 4;
  return store.registerWebPushSubscription({
    endpoint: `https://push.example.test/send/${name}`,
    p256dh: key.toString("base64url"),
    auth: Buffer.alloc(16, 7).toString("base64url"),
    siteOrigin: "https://console.example.test",
    keyFingerprint: "fixture",
  });
}

function count(store: WebStore, sql: string, ...values: string[]): number {
  const database = new DatabaseSync(store.paths.database, { readOnly: true });
  try {
    return (database.prepare(sql).get(...values) as { count: number }).count;
  } finally {
    database.close();
  }
}

function reply(store: WebStore, sourceId: string, text: string): { threadId: string; turnId: string } {
  const thread = store.createThread(sourceId);
  const turn = store.beginTurn({ threadId: thread.id, text: "Fictional request", attachmentIds: [] });
  store.completeTurn(turn.turnId, text);
  return { threadId: thread.id, turnId: turn.turnId };
}

describe("Inbox recording", () => {
  it("records eligible notifications without any subscription and never pushes them later", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const done = reply(store, "agent-one", "The fictional itinerary is ready.");
      now = new Date("2026-08-13T08:00:01.000Z");
      const question = reply(store, "agent-two", "Draft saved.\n\nWhich ferry should Morgan take?");
      now = new Date("2026-08-13T08:00:02.000Z");
      const failedThread = store.createThread("agent-one");
      const failed = store.beginTurn({ threadId: failedThread.id, text: "Run", attachmentIds: [] });
      store.failTurn(failed.turnId, { message: "Provider failed" });
      const cancelled = store.beginTurn({ threadId: failedThread.id, text: "Run again", attachmentIds: [] });
      store.failTurn(cancelled.turnId, { message: "Cancelled", cancelled: true });

      const page = store.listInbox();
      expect(page.items.map((item) => item.kind)).toEqual(["failure", "reply", "reply"]);
      expect(page.items.find((item) => item.threadId === done.threadId)).toMatchObject({
        kind: "reply", sourceId: "agent-one", preview: "The fictional itinerary is ready.",
      });
      // A multi-agent console names the agent in the push body; the Inbox draws
      // the agent separately and keeps only the preview.
      expect(page.items.find((item) => item.threadId === question.threadId)).toMatchObject({
        invitesReply: true, preview: "Asks: Which ferry should Morgan take?",
      });
      expect(store.webPushEventByLogicalKey(`turn:${done.turnId}:terminal`)).toBeUndefined();
      expect(count(store, "SELECT COUNT(*) AS count FROM push_deliveries")).toBe(0);

      // Enabling push later is not a backfill: the same logical event stays a
      // single Inbox row and gains no delivery.
      subscribe(store, "later");
      expect(store.enqueueWebPushEvent({
        logicalKey: `turn:${done.turnId}:terminal`, kind: "response.ready", threadId: done.threadId,
        title: "Again", body: "Again", expiresAt: "2026-08-14T08:00:00.000Z",
      })).toBeUndefined();
      now = new Date("2026-08-13T08:02:00.000Z");
      expect(store.claimDueWebPushDeliveries(10)).toEqual([]);
      expect(store.listInbox().items).toHaveLength(3);
      expect(store.enqueueWebPushTest(subscribe(store, "test").id).kind).toBe("test");
      expect(store.listInbox().items).toHaveLength(3);
    } finally { store.close(); }
  });

  it("keeps one row per logical notification across several subscriptions", async () => {
    const now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const laptop = subscribe(store, "laptop");
      subscribe(store, "phone");
      const done = reply(store, "agent-one", "Two devices, one row.");
      const event = store.webPushEventByLogicalKey(`turn:${done.turnId}:terminal`);
      expect(count(store, "SELECT COUNT(*) AS count FROM push_deliveries WHERE event_id = ?", event!.id)).toBe(2);
      expect(store.enqueueWebPushEvent({
        logicalKey: `turn:${done.turnId}:terminal`, kind: "response.ready", threadId: done.threadId,
        title: "Duplicate", body: "Duplicate", expiresAt: "2026-08-14T08:00:00.000Z",
      })?.id).toBe(event!.id);
      expect(store.listInbox().items).toEqual([expect.objectContaining({ id: event!.id, preview: "Two devices, one row." })]);
      // Acknowledging a delivery is a transport fact; it does not touch the Inbox.
      expect(store.acknowledgeWebPushEvent(event!.id, laptop.id)).toBe(true);
      expect(store.listInbox().items).toHaveLength(1);
    } finally { store.close(); }
  });

  it("survives a restart, ages out with the push horizon and hides unreachable conversations", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const root = await temporaryRoot();
    cleanup.push(root);
    const stateDir = join(root, "state");
    let store = await openStore(() => now, stateDir);
    const old = reply(store, "agent-one", "Old fictional result.");
    now = new Date("2026-09-10T08:00:00.000Z");
    const kept = reply(store, "agent-one", "Recent fictional result.");
    now = new Date("2026-09-10T08:00:01.000Z");
    const archived = reply(store, "agent-two", "Archived fictional result.");
    store.patchThread(archived.threadId, { archived: true });
    store.close();

    store = await openStore(() => now, stateDir);
    try {
      expect(store.listInbox().items.map((item) => item.threadId)).toEqual([archived.threadId, kept.threadId, old.threadId]);
      expect(store.listInbox().items[0]).toMatchObject({ archived: true });
      now = new Date("2026-09-13T08:00:00.500Z");
      expect(store.listInbox().items.map((item) => item.threadId)).toEqual([archived.threadId, kept.threadId]);
      store.purgeWebPushState();
      expect(count(store, "SELECT COUNT(*) AS count FROM push_events")).toBe(2);

      await store.deleteArchivedThread(archived.threadId);
      expect(store.listInbox().items.map((item) => item.threadId)).toEqual([kept.threadId]);
      store.replaceAgents([agent("agent-two", "Avery")]);
      expect(store.listInbox().items).toEqual([]);
    } finally { store.close(); }
  });

  it("pages newest first with a bounded opaque cursor", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const ids: string[] = [];
      for (let index = 0; index < 5; index += 1) {
        now = new Date(now.getTime() + 1_000);
        ids.unshift(reply(store, "agent-one", `Fictional result ${index}`).threadId);
      }
      const first = store.listInbox({ limit: 2 });
      expect(first.items.map((item) => item.threadId)).toEqual(ids.slice(0, 2));
      const second = store.listInbox({ limit: 2, before: first.nextCursor! });
      expect(second.items.map((item) => item.threadId)).toEqual(ids.slice(2, 4));
      const last = store.listInbox({ limit: 2, before: second.nextCursor! });
      expect(last).toEqual({ items: [expect.objectContaining({ threadId: ids[4] })] });
      expect(() => store.listInbox({ limit: 101 })).toThrow(expect.objectContaining({ code: "invalid_inbox_query" }));
      expect(() => store.listInbox({ before: "not a cursor" })).toThrow(expect.objectContaining({ code: "invalid_inbox_query" }));
      expect(() => store.listInbox({ before: Buffer.from("[1,2]").toString("base64url") }))
        .toThrow(expect.objectContaining({ code: "invalid_inbox_query" }));
    } finally { store.close(); }
  });

  it("records the conversation revision and the agent's explicit read watermark", async () => {
    const now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const done = reply(store, "agent-one", "Revisioned result.");
      const [item] = store.listInbox().items;
      expect(item?.revision).toBe(store.getThread(done.threadId)?.revision);
      expect(item).not.toHaveProperty("markedRead");
      store.markConversationRead(done.threadId);
      expect(store.listInbox().items[0]).toMatchObject({ markedRead: true });
      expect(JSON.stringify(store.listInbox())).not.toMatch(/logical_key|ackToken|endpoint|deliver/u);
    } finally { store.close(); }
  });

  it("holds a process-job wake reply like its push and hides a silent one", async () => {
    let now = new Date("2026-09-05T10:00:00Z");
    const store = await openStore(() => now);
    try {
      const run = (text: string, jobId: string) => {
        const thread = store.createThread("agent-one");
        const turn = store.beginTurn({ threadId: thread.id, text: "Continue", attachmentIds: [] });
        const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded", jobId });
        const input = { sourceId: "agent-one", threadId: thread.id, jobId: job.jobId, deliveryKey: job.wake.deliveryKey };
        store.upsertProcessJobCard({ ...input, processJob: job });
        store.reserveProcessJobWake(input);
        store.associateProcessJobWakeTurn(input.deliveryKey, turn.turnId, true);
        store.completeTurn(turn.turnId, text);
        return { thread, settle: () => store.completeProcessJobWake({ ...input, disposition: "steered", turnId: turn.turnId }) };
      };
      const visible = run("The fictional build finished.", "11111111-1111-4111-8111-111111111111");
      const silent = run("NOTHING_TO_REPORT", "22222222-2222-4222-8222-222222222222");
      expect(store.listInbox().items).toEqual([]);
      visible.settle();
      silent.settle();
      now = new Date("2026-09-05T10:00:10Z");
      expect(store.listInbox().items.map((item) => item.threadId)).toEqual([visible.thread.id]);
    } finally { store.close(); }
  });
});

describe("Inbox questions, index and wake repair", () => {
  const ask = (store: WebStore, threadId: string, questionIndex: number, preview: string) => store.recordAskNotification({
    interactionId: "ask-fixture", threadId, sourceId: "agent-one", title: "❓ Trip", body: `Needs your answer: ${preview}`,
    preview, questionIndex, expiresAt: "2026-08-14T08:00:00.000Z",
  });

  it("advances the revision once for a new question, never for repeats, and keeps the current question", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Plan", attachmentIds: [] });
      // The operator looked at the running conversation, and the agent marked it read, at R.
      const seen = store.getThread(thread.id)!.revision;
      store.markConversationRead(thread.id);
      expect(ask(store, thread.id, 0, "Which day?")).toMatchObject({ recorded: true });
      const [row] = store.listInbox().items;
      expect(row).toMatchObject({ kind: "question", preview: "Which day?", revision: seen + 1 });
      expect(row).not.toHaveProperty("markedRead");
      // Repeated observations: no revision move, no second row.
      expect(ask(store, thread.id, 0, "Which day?")).toMatchObject({ recorded: false });
      expect(store.getThread(thread.id)!.revision).toBe(seen + 1);
      // A partial answer moves to question two; a stale poll of question one cannot move it back.
      ask(store, thread.id, 1, "Which ferry?");
      ask(store, thread.id, 0, "Which day?");
      expect(store.listInbox().items).toEqual([expect.objectContaining({ preview: "Which ferry?", revision: seen + 1 })]);
      expect(store.getThread(thread.id)!.revision).toBe(seen + 1);
      now = new Date("2026-08-13T08:00:01.000Z");
      store.completeTurn(turn.turnId, "Booked.");
      expect(store.listInbox().items.map((item) => item.kind)).toEqual(["reply", "question"]);
    } finally { store.close(); }
  });

  it("previews an answered pre-Inbox question neutrally and re-redacts stored text", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const thread = store.createThread("agent-one");
      ask(store, thread.id, 0, "Water the herbs?");
      now = new Date("2026-08-13T08:00:01.000Z");
      const done = reply(store, "agent-one", "Fine.");
      const database = new DatabaseSync(store.paths.database);
      database.prepare("UPDATE push_events SET preview = NULL, body = 'Morgan needs your answer: Water the herbs?' WHERE kind = 'input.required'").run();
      database.prepare("UPDATE push_events SET preview = NULL, body = '| password | fictional-value |' WHERE thread_id = ?").run(done.threadId);
      database.prepare("UPDATE threads SET title = '| token | fictional-title |' WHERE id = ?").run(done.threadId);
      database.close();
      const items = store.listInbox().items;
      expect(items.find((item) => item.kind === "question")?.preview).toBe("Water the herbs?");
      expect(JSON.stringify(items)).not.toMatch(/fictional-(?:value|title)|needs your answer/iu);
    } finally { store.close(); }
  });

  it("shows neutral text for a pre-Inbox body an earlier formatter masked, and keeps ordinary history", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const question = store.createThread("agent-one");
      ask(store, question.id, 0, "Which login?");
      const at = (second: number) => { now = new Date(`2026-08-13T08:00:0${second}.000Z`); };
      at(1);
      const failed = reply(store, "agent-one", "Fine.");
      at(2);
      const answered = reply(store, "agent-one", "Fine.");
      at(3);
      const ordinary = reply(store, "agent-one", "Fine.");
      // Exact bodies the schema-50 formatter stored for a fictional table credential:
      // its mask stopped at the cell pipe and kept the next cell.
      const database = new DatabaseSync(store.paths.database);
      const legacy = database.prepare("UPDATE push_events SET preview = NULL, kind = ?, body = ? WHERE thread_id = ?");
      legacy.run("input.required", "Atlas needs your answer: | Password: [redacted] fictional-value |", question.id);
      legacy.run("run.failed", "Run stopped with an error: | token: [redacted] fictional-value |", failed.threadId);
      legacy.run("response.ready", "Field Value Password: [redacted]", answered.threadId);
      legacy.run("response.ready", "The fictional build finished.", ordinary.threadId);
      database.close();
      const items = store.listInbox().items;
      expect(JSON.stringify(items)).not.toMatch(/fictional-value|\[redacted\]/u);
      expect(items.map((item) => [item.kind, item.preview])).toEqual([
        ["reply", "The fictional build finished."],
        ["reply", "Open the conversation for details."],
        ["failure", "Open the conversation for details."],
        ["question", "Open the conversation to see the question."],
      ]);
    } finally { store.close(); }
  });

  it("indexes the same rows leanly so unread can be decided beyond the drawn page", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      for (let index = 0; index < 35; index += 1) {
        now = new Date(now.getTime() + 1_000);
        reply(store, index % 2 === 0 ? "agent-one" : "agent-two", `Fictional result ${index}`);
      }
      const index = store.listInboxIndex();
      expect(index.entries).toHaveLength(35);
      expect(index.entries.map((entry) => entry.id)).toEqual([
        ...store.listInbox({ limit: 30 }).items, ...store.listInbox({ before: store.listInbox({ limit: 30 }).nextCursor! }).items,
      ].map((item) => item.id));
      expect(Object.keys(index.entries[0]!).sort()).toEqual(["createdAt", "id", "revision", "threadId"]);
      const paged = store.listInboxIndex({ limit: 20 });
      expect(store.listInboxIndex({ limit: 20, before: paged.nextCursor! }).entries).toHaveLength(15);
      expect(() => store.listInboxIndex({ limit: 501 })).toThrow(expect.objectContaining({ code: "invalid_inbox_query" }));
    } finally { store.close(); }
  });

  it("reads held wake receipts once per page and repairs settled ones by key, never per receipt per row", async () => {
    let now = new Date("2026-09-05T10:00:00Z");
    const store = await openStore(() => now);
    try {
      // Many settled receipts and one still held: only the held one keeps its reply out.
      const database = new DatabaseSync(store.paths.database);
      const thread = store.createThread("agent-one");
      const insert = database.prepare(`INSERT INTO process_job_wake_deliveries
        (source_id, job_id, delivery_key, thread_id, state, turn_id, created_at) VALUES ('agent-one', ?, ?, ?, 'completed', NULL, ?)`);
      database.exec("BEGIN");
      for (let index = 0; index < 2_000; index += 1) insert.run(`job-${index}`, `key-${index}`, thread.id, now.toISOString());
      database.exec("COMMIT");
      const visible = reply(store, "agent-one", "The fictional build finished.");
      const heldThread = store.createThread("agent-one");
      const heldTurn = store.beginTurn({ threadId: heldThread.id, text: "Continue", attachmentIds: [] });
      const job = fakeProcessJob({ conversationId: `web:${heldThread.id}`, state: "succeeded" });
      const input = { sourceId: "agent-one", threadId: heldThread.id, jobId: job.jobId, deliveryKey: job.wake.deliveryKey };
      store.upsertProcessJobCard({ ...input, processJob: job });
      store.reserveProcessJobWake(input);
      store.associateProcessJobWakeTurn(input.deliveryKey, heldTurn.turnId);
      now = new Date("2026-09-05T10:00:01Z");
      store.completeTurn(heldTurn.turnId, "Held fictional reply.");
      expect(store.listInbox().items.map((item) => item.threadId)).toEqual([visible.threadId]);
      expect(store.listInboxIndex().entries.map((entry) => entry.threadId)).toEqual([visible.threadId]);

      const plan = (sql: string, ...values: Array<string | number | null>) =>
        (database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>).map((row) => row.detail);
      for (const [columns, withTarget] of [["e.id", false], ["e.id, e.logical_key, e.body", false], ["e.id, m.id, e.tool_call_id", true]] as const) {
        const details = plan(inboxRowsSql(columns, withTarget), now.toISOString(), null, null, null, null, 31);
        // The target is one primary-key probe per row, never a scan.
        if (withTarget) expect(details).toContainEqual(expect.stringMatching(/^SEARCH m USING INDEX \S+ \(id=\?\)( LEFT-JOIN)?$/u));
        expect(details.some((detail) => /CORRELATED/u.test(detail))).toBe(false);
        expect(details.filter((detail) => /process_job_wake_deliveries|\bj\b/u.test(detail)))
          .toEqual([expect.stringMatching(/USING COVERING INDEX process_job_wake_deliveries_held/u)]);
        expect(details).toContain("SEARCH e USING INDEX push_events_by_created (created_at>?)");
      }
      // The upgrade repair: completed receipts are listed once, each finding its event by unique key.
      const repair = plan(HIDE_VERIFIED_SILENT_WAKE_REPLIES_SQL);
      expect(repair[0]).toMatch(/^SEARCH push_events USING INDEX \S+ \(logical_key=\?\)$/u);
      expect(repair).toContain("LIST SUBQUERY 2");
      expect(repair.some((detail) => /^SCAN push_events/u.test(detail))).toBe(false);
      database.close();
    } finally { store.close(); }
  });

  it("keeps the wake receipt, transcript repair and Inbox hold in one transaction", async () => {
    let now = new Date("2026-09-05T10:00:00Z");
    const store = await openStore(() => now);
    try {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Continue", attachmentIds: [] });
      const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" });
      const input = { sourceId: "agent-one", threadId: thread.id, jobId: job.jobId, deliveryKey: job.wake.deliveryKey };
      store.upsertProcessJobCard({ ...input, processJob: job });
      store.reserveProcessJobWake(input);
      store.associateProcessJobWakeTurn(input.deliveryKey, turn.turnId);
      store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: "NOTHING_TO_REPORT" }]);
      store.completeTurn(turn.turnId, "NOTHING_TO_REPORT");
      const writer = store as unknown as { writeMessageParts: (...args: unknown[]) => unknown };
      const original = writer.writeMessageParts;
      writer.writeMessageParts = () => { throw new Error("simulated write failure"); };
      expect(() => store.completeProcessJobWake({ ...input, disposition: "steered", turnId: turn.turnId })).toThrow("simulated write failure");
      writer.writeMessageParts = original;
      now = new Date("2026-09-05T10:00:10Z");
      // Rolled back: still held, so neither the Inbox nor push can see the sentinel.
      expect(store.listInbox().items).toEqual([]);
      expect(store.claimDueWebPushDeliveries(10)).toEqual([]);
      store.completeProcessJobWake({ ...input, disposition: "steered", turnId: turn.turnId });
      expect(store.listInbox().items).toEqual([]);
    } finally { store.close(); }
  });
});

describe("Inbox message targets", () => {
  const write = (store: WebStore, sql: string, ...values: string[]) => {
    const database = new DatabaseSync(store.paths.database);
    try { database.prepare(sql).run(...values); } finally { database.close(); }
  };

  it("names each row's own message, keeps row identity separate and serves only verified targets", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      // Several notifications in ONE conversation: two replies, a failure and an interruption.
      const thread = store.createThread("agent-one");
      const first = store.beginTurn({ threadId: thread.id, text: "First", attachmentIds: [] });
      store.completeTurn(first.turnId, "The first fictional answer.");
      now = new Date("2026-08-13T08:00:01.000Z");
      const second = store.beginTurn({ threadId: thread.id, text: "Second", attachmentIds: [] });
      store.completeTurn(second.turnId, "The second fictional answer.");
      now = new Date("2026-08-13T08:00:02.000Z");
      const failed = store.beginTurn({ threadId: thread.id, text: "Third", attachmentIds: [] });
      store.failTurn(failed.turnId, { message: "Provider failed" });
      now = new Date("2026-08-13T08:00:03.000Z");
      const stopped = store.beginTurn({ threadId: thread.id, text: "Fourth", attachmentIds: [] });
      store.interruptTurn(stopped.turnId);

      const items = store.listInbox().items;
      expect(items.map((item) => [item.kind, item.messageId])).toEqual([
        ["interruption", stopped.assistantMessageId],
        ["failure", failed.assistantMessageId],
        ["reply", second.assistantMessageId],
        ["reply", first.assistantMessageId],
      ]);
      expect(new Set(items.map((item) => item.id)).size).toBe(4);
      expect(items.every((item) => item.threadId === thread.id && !("toolCallId" in item))).toBe(true);
      // The lean unread index never carries targets.
      expect(Object.keys(store.listInboxIndex().entries[0]!).sort()).toEqual(["createdAt", "id", "revision", "threadId"]);

      // A recorded target that is not a visible message of the row's own
      // conversation is dropped rather than pointing somewhere else.
      const other = reply(store, "agent-two", "Another conversation.");
      const otherMessage = store.getThreadDetail(other.threadId)!.messages.find((message) => message.role === "assistant")!.id;
      write(store, "UPDATE push_events SET message_id = ? WHERE logical_key = ?", otherMessage, `turn:${first.turnId}:terminal`);
      write(store, "UPDATE messages SET cron_suppressed = 1 WHERE id = ?", second.assistantMessageId);
      const scoped = store.listInbox().items.filter((item) => item.threadId === thread.id);
      expect(scoped.map((item) => item.messageId)).toEqual([stopped.assistantMessageId, failed.assistantMessageId, undefined, undefined]);
      expect(scoped[2]).not.toHaveProperty("messageId");
    } finally { store.close(); }
  });

  it("points a question at its turn's message and AskUser call, shared with the reply but a separate row", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Plan", attachmentIds: [] });
      const ask = (interactionId: string, origin?: { turnId: string; toolCallId: string }) => store.recordAskNotification({
        interactionId, threadId: thread.id, sourceId: "agent-one", title: "❓ Trip", body: "Needs your answer: Which day?",
        preview: "Which day?", questionIndex: 0, expiresAt: "2026-08-14T08:00:00.000Z", ...(origin === undefined ? {} : { origin }),
      });
      // First seen by a console poll, before the stream named the call: no target yet.
      ask("ask-one");
      expect(store.listInbox().items[0]).not.toHaveProperty("messageId");
      // The observed call fills it in once; a later, different claim never moves it.
      ask("ask-one", { turnId: turn.turnId, toolCallId: "call-one" });
      ask("ask-one", { turnId: turn.turnId, toolCallId: "call-other" });
      expect(store.listInbox().items[0]).toMatchObject({ messageId: turn.assistantMessageId, toolCallId: "call-one" });
      // A turn of another conversation is not this question's.
      const elsewhere = store.createThread("agent-two");
      const foreign = store.beginTurn({ threadId: elsewhere.id, text: "Other", attachmentIds: [] });
      now = new Date("2026-08-13T08:00:01.000Z");
      ask("ask-two", { turnId: foreign.turnId, toolCallId: "call-two" });
      expect(store.listInbox().items[0]).not.toHaveProperty("messageId");
      expect(store.listInbox().items[0]).not.toHaveProperty("toolCallId");

      now = new Date("2026-08-13T08:00:02.000Z");
      store.completeTurn(turn.turnId, "Booked.");
      const rows = store.listInbox().items.filter((item) => item.threadId === thread.id);
      // The reply and the question it asked share one message; they stay two rows.
      expect(rows.map((item) => [item.kind, item.messageId, item.toolCallId])).toEqual([
        ["reply", turn.assistantMessageId, undefined],
        ["question", undefined, undefined],
        ["question", turn.assistantMessageId, "call-one"],
      ]);
      expect(rows[0]!.id).not.toBe(rows[2]!.id);
    } finally { store.close(); }
  });

  it("names the message a web automation result wrote", async () => {
    const now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      const reservation = store.reserveNotification({ sourceId: "agent-one", triggerKind: "webhook", deliveryKey: "fictional-hook-1", text: "Hook result." });
      const completed = store.completeNotification(reservation);
      expect(completed.messageId).toBeDefined();
      expect(store.listInbox().items).toEqual([expect.objectContaining({
        threadId: completed.thread!.id, automation: "webhook", messageId: completed.messageId,
      })]);
    } finally { store.close(); }
  });
});

describe("Inbox question targets from durable AskUser completion", () => {
  it("links a poll-first row to the call that recorded its interaction, without a new event or delivery", async () => {
    let now = new Date("2026-08-13T08:00:00.000Z");
    const store = await openStore(() => now);
    try {
      subscribe(store, "laptop");
      const thread = store.createThread("agent-one");
      const other = store.createThread("agent-one");
      const record = (threadId: string, interactionId: string) => store.recordAskNotification({
        interactionId, threadId, sourceId: "agent-one", title: "❓ Trip", body: "Needs your answer: Which day?",
        preview: "Which day?", questionIndex: 0, expiresAt: "2026-08-14T08:00:00.000Z",
      });
      // A console poll saw the question before any watch: no call to point at yet.
      record(thread.id, "ask-quick");
      record(other.id, "ask-elsewhere");
      // Answered at once: the delivery is retired.
      store.staleWebPushEvent("ask:ask-quick", "answered");
      const deliveries = () => count(store, "SELECT COUNT(*) AS count FROM push_deliveries");
      const stale = () => count(store, "SELECT COUNT(*) AS count FROM push_deliveries WHERE status = 'stale'");
      const [beforeDeliveries, beforeStale, beforeEvents] = [deliveries(), stale(), count(store, "SELECT COUNT(*) AS count FROM push_events")];
      expect(beforeStale).toBeGreaterThan(0);

      now = new Date("2026-08-13T08:00:01.000Z");
      const turn = store.beginTurn({ threadId: thread.id, text: "Plan", attachmentIds: [] });
      store.applyStreamFrames(turn.turnId, [
        // Free text naming an interaction proves nothing.
        { kind: "append", delta: "Asked about ask-elsewhere and ask-quick." },
        { kind: "event", event: { type: "tool_call_started", id: "call-text", name: "mcp__interaction__AskUser" } },
        { kind: "event", event: { type: "tool_call_completed", id: "call-text", name: "mcp__interaction__AskUser", content: "interactionId ask-quick" } },
        { kind: "event", event: { type: "tool_call_started", id: "call-quick", name: "mcp__interaction__AskUser" } },
        { kind: "event", event: { type: "tool_call_completed", id: "call-quick", name: "mcp__interaction__AskUser",
          content: "Answered.", structuredContent: { ok: true, interactionId: "ask-quick", answered: true } } },
        // Another conversation's interaction recorded here is not that row's call.
        { kind: "event", event: { type: "tool_call_started", id: "call-foreign", name: "mcp__interaction__AskUser" } },
        { kind: "event", event: { type: "tool_call_completed", id: "call-foreign", name: "mcp__interaction__AskUser",
          content: "Answered.", structuredContent: { ok: true, interactionId: "ask-elsewhere", answered: true } } },
      ] as never);
      const byId = (threadId: string) => store.listInbox().items.find((item) => item.threadId === threadId)!;
      expect(byId(thread.id)).toMatchObject({ messageId: turn.assistantMessageId, toolCallId: "call-quick" });
      expect(byId(other.id)).not.toHaveProperty("messageId");
      expect([deliveries(), stale(), count(store, "SELECT COUNT(*) AS count FROM push_events")]).toEqual([beforeDeliveries, beforeStale, beforeEvents]);

      // A recorded target is never moved by a later completion naming the same interaction.
      now = new Date("2026-08-13T08:00:02.000Z");
      store.completeTurn(turn.turnId, "Booked.");
      const later = store.beginTurn({ threadId: thread.id, text: "Again", attachmentIds: [] });
      store.applyStreamFrames(later.turnId, [
        { kind: "event", event: { type: "tool_call_started", id: "call-again", name: "AskUser" } },
        { kind: "event", event: { type: "tool_call_completed", id: "call-again", name: "AskUser",
          structuredContent: { interactionId: "ask-quick", answered: true } } },
      ] as never);
      store.completeTurn(later.turnId, "Done.");
      expect(store.listInbox().items.find((item) => item.kind === "question" && item.threadId === thread.id))
        .toMatchObject({ messageId: turn.assistantMessageId, toolCallId: "call-quick" });
    } finally { store.close(); }
  });
});

describe("Inbox service", () => {
  it("projects a pending question only while it is awaiting an answer and announces changes", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const pendingAsk = {
      interactionId: "ask-inbox",
      message: "private framing",
      questions: [{ id: "q1", header: "Ferry", question: "Take the early ferry?", options: [{ id: "yes", label: "Yes" }], multiSelect: false }],
      answers: [],
      activeQuestionIndex: 0,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const service = await WebService.create({
      stateDir: join(base, "state"),
      discoveryIntervalMs: 0,
      purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({
        supportsAskUser: true,
        pendingAsk,
        turns: () => new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
              kind: "event",
              event: { type: "tool_call_started", id: "ask-tool", name: "mcp__mono-agent-interaction__AskUser" },
            })}\n`));
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: "finish", finalText: "Booked the early ferry." })}\n`));
              controller.close();
            }, 400);
          },
        }),
      }),
    });
    const events: WebEvent[] = [];
    service.subscribe((event) => { events.push(event); });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Plan the trip" });
      await waitFor(() => service.inbox().items.some((item) => item.awaitingAnswer === true));
      expect(service.inbox().items).toEqual([expect.objectContaining({
        kind: "question", threadId: thread.id, preview: "Take the early ferry?", awaitingAnswer: true,
      })]);
      expect(JSON.stringify(service.inbox())).not.toContain("private framing");
      await waitFor(() => events.some((event) => event.type === "inbox.changed"));
      expect(events.find((event) => event.type === "inbox.changed")).not.toHaveProperty("payload");
      expect(events.some((event) => event.type === "push.pending")).toBe(false);

      await waitFor(() => service.store.getThread(thread.id)?.runState.status === "complete");
      await waitFor(() => service.inbox().items.length === 2);
      const items = service.inbox().items;
      expect(items.map((item) => item.kind)).toEqual(["reply", "question"]);
      expect(items.some((item) => item.awaitingAnswer === true)).toBe(false);
      // Both rows open the turn's message; the question names the call that asked it.
      const message = service.store.getThreadDetail(thread.id)!.messages.find((row) => row.role === "assistant")!.id;
      expect(items.map((item) => [item.messageId, item.toolCallId])).toEqual([[message, undefined], [message, "ask-tool"]]);
    } finally {
      await service.stop();
    }
  });
});

describe("Inbox service questions", () => {
  it("shows the question still waiting after a partial answer and ignores stale polls", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const question = (id: string, text: string) => ({ id, header: id, question: text, options: [{ id: "yes", label: "Yes" }], multiSelect: false });
    const snapshot = (interactionId: string, activeQuestionIndex: number, status = "pending") => ({
      interactionId, message: "private framing", questions: [question("q1", "Take the early ferry?"), question("q2", "Book a cabin?")],
      answers: [], activeQuestionIndex, status, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    let pending: Record<string, unknown> | null = snapshot("ask-partial", 0);
    let submitted: Record<string, unknown> = { accepted: true, snapshot: snapshot("ask-partial", 1) };
    const fallback = operatorFetch({ supportsAskUser: true });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => String(url).endsWith("/ask")
      ? Response.json(init?.method === "POST" ? submitted : { ask: pending })
      : fallback(url, init)) as typeof fetch;
    const service = await WebService.create({
      stateDir: join(base, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()], fetchImpl,
    });
    const changed: string[] = [];
    service.subscribe((event) => { if (event.type === "thread.changed" && event.threadId !== undefined) changed.push(event.threadId); });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      const before = service.store.getThread(thread.id)!.revision;
      await service.pendingAsk(thread.id);
      expect(service.store.getThread(thread.id)!.revision).toBe(before + 1);
      expect(changed).toContain(thread.id);
      expect(service.inbox().items).toEqual([expect.objectContaining({ kind: "question", preview: "Take the early ferry? (1 of 2)" })]);
      // No turn of this console was observed asking it: nothing to point at.
      expect(service.inbox().items[0]).not.toHaveProperty("messageId");
      await service.submitAsk(thread.id, "ask-partial", [{ questionId: "q1", selectedOptionIds: ["yes"] }]);
      expect(service.inbox().items[0]?.preview).toBe("Book a cabin? (2 of 2)");
      // A poll that raced the answer still reports question one.
      await service.pendingAsk(thread.id);
      expect(service.inbox().items[0]?.preview).toBe("Book a cabin? (2 of 2)");
      expect(service.store.getThread(thread.id)!.revision).toBe(before + 1);

      // Answered before it was ever recorded: a late pending poll records nothing.
      submitted = { accepted: true, snapshot: snapshot("ask-fast", 0, "answered") };
      await service.submitAsk(thread.id, "ask-fast", []);
      pending = snapshot("ask-fast", 0);
      await service.pendingAsk(thread.id);
      expect(service.inbox().items).toHaveLength(1);
      expect(JSON.stringify(service.inbox())).not.toContain("private framing");
    } finally {
      await service.stop();
    }
  });
});

describe("Inbox service question provenance", () => {
  it("never binds a late poll answer to whichever call is being watched", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const snapshot = (interactionId: string) => ({
      interactionId, message: "private framing",
      questions: [{ id: "q1", header: "Ferry", question: "Take the early ferry?", options: [{ id: "yes", label: "Yes" }], multiSelect: false }],
      answers: [], activeQuestionIndex: 0, status: "pending", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    let hold: ((ask: Record<string, unknown>) => void) | undefined;
    let armed = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fallback = operatorFetch({
      supportsAskUser: true,
      turns: () => new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({
            kind: "event", event: { type: "tool_call_started", id: "call-b", name: "mcp__mono-agent-interaction__AskUser" },
          })}\n`));
        },
      }),
    });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).endsWith("/ask")) return fallback(url, init);
      if (!armed) return Response.json({ ask: null });
      armed = false;
      return Response.json({ ask: await new Promise<Record<string, unknown>>((resolve) => { hold = resolve; }) });
    }) as typeof fetch;
    const service = await WebService.create({
      stateDir: join(base, "state"), discoveryIntervalMs: 0, purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()], fetchImpl,
    });
    try {
      await service.refreshAgents();
      const thread = service.createThread("agent-one");
      await service.startTurn(thread.id, { text: "Plan the trip" });
      // Call B is being watched; its question has not appeared yet.
      await waitFor(() => service.store.activeTurn(thread.id) !== undefined && hold === undefined);
      await new Promise((resolve) => setTimeout(resolve, 150));
      // A console poll goes out and answers late, about another interaction.
      armed = true;
      let settled = false;
      const poll = service.pendingAsk(thread.id).finally(() => { settled = true; });
      await waitFor(() => hold !== undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(settled).toBe(false);
      hold!(snapshot("ask-a"));
      await poll;
      const row = service.inbox().items.find((item) => item.kind === "question")!;
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("messageId");
      expect(row).not.toHaveProperty("toolCallId");
    } finally {
      streamController?.close();
      await service.stop();
    }
  });
});

describe("Inbox route", () => {
  it("serves bounded newest-first pages and rejects malformed queries", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const handle = await startWebServer({
      port: 0,
      stateDir: join(root, "state"),
      discoveryIntervalMs: 0,
      purgeIntervalMs: 0,
      discoverImpl: async () => [fakeDiscoveredAgent()],
      fetchImpl: operatorFetch({ turns: () => `${JSON.stringify({ kind: "finish", finalText: "Fictional answer." })}\n` }),
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const created = await fetch(`${baseUrl}/api/v1/threads`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: "agent-one" }),
      });
      const threadId = ((await created.json()) as { thread: { id: string } }).thread.id;
      await fetch(`${baseUrl}/api/v1/threads/${threadId}/turns`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Ask" }),
      });
      let body: { items: Array<Record<string, unknown>> } = { items: [] };
      await waitForAsync(async () => {
        body = await (await fetch(`${baseUrl}/api/v1/inbox?limit=5`)).json() as typeof body;
        return body.items.length === 1;
      });
      expect(body.items[0]).toMatchObject({ kind: "reply", threadId, sourceId: "agent-one", preview: "Fictional answer." });
      expect(Object.keys(body.items[0]!).sort()).toEqual(["createdAt", "id", "kind", "messageId", "preview", "revision", "sourceId", "threadId", "title"]);
      const index = await (await fetch(`${baseUrl}/api/v1/inbox/index`)).json() as { entries: Array<Record<string, unknown>> };
      expect(index.entries).toEqual([expect.objectContaining({ id: body.items[0]!.id, threadId })]);
      expect((await fetch(`${baseUrl}/api/v1/inbox/index?limit=501`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/v1/inbox?limit=0`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/v1/inbox?limit=101`)).status).toBe(400);
      expect((await fetch(`${baseUrl}/api/v1/inbox?before=%%%`)).status).toBe(400);
    } finally {
      await handle.close();
    }
  });
});

async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for Inbox route.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for Inbox state.");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}
