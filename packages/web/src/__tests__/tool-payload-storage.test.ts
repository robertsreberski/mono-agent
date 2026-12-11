import { createHash } from "node:crypto";
import { rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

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
    expect(reopened.hydrateToolPayloads(call)).toEqual(preview!.parts[1]);
    // Rerunning an independent pass writes nothing.
    expect(reopened.backfillToolPayloads({ cursor: 0 }).rewritten).toBe(0);

    // Shared body survives one delete and goes after the last one.
    const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
    raw.exec("PRAGMA foreign_keys = ON");
    raw.prepare("DELETE FROM messages WHERE id = ?").run(ids[0]!);
    expect(reopened.collectToolPayloadGarbage({ graceMs: 0 }).deleted).toBe(0);
    raw.prepare("DELETE FROM messages WHERE id = ?").run(ids[2]!);
    raw.close();
    expect(reopened.collectToolPayloadGarbage({ graceMs: 0 }).deleted).toBe(1);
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
