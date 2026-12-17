import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WEB_STORAGE_SCHEMA_VERSION } from "../store-migrations.js";
import { WebStore } from "../store.js";
import type { WebAgentSummary } from "../contracts.js";
import * as costs from "../message-cost.js";
import { fakeProcessJob } from "./helpers.js";

interface FixtureResources {
  roots: string[];
  stores: WebStore[];
}
const defaultFixtures: FixtureResources = { roots: [], stores: [] };
async function disposeFixtures({ roots, stores }: FixtureResources) {
  for (const s of stores.splice(0)) s.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
}
afterEach(async () => { await disposeFixtures(defaultFixtures); vi.restoreAllMocks(); });
const query = { from: "2026-10-01T00:00:00.000Z", to: "2026-11-01T00:00:00.000Z", bucket: "day" as const, timeZone: "UTC" };
const agent = (id: string): WebAgentSummary => ({ sourceId: id, label: "Fictional agent", status: "offline", supportsAttachments: false, updatedAt: query.from,
  runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } } });
async function fixture({ roots, stores }: FixtureResources = defaultFixtures) {
  const cache = new URL("../../node_modules/.cache/", import.meta.url).pathname;
  await mkdir(cache, { recursive: true }); const root = await mkdtemp(join(cache, "usage-analytics-")); roots.push(root);
  const stateDir = join(root, "state");
  const store = await WebStore.open({ stateDir, clock: () => new Date("2026-10-25T12:00:00Z") }); stores.push(store);
  store.replaceAgents([agent("fictional"), agent("another")]);
  const first = store.createThread("fictional"), archived = store.createThread("fictional"), other = store.createThread("another");
  const project = store.createProject({ sourceId: "fictional", name: "Fictional seed catalog" });
  const db = new DatabaseSync(join(stateDir, "state.sqlite"));
  try {
    db.prepare("UPDATE threads SET project_id=? WHERE id IN (?,?)").run(project.id, first.id, archived.id);
    db.prepare("UPDATE threads SET archived_at=? WHERE id=?").run(query.from, archived.id);
  } catch (error) {
    db.close();
    throw error;
  }
  let id = 0;
  function append(thread: string, price: number, at = "2026-10-25T12:00:00.000Z", role = "assistant") {
    const message = `fictional-message-${id++}`;
    const parts = [{ type: "telemetry", event: "usage_update", data: { model: "fictional:swift", cumulativeUsd: price, tokens: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5 } } }];
    db.prepare("INSERT INTO messages(id,thread_id,role,parts_json,created_at,updated_at,status) VALUES(?,?,?,?,?,?,?)").run(message, thread, role, JSON.stringify(parts), at, at, "complete");
    return message;
  }
  return { store, db, root: stateDir, first, archived, other, project, append };
}

describe("indexed usage analytics store", () => {
  it("includes archived/source-bound background rows, respects half-open bounds and agrees with project month", async () => {
    const f = await fixture();
    try {
      f.append(f.first.id, 1); f.append(f.archived.id, 2); f.append(f.other.id, 50);
      f.append(f.first.id, 100, query.to); // exclusive upper bound
      f.append(f.first.id, 70, "2026-09-30T23:59:59.999Z");
      // A silent cron-style assistant row is still accounting, not transcript visibility.
      const silent = f.append(f.first.id, 0.5); f.db.prepare("UPDATE messages SET cron_suppressed=1 WHERE id=?").run(silent);
      const analytics = await f.store.usageAnalytics("fictional", query);
      expect(analytics.total.costUsd).toBe(3.5); expect(analytics.coverage.messages).toBe(3);
      expect(analytics.topConversations).toHaveLength(2);
      const comparable = analytics.topProjects[0]!.projectSummaryUsage;
      expect(comparable.costUsd).toBe(f.store.getProject(f.project.id)!.monthUsd);
      expect(comparable.costUsd).toBe(1.5); expect(analytics.topProjects[0]?.usage.costUsd).toBe(3.5);
      f.db.prepare("DELETE FROM messages WHERE thread_id=?").run(f.archived.id);
      expect((await f.store.usageAnalytics("fictional", query)).total.costUsd).toBe(1.5);
    } finally { f.db.close(); }
  });
  it("agrees with the project month on detached jobs, unknown floors and archived members", async () => {
    const f = await fixture();
    try {
      let inserted = 0;
      const insert = (thread: string, parts: unknown[]) => f.db.prepare("INSERT INTO messages(id,thread_id,role,parts_json,created_at,updated_at,status) VALUES(?,?,'assistant',?,?,?,'complete')")
        .run(`atlas-${String(++inserted)}`, thread, JSON.stringify(parts), "2026-10-25T12:00:00.000Z", "2026-10-25T12:00:00.000Z");
      f.append(f.first.id, 1); f.append(f.archived.id, 2);
      const job = { ...fakeProcessJob({ conversationId: `web:${f.first.id}`, state: "succeeded", jobId: "77777777-7777-4777-8777-777777777777" }),
        tool: "Agent" as const, kind: "internal" as const, instanceId: "atlas-helper", childStillBusy: false,
        subagentProgress: { revision: 1, profile: "Atlas helper", toolCalls: 0, failedCalls: 0, recent: [], costUsd: 2 } };
      f.store.upsertProcessJobCard({ sourceId: "fictional", threadId: f.first.id, processJob: job, deliveryKey: job.wake.deliveryKey });
      let analytics = await f.store.usageAnalytics("fictional", query);
      expect(analytics.topProjects[0]?.projectSummaryUsage.costUsd).toBe(3);
      expect(analytics.topProjects[0]?.projectSummaryUsage.costUsd).toBe(f.store.getProject(f.project.id)!.monthUsd);
      expect(analytics.topProjects[0]?.usage.costUsd).toBe(5);
      insert(f.first.id, [{ type: "subagent", name: "Atlas helper", toolCallId: "atlas-floor", status: "complete", calls: [], costUsd: 0.5, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }]);
      analytics = await f.store.usageAnalytics("fictional", query);
      expect(analytics.topProjects[0]?.projectSummaryUsage).toMatchObject({ costUsd: null, knownCostUsd: 3.5 });
      expect(f.store.getProject(f.project.id)).toMatchObject({ monthUsd: null, monthKnownUsd: 3.5 });
      expect(analytics.topProjects[0]?.usage).toMatchObject({ costUsd: 5.5, costPartial: true });
    } finally { f.db.close(); }
  });
  it("shares memo parsing with thread usage and invalidates on message seq change/reinsertion", async () => {
    const f = await fixture(), spy = vi.spyOn(costs, "messageUsageRollup");
    try {
      const id = f.append(f.first.id, 1);
      await f.store.threadUsage(f.first.id); expect(spy).toHaveBeenCalledTimes(1);
      expect((await f.store.usageAnalytics("fictional", query)).total.costUsd).toBe(1); expect(spy).toHaveBeenCalledTimes(1);
      f.db.prepare("UPDATE messages SET parts_json=?,seq=seq+1 WHERE id=?").run(JSON.stringify([{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 3 } }]), id);
      expect((await f.store.usageAnalytics("fictional", query)).total.costUsd).toBe(3); expect(spy).toHaveBeenCalledTimes(2);
      // Keep another row above the deleted rowid, just like retained cron history.
      f.append(f.first.id, 0);
      f.db.prepare("DELETE FROM messages WHERE id=?").run(id);
      f.db.prepare("INSERT INTO messages(id,thread_id,role,parts_json,created_at,updated_at,status) VALUES(?,?,'assistant',?,?,?,'complete')")
        .run(id, f.first.id, JSON.stringify([{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 5 } }]), "2026-10-25T12:00:00.000Z", "2026-10-25T12:00:00.000Z");
      expect((await f.store.usageAnalytics("fictional", query)).total.costUsd).toBe(5);
      expect((f.store as unknown as { usageMemo: Map<string, unknown> }).usageMemo.size).toBeLessThanOrEqual(20_000);
    } finally { f.db.close(); }
  });
  it("uses the source/thread date index and migrates its required postcondition", async () => {
    const f = await fixture();
    try {
      const plan = f.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM messages WHERE thread_id=? AND created_at>=? AND created_at<? ORDER BY created_at,id LIMIT 100001").all(f.first.id, query.from, query.to);
      expect(JSON.stringify(plan)).toContain("messages_usage_range");
      const scoped = f.db.prepare(`EXPLAIN QUERY PLAN WITH candidate AS MATERIALIZED (
        SELECT m.id FROM threads t JOIN messages m ON m.thread_id=t.id WHERE t.source_id=? AND m.created_at>=? AND m.created_at<?
        ORDER BY m.created_at,m.id LIMIT 100001
      ) SELECT m.id FROM candidate c JOIN messages m ON m.id=c.id`).all("fictional", query.from, query.to);
      expect(JSON.stringify(scoped)).toContain("COVERING INDEX messages_usage_range");
      f.store.close(); f.db.exec("DROP INDEX messages_usage_range; PRAGMA user_version=43");
      const reopened = await WebStore.open({ stateDir: f.root }); defaultFixtures.stores.push(reopened);
      expect(f.db.prepare("SELECT name FROM sqlite_master WHERE name='messages_usage_range'").get()).toBeTruthy();
      expect((f.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(WEB_STORAGE_SCHEMA_VERSION);
    } finally { f.db.close(); }
  });
  it("rejects invalid zones/ranges and aborted queries", async () => {
    const f = await fixture();
    try {
      await expect(f.store.usageAnalytics("fictional", { ...query, timeZone: "fictional/no-zone" })).rejects.toMatchObject({ code: "invalid_usage_range" });
      const controller = new AbortController(); controller.abort();
      await expect(f.store.usageAnalytics("fictional", query, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    } finally { f.db.close(); }
  });
  describe("refuses over-budget rows/bytes instead of presenting incomplete top rankings", () => {
    function testBudget(name: string, seed: (db: DatabaseSync, threadId: string) => void) {
      describe(name, () => {
        const owned: FixtureResources = { roots: [], stores: [] };
        let setup: Promise<WebStore>;
        // Bulk SQLite writes have their own deadline, separate from the 20s query check.
        beforeEach(async ({ signal }) => {
          setup = fixture(owned).then(({ db, first, store }) => {
            try {
              signal.throwIfAborted();
              seed(db, first.id);
              return store;
            } finally { db.close(); }
          });
          await setup;
        }, 60_000);
        afterEach(async () => {
          // A hook timeout need not stop an in-flight open. Wait before closing or removing its files.
          await setup?.catch(() => undefined);
          await disposeFixtures(owned);
        });

        it("rejects before reading message rollups", async ({ signal }) => {
          const store = await setup;
          // The rollup reader's deadline uses the same error; require the size preflight instead.
          const readRollups = vi.spyOn(store as unknown as { readUsageRollups(): Promise<unknown> }, "readUsageRollups");
          await expect(store.usageAnalytics("fictional", query, signal)).rejects.toMatchObject({ code: "usage_range_too_large", status: 413 });
          expect(readRollups).not.toHaveBeenCalled();
        }, 20_000);
      });
    }

    testBudget("rejects 65 large messages that exceed the byte limit alone", (db, threadId) => {
      const partsJson = JSON.stringify([{ type: "text", text: "x".repeat(1024 * 1024) }]);
      const at = "2026-10-25T12:00:00.000Z";
      const insert = db.prepare(`INSERT INTO messages(id,thread_id,role,parts_json,created_at,updated_at,status)
        VALUES(?,?,'assistant',?,?,?,'running')`);
      db.exec("BEGIN");
      for (let i = 0; i < 65; i++) insert.run(`large-${i}`, threadId, partsJson, at, at);
      db.exec("COMMIT");
    });

    testBudget("rejects 100001 small messages that exceed the row limit alone", (db, threadId) => {
      db.prepare(`INSERT INTO messages(id,thread_id,role,parts_json,created_at,updated_at,status)
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<100001)
        SELECT 'row-'||i,?,'assistant','[]','2026-10-25T12:00:00.000Z','2026-10-25T12:00:00.000Z','running' FROM n`).run(threadId);
    });
  });
});

it("keeps NUL-bearing conversation and project labels in usage analytics", async () => {
  const f = await fixture(), text = "before\u0000after é 🐈\u0000tail";
  try {
    f.store.patchThread(f.first.id, { title: text });
    f.store.patchProject(f.project.id, { name: text });
    f.append(f.first.id, 1);
    const analytics = await f.store.usageAnalytics("fictional", query);
    expect(analytics.topConversations[0]?.title).toBe(text);
    expect(JSON.stringify(analytics.topProjects)).toContain(JSON.stringify(text).slice(1, -1));
  } finally { f.db.close(); }
});
