import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { CONSOLE_TOOL_NAMES } from "../console-tools.js";
import { readWebHarnessConversations } from "../notification-client.js";
import { startWebNotificationIngress } from "../notification-ingress.js";
import { WebService } from "../service.js";
import { fakeDiscoveredAgent, operatorFetch, temporaryRoot } from "./helpers.js";

const sourceId = "agent-one";
const other = "agent-two";
const deadPid = 2_147_483_647;

async function fixture() {
  const root = await temporaryRoot();
  const stateDir = join(root, "state");
  const agent = (id: string, pid: number) => fakeDiscoveredAgent({ source: { ...fakeDiscoveredAgent().source, sourceId: id, pid } });
  const service = await WebService.create({ stateDir, discoveryIntervalMs: 0, purgeIntervalMs: 0,
    discoverImpl: async () => [agent(sourceId, process.pid), agent(other, process.pid), agent("stale", deadPid)],
    fetchImpl: operatorFetch(),
  });
  const ingress = await startWebNotificationIngress(service);
  onTestFinished(async () => {
    await ingress.stop();
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });
  const { store } = service;
  const db = (store as unknown as { database: DatabaseSync }).database;
  const chat = (id = sourceId, prompt = "Lantern workshop", reply = "The wick is ready.") => {
    const thread = store.createThread(id);
    const turn = store.beginTurn({ threadId: thread.id, text: prompt, attachmentIds: [] });
    store.completeTurn(turn.turnId, reply);
    return { id: thread.id, turn };
  };
  const call = (tool: Parameters<typeof readWebHarnessConversations>[0]["tool"], args: Record<string, unknown>, id = sourceId) =>
    readWebHarnessConversations({ sourceId: id, pid: process.pid, tool, args }, { stateDir });
  return { chat, store, db, call, ingress };
}

it("requires the owner bearer, no Origin, the live process and an exact read request", async () => {
  const { store, ingress } = await fixture();
  const { token } = JSON.parse(await readFile(store.paths.notificationIngress, "utf8"));
  const endpoint = new URL("/internal/v1/harness-conversations", ingress.url);
  const post = async (changes = {}, authorization = `Bearer ${token}`, origin?: string) => {
    const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json",
      ...(authorization ? { authorization } : {}), ...(origin ? { origin } : {}) },
    body: JSON.stringify({ sourceId, pid: process.pid, tool: "ListConversations", args: {}, ...changes }) });
    await response.body?.cancel();
    return response.status;
  };
  expect(await post()).toBe(200);
  expect(await post({}, "")).toBe(401);
  expect(await post({}, "Bearer wrong")).toBe(401);
  expect(await post({}, undefined, "https://example.invalid")).toBe(403);
  expect(await post({ pid: process.pid + 1 })).toBe(409);
  expect(await post({ sourceId: "stale", pid: deadPid })).toBe(409);
  expect(await post({ sourceId: "missing" })).toBe(409);
  for (const pid of [undefined, -1, 0, 0.5, String(process.pid)]) expect(await post({ pid })).toBe(400);
  for (const tool of [...CONSOLE_TOOL_NAMES, "History", "__proto__", "constructor", "readconversation"]) {
    if (!["ListConversations", "SearchConversations", "ReadConversation"].includes(tool)) expect(await post({ tool })).toBe(400);
  }
  for (const key of ["dated", "after", "before", "role", "sourceId"]) {
    expect(await post({ tool: "SearchConversations", args: { query: "lantern", [key]: false } })).toBe(400);
  }
  for (const changes of [{ args: { limit: 51 } }, { operationId: "unused" }, { args: [] }, { args: { archived: 1 } }]) {
    expect(await post(changes)).toBe(400);
  }
});

it("filters before list paging and title/message search, includes archives, binds cursors and never writes", async () => {
  const { chat, store, db, call } = await fixture();
  const first = chat();
  const archived = chat();
  store.patchThread(archived.id, { archived: true });
  const foreign = chat(other);
  const webhook = chat();
  const second = chat();
  const cron = chat();
  const mark = db.prepare("UPDATE threads SET trigger_kind = ? WHERE id = ?");
  mark.run("webhook", webhook.id);
  mark.run("cron", cron.id);
  store.observeExternalConversations(sourceId, "telegram", [{ key: "telegram:42:-1001:77", kind: "topic",
    chatLabel: "Lantern workshop", topicLabel: "Lamp", seenAt: "2001-01-01T00:00:00.000Z" }]);
  expect(store.listExternalConversations(sourceId, { limit: 1 })).toHaveLength(1);
  const snapshot = () => ({ threads: db.prepare("SELECT id, revision, read_revision, updated_at FROM threads ORDER BY id").all(),
    receipts: db.prepare("SELECT * FROM console_tool_operations").all(), external: db.prepare("SELECT * FROM external_tool_operations").all(),
    changes: db.prepare("SELECT total_changes() AS n").get() });
  const before = snapshot();
  const page = await call("ListConversations", { limit: 1 });
  expect(page).not.toHaveProperty("externalConversations");
  expect(page.cursor).toEqual(expect.any(String));
  const next = await call("ListConversations", { limit: 1, cursor: page.cursor });
  expect(next).not.toHaveProperty("cursor");
  const ids = (result: Record<string, unknown>) => (result.conversations as { id: string }[]).map(row => row.id);
  expect([...ids(page), ...ids(next)].sort()).toEqual([first.id, second.id].sort());
  expect(ids(await call("ListConversations", { archived: true }))).toEqual([archived.id]);
  await expect(call("ListConversations", { cursor: page.cursor }, other)).rejects.toMatchObject({ code: "invalid_page" });
  const search = await call("SearchConversations", { query: "lantern", limit: 3 });
  expect(search.truncated).toBe(false);
  expect(search).not.toHaveProperty("externalConversations");
  expect(ids(search).sort()).toEqual([first.id, second.id, archived.id].sort());
  expect(search.conversations).toContainEqual(expect.objectContaining({ id: archived.id, archived: true, titleMatch: true,
    snippet: "Lantern workshop", messageMatches: 1, readAnchorMessageId: archived.turn.userMessageId }));
  expect(await call("SearchConversations", { query: "wick", limit: 2 })).toMatchObject({ truncated: true });
  expect(ids(await call("SearchConversations", { query: "wick", limit: 3 })).sort()).toEqual(ids(search).sort());
  const read = await call("ReadConversation", { conversationId: archived.id, limit: 1 });
  expect(read).toMatchObject({ messages: [{ role: "assistant", text: "The wick is ready." }], olderCursor: expect.any(String) });
  expect(await call("ReadConversation", { conversationId: archived.id, cursor: read.olderCursor }))
    .toMatchObject({ messages: [{ id: archived.turn.userMessageId }] });
  for (const conversationId of [foreign.id, cron.id, webhook.id]) {
    await expect(call("ReadConversation", { conversationId })).rejects.toMatchObject({ code: "thread_not_found" });
  }
  for (const [conversationId, agent] of [[first.id, sourceId], [foreign.id, other]] as const) {
    await expect(call("ReadConversation", { conversationId, cursor: read.olderCursor }, agent))
      .rejects.toMatchObject({ code: "invalid_conversation_cursor" });
  }
  expect(snapshot()).toEqual(before);
});

it("fits 50 heavily tagged summaries with bounded snippets and a full 8 KiB prose page through owner ingress", async () => {
  const { chat, store, call } = await fixture();
  const tagIds = Array.from({ length: 10 }, (_, n) => store.createTag({ sourceId, name: `${n}${"灯".repeat(119)}` }).id);
  const reply = "\u0001".repeat(8192);
  for (let n = 0; n < 50; n++) {
    const { id } = chat(sourceId, `Lantern ${"灯".repeat(800)}`, reply);
    store.patchThread(id, { tagIds });
  }
  const list = await call("ListConversations", { limit: 50 });
  expect(list.conversations).toHaveLength(50);
  expect(Buffer.byteLength(JSON.stringify(list))).toBeGreaterThan(64 * 1024);
  const results = await call("SearchConversations", { query: "lantern", limit: 50 });
  const hits = results.conversations as { id: string; snippet: string }[];
  expect(hits).toHaveLength(50);
  expect(hits[0]!.snippet).toHaveLength(320);
  expect(await call("ReadConversation", { conversationId: hits[0]!.id })).toMatchObject({ messages: [{ text: reply }] });
});
