import { createHash } from "node:crypto";
import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { compactWebState } from "../compact.js";
import type { WebAgentSummary } from "../contracts.js";
import { startWebServer, type WebServerHandle } from "../server.js";
import { WebStore } from "../store.js";
import { WEB_STORAGE_SCHEMA_VERSION } from "../store-migrations.js";
import { seedV46ToolPayloads, type V46ToolPayloadFixture } from "./fixtures/storage-layouts.js";
import { fakeDiscoveredAgent, operatorFetch, temporaryRoot } from "./helpers.js";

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

/** A v46 state directory holding every payload shape inline. */
async function v46State(): Promise<{ stateDir: string; fixture: V46ToolPayloadFixture }> {
  const root = await temporaryRoot("web-payload-migration-");
  cleanup.push(root);
  const stateDir = join(root, "state");
  const store = await WebStore.open({ stateDir });
  store.replaceAgents([agent()]);
  const a = store.createThread("agent-one");
  const b = store.createThread("agent-one");
  const message = (threadId: string, text: string) => {
    const turn = store.beginTurn({ threadId, text, attachmentIds: [] });
    store.completeTurn(turn.turnId, "done");
    return turn.assistantMessageId;
  };
  const messages = {
    media: message(a.id, "chart please"),
    delegation: message(a.id, "review please"),
    running: message(a.id, "keep going"),
    sharedA: message(a.id, "report please"),
    sharedB: message(b.id, "report again"),
  };
  store.close();
  for (const suffix of ["", "-wal", "-shm"]) await rm(join(stateDir, `tool-payloads.sqlite${suffix}`), { force: true });
  const database = new DatabaseSync(join(stateDir, "state.sqlite"));
  database.exec("PRAGMA foreign_keys = ON");
  const fixture = seedV46ToolPayloads(database, { threads: { a: a.id, b: b.id }, messages });
  database.close();
  return { stateDir, fixture };
}

function rows(stateDir: string): Map<string, { parts_json: string; seq: number; updated_at: string; status: string }> {
  const database = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
  try {
    const all = database.prepare("SELECT id, parts_json, seq, updated_at, status FROM messages ORDER BY rowid").all() as Array<{ id: string; parts_json: string; seq: number; updated_at: string; status: string }>;
    return new Map(all.map(({ id, ...row }) => [id, row]));
  } finally {
    database.close();
  }
}

function userVersion(stateDir: string): number {
  const database = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
  try {
    return (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    database.close();
  }
}

async function withServer<T>(stateDir: string, read: (baseUrl: string) => Promise<T>): Promise<T> {
  const handle: WebServerHandle = await startWebServer({
    port: 0, stateDir, discoveryIntervalMs: 0, purgeIntervalMs: 0, toolPayloadBackfillIntervalMs: 0,
    discoverImpl: async () => [fakeDiscoveredAgent()], fetchImpl: operatorFetch(),
  });
  try {
    return await read(`http://127.0.0.1:${String(handle.port)}`);
  } finally {
    await handle.stop();
  }
}

/** Everything a console can read about the fixture, as served. */
async function wireSnapshot(stateDir: string, fixture: V46ToolPayloadFixture): Promise<Record<string, unknown>> {
  return withServer(stateDir, async (baseUrl) => {
    const get = async (path: string) => {
      const response = await fetch(`${baseUrl}${path}`);
      return { status: response.status, body: await response.json() as unknown };
    };
    const snapshot: Record<string, unknown> = {};
    for (const thread of [fixture.threads.a, fixture.threads.b]) {
      for (const path of [`/api/v1/threads/${thread}/messages?limit=30`, `/api/v1/threads/${thread}/messages?limit=30&full=1`]) {
        snapshot[path] = await get(path);
      }
    }
    for (const [name, id] of Object.entries(fixture.messages)) {
      const thread = name === "sharedB" ? fixture.threads.b : fixture.threads.a;
      snapshot[`message:${name}`] = await get(`/api/v1/threads/${thread}/messages/${id}`);
      snapshot[`message-full:${name}`] = await get(`/api/v1/threads/${thread}/messages/${id}?full=1`);
    }
    for (const [message, call] of fixture.toolCallIds) {
      const thread = message === fixture.messages.sharedB ? fixture.threads.b : fixture.threads.a;
      snapshot[`tool:${call}`] = await get(`/api/v1/threads/${thread}/messages/${message}/tool-calls/${call}`);
    }
    snapshot.search = await get("/api/v1/threads/search?sourceId=agent-one&q=Morgan");
    return snapshot;
  });
}

function stripVolatile(snapshot: Record<string, unknown>): unknown {
  // Reply capabilities are minted per read; nothing in this fixture carries one.
  return JSON.parse(JSON.stringify(snapshot)) as unknown;
}

describe("v46 → v47 tool payload migration", () => {
  it("opens byte-identically, backfills to the same wire, converges after a crash, collects shared bodies and compacts", async () => {
    const { stateDir, fixture } = await v46State();
    const legacy = rows(stateDir);

    // ── Open: current schema, no row rewritten, an empty payload file.
    const opened = await WebStore.open({ stateDir });
    expect(opened.toolPayloadStats()).toEqual({ bodies: 0, storedBytes: 0, references: 0 });
    opened.close();
    expect(userVersion(stateDir)).toBe(WEB_STORAGE_SCHEMA_VERSION);
    const atOpen = rows(stateDir);
    for (const [id, row] of legacy) expect(atOpen.get(id)?.parts_json).toBe(row.parts_json);

    const before = stripVolatile(await wireSnapshot(stateDir, fixture));
    const served = before as Record<string, { status: number; body: Record<string, unknown> }>;
    expect(served["tool:read-image"]!.status).toBe(200);
    expect((served["tool:read-image"]!.body.part as { result: unknown }).result).toEqual({ type: "image", data: fixture.bodies.image, mimeType: "image/png" });
    expect((served.search as { status: number }).status).toBe(200);

    // ── Crash after bodies are durable, before the row batch commits.
    const store = await WebStore.open({ stateDir });
    expect(() => store.backfillToolPayloads({ beforeCommit: () => { throw new Error("injected crash"); } })).toThrow("injected crash");
    expect(rows(stateDir)).toEqual(atOpen);
    const orphanBodies = store.toolPayloadStats();
    expect(orphanBodies.references).toBe(0);
    expect(orphanBodies.bodies).toBeGreaterThan(0);
    // The rerun reuses those bodies and converges.
    let rewritten = 0;
    for (;;) {
      const batch = store.backfillToolPayloads({ maxRows: 2 });
      rewritten += batch.rewritten;
      if (batch.done) break;
    }
    expect(rewritten).toBe(4);
    const backfilled = rows(stateDir);
    // Idempotent: another full pass writes nothing.
    expect(store.backfillToolPayloads({ cursor: 0 }).rewritten).toBe(0);
    expect(rows(stateDir)).toEqual(backfilled);
    store.close();

    for (const [id, row] of backfilled) {
      const old = atOpen.get(id)!;
      expect({ seq: row.seq, updated_at: row.updated_at, status: row.status }).toEqual({ seq: old.seq, updated_at: old.updated_at, status: old.status });
    }
    const stored = (name: keyof V46ToolPayloadFixture["messages"]) => backfilled.get(fixture.messages[name])!.parts_json;
    expect(stored("media")).toContain("$monoToolPayload");
    expect(stored("media").length).toBeLessThan(4 * 4_096 + 2_000);
    // The nested child and the stalled call of a settled message moved; AskUser did not.
    const delegation = JSON.parse(stored("delegation")) as Array<Record<string, unknown>>;
    expect(((delegation[1]!.calls as Array<Record<string, unknown>>)[0]!.result as Record<string, unknown>).$monoToolPayload).toBe(1);
    expect((delegation[2]!.args as Record<string, unknown>).$monoToolPayload).toBeUndefined();
    expect((delegation[3]!.result as Record<string, unknown>).$monoToolPayload).toBe(1);
    // Running rows are skipped.
    expect(stored("running")).toBe(atOpen.get(fixture.messages.running)!.parts_json);
    expect(stored("sharedA")).toContain(sha(fixture.bodies.shared));
    expect(stored("sharedB")).toContain(sha(fixture.bodies.shared));

    expect(stripVolatile(await wireSnapshot(stateDir, fixture))).toEqual(before);

    // ── Compaction: refuses on low space without touching anything, then shrinks.
    const sizeBefore = (await lstat(join(stateDir, "state.sqlite"))).size;
    await expect(compactWebState({ stateDir, freeSpaceImpl: async () => 1024 })).rejects.toMatchObject({ code: "insufficient_space" });
    expect(rows(stateDir)).toEqual(backfilled);
    const dry = await compactWebState({ stateDir, dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, schemaVersion: WEB_STORAGE_SCHEMA_VERSION });
    const compacted = await compactWebState({ stateDir });
    expect(compacted.after!.stateBytes).toBeLessThan(sizeBefore);
    expect(compacted.after!.stateBytes).toBeLessThan(compacted.before.stateBytes);
    // About 350 KB of payload text left the rows; previews keep ~30 KB of it.
    expect((await lstat(join(stateDir, "state.sqlite"))).size).toBeLessThan(sizeBefore - 250 * 1024);
    expect(rows(stateDir)).toEqual(backfilled);
    expect(stripVolatile(await wireSnapshot(stateDir, fixture))).toEqual(before);

    // ── Shared bodies survive until the last thread naming them is deleted.
    const final = await WebStore.open({ stateDir });
    try {
      const sharedDigest = sha(fixture.bodies.shared);
      final.patchThread(fixture.threads.b, { archived: true });
      await final.deleteArchivedThread(fixture.threads.b);
      final.collectToolPayloadGarbage({ graceMs: 0, untilDone: true });
      const sharedRef = JSON.parse(stored("sharedA"))[1].result;
      expect(final.hydrateToolPayloads(fixture.messages.sharedA, { type: "tool-call", toolCallId: "probe", toolName: "Bash", status: "complete",
        result: sharedRef })).toMatchObject({ result: fixture.bodies.shared });
      final.patchThread(fixture.threads.a, { archived: true });
      await final.deleteArchivedThread(fixture.threads.a);
      expect(final.collectToolPayloadGarbage({ graceMs: 0, untilDone: true }).deleted).toBeGreaterThan(0);
      expect(final.toolPayloadStats()).toMatchObject({ bodies: 0, references: 0 });
      expect(sharedRef.digest).toBe(sharedDigest);
      expect(() => final.hydrateToolPayloads(fixture.messages.sharedA, { type: "tool-call", toolCallId: "probe", toolName: "Bash", status: "complete",
        result: sharedRef })).toThrow(expect.objectContaining({ code: "tool_payload_unavailable" }));
    } finally {
      final.close();
    }
  }, 60_000);

  it("refuses compaction while the service holds the state lease", async () => {
    const { stateDir } = await v46State();
    await withServer(stateDir, async () => {
      await expect(compactWebState({ stateDir })).rejects.toMatchObject({ code: "web_service_running" });
    });
  }, 30_000);
});
