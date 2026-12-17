import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rm, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { WebAgentSummary, WebMessagePart } from "../contracts.js";
import { WebStore } from "../store.js";
import { temporaryRoot } from "./helpers.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function agent(): WebAgentSummary {
  return {
    sourceId: "agent-one", label: "Agent One", status: "online", supportsAttachments: false,
    models: [], updatedAt: "2026-01-01T00:00:00.000Z",
  } as unknown as WebAgentSummary;
}

async function storeWithMessages(count: number): Promise<{ store: WebStore; stateDir: string; ids: string[]; threads: string[] }> {
  const root = await temporaryRoot();
  cleanup.push(root);
  const stateDir = join(root, "state");
  const store = await WebStore.open({ stateDir });
  store.replaceAgents([agent()]);
  const ids: string[] = [];
  const threads: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: `question ${String(index)}`, attachmentIds: [] });
    store.completeTurn(turn.turnId, "done");
    ids.push(turn.assistantMessageId);
    threads.push(thread.id);
  }
  return { store, stateDir, ids, threads };
}

/** Rows as a pre-v47 console wrote them: whole payloads inline. */
function writeLegacyParts(stateDir: string, id: string, parts: readonly WebMessagePart[], status = "complete"): void {
  const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
  raw.prepare("UPDATE messages SET parts_json = ?, status = ? WHERE id = ?").run(JSON.stringify(parts), status, id);
  raw.close();
}

function rawRow(stateDir: string, id: string): { parts_json: string; seq: number; updated_at: string } {
  const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
  const row = raw.prepare("SELECT parts_json, seq, updated_at FROM messages WHERE id = ?").get(id) as { parts_json: string; seq: number; updated_at: string };
  raw.close();
  return row;
}

const bashOutput = "synthetic build step ok\n".repeat(1_500);

function legacyParts(): WebMessagePart[] {
  return [
    { type: "text", text: "Morgan asked for the build log." },
    { type: "tool-call", toolCallId: "bash-1", toolName: "Bash", status: "complete", args: { command: "make" }, result: bashOutput },
  ];
}

describe("tool payload storage", () => {
  it("filters legacy sealed previews and full repairs after verification, without invalidating the body identity", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    const stamp = "af".repeat(32), id = ids[0]!;
    // Use a non-delegation to mint a genuine old unfiltered seal. The seal
    // binds the message and exact body, not the presentation's tool name.
    writeLegacyParts(stateDir, id, [{ type: "tool-call", toolName: "Read", toolCallId: "old", status: "complete",
      args: { handoff: { from: stamp, remaining: ["private transfer"] }, description: bashOutput },
      result: `switchStamp: ${stamp}\n${bashOutput}` }]);
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      reopened.backfillToolPayloads();
      const [sealed] = JSON.parse(rawRow(stateDir, id).parts_json);
      expect(sealed.result.preview).toContain(stamp);
      writeLegacyParts(stateDir, id, [{ ...sealed, toolName: "AgentManage" }]);
      const part = reopened.getMessage(id)!.parts[0]!;
      expect(JSON.stringify(part)).not.toMatch(/afafafaf|private transfer|switchStamp/u);
      expect(part).toMatchObject({ result: { digest: sealed.result.digest } });
      const repair = reopened.hydrateToolPayloads(id, part);
      expect(repair).toMatchObject({ args: { description: bashOutput }, result: bashOutput });
      expect(JSON.stringify(repair)).not.toMatch(/afafafaf|private transfer|switchStamp/u);
    } finally { reopened.close(); }
  });

  it("backfills settled rows in place without bumping seq, idempotently and crash-safely", async () => {
    const { store, stateDir, ids } = await storeWithMessages(3);
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    writeLegacyParts(stateDir, ids[1]!, legacyParts(), "running");
    writeLegacyParts(stateDir, ids[2]!, legacyParts());
    store.close();

    const reopened = await WebStore.open({ stateDir });
    // Opening rewrites nothing.
    expect(rawRow(stateDir, ids[0]!).parts_json).toBe(JSON.stringify(legacyParts()));
    const before = rawRow(stateDir, ids[0]!);
    const preview = reopened.getMessage(ids[0]!);

    // A crash after bodies are durable but before the row batch commits.
    expect(() => reopened.backfillToolPayloads({ beforeCommit: () => { throw new Error("injected crash"); } })).toThrow("injected crash");
    expect(rawRow(stateDir, ids[0]!).parts_json).toBe(before.parts_json);
    expect(reopened.toolPayloadStats()).toMatchObject({ bodies: 1, references: 0 });

    let batch = reopened.backfillToolPayloads();
    expect(batch.rewritten).toBe(2);
    batch = reopened.backfillToolPayloads();
    expect(batch.done).toBe(true);
    expect(reopened.toolPayloadBackfillComplete()).toBe(true);
    const after = rawRow(stateDir, ids[0]!);
    expect(after.parts_json).toContain("$monoToolPayload");
    expect(after.seq).toBe(before.seq);
    expect(after.updated_at).toBe(before.updated_at);
    // The running row is untouched.
    expect(rawRow(stateDir, ids[1]!).parts_json).toBe(JSON.stringify(legacyParts()));
    expect(reopened.toolPayloadStats()).toMatchObject({ bodies: 1, references: 2 });

    // Stored form hydrates back to the original parts exactly.
    const message = reopened.getMessage(ids[0]!)!;
    const call = message.parts[1]!;
    expect(reopened.hydrateToolPayloads(ids[0]!, call)).toEqual(preview!.parts[1]);
    // Rerunning an independent pass writes nothing.
    expect(reopened.backfillToolPayloads({ cursor: 0 }).rewritten).toBe(0);

    // Shared body survives one delete and goes after the last one.
    const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
    raw.exec("PRAGMA foreign_keys = ON");
    raw.prepare("DELETE FROM messages WHERE id = ?").run(ids[0]!);
    expect(reopened.collectToolPayloadGarbage({ graceMs: 0, untilDone: true }).deleted).toBe(0);
    raw.prepare("DELETE FROM messages WHERE id = ?").run(ids[2]!);
    raw.close();
    expect(reopened.collectToolPayloadGarbage({ graceMs: 0, untilDone: true }).deleted).toBe(1);
    expect(reopened.toolPayloadStats()).toMatchObject({ bodies: 0, references: 0 });
    reopened.close();
  });

  it("refuses to open when references exist but the payload file is missing", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    store.backfillToolPayloads();
    store.close();
    for (const suffix of ["", "-wal", "-shm"]) await unlink(join(stateDir, `tool-payloads.sqlite${suffix}`)).catch(() => undefined);
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
  });

  it("detects a corrupt row at open with a bounded SQL check", async () => {
    for (const corrupt of ["{not json", "{\"type\":\"text\"}"]) {
      const { store, stateDir, ids } = await storeWithMessages(1);
      store.close();
      const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
      // Bypass the search trigger, which would itself refuse malformed JSON.
      raw.prepare("INSERT INTO message_search_writes(message_id) VALUES (?)").run(ids[0]!);
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(corrupt, ids[0]!);
      raw.prepare("DELETE FROM message_search_writes WHERE message_id = ?").run(ids[0]!);
      raw.close();
      await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
    }
  });

  it("externalizes once at write time and keeps the digest identity of the preview", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    expect(store.toolPayloadStats().bodies).toBe(0);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const reopened = await WebStore.open({ stateDir });
    reopened.backfillToolPayloads();
    const stored = JSON.parse(rawRow(stateDir, ids[0]!).parts_json) as Array<Record<string, unknown>>;
    expect(stored[1]!.result).toMatchObject({ $monoToolPayload: 1, digest: sha(bashOutput), chars: bashOutput.length, kind: "text" });
    reopened.close();
  });
});

function writeRawParts(stateDir: string, id: string, partsJson: string): void {
  const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
  // Bypass the search trigger, which would itself refuse malformed JSON.
  raw.prepare("INSERT INTO message_search_writes(message_id) VALUES (?)").run(id);
  raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(partsJson, id);
  raw.prepare("DELETE FROM message_search_writes WHERE message_id = ?").run(id);
  raw.close();
}

function deleteMessage(stateDir: string, id: string): void {
  const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
  raw.exec("PRAGMA foreign_keys = ON");
  raw.prepare("DELETE FROM messages WHERE id = ?").run(id);
  raw.close();
}

function clockAt(iso: string): { now: () => Date; set(next: string): void } {
  let current = new Date(iso);
  return { now: () => current, set(next: string) { current = new Date(next); } };
}

describe("tool payload storage hardening", () => {
  it("never adopts or hydrates a legacy lookalike; it stays the literal value it was", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    store.close();
    const otherBody = "a body that belongs to someone else\n".repeat(400);
    const lookalikes = [
      { $monoToolPayload: 1, digest: sha(otherBody), chars: otherBody.length, kind: "text", preview: "looks like a ref" },
      { $monoToolPayload: 1, digest: sha(otherBody), chars: otherBody.length, kind: "text", preview: "x", seal: "b".repeat(64) },
    ];
    const parts: WebMessagePart[] = [
      { type: "text", text: "Literal objects for Morgan." },
      { type: "tool-call", toolCallId: "ref-args", toolName: "Exec", status: "complete", args: lookalikes[0], result: lookalikes[1] },
      { type: "tool-call", toolCallId: "big", toolName: "Bash", status: "complete", result: bashOutput },
    ];
    writeLegacyParts(stateDir, ids[0]!, parts);
    const reopened = await WebStore.open({ stateDir });
    try {
      const before = reopened.getMessage(ids[0]!)!;
      expect(reopened.backfillToolPayloads().rewritten).toBe(1);
      const stored = JSON.parse(rawRow(stateDir, ids[0]!).parts_json) as Array<Record<string, unknown>>;
      expect(stored[1]).toEqual(parts[1]);
      expect(reopened.toolPayloadStats()).toMatchObject({ bodies: 1, references: 1 });
      const after = reopened.getMessage(ids[0]!)!;
      expect(reopened.hydrateToolPayloads(ids[0]!, after.parts[1]!)).toEqual(before.parts[1]);
      expect(reopened.hydrateToolPayloads(ids[0]!, after.parts[2]!)).toEqual(before.parts[2]);
    } finally {
      reopened.close();
    }
  });

  it("measures grace from when a body was found unreferenced, not from when it was created", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const clock = clockAt("2026-01-01T00:00:00.000Z");
    const reopened = await WebStore.open({ stateDir, clock: clock.now });
    try {
      reopened.backfillToolPayloads();
      clock.set("2026-02-01T00:00:00.000Z");
      deleteMessage(stateDir, ids[0]!);
      // A month-old body that only now lost its last reference is marked, not deleted.
      expect(reopened.collectToolPayloadGarbage()).toMatchObject({ marked: 1, deleted: 0 });
      clock.set("2026-02-01T23:00:00.000Z");
      expect(reopened.collectToolPayloadGarbage()).toMatchObject({ deleted: 0 });
      clock.set("2026-02-02T01:00:00.000Z");
      expect(reopened.collectToolPayloadGarbage()).toMatchObject({ deleted: 1 });
      expect(reopened.toolPayloadStats().bodies).toBe(0);
    } finally {
      reopened.close();
    }
  });

  it("keeps an old marked orphan that another connection reuses before committing its reference", async () => {
    const { store, stateDir, ids } = await storeWithMessages(2);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const clock = clockAt("2026-01-01T00:00:00.000Z");
    const collector = await WebStore.open({ stateDir, clock: clock.now });
    const writer = await WebStore.open({ stateDir, clock: clock.now });
    try {
      collector.backfillToolPayloads();
      deleteMessage(stateDir, ids[0]!);
      expect(collector.collectToolPayloadGarbage()).toMatchObject({ marked: 1, deleted: 0 });
      clock.set("2026-01-10T00:00:00.000Z");
      // The writer reuses the old orphan, then "crashes" before its row commits.
      writeLegacyParts(stateDir, ids[1]!, legacyParts());
      expect(() => writer.backfillToolPayloads({ beforeCommit: () => { throw new Error("injected crash"); } })).toThrow("injected crash");
      // Long past the original mark: the reuse restarted the clock, so nothing goes.
      expect(collector.collectToolPayloadGarbage()).toMatchObject({ deleted: 0 });
      expect(writer.backfillToolPayloads().rewritten).toBe(1);
      clock.set("2026-01-20T00:00:00.000Z");
      expect(collector.collectToolPayloadGarbage()).toMatchObject({ deleted: 0 });
      const message = writer.getMessage(ids[1]!)!;
      expect(writer.hydrateToolPayloads(ids[1]!, message.parts[1]!)).toMatchObject({ result: bashOutput });
    } finally {
      writer.close();
      collector.close();
    }
  });

  it("bounds online collection per call and resumes from a cursor", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const reopened = await WebStore.open({ stateDir });
    try {
      reopened.backfillToolPayloads();
      const { ToolPayloadStore } = await import("../tool-payload-store.js");
      const side = ToolPayloadStore.open(join(stateDir, "tool-payloads.sqlite"));
      const orphans = Array.from({ length: 300 }, (_, index) => `orphan ${String(index)} `.repeat(50));
      side.putMany(new Map(orphans.map((text) => [sha(text), text])), "2026-01-01T00:00:00.000Z");
      side.close();
      const first = reopened.collectToolPayloadGarbage({ maxBodies: 100 });
      expect(first.scanned).toBe(100);
      expect(reopened.collectToolPayloadGarbage({ maxBodies: 100 }).scanned).toBe(100);
      expect(reopened.collectToolPayloadGarbage({ maxBodies: 150 }).scanned).toBe(101);
      expect(reopened.toolPayloadStats().bodies).toBe(301);
    } finally {
      reopened.close();
    }
  });

  it("skips and counts a backfill row that does not parse, and moves past it", async () => {
    const { store, stateDir, ids } = await storeWithMessages(2);
    store.close();
    writeRawParts(stateDir, ids[0]!, JSON.stringify([{ type: "unknown-part", pad: "p".repeat(9_000) }]));
    writeLegacyParts(stateDir, ids[1]!, legacyParts());
    const before = rawRow(stateDir, ids[0]!).parts_json;
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.backfillToolPayloads()).toMatchObject({ skipped: 1, rewritten: 1 });
      expect(reopened.backfillToolPayloads().done).toBe(true);
      expect(rawRow(stateDir, ids[0]!).parts_json).toBe(before);
    } finally {
      reopened.close();
    }
  });

  it("accepts JSON SQLite cannot parse (deep nesting) and validates before stamping an upgrade", async () => {
    const { store, stateDir, ids } = await storeWithMessages(2);
    store.close();
    let nested: unknown = "leaf";
    for (let depth = 0; depth < 1_100; depth += 1) nested = [nested];
    writeRawParts(stateDir, ids[0]!, JSON.stringify([{ type: "tool-call", toolCallId: "deep", toolName: "Exec", status: "complete", result: nested }]));
    const deep = await WebStore.open({ stateDir });
    deep.close();
    // A genuinely corrupt row refuses the upgrade before the v47 stamp commits.
    writeRawParts(stateDir, ids[1]!, "{not json");
    const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
    raw.exec("DROP TABLE tool_payload_refs; DROP TABLE tool_payload_backfill; PRAGMA user_version = 46;");
    raw.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });
    const check = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    expect(check.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 46 });
    check.close();
  });

  it("makes a conversation row over 2 MiB readable to ReadConversation once its payload moves out", async () => {
    const { store, stateDir, ids, threads } = await storeWithMessages(2);
    store.close();
    const huge = "h".repeat(2 * 1024 * 1024 + 10);
    writeLegacyParts(stateDir, ids[0]!, [
      { type: "text", text: "Readable prose for Morgan." },
      { type: "tool-call", toolCallId: "huge", toolName: "Bash", status: "complete", result: huge },
    ]);
    const reopened = await WebStore.open({ stateDir });
    try {
      const scope = { sourceId: "agent-one", threadId: threads[1]!, turnId: "reader-turn" } as Parameters<WebStore["readConsoleConversation"]>[0];
      const read = () => JSON.stringify(reopened.readConsoleConversation(scope, { conversationId: threads[0]! }));
      expect(read()).not.toContain("Readable prose for Morgan.");
      reopened.backfillToolPayloads();
      expect(read()).toContain("Readable prose for Morgan.");
      expect(read()).not.toContain("hhhh");
    } finally {
      reopened.close();
    }
  });
});

function setKey(stateDir: string, value: string | undefined): void {
  const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
  if (value === undefined) raw.prepare("DELETE FROM settings WHERE key = 'tool_payload_seal_key_v1'").run();
  else raw.prepare("UPDATE settings SET value = ? WHERE key = 'tool_payload_seal_key_v1'").run(value);
  raw.close();
}

describe("tool payload sealing key", () => {
  async function backfilled(): Promise<{ stateDir: string; ids: string[] }> {
    const { store, stateDir, ids } = await storeWithMessages(1);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const reopened = await WebStore.open({ stateDir });
    reopened.backfillToolPayloads();
    reopened.close();
    return { stateDir, ids };
  }

  it("refuses to open references whose key is missing or malformed, naming a partial restore", async () => {
    for (const damage of [undefined, "not-a-key"]) {
      const { stateDir } = await backfilled();
      setKey(stateDir, damage);
      await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
        code: "storage_restore_incomplete",
        message: expect.stringMatching(damage === undefined ? /key is missing.*same backup/su : /key is malformed.*same backup/su),
      });
    }
  });

  it("refuses a well-formed key that does not belong with the payload file", async () => {
    const { stateDir } = await backfilled();
    setKey(stateDir, Buffer.alloc(32, 9).toString("base64url"));
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({
      code: "storage_restore_incomplete",
      message: expect.stringContaining("does not match tool-payloads.sqlite"),
    });
  });

  it("opens a matched restore of both files and hydrates its references", async () => {
    const { stateDir, ids } = await backfilled();
    const root = await temporaryRoot();
    cleanup.push(root);
    const restored = join(root, "state");
    const fresh = await WebStore.open({ stateDir: restored });
    fresh.close();
    const { copyFile } = await import("node:fs/promises");
    for (const name of ["state.sqlite", "tool-payloads.sqlite"]) {
      for (const suffix of ["-wal", "-shm"]) await rm(join(restored, `${name}${suffix}`), { force: true });
      await copyFile(join(stateDir, name), join(restored, name));
    }
    const store = await WebStore.open({ stateDir: restored });
    try {
      const message = store.getMessage(ids[0]!)!;
      expect(store.hydrateToolPayloads(ids[0]!, message.parts[1]!)).toMatchObject({ result: bashOutput });
    } finally {
      store.close();
    }
  });

  it("makes a key when none exists and nothing is sealed, and keeps the winner", async () => {
    const { store, stateDir } = await storeWithMessages(1);
    store.close();
    setKey(stateDir, undefined);
    const first = await WebStore.open({ stateDir });
    first.close();
    const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
    const key = (raw.prepare("SELECT value FROM settings WHERE key = 'tool_payload_seal_key_v1'").get() as { value: string }).value;
    raw.close();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    const second = await WebStore.open({ stateDir });
    second.close();
    const again = new DatabaseSync(join(stateDir, "state.sqlite"));
    expect(again.prepare("SELECT value FROM settings WHERE key = 'tool_payload_seal_key_v1'").get()).toEqual({ value: key });
    again.close();
  });
});

describe("tool payload collection ordering", () => {
  it("never deletes a mark in the batch that made it, even when the clock moves backwards", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const clock = clockAt("2026-03-01T00:00:00.000Z");
    const reopened = await WebStore.open({ stateDir, clock: clock.now });
    try {
      reopened.backfillToolPayloads();
      deleteMessage(stateDir, ids[0]!);
      // The clock jumps far back: a fresh mark looks older than any cutoff.
      clock.set("2025-01-01T00:00:00.000Z");
      expect(reopened.collectToolPayloadGarbage({ graceMs: 0 })).toMatchObject({ marked: 1, deleted: 0 });
      // Only a later batch, after its own completed checkpoint, may delete it.
      expect(reopened.collectToolPayloadGarbage({ graceMs: 0 })).toMatchObject({ deleted: 1, durable: true });
    } finally {
      reopened.close();
    }
  });

  it("keeps the WAL index locked across online GC and an independent read-only connection", async () => {
    const { store } = await storeWithMessages(1);
    const writer = new DatabaseSync(store.paths.database);
    try {
      writer.exec("CREATE TABLE wal_probe (value INTEGER)");
      expect(store.collectToolPayloadGarbage().durable).toBe(true);
      const status = () => writer.prepare("PRAGMA main.wal_checkpoint(NOOP)").get();
      const before = status();
      expect(before?.log).toBeGreaterThan(0);
      expect(before?.checkpointed).toBe(before?.log);

      // POSIX locks belong to the process. A second connection here wouldn't
      // notice a lost lock, but a separate process would rebuild the index,
      // resetting the backfill count while the writer still has it mapped.
      execFileSync(process.execPath, ["-e", `
        const { DatabaseSync } = require("node:sqlite");
        const reader = new DatabaseSync(process.argv[1], { readOnly: true });
        reader.prepare("SELECT count(*) FROM messages").get();
        reader.close();
      `, store.paths.database], { timeout: 5_000, stdio: "pipe" });
      expect(status()).toEqual(before);
    } finally {
      writer.close();
      store.close();
    }
  });

  it.each([
    ["pre-NOOP SQLite", "sqlite_version", "SELECT '3.50.4' AS version"],
    ["unknown SQLite version", "sqlite_version", "SELECT NULL AS version"],
    ["invalid page size", "page_size", "SELECT 513 AS page_size"],
    ["busy WAL", "wal_checkpoint(NOOP)", "SELECT 1 AS busy, 0 AS log, 0 AS checkpointed"],
    ["missing WAL", "wal_checkpoint(NOOP)", "SELECT 0 AS busy, -1 AS log, -1 AS checkpointed"],
    ["inconsistent counts", "wal_checkpoint(NOOP)", "SELECT 0 AS busy, 1 AS log, 2 AS checkpointed"],
  ] as const)("skips the online checkpoint and deletion on %s", async (_name, probe, substitute) => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    const database = (store as unknown as { database: DatabaseSync }).database;
    const prepare = database.prepare.bind(database);
    const calls = vi.spyOn(database, "prepare");
    try {
      writeLegacyParts(stateDir, ids[0]!, legacyParts());
      store.backfillToolPayloads();
      deleteMessage(stateDir, ids[0]!);
      expect(store.collectToolPayloadGarbage({ graceMs: 0 }).marked).toBe(1);

      calls.mockClear();
      calls.mockImplementation((sql) => prepare(sql.includes(probe) ? substitute : sql));
      expect(store.collectToolPayloadGarbage({ graceMs: 0 })).toMatchObject({ deleted: 0, durable: false, walGuardBytes: -1 });
      expect(calls).not.toHaveBeenCalledWith(expect.stringMatching(/wal_checkpoint\(PASSIVE\)/iu));
      if (probe === "sqlite_version") expect(calls).not.toHaveBeenCalledWith(expect.stringMatching(/wal_checkpoint/iu));
      // Offline compaction still checkpoints and can collect the marked body.
      expect(store.collectToolPayloadGarbage({ graceMs: 0, untilDone: true })).toMatchObject({ deleted: 1, durable: true });
    } finally {
      calls.mockRestore();
      store.close();
    }
  });

  it("guards on uncheckpointed WAL content, so a high-water WAL file stops blocking deletion once checkpointed", async () => {
    const { store, stateDir, ids } = await storeWithMessages(1);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const reopened = await WebStore.open({ stateDir });
    const writer = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      reopened.backfillToolPayloads();
      deleteMessage(stateDir, ids[0]!);
      expect(reopened.collectToolPayloadGarbage({ graceMs: 0 })).toMatchObject({ marked: 1, deleted: 0, durable: true });
      // One burst leaves ~72 MiB uncheckpointed (no auto-checkpoint on this writer).
      writer.exec(`PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE burst (data BLOB);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 72)
        INSERT INTO burst SELECT randomblob(1048576) FROM n;
        DROP TABLE burst;`);
      const before = writer.prepare("PRAGMA main.wal_checkpoint(NOOP)").get()!;
      const pageSize = Number(writer.prepare("PRAGMA main.page_size").get()!.page_size);
      const skipped = reopened.collectToolPayloadGarbage({ graceMs: 0 });
      expect(skipped).toMatchObject({ deleted: 0, durable: false });
      expect(skipped.walGuardBytes).toBeGreaterThan(64 * 1024 * 1024);
      expect(skipped.walGuardBytes).toBe((Number(before.log) - Number(before.checkpointed)) * (pageSize + 24));
      expect(writer.prepare("PRAGMA main.wal_checkpoint(NOOP)").get()).toEqual(before);
      // The burst is checkpointed, but the -wal file keeps its high-water size.
      writer.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      expect((await stat(join(stateDir, "state.sqlite-wal"))).size).toBeGreaterThan(64 * 1024 * 1024);
      const resumed = reopened.collectToolPayloadGarbage({ graceMs: 0 });
      expect(resumed).toMatchObject({ deleted: 1, durable: true });
      expect(resumed.walGuardBytes).toBeUndefined();
    } finally {
      writer.close();
      reopened.close();
    }
  });

  it("lets a partial checkpoint (a reader pinning WAL frames) authorize nothing", async () => {
    const { store, stateDir, ids } = await storeWithMessages(2);
    store.close();
    writeLegacyParts(stateDir, ids[0]!, legacyParts());
    const clock = clockAt("2026-03-01T00:00:00.000Z");
    const reopened = await WebStore.open({ stateDir, clock: clock.now });
    const reader = new DatabaseSync(join(stateDir, "state.sqlite"));
    try {
      reopened.backfillToolPayloads();
      deleteMessage(stateDir, ids[0]!);
      expect(reopened.collectToolPayloadGarbage()).toMatchObject({ marked: 1, deleted: 0 });
      clock.set("2026-03-03T00:00:00.000Z");
      // A reader holds a snapshot, then a later commit adds WAL frames it pins.
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM messages").get();
      writeLegacyParts(stateDir, ids[1]!, [{ type: "text", text: "a later write" }]);
      expect(reopened.collectToolPayloadGarbage()).toMatchObject({ deleted: 0, durable: false });
      reader.exec("COMMIT");
      expect(reopened.collectToolPayloadGarbage()).toMatchObject({ deleted: 1, durable: true });
    } finally {
      if (reader.isTransaction) reader.exec("ROLLBACK");
      reader.close();
      reopened.close();
    }
  });
});
