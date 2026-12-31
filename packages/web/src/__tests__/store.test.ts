import { formatInboxPreview, formatNotification } from "../notification-format.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_AGENT_REPLY_PARTS,
  manualCompactionReasons, parseProcessJobProjection,
  type AgentReplyPart,
  type AgentStreamWireFrame,
  type ProcessJobProjection,
} from "@mono-agent/contracts";

import type {
  WebAgentSummary,
  WebMessage,
  WebMessageDelta,
  WebMessageDeltaOp,
  WebMessagePart,
} from "../contracts.js";
import {
  WEB_SEARCH_HIGHLIGHT_CLOSE,
  WEB_SEARCH_HIGHLIGHT_OPEN,
  WEB_THREAD_SEARCH_MAX,
  WEB_THREAD_SEARCH_MIN_QUERY,
  WebStore,
  INTERRUPTED_QUESTION_NOTE,
  applyDeltaOps,
  diffParts,
  type StoredTurnFinish,
} from "../store.js";
import { compactionFailureDetail, compactionReasonLabels } from "../../webapp/src/manual-compaction.js";
// Exercise the actual turn selector and store together, without a provider or
// a substitute runtime. This source import intentionally adds no public API.
import { finalReplyText } from "../../../turn/src/execution/pi/reply-text.js";
import { WebConsoleError } from "../errors.js";
import { WEB_STORAGE_SCHEMA_VERSION } from "../store-migrations.js";
import { fakeProcessJob, temporaryRoot, pendingParentInterruptions } from "./helpers.js";
import { browserCostWire, normalizeBrowserCosts } from "../cost-wire.js";
import { messageUsageRollup } from "../message-cost.js";
import { runActivityFromParts } from "../run-activity.js";
// The console replays these same vectors, so they live where both suites can
// take them verbatim rather than each inventing its own reading of an op.
import { MESSAGE_DELTA_VECTORS } from "../../webapp/src/test/message-delta-vectors.js";

const cleanup: string[] = [];

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(cleanup.splice(0).map(async (path) => rm(path, { recursive: true, force: true })));
});

function agent(sourceId = "agent-one", supportsAttachments = true): WebAgentSummary {
  return {
    sourceId,
    label: sourceId,
    status: "online",
    health: "running",
    supportsAttachments,
    models: ["provider/default"],
    defaultModel: "provider/default",
    efforts: ["low", "high"],
    modelOptions: { "provider/default": { effortLevels: ["low", "high"] } },
    runSettings: {
      config: { model: "provider/default" },
      override: null,
      effective: { model: "provider/default", modelSource: "config", effortSource: "config" },
    },
    updatedAt: "2026-07-17T09:00:00.000Z",
  };
}

/**
 * How many statements one read asks the connection to RUN.
 *
 * Count what the connection is actually asked to run, not what it is asked to
 * compile: a reader that prepares once and executes per row is the shape a
 * listing is not allowed to have.
 */
function measureStatements<T>(store: WebStore, read: () => T): { statements: number; value: T } {
  let statements = 0;
  const holder = store as unknown as { database: DatabaseSync };
  const real = holder.database;
  holder.database = new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (typeof value !== "function") return value;
      if (property !== "prepare") return value.bind(target);
      return (sql: string) => {
        const statement = (value as (text: string) => object).call(target, sql);
        return new Proxy(statement, {
          get(inner, method) {
            const run = Reflect.get(inner, method) as unknown;
            if (typeof run !== "function") return run;
            return (...args: unknown[]) => {
              if (method === "get" || method === "all" || method === "run" || method === "iterate") {
                statements += 1;
              }
              return (run as (...values: unknown[]) => unknown).apply(inner, args);
            };
          },
        });
      };
    },
  }) as DatabaseSync;
  try {
    // Read FIRST: a count taken in the same object literal as the call that
    // moves it is taken before that call, and proves nothing.
    const value = read();
    return { statements, value };
  } finally {
    holder.database = real;
  }
}

function capturePreparedSql<T>(store: WebStore, read: () => T): { sql: readonly string[]; value: T } {
  const sql: string[] = [];
  const holder = store as unknown as { database: DatabaseSync };
  const real = holder.database;
  holder.database = new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (typeof value !== "function") return value;
      if (property !== "prepare") return value.bind(target);
      return (text: string) => {
        sql.push(text);
        return (value as (statement: string) => object).call(target, text);
      };
    },
  }) as DatabaseSync;
  try {
    return { sql, value: read() };
  } finally {
    holder.database = real;
  }
}

function transcriptMarkers(store: WebStore, threadId: string, kind: "model" | "project" | "resumed") {
  return store.getThreadDetail(threadId)!.messages.flatMap((message) => message.parts.flatMap((part) =>
    part.type === "conversation-marker" && part.kind === kind ? [{ ...part, turnId: message.turnId }] : []));
}

describe("WebStore", () => {
  it("holds the PDF budget and hydration in one transaction against external writers", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]); const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Budgeted request", attachmentIds: [] });
    store.completeTurn(turn.turnId, "Budgeted reply");
    const other = new DatabaseSync(store.paths.database); other.exec("PRAGMA busy_timeout=1");
    const holder = store as unknown as { database: DatabaseSync }; const real = holder.database;
    const change = () => other.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify([{ type: "text", text: "Concurrent replacement" }]), turn.assistantMessageId);
    let attempted = false;
    holder.database = new Proxy(real, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown;
        if (typeof value !== "function") return value;
        if (property !== "prepare") return value.bind(target);
        return (sql: string) => {
          if (sql.includes("WITH ordered AS MATERIALIZED")) {
            attempted = true;
            expect(change).toThrow(/locked|busy/iu);
          }
          return (value as (sql: string) => object).call(target, sql);
        };
      },
    }) as DatabaseSync;
    try {
      const snapshot = store.pdfMessages(thread.id);
      expect(attempted).toBe(true);
      expect(JSON.stringify(snapshot.messages)).toContain("Budgeted reply");
      expect(JSON.stringify(snapshot.messages)).not.toContain("Concurrent replacement");
      holder.database = real;
      expect(change).not.toThrow(); // Commit released the lock.
      expect(JSON.stringify(store.pdfMessages(thread.id).messages)).toContain("Concurrent replacement");
    } finally { holder.database = real; other.close(); store.close(); }
  });

  it("drops retired monitor activity on read without rewriting historical message bytes", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Retained request", attachmentIds: [] });
    store.completeTurn(turn.turnId, "Retained answer");
    const retained = [{ type: "text", text: "Before" }, { type: "reasoning", text: "After" }];
    const historical = JSON.stringify([retained[0], { type: "monitor-activity", monitors: [] }, retained[1]]);
    const raw = new DatabaseSync(store.paths.database);
    try {
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(historical, turn.assistantMessageId);
      expect(store.getMessage(turn.assistantMessageId)?.parts).toEqual(retained);
      store.close();
      const reopened = await WebStore.open({ stateDir });
      try { expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts).toEqual(retained); }
      finally { reopened.close(); }
      expect(raw.prepare("SELECT parts_json FROM messages WHERE id = ?").get(turn.assistantMessageId))
        .toEqual({ parts_json: historical });
    } finally { raw.close(); store.close(); }
  });

  it("preserves every message-page tie-breaker, filtered part and attachment order across cursors", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    const at = "2026-09-21T10:00:00.000Z";
    const rows = [
      ["assistant-a", "assistant", [{ type: "text", text: "assistant a" }]],
      ["user-a", "user", [{ type: "text", text: "user a" }]],
      ["system-a", "system", [{ type: "conversation-marker", kind: "resumed", previousMessageAt: at, idleMs: 3_600_001, at }, { type: "monitor-activity", monitors: [] }]],
      ["assistant-b", "assistant", [{ type: "text", text: "assistant b" }]],
      ["user-b", "user", [{ type: "text", text: "user b" }]],
      ["system-b", "system", [{ type: "text", text: "system b" }]],
    ] as const;
    try {
      raw.prepare(`INSERT INTO turns
        (id, thread_id, status, text, assistant_message_id, started_at, finished_at)
        VALUES ('tie-turn', ?, 'complete', 'tied', 'assistant-a', ?, ?)`)
        .run(thread.id, at, at);
      const insert = raw.prepare(`INSERT INTO messages
        (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status)
        VALUES (?, ?, 'tie-turn', ?, ?, ?, ?, 'complete')`);
      for (const [id, role, parts] of rows) insert.run(id, thread.id, role, JSON.stringify(parts), at, at);
      const insertAttachment = raw.prepare(`INSERT INTO attachments
        (id, thread_id, message_id, name, content_type, size_bytes, kind, status, uploaded, origin, storage_name, created_at, updated_at)
        VALUES (?, ?, 'user-a', ?, 'text/plain', 1, 'document', 'committed', 1, 'upload', ?, ?, ?)`);
      insertAttachment.run("attachment-b", thread.id, "b.txt", "attachment-b.txt", at, at);
      insertAttachment.run("attachment-a", thread.id, "a.txt", "attachment-a.txt", at, at);

      const expected = ["system-a", "user-a", "user-b", "system-b", "assistant-a", "assistant-b"];
      expect(store.listMessagesPage(thread.id).messages.map((message) => message.id)).toEqual(expected);
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = store.listMessagesPage(thread.id, { limit: 2, ...(cursor === undefined ? {} : { before: cursor }) });
        ids.unshift(...page.messages.map((message) => message.id));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(ids).toEqual(expected);
      expect(store.getMessage("system-a")?.parts).toEqual([
        { type: "conversation-marker", kind: "resumed", previousMessageAt: at, idleMs: 3_600_001, at },
      ]);
      expect(store.getMessage("user-a")?.attachments.map((attachment) => attachment.id))
        .toEqual(["attachment-a", "attachment-b"]);
    } finally {
      raw.close();
      store.close();
    }
  });

  it("hydrates one and thirty message rows with a constant statement count", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      for (let index = 0; index < 15; index += 1) {
        const turn = store.beginTurn({ threadId: thread.id, text: `request ${String(index)}`, attachmentIds: [] });
        store.completeTurn(turn.turnId, `answer ${String(index)}`);
      }
      const one = measureStatements(store, () => store.listMessagesPage(thread.id, { limit: 1 }));
      const thirty = measureStatements(store, () => store.listMessagesPage(thread.id, { limit: 30 }));
      expect(one.value.messages).toHaveLength(1);
      expect(thirty.value.messages).toHaveLength(30);
      expect(thirty.statements).toBe(one.statements);
    } finally { store.close(); }
  });

  it("fetches message blobs only after the bounded page and preview key sets", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "request", attachmentIds: [] });
      store.completeTurn(turn.turnId, "answer");

      const pageSql = capturePreparedSql(store, () => store.listMessagesPage(thread.id)).sql
        .find((sql) => sql.includes("WITH page AS MATERIALIZED"));
      expect(pageSql).toBeDefined();
      expect(pageSql!.indexOf("LIMIT ?")).toBeLessThan(pageSql!.indexOf("SELECT m.*, page.ordered_at"));

      const previewSql = capturePreparedSql(store, () => store.listThreadsPage({
        sourceId: "agent-one",
        archived: false,
      })).sql.find((sql) => sql.includes("WITH latest AS MATERIALIZED"));
      expect(previewSql).toBeDefined();
      expect(previewSql).not.toContain("SELECT m.*, ROW_NUMBER()");
      expect(previewSql!.indexOf("WHERE latest.rn = 1"))
        .toBeGreaterThan(previewSql!.indexOf("SELECT latest.thread_id, m.parts_json"));
    } finally { store.close(); }
  });

  it("discards unrenderable retired activity when recovery rewrites an interrupted historical message", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Interrupted request", attachmentIds: [] });
    const retained = [{ type: "text", text: "Before" }, { type: "reasoning", text: "After" }];
    const historical = JSON.stringify([retained[0], { type: "monitor-activity", monitors: [] }, retained[1]]);
    const raw = new DatabaseSync(store.paths.database);
    try {
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(historical, turn.assistantMessageId);
      store.close();
      // Opening recovers the still-running turn. This ordinary rewrite deliberately
      // drops retired, unrenderable activity rather than merging dead parts back in.
      const reopened = await WebStore.open({ stateDir });
      const expectedParts = [...retained, {
        type: "error",
        code: "interrupted",
        message: "The web service restarted before this turn completed.",
      }];
      try {
        expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)).toMatchObject({
          status: "interrupted",
          parts: expectedParts,
        });
        expect(reopened.getMessage(turn.assistantMessageId)?.parts).toEqual(expectedParts);
      } finally { reopened.close(); }
      const row = raw.prepare("SELECT parts_json FROM messages WHERE id = ?").get(turn.assistantMessageId) as { parts_json: string };
      expect(JSON.parse(row.parts_json)).toEqual(expectedParts);
      expect(row.parts_json).not.toContain("monitor-activity");
    } finally { raw.close(); store.close(); }
  });

  it("scopes chats before pagination and search while retaining webhook conversations", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    let clockMs = Date.parse("2026-09-10T08:00:00.000Z");
    const store = await WebStore.open({
      stateDir: join(base, "state"),
      clock: () => new Date(clockMs += 1_000),
    });
    store.replaceAgents([agent()]);
    const chats = Array.from({ length: 3 }, (_, index) => {
      const row = store.createThread("agent-one");
      return store.patchThread(row.id, { title: `scopedmatch chat ${String(index)}` });
    });
    const webhook = store.completeNotification(store.reserveNotification({
      sourceId: "agent-one",
      deliveryKey: "scoped-webhook",
      triggerKind: "webhook",
      text: "scopedmatch webhook result",
    })).thread!;
    store.syncCronOverview({
      sourceId: "agent-one",
      generatedAt: new Date(clockMs).toISOString(),
      actionsEnabled: true,
      jobs: Array.from({ length: 51 }, (_, index) => ({
        jobId: `scopedmatch-cron-${String(index).padStart(2, "0")}`,
        expression: "0 * * * *",
        timezone: "UTC",
        conversationId: `cron:scoped-${String(index)}`,
        configured: true,
        declaredEnabled: true,
        effectiveEnabled: true,
        health: "healthy" as const,
      })),
    });

    // More than one ordinary page of newer cron channels must not consume the
    // chat page's LIMIT or cursor window.
    const first = store.listThreadsPage({
      sourceId: "agent-one",
      archived: false,
      limit: 2,
      scope: "chats",
    });
    expect(first.threads.map((thread) => thread.trigger?.kind ?? "chat"))
      .toEqual(["webhook", "chat"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = store.listThreadsPage({
      sourceId: "agent-one",
      archived: false,
      limit: 2,
      before: first.nextCursor!,
      scope: "chats",
    });
    expect([...first.threads, ...second.threads].map((thread) => thread.id))
      .toEqual([webhook.id, ...chats.map((thread) => thread.id).reverse()]);
    expect([...first.threads, ...second.threads].some((thread) => thread.trigger?.kind === "cron"))
      .toBe(false);

    const mixed = store.listThreadsPage({ sourceId: "agent-one", archived: false, limit: 1 });
    expect(mixed.threads[0]?.trigger?.kind).toBe("cron");
    expect(() => store.listThreadsPage({
      sourceId: "agent-one",
      archived: false,
      before: mixed.nextCursor!,
      scope: "chats",
    })).toThrowError(expect.objectContaining({ code: "invalid_page" }));

    const hits = store.searchThreads({
      sourceId: "agent-one",
      query: "scopedmatch",
      scope: "chats",
    }).hits;
    expect(hits.map((hit) => hit.thread.id).sort())
      .toEqual([webhook.id, ...chats.map((thread) => thread.id)].sort());
    expect(hits.find((hit) => hit.thread.id === webhook.id)?.thread.trigger?.kind).toBe("webhook");
    expect(hits.some((hit) => hit.thread.trigger?.kind === "cron")).toBe(false);
    const mixedHits = store.searchThreads({ sourceId: "agent-one", query: "scopedmatch" }).hits;
    expect(mixedHits).toHaveLength(WEB_THREAD_SEARCH_MAX);
    expect(mixedHits.some((hit) => hit.thread.trigger?.kind === "cron")).toBe(true);
    store.close();
  });

  it("persists the provider-auth capability in agent projections", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    const capable = { ...agent(), supportsProviderAuth: true as const };

    expect(store.replaceAgents([capable])).toBe(true);
    expect(store.getAgent("agent-one")?.supportsProviderAuth).toBe(true);
    expect(store.listAgents()[0]?.supportsProviderAuth).toBe(true);

    expect(store.replaceAgents([agent()])).toBe(true);
    expect(store.getAgent("agent-one")?.supportsProviderAuth).toBeUndefined();
    store.close();
  });

  it("broadcasts a replaced agent process without broadcasting its heartbeat", async () => {
    // The generation is what the browser watches to know its per-agent caches
    // -- the `/v1/models` pages above all -- describe a process that is gone.
    // It therefore has to reach the browser: a restart behind an otherwise
    // identical summary must still read as a notable change. The heartbeat
    // must not, or the whole agent list is rebroadcast every discovery pass.
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    const first = { ...agent(), generation: "gen-1" };

    expect(store.replaceAgents([first])).toBe(true);
    expect(store.listAgents()[0]?.generation).toBe("gen-1");
    expect(store.replaceAgents([first])).toBe(false);
    expect(store.replaceAgents([{ ...first, updatedAt: "2026-07-17T09:00:05.000Z" }])).toBe(false);

    const restarted = { ...first, generation: "gen-2", updatedAt: "2026-07-17T09:00:10.000Z" };
    expect(store.replaceAgents([restarted])).toBe(true);
    expect(store.listAgents()[0]?.generation).toBe("gen-2");
    expect(store.getAgent("agent-one")?.generation).toBe("gen-2");

    // Not a column: it describes the process behind a source id right now, and
    // a value read back from disk would be a claim about a process nobody
    // probed. A summary with none leaves the field absent rather than stale.
    expect(store.replaceAgents([agent()])).toBe(true);
    expect(store.listAgents()[0]?.generation).toBeUndefined();
    store.close();
  });

  it("does not advance an agent generation the transaction never persisted", async () => {
    // The generation is stitched onto every row read back, so advancing the map
    // BEFORE the write made a failed transaction permanent: the retry compared
    // the restarted summary against a prior that already carried the new
    // generation, saw only `updatedAt` differ, and reported `notable === false`.
    // No `agents.changed` frame was ever emitted for that restart and an open
    // console kept serving caches for a process that was gone.
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    const first = { ...agent(), generation: "gen-1" };
    expect(store.replaceAgents([first])).toBe(true);

    // One failed transaction. Injected on the instance rather than simulated
    // through a payload, so the repro is exactly "the write threw" and nothing
    // about the summary itself is special.
    const prototype = Object.getPrototypeOf(store) as Record<string, unknown>;
    const realTransaction = prototype.transaction as (this: unknown, run: () => unknown) => unknown;
    let failNext = true;
    Object.defineProperty(store, "transaction", {
      configurable: true,
      value: function transaction(this: unknown, run: () => unknown): unknown {
        if (failNext) {
          failNext = false;
          // A REAL transaction that does all of its work and then fails to
          // commit, rather than one that refuses to start. Both roll back to
          // the same place, but this one also runs the callback, so anything
          // the callback itself advances is caught here too.
          return realTransaction.call(this, () => {
            run();
            throw new Error("simulated agent write failure");
          });
        }
        return realTransaction.call(this, run);
      },
    });

    const restarted = { ...first, generation: "gen-2", updatedAt: "2026-07-17T09:00:05.000Z" };
    expect(() => store.replaceAgents([restarted])).toThrowError(/simulated agent write failure/u);
    // Nothing was written, so nothing may claim it was: the store must still
    // describe the process it last persisted.
    expect(store.listAgents()[0]?.generation).toBe("gen-1");
    expect(store.listAgents()[0]?.updatedAt).toBe("2026-07-17T09:00:00.000Z");

    // The retry carries the identical summary. It is still a restart.
    expect(store.replaceAgents([restarted])).toBe(true);
    expect(store.listAgents()[0]?.generation).toBe("gen-2");
    expect(store.listAgents()[0]?.updatedAt).toBe("2026-07-17T09:00:05.000Z");

    // And the heartbeat suppression this shares a function with still holds:
    // an idle fleet emits nothing.
    expect(store.replaceAgents([restarted])).toBe(false);
    expect(store.replaceAgents([{ ...restarted, updatedAt: "2026-07-17T09:00:10.000Z" }])).toBe(false);
    store.close();
  });

  it("keeps discovery-failure offline state separate from authoritative removal", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([
      agent("online"),
      { ...agent("already-offline"), status: "offline" },
    ]);

    expect(store.markDiscoveredAgentsOffline()).toBe(true);
    expect(store.listAgents().map(({ sourceId, status }) => ({ sourceId, status }))).toEqual([
      { sourceId: "already-offline", status: "offline" },
      { sourceId: "online", status: "offline" },
    ]);
    expect(store.markDiscoveredAgentsOffline()).toBe(false);

    // Even an already-offline source leaving an authoritative result is a
    // notable removal and disappears from the live projection.
    expect(store.replaceAgents([])).toBe(true);
    expect(store.listAgents()).toEqual([]);
    store.close();
  });

  it("applies a conditional run-config patch and its refusal in one transaction", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");

    expect(store.patchThreadIfRunConfigUnset(thread.id, { model: "anthropic:opus-5" }))
      .toMatchObject({ applied: true, thread: { runModel: "anthropic:opus-5", runEffort: null } });

    const held = store.getThread(thread.id)!;
    // The precondition covers BOTH fields. Reading only `runModel` let an
    // adoption overwrite a real effort-only choice made in another tab.
    store.patchThread(thread.id, { model: null });
    store.patchThread(thread.id, { effort: "low" });
    const contested = store.getThread(thread.id)!;
    const refused = store.patchThreadIfRunConfigUnset(thread.id, {
      model: "anthropic:sonnet-5",
      effort: "high",
    });
    expect(refused.applied).toBe(false);
    // A refusal writes nothing at all: same revision, same everything.
    expect(refused.thread).toEqual(contested);
    expect(store.getThread(thread.id)).toEqual(contested);
    expect(held.runModel).toBe("anthropic:opus-5");

    store.patchThread(thread.id, { effort: null });
    expect(store.patchThreadIfRunConfigUnset(thread.id, { effort: "high" }))
      .toMatchObject({ applied: true, thread: { runEffort: "high" } });
    expect(() => store.patchThreadIfRunConfigUnset("missing", { effort: "low" }))
      .toThrowError(/not found/iu);
    store.close();
  });

  it("holds the precondition read inside the same transaction as its write", async () => {
    // The sequential test above passes with the read moved OUTSIDE
    // `BEGIN IMMEDIATE`, so it does not prove what the method's comment claims.
    // This does, with a real second connection in a real second PROCESS: the
    // service lease is held on a different file, so it makes this process the
    // only *service* writing, not this statement the only writer.
    //
    // The other connection takes the write lock, updates the same row and
    // holds the transaction open. A compare-and-set whose read is inside its
    // own `BEGIN IMMEDIATE` cannot read until that commits, so it sees the
    // contested effort and REFUSES. A read outside would see the pre-commit
    // snapshot, find the run config unset, wait for the lock and then apply --
    // overwriting a choice made in another tab, which is the whole failure the
    // conditional exists to prevent.
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const databasePath = join(stateDir, "state.sqlite");

    const child = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { timeout: 5000 });
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE threads SET run_effort = 'low' WHERE id = ?").run(process.argv[2]);
      console.log("held");
      // Long enough that the parent is certainly blocked on the lock, short
      // enough to stay far inside the 5s busy timeout it waits with.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      db.exec("COMMIT");
      db.close();
    `, databasePath, thread.id], { stdio: ["ignore", "pipe", "pipe"] });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const exited = new Promise<number | null>((resolve) => { child.on("exit", resolve); });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("held")) resolve();
      });
      child.on("exit", () => {
        reject(new Error(`the contending writer exited early: ${Buffer.concat(stderr).toString("utf8")}`));
      });
    });

    const result = store.patchThreadIfRunConfigUnset(thread.id, { model: "anthropic:opus-5" });
    expect(await exited).toBe(0);
    expect(result.applied).toBe(false);
    expect(result.thread.runEffort).toBe("low");
    expect(result.thread.runModel).toBeNull();
    expect(store.getThread(thread.id)?.runEffort).toBe("low");
    expect(store.getThread(thread.id)?.runModel).toBeNull();
    store.close();
  });

  it("applies agent titles idempotently until a manual rename permanently locks the thread", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");

    expect(store.canApplyAgentTitle(thread.id)).toBe(true);
    expect(store.applyAgentTitle(thread.id, "Semantic topic title")).toMatchObject({
      title: "Semantic topic title",
      revision: 2,
    });
    expect(store.applyAgentTitle(thread.id, "Semantic topic title")).toBeUndefined();
    expect(store.getThread(thread.id)?.revision).toBe(2);

    expect(store.patchThread(thread.id, { title: "My permanent title" })).toMatchObject({
      title: "My permanent title",
      revision: 3,
    });
    expect(store.canApplyAgentTitle(thread.id)).toBe(false);
    expect(store.applyAgentTitle(thread.id, "Agent overwrite")).toBeUndefined();
    expect(store.getThread(thread.id)).toMatchObject({ title: "My permanent title", revision: 3 });
    store.close();
  });

  it("collects stopped-source retention reasons in one statement, including archived conversations", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    try {
      store.replaceAgents(["pinned", "conversation", "archived", "restarting", "completed", "unused"]
        .map((sourceId) => agent(sourceId)));
      store.setAgentPinned("pinned", true);
      store.createThread("conversation");
      for (let index = 0; index < 50; index += 1) {
        const thread = store.createThread("archived");
        store.patchThread(thread.id, { archived: true });
      }
      const restart = (sourceId: string) => store.createRestartOperation({
        sourceId, generation: "generation-one", requestedAt: "2026-07-17T09:00:00.000Z",
        deadline: "2026-07-17T09:02:00.000Z", approximateRunningTurns: 0,
      }).operation;
      const pending = restart("restarting");
      store.updateRestartOperation(restart("completed").id, { outcome: "failure" });
      const result = measureStatements(store, () => store.retainedStoppedAgentSourceIds());
      expect(result.statements).toBe(1);
      expect([...result.value].sort()).toEqual(["archived", "conversation", "pinned", "restarting"]);
      store.setAgentPinned("pinned", false);
      store.updateRestartOperation(pending.id, { outcome: "not_confirmed" });
      // Reasons survive loss of discovery presence, but settled operations do not.
      store.replaceAgents([]);
      expect([...store.retainedStoppedAgentSourceIds()].sort()).toEqual(["archived", "conversation"]);
    } finally {
      store.close();
    }
  });

  it("hides departed agents while preserving their pins and conversations for restoration", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent("alpha"), agent("zulu")]);
    const retained = store.createThread("zulu");

    expect(store.listAgents().map(({ sourceId, pinned }) => ({ sourceId, pinned }))).toEqual([
      { sourceId: "alpha", pinned: false },
      { sourceId: "zulu", pinned: false },
    ]);
    expect(store.setAgentPinned("zulu", true)).toMatchObject({ sourceId: "zulu", pinned: true });
    expect(store.replaceAgents([agent("alpha")])).toBe(true);
    expect(store.listAgents().map((entry) => entry.sourceId)).toEqual(["alpha"]);
    expect(store.getAgent("zulu")).toBeUndefined();
    expect(() => store.listThreadsPage({ sourceId: "zulu", archived: false }))
      .toThrowError(expect.objectContaining({ code: "agent_not_found" }));
    expect(() => store.setAgentPinned("zulu", false))
      .toThrowError(expect.objectContaining({ code: "agent_not_found" }));

    const inspected = new DatabaseSync(store.paths.database, { readOnly: true });
    expect(inspected.prepare("SELECT discovered FROM agents WHERE source_id = 'zulu'").get())
      .toMatchObject({ discovered: 0 });
    expect(inspected.prepare("SELECT COUNT(*) AS count FROM threads WHERE source_id = 'zulu'").get())
      .toMatchObject({ count: 1 });
    inspected.close();

    store.replaceAgents([agent("zulu"), agent("alpha")]);
    expect(store.listAgents().map(({ sourceId, pinned }) => ({ sourceId, pinned }))).toEqual([
      { sourceId: "zulu", pinned: true },
      { sourceId: "alpha", pinned: false },
    ]);
    expect(store.listThreadsPage({ sourceId: "zulu", archived: false }).threads.map((entry) => entry.id))
      .toContain(retained.id);
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.listAgents()[0]).toMatchObject({ sourceId: "zulu", pinned: true });
    expect(reopened.setAgentPinned("zulu", false)).toMatchObject({ sourceId: "zulu", pinned: false });
    expect(() => reopened.setAgentPinned("missing", true)).toThrowError(expect.objectContaining({ code: "agent_not_found" }));
    reopened.close();
  });

  it("keeps starred run presets per agent across rename, removal, reappearance and reopen", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent("atlas"), agent("grove")]);
    const swift = { model: "fictional:swift", effort: "high", context1M: true };
    const steady = { model: "fictional:steady", effort: null, context1M: false };

    expect(store.getAgent("atlas")?.runPresets).toEqual([]);
    expect(store.updateAgentRunPresets("atlas", "star", swift)).toMatchObject({ changed: true, agent: { runPresets: [swift] } });
    expect(store.updateAgentRunPresets("atlas", "star", steady).agent.runPresets).toEqual([swift, steady]);
    // Idempotent both ways, and exact-tuple identity: a different window is a different preset.
    expect(store.updateAgentRunPresets("atlas", "star", { ...swift }).changed).toBe(false);
    expect(store.updateAgentRunPresets("atlas", "unstar", { ...swift, context1M: false }).changed).toBe(false);
    // Agent isolation.
    expect(store.getAgent("grove")?.runPresets).toEqual([]);

    // Store-owned like a pin: an identical discovery pass is not a change, and
    // a rename keeps the presets under the same source id.
    expect(store.replaceAgents([agent("atlas"), agent("grove")])).toBe(false);
    expect(store.replaceAgents([{ ...agent("atlas"), label: "Atlas renamed" }, agent("grove")])).toBe(true);
    expect(store.getAgent("atlas")).toMatchObject({ label: "Atlas renamed", runPresets: [swift, steady] });

    // Removal hides them and refuses edits; reappearance restores them.
    store.replaceAgents([agent("grove")]);
    expect(store.getAgent("atlas")).toBeUndefined();
    expect(() => store.updateAgentRunPresets("atlas", "unstar", swift))
      .toThrowError(expect.objectContaining({ code: "agent_not_found" }));
    expect([...store.retainedStoppedAgentSourceIds()]).not.toContain("atlas");
    store.replaceAgents([agent("atlas"), agent("grove")]);
    expect(store.getAgent("atlas")?.runPresets).toEqual([swift, steady]);
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.listAgents().find((entry) => entry.sourceId === "atlas")?.runPresets).toEqual([swift, steady]);
    expect(reopened.updateAgentRunPresets("atlas", "unstar", swift).agent.runPresets).toEqual([steady]);
    expect(reopened.updateAgentRunPresets("atlas", "unstar", steady)).toMatchObject({ changed: true, agent: { runPresets: [] } });
    reopened.close();
    // An emptied list deletes its setting instead of storing `[]`.
    const inspected = new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true });
    expect(inspected.prepare("SELECT COUNT(*) AS count FROM settings WHERE key GLOB 'agent_run_presets:*'").get())
      .toMatchObject({ count: 0 });
    inspected.close();
  });

  it("caps starred presets, admits only new ones and decodes stored values defensively", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent("atlas")]);
    const preset = (index: number) => ({ model: `fictional:model-${index}`, effort: null, context1M: false });
    for (let index = 0; index < 8; index += 1) store.updateAgentRunPresets("atlas", "star", preset(index));
    expect(() => store.updateAgentRunPresets("atlas", "star", preset(8)))
      .toThrowError(expect.objectContaining({ code: "run_preset_limit", status: 409 }));
    // A retry of an existing star at the cap is still a no-op, and is not re-admitted.
    const admit = vi.fn(() => { throw new Error("must not run"); });
    expect(store.updateAgentRunPresets("atlas", "star", preset(3), admit).changed).toBe(false);
    expect(admit).not.toHaveBeenCalled();
    // A rejected admission writes nothing.
    store.updateAgentRunPresets("atlas", "unstar", preset(0));
    expect(() => store.updateAgentRunPresets("atlas", "star", preset(9), () => {
      throw new WebConsoleError("invalid_model", "Not advertised.", 400);
    })).toThrowError(expect.objectContaining({ code: "invalid_model" }));
    expect(store.getAgent("atlas")?.runPresets).toHaveLength(7);

    const raw = new DatabaseSync(store.paths.database);
    raw.prepare("UPDATE settings SET value = ? WHERE key = 'agent_run_presets:atlas'").run(JSON.stringify([
      preset(1), preset(1), { model: " padded", effort: null, context1M: false }, { model: "fictional:x", effort: "", context1M: false },
      { model: "fictional:y", effort: null, context1M: "yes" }, { model: "fictional:z", effort: null, context1M: false, extra: 1 }, 7, null,
    ]));
    expect(store.getAgent("atlas")?.runPresets).toEqual([preset(1)]);
    raw.prepare("UPDATE settings SET value = '{not json' WHERE key = 'agent_run_presets:atlas'").run();
    expect(store.getAgent("atlas")?.runPresets).toEqual([]);
    // Editing over a corrupt value starts from what decodes.
    expect(store.updateAgentRunPresets("atlas", "star", preset(2)).agent.runPresets).toEqual([preset(2)]);
    // A value stored as bytes reads the same in the projection and the edit.
    raw.prepare("UPDATE settings SET value = CAST(value AS BLOB) WHERE key = 'agent_run_presets:atlas'").run();
    expect(store.getAgent("atlas")?.runPresets).toEqual([preset(2)]);
    expect(store.updateAgentRunPresets("atlas", "star", preset(3)).agent.runPresets).toEqual([preset(2), preset(3)]);
    raw.prepare("UPDATE settings SET value = CAST(value AS BLOB) WHERE key = 'agent_run_presets:atlas'").run();
    expect(store.updateAgentRunPresets("atlas", "unstar", preset(2))).toMatchObject({ changed: true, agent: { runPresets: [preset(3)] } });
    raw.close();
    store.close();
  });

  it("reads and writes starred presets inside one transaction against another writer", async () => {
    // A second connection in a second process takes the write lock and stars
    // a different tuple. A read outside BEGIN IMMEDIATE would see the old list
    // and write it back without that star.
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent("atlas")]);
    const first = { model: "fictional:swift", effort: "low", context1M: false };
    const other = { model: "fictional:steady", effort: null, context1M: false };
    const mine = { model: "fictional:swift", effort: "high", context1M: false };
    store.updateAgentRunPresets("atlas", "star", first);
    const child = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1], { timeout: 5000 });
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE settings SET value = ? WHERE key = 'agent_run_presets:atlas'").run(process.argv[2]);
      console.log("held");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      db.exec("COMMIT");
      db.close();
    `, join(stateDir, "state.sqlite"), JSON.stringify([first, other])], { stdio: ["ignore", "pipe", "pipe"] });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const exited = new Promise<number | null>((resolve) => { child.on("exit", resolve); });
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => { if (chunk.toString("utf8").includes("held")) resolve(); });
      child.on("exit", () => { reject(new Error(`the contending writer exited early: ${Buffer.concat(stderr).toString("utf8")}`)); });
    });
    const result = store.updateAgentRunPresets("atlas", "star", mine);
    expect(await exited).toBe(0);
    expect(result.agent.runPresets).toEqual([first, other, mine]);
    store.close();
  });

  it("persists permanently agent-bound threads, structured messages, and archive state", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const created = store.createThread("agent-one");

    const turn = store.beginTurn({
      threadId: created.id,
      text: "First prompt for the title",
      attachmentIds: [],
      model: "provider/default",
      effort: "high",
    });
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "Answer" },
      { kind: "event", event: { type: "assistant_thought", text: "Think" } },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: { q: "x" } } },
      { kind: "event", event: { type: "tool_call_completed", id: "tool-1", name: "Search", content: "done" } },
    ]);
    const detail = store.completeTurn(turn.turnId, "Final answer");

    expect(detail.thread.sourceId).toBe("agent-one");
    expect(detail.thread.title).toBe("First prompt for the title");
    expect(detail.thread.runState).toMatchObject({ status: "complete", model: "provider/default", effort: "high" });
    expect(detail.messages).toHaveLength(2);
    expect(detail.messages[1]?.parts).toEqual([
      { type: "text", text: "Final answer" },
      { type: "reasoning", text: "Think" },
      { type: "tool-call", toolCallId: "tool-1", toolName: "Search", args: { q: "x" }, result: "done", status: "complete" },
    ]);

    const archived = store.patchThread(created.id, { archived: true });
    expect(archived.archivedAt).toMatch(/^\d{4}-/u);
    expect(() => store.beginTurn({ threadId: created.id, text: "no", attachmentIds: [] })).toThrowError(/Unarchive/u);
    expect(store.patchThread(created.id, { archived: false }).sourceId).toBe("agent-one");
    store.close();
  });

  it("round-trips durable reply attachments/apps and records invalid rich parts as per-part failures", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "show results", attachmentIds: [] });
    const detail = store.completeTurn(turn.turnId, "Done", undefined, [
      {
        type: "attachment",
        id: "attachment-part",
        reference: { scheme: "mono-agent-artifact", id: "artifact-one" },
        name: "report.txt",
        mediaType: "text/plain",
        sizeBytes: 12,
        integrityId: `sha256:${"a".repeat(64)}`,
        expiresAt: "2026-09-14T12:00:00.000Z",
      },
      {
        type: "mcp_app",
        id: "11111111-1111-4111-8111-111111111111",
        invocationId: "11111111-1111-4111-8111-111111111111",
        connectionId: "connection-one",
        serverName: "widgets",
        toolName: "show_chart",
        resourceUri: "ui://widgets/chart",
        mediaType: "text/html;profile=mcp-app",
        protocolVersion: "2026-01-26",
        title: "Chart",
        expiresAt: "2026-09-14T12:00:00.000Z",
      },
      {
        type: "attachment",
        id: "oversized",
        reference: { scheme: "mono-agent-artifact", id: "artifact-two" },
        name: "large.bin",
        mediaType: "application/octet-stream",
        sizeBytes: 20 * 1024 * 1024 + 1,
        integrityId: `sha256:${"b".repeat(64)}`,
      },
    ]);

    expect(detail.messages.at(-1)?.parts).toMatchObject([
      { type: "text", text: "Done" },
      { type: "attachment", artifactId: "artifact-one", name: "report.txt" },
      { type: "mcp_app", connectionId: "connection-one", title: "Chart" },
      { type: "failure", id: "oversized", code: "artifact_too_large" },
    ]);
    expect(JSON.stringify(detail.messages.at(-1)?.parts)).not.toContain("reference");

    const key = store.ensureReplyAccessKey(() => "a".repeat(43));
    store.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.ensureReplyAccessKey(() => "b".repeat(43))).toBe(key);
    expect(reopened.getMessage(detail.messages.at(-1)!.id)?.parts).toEqual(detail.messages.at(-1)?.parts);
    reopened.close();
  });

  it("bounds direct rich-part writes and keeps every decorated capability out of SQLite", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "bypass wire parser", attachmentIds: [] });
    const injected = Array.from({ length: MAX_AGENT_REPLY_PARTS + 5 }, (_, index) => {
      const decorated = index % 2 === 0
        ? {
            type: "attachment",
            id: `part-${index}`,
            reference: { scheme: "mono-agent-artifact", id: `artifact-${index}` },
            name: `report-${index}.txt`,
            mediaType: "text/plain",
            sizeBytes: index,
            integrityId: `sha256:${index.toString(16).padStart(64, "0")}`,
          }
        : {
            type: "mcp_app",
            id: `part-${index}`,
            invocationId: `part-${index}`,
            connectionId: `connection-${index}`,
            serverName: "widgets",
            toolName: "show_chart",
            resourceUri: `ui://widgets/chart-${index}`,
            mediaType: "text/html;profile=mcp-app",
            protocolVersion: "2026-01-26",
          };
      return {
        ...decorated,
        contentUrl: `/stolen/content?access=decorated-${index}&token=secret-${index}`,
        resourceUrl: `/stolen/resource?token=secret-${index}`,
        bridgeUrl: `/stolen/bridge?access_token=secret-${index}`,
        token: `secret-${index}`,
        tokens: [`secret-${index}`],
        access: { query: `token=secret-${index}` },
        accessQuery: `expires=9999999999&token=secret-${index}`,
      } as unknown as AgentReplyPart;
    });

    const detail = store.completeTurn(turn.turnId, "Bounded", undefined, injected);
    const outcomes = detail.messages.at(-1)!.parts.filter(
      (part) => part.type === "attachment" || part.type === "mcp_app" || part.type === "failure",
    );
    expect(outcomes).toHaveLength(MAX_AGENT_REPLY_PARTS);
    expect(outcomes.slice(0, MAX_AGENT_REPLY_PARTS - 1).map((part) => "id" in part ? part.id : undefined))
      .toEqual(Array.from({ length: MAX_AGENT_REPLY_PARTS - 1 }, (_, index) => `part-${index}`));
    expect(outcomes.at(-1)).toEqual({
      type: "failure",
      id: "web-reply-parts-truncated",
      code: "reply_part_too_large",
      message: `The web console retained 0 existing and ${MAX_AGENT_REPLY_PARTS - 1} incoming rich reply parts, omitted 0 existing and 6 incoming parts, and used one diagnostic slot; before reserving it, ${MAX_AGENT_REPLY_PARTS} of ${MAX_AGENT_REPLY_PARTS} outcome slots were available to incoming parts.`,
    });

    const databasePath = store.paths.database;
    const raw = new DatabaseSync(databasePath);
    const row = raw.prepare("SELECT parts_json FROM messages WHERE id = ?")
      .get(detail.messages.at(-1)!.id) as unknown as { parts_json: string };
    raw.close();
    expect(row.parts_json).not.toMatch(/contentUrl|resourceUrl|bridgeUrl|accessQuery|access_token|secret-/u);
    expect(row.parts_json).not.toMatch(/"tokens?"|"access"/u);
    store.close();

    const corrupt = new DatabaseSync(databasePath);
    const parts = JSON.parse(row.parts_json) as Array<Record<string, unknown>>;
    const storedAttachment = parts.find((part) => part.type === "attachment")!;
    storedAttachment.contentUrl = "/api/v1/threads/durable-capability";
    corrupt.prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
      .run(JSON.stringify(parts), detail.messages.at(-1)!.id);
    corrupt.close();
    // Startup only checks JSON and array shape (bounded); the part-shape
    // violation is refused when the message is read.
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(() => reopened.getMessage(detail.messages.at(-1)!.id)).toThrow(expect.objectContaining({ code: "storage_corrupt" }));
    } finally {
      reopened.close();
    }
  });

  it("allocates deterministic collision-free IDs across existing, omitted, sparse, invalid, and reopened parts", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const existing = {
      type: "failure" as const,
      id: "web-reply-parts-truncated",
      code: "unsupported_destination" as const,
      message: "Existing durable outcome.",
    };
    const incoming = Array.from({ length: MAX_AGENT_REPLY_PARTS + 3 }, (_, index): AgentReplyPart => ({
      type: "failure",
      id: index === 0
        ? "web-reply-parts-truncated-2"
        : index === MAX_AGENT_REPLY_PARTS + 2
          ? "web-reply-parts-truncated-3"
          : `incoming-${index}`,
      code: "artifact_missing",
      message: `Incoming outcome ${index}.`,
    }));
    const injectExisting = (messageId: string) => {
      const raw = new DatabaseSync(store.paths.database);
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
        .run(JSON.stringify([existing]), messageId);
      raw.close();
    };
    const completeCollidingTurn = () => {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "collision", attachmentIds: [] });
      injectExisting(turn.assistantMessageId);
      const detail = store.completeTurn(turn.turnId, "done", undefined, incoming);
      const message = detail.messages.at(-1)!;
      return {
        messageId: message.id,
        outcomes: message.parts.filter((part) => "id" in part),
      };
    };

    const first = completeCollidingTurn();
    const second = completeCollidingTurn();
    const generated = first.outcomes.slice(1);
    expect(first.outcomes).toHaveLength(MAX_AGENT_REPLY_PARTS);
    expect(generated).toHaveLength(MAX_AGENT_REPLY_PARTS - 1);
    expect(generated.slice(0, MAX_AGENT_REPLY_PARTS - 2).map((part) => part.id))
      .toEqual(incoming.slice(0, MAX_AGENT_REPLY_PARTS - 2).map((part) => part.id));
    expect(generated.at(-1)).toMatchObject({
      type: "failure",
      id: "web-reply-parts-truncated-4",
      code: "reply_part_too_large",
      message: `The web console retained 1 existing and ${MAX_AGENT_REPLY_PARTS - 2} incoming rich reply parts, omitted 0 existing and 5 incoming parts, and used one diagnostic slot; before reserving it, ${MAX_AGENT_REPLY_PARTS - 1} of ${MAX_AGENT_REPLY_PARTS} outcome slots were available to incoming parts.`,
    });
    expect(new Set(first.outcomes.map((part) => part.id)).size).toBe(first.outcomes.length);
    expect(second.outcomes).toEqual(first.outcomes);

    const invalidThread = store.createThread("agent-one");
    const invalidTurn = store.beginTurn({ threadId: invalidThread.id, text: "invalid", attachmentIds: [] });
    injectExisting(invalidTurn.assistantMessageId);
    const invalidDetail = store.completeTurn(
      invalidTurn.turnId,
      "done",
      undefined,
      { id: "web-reply-parts-truncated-2", not: "an array" } as unknown as readonly AgentReplyPart[],
    );
    const invalidMessage = invalidDetail.messages.at(-1)!;
    const invalidOutcomes = invalidMessage.parts.filter((part) => "id" in part);
    expect(invalidOutcomes).toEqual([
      existing,
      {
        type: "failure",
        id: "web-reply-parts-truncated-3",
        code: "unsupported_destination",
        message: `The web console retained 1 existing rich reply parts, omitted 0 existing parts, and rejected an invalid incoming rich reply collection; ${MAX_AGENT_REPLY_PARTS - 1} of ${MAX_AGENT_REPLY_PARTS} outcome slots were available before this bounded diagnostic.`,
      },
    ]);

    const validCollisions = [
      {
        type: "failure",
        id: "web-reply-parts-truncated",
        code: "artifact_missing",
        message: "Collides with an existing outcome.",
      },
      {
        type: "failure",
        id: "duplicate-incoming",
        code: "artifact_missing",
        message: "First incoming outcome.",
      },
      {
        type: "failure",
        id: "duplicate-incoming",
        code: "artifact_missing",
        message: "Second incoming outcome.",
      },
    ] as const satisfies readonly AgentReplyPart[];
    const completeValidCollisionTurn = () => {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "valid collisions", attachmentIds: [] });
      injectExisting(turn.assistantMessageId);
      const detail = store.completeTurn(turn.turnId, "done", undefined, validCollisions);
      const message = detail.messages.at(-1)!;
      return {
        messageId: message.id,
        outcomes: message.parts.filter((part) => "id" in part),
      };
    };
    const firstValidCollisions = completeValidCollisionTurn();
    const secondValidCollisions = completeValidCollisionTurn();
    expect(firstValidCollisions.outcomes).toEqual([
      existing,
      {
        type: "failure",
        id: "invalid-rich-part",
        code: "unsupported_destination",
        message: "A rich reply part reused an existing identifier and could not be displayed.",
      },
      validCollisions[1],
      {
        type: "failure",
        id: "invalid-rich-part-2",
        code: "unsupported_destination",
        message: "A rich reply part reused an existing identifier and could not be displayed.",
      },
    ]);
    expect(new Set(firstValidCollisions.outcomes.map((part) => part.id)).size)
      .toBe(firstValidCollisions.outcomes.length);
    expect(secondValidCollisions.outcomes).toEqual(firstValidCollisions.outcomes);

    const sparse = new Array<AgentReplyPart>(5);
    sparse[1] = {
      type: "failure",
      id: "invalid-rich-part",
      code: "unknown_failure",
      message: "Invalid failure code.",
    } as unknown as AgentReplyPart;
    sparse[2] = {
      type: "failure",
      id: "invalid-rich-part-2",
      code: "artifact_missing",
      message: "Valid middle outcome.",
    };
    sparse[4] = {
      type: "failure",
      id: "invalid-rich-part",
      code: "artifact_missing",
      message: "Valid colliding suffix outcome.",
    };
    const completeSparseTurn = () => {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "sparse", attachmentIds: [] });
      injectExisting(turn.assistantMessageId);
      const detail = store.completeTurn(turn.turnId, "done", undefined, sparse);
      const message = detail.messages.at(-1)!;
      return {
        messageId: message.id,
        outcomes: message.parts.filter((part) => "id" in part),
      };
    };
    const firstSparse = completeSparseTurn();
    const secondSparse = completeSparseTurn();
    expect(firstSparse.outcomes.map((part) => part.id)).toEqual([
      "web-reply-parts-truncated",
      "invalid-rich-part-3",
      "invalid-rich-part-4",
      "invalid-rich-part-2",
      "invalid-rich-part-5",
      "invalid-rich-part",
    ]);
    expect(firstSparse.outcomes.slice(1).map((part) => part.type === "failure" ? part.code : part.type))
      .toEqual([
        "unsupported_destination",
        "unsupported_destination",
        "artifact_missing",
        "unsupported_destination",
        "artifact_missing",
      ]);
    expect(new Set(firstSparse.outcomes.map((part) => part.id)).size).toBe(firstSparse.outcomes.length);
    expect(secondSparse.outcomes).toEqual(firstSparse.outcomes);

    store.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getMessage(first.messageId)?.parts.filter((part) => "id" in part)).toEqual(first.outcomes);
    expect(reopened.getMessage(invalidMessage.id)?.parts.filter((part) => "id" in part)).toEqual(invalidOutcomes);
    expect(reopened.getMessage(firstValidCollisions.messageId)?.parts.filter((part) => "id" in part))
      .toEqual(firstValidCollisions.outcomes);
    expect(reopened.getMessage(firstSparse.messageId)?.parts.filter((part) => "id" in part))
      .toEqual(firstSparse.outcomes);
    reopened.close();
  });

  it("records deterministic diagnostics when full or legacy outcome state leaves no incoming slot", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const outcome = (id: string) => ({
      type: "failure" as const,
      id,
      code: "artifact_missing" as const,
      message: "Existing durable outcome.",
    });
    const inject = (messageId: string, parts: readonly ReturnType<typeof outcome>[]) => {
      const raw = new DatabaseSync(store.paths.database);
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify(parts), messageId);
      raw.close();
    };
    const complete = (
      existing: readonly ReturnType<typeof outcome>[],
      incoming: unknown,
      label: string,
    ) => {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: label, attachmentIds: [] });
      inject(turn.assistantMessageId, existing);
      const detail = store.completeTurn(
        turn.turnId,
        "done",
        undefined,
        incoming as readonly AgentReplyPart[],
      );
      return detail.messages.at(-1)!.parts.filter(
        (part) => part.type === "attachment" || part.type === "mcp_app" || part.type === "failure",
      );
    };

    const full = Array.from({ length: MAX_AGENT_REPLY_PARTS }, (_, index) => outcome(`full-${index}`));
    const incoming = [outcome("incoming-0"), outcome("incoming-1")];
    const firstFull = complete(full, incoming, "full one");
    const secondFull = complete(full, incoming, "full two");
    expect(firstFull).toHaveLength(MAX_AGENT_REPLY_PARTS);
    expect(firstFull.slice(0, -1)).toEqual(full.slice(0, -1));
    expect(firstFull.at(-1)).toEqual({
      type: "failure",
      id: "web-reply-parts-truncated",
      code: "reply_part_too_large",
      message: `The web console retained ${MAX_AGENT_REPLY_PARTS - 1} existing and 0 incoming rich reply parts, omitted 1 existing and 2 incoming parts, and used one diagnostic slot; before reserving it, 0 of ${MAX_AGENT_REPLY_PARTS} outcome slots were available to incoming parts.`,
    });
    expect(secondFull).toEqual(firstFull);

    const invalid = complete(full, {
      id: "attacker-controlled-id",
      detail: "/private/agent/result?token=must-not-leak",
    }, "full invalid");
    expect(invalid).toHaveLength(MAX_AGENT_REPLY_PARTS);
    expect(invalid.slice(0, -1)).toEqual(full.slice(0, -1));
    expect(invalid.at(-1)).toEqual({
      type: "failure",
      id: "web-reply-parts-truncated",
      code: "unsupported_destination",
      message: `The web console retained ${MAX_AGENT_REPLY_PARTS - 1} existing rich reply parts, omitted 1 existing parts, and rejected an invalid incoming rich reply collection; 0 of ${MAX_AGENT_REPLY_PARTS} outcome slots were available before this bounded diagnostic.`,
    });
    expect(JSON.stringify(invalid)).not.toMatch(/private\/agent|must-not-leak|attacker-controlled-id/u);

    const legacy = Array.from(
      { length: MAX_AGENT_REPLY_PARTS + 3 },
      (_, index) => outcome(`legacy-${index}`),
    );
    const repaired = complete(legacy, [outcome("incoming-legacy")], "legacy over cap");
    expect(repaired).toHaveLength(MAX_AGENT_REPLY_PARTS);
    expect(repaired.slice(0, -1)).toEqual(legacy.slice(0, MAX_AGENT_REPLY_PARTS - 1));
    expect(repaired.at(-1)).toEqual({
      type: "failure",
      id: "web-reply-parts-truncated",
      code: "reply_part_too_large",
      message: `The web console retained ${MAX_AGENT_REPLY_PARTS - 1} existing and 0 incoming rich reply parts, omitted 4 existing and 1 incoming parts, and used one diagnostic slot; before reserving it, 0 of ${MAX_AGENT_REPLY_PARTS} outcome slots were available to incoming parts.`,
    });
    store.close();
  });

  it("Duplicate consumption/receipt settles once as one applied row and inline marker", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    const reserved = store.reserveLiveInput(
      thread.id,
      "Use the API instead",
      { text: "the sync approach", messageId: turn.userMessageId },
    );
    expect(reserved.offered).toBe(true);
    // The host settlement deletes the `live_inputs` row, so the stream receipt
    // below resolves through the user message's own telemetry marker.
    expect(store.markLiveInputApplied(reserved.input.id)?.liveInputStatus).toBe("applied");

    const steerEvent = (type: "tool_call_started" | "tool_call_completed") => ({
      kind: "event" as const,
      event: {
        type,
        id: `live-input:${reserved.input.id}`,
        name: "↪️ Steered: “Use the API instead”",
        ...(type === "tool_call_completed" ? { content: "Applied to current run" } : {}),
        metadata: {
          liveInput: true,
          synthetic: true,
          inputId: reserved.input.id,
          receivedAt: "2026-09-12T10:00:01.000Z",
        },
      },
    });
    const frames = [steerEvent("tool_call_started"), steerEvent("tool_call_completed")];
    store.applyStreamFrames(turn.turnId, frames as never);
    // A replayed receipt must not duplicate the marker.
    store.applyStreamFrames(turn.turnId, frames as never);
    const detail = store.completeTurn(turn.turnId, "done");
    const assistant = detail.messages.at(-1);
    expect(assistant?.parts.filter((part) => part.type === "tool-call")).toEqual([]);
    expect(assistant?.parts).toContainEqual({
      type: "steer",
      inputId: reserved.input.id,
      messageId: reserved.message.id,
      text: "Use the API instead",
      receivedAt: "2026-09-12T10:00:01.000Z",
      quote: { text: "the sync approach", messageId: turn.userMessageId },
    });
    expect(assistant?.parts.filter((part) => part.type === "steer")).toHaveLength(1);
    expect(detail.messages.filter((message) => message.id === reserved.message.id)).toHaveLength(1);
    // The steered user row keeps its standalone identity for search and quotes.
    expect(detail.messages.find((message) => message.id === reserved.message.id)).toMatchObject({
      role: "user",
      liveInputStatus: "applied",
    });
    store.close();
  });

  it("finalizes a dispatched pending steer on its receipt before any HTTP settlement", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    const pending = store.reserveLiveInput(thread.id, "Use the API instead");
    expect(store.markLiveInputDispatchStarted(pending.input.id, turn.turnId)).toBe(true);
    const frame = { kind: "event" as const, event: {
      type: "tool_call_started" as const, id: `live-input:${pending.input.id}`, name: "↪️ Steered: guide",
      metadata: { liveInput: true, synthetic: true, inputId: pending.input.id },
    } };
    const write = store.applyStreamFrames(turn.turnId, [frame]);
    expect(write.recoveredSteers).toEqual([expect.objectContaining({
      id: pending.message.id, turnId: turn.turnId, liveInputStatus: "applied",
    })]);
    expect(store.storedLiveInput(pending.input.id)).toBeUndefined();
    expect(store.getMessage(pending.message.id)?.liveInputStatus).toBe("applied");
    expect(store.markLiveInputUncertain(pending.input.id)).toBeUndefined();
    expect(store.markLiveInputApplied(pending.input.id)).toBeUndefined();
    expect(store.applyStreamFrames(turn.turnId, [frame]).recoveredSteers).toBeUndefined();
    store.close();
  });

  it("recovers only a same-thread uncertain input with an exact stream receipt", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const other = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    const otherTurn = store.beginTurn({ threadId: other.id, text: "elsewhere", attachmentIds: [] });
    const uncertain = store.reserveLiveInput(thread.id, "Use the API instead");
    const cancelled = store.reserveLiveInput(thread.id, "Never sent");
    expect(store.markLiveInputUncertain(uncertain.input.id)).toMatchObject({ liveInputStatus: "uncertain" });
    expect(store.cancelLiveInput(cancelled.input.id)?.liveInputStatus).toBe("cancelled");
    const receipt = (inputId: string) => (["tool_call_started", "tool_call_completed"] as const).map((type) => ({
      kind: "event" as const,
      event: { type, id: `live-input:${inputId}`, name: "↪️ Steered: guide",
        metadata: { liveInput: true, synthetic: true, inputId } },
    }));
    store.applyStreamFrames(otherTurn.turnId, receipt(uncertain.input.id));
    store.applyStreamFrames(turn.turnId, [
      ...receipt("different-input"), ...receipt(cancelled.input.id),
    ]);
    expect(store.getMessage(uncertain.message.id)).toMatchObject({ liveInputStatus: "uncertain" });
    expect(store.getMessage(uncertain.message.id)?.turnId).toBeUndefined();
    expect(store.getMessage(cancelled.message.id)).toMatchObject({ liveInputStatus: "cancelled" });
    expect(store.getMessage(cancelled.message.id)?.turnId).toBeUndefined();
    const write = store.applyStreamFrames(turn.turnId, receipt(uncertain.input.id));
    expect(write.recoveredSteers).toEqual([expect.objectContaining({
      id: uncertain.message.id, turnId: turn.turnId, liveInputStatus: "applied",
    })]);
    expect(store.applyStreamFrames(turn.turnId, receipt(uncertain.input.id)).recoveredSteers).toBeUndefined();
    expect(store.markLiveInputApplied(uncertain.input.id)).toBeUndefined();
    const assistant = store.getMessage(turn.assistantMessageId);
    expect(assistant?.parts.filter((part) => part.type === "steer")).toEqual([
      expect.objectContaining({ inputId: uncertain.input.id, messageId: uncertain.message.id }),
    ]);
    expect(assistant?.parts.filter((part) => part.type === "tool-call")).toHaveLength(2);
    expect(store.getMessage(otherTurn.assistantMessageId)?.parts.filter((part) => part.type === "tool-call")).toHaveLength(1);
    store.close();
  });

  it("projects two applied steers in one turn as two markers at their own consumption points", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    const first = store.reserveLiveInput(thread.id, "Use the API instead");
    const second = store.reserveLiveInput(thread.id, "And keep the retry budget");
    expect(first.offered && second.offered).toBe(true);
    expect(store.markLiveInputApplied(first.input.id)?.liveInputStatus).toBe("applied");
    expect(store.markLiveInputApplied(second.input.id)?.liveInputStatus).toBe("applied");

    const steerFrames = (inputId: string, text: string, receivedAt: string) =>
      (["tool_call_started", "tool_call_completed"] as const).map((type) => ({
        kind: "event" as const,
        event: {
          type,
          id: `live-input:${inputId}`,
          name: `↪️ Steered: “${text}”`,
          ...(type === "tool_call_completed" ? { content: "Applied to current run" } : {}),
          metadata: { liveInput: true, synthetic: true, inputId, receivedAt },
        },
      }));
    const tool = (id: string) => [
      { kind: "event" as const, event: { type: "tool_call_started" as const, id, name: "Read", arguments: {} } },
      { kind: "event" as const, event: { type: "tool_call_completed" as const, id, name: "Read", content: "ok" } },
    ];
    store.applyStreamFrames(turn.turnId, [
      ...tool("tool-1"),
      ...steerFrames(first.input.id, "Use the API instead", "2026-09-12T10:00:01.000Z"),
      ...tool("tool-2"),
      ...steerFrames(second.input.id, "And keep the retry budget", "2026-09-12T10:00:02.000Z"),
      ...tool("tool-3"),
    ] as never);
    const detail = store.completeTurn(turn.turnId, "done");
    const assistant = detail.messages.at(-1);
    // Each steer lands between the work before and after it; no Steered rows remain.
    expect(assistant?.parts.map((part) => part.type === "tool-call" ? part.toolCallId : part.type)).toEqual([
      "tool-1", "steer", "tool-2", "steer", "tool-3", "text",
    ]);
    expect(assistant?.parts.filter((part) => part.type === "steer")).toEqual([
      expect.objectContaining({ inputId: first.input.id, messageId: first.message.id, text: "Use the API instead" }),
      expect.objectContaining({ inputId: second.input.id, messageId: second.message.id, text: "And keep the retry budget" }),
    ]);
    // Both user rows keep their standalone identity, each applied.
    for (const reserved of [first, second]) {
      expect(detail.messages.find((message) => message.id === reserved.message.id)).toMatchObject({
        role: "user",
        liveInputStatus: "applied",
      });
    }
    store.close();
  });

  it("keeps a synthetic steering row without an inputId as a completed Steered tool row", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });

    store.applyStreamFrames(turn.turnId, [
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: "live-input:follow-up-1",
          name: "↪️ Steered: “Use the API instead”",
          metadata: { liveInput: true, synthetic: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "live-input:follow-up-1",
          name: "↪️ Steered: “Use the API instead”",
          content: "Applied to current run",
          metadata: { liveInput: true, synthetic: true },
        },
      },
    ]);
    const detail = store.completeTurn(turn.turnId, "done");
    const tool = detail.messages.at(-1)?.parts.find((part) => part.type === "tool-call");

    expect(tool).toEqual({
      type: "tool-call",
      toolCallId: "live-input:follow-up-1",
      toolName: "↪️ Steered: “Use the API instead”",
      result: "Applied to current run",
      status: "complete",
    });
    store.close();
  });

  // An MCP tool's structuredContent is the only machine-readable record of its outcome:
  // `content` is the model-facing sentence. AskUser depends on this surviving the store —
  // the console reads interactionId/answered from the persisted part to re-render an
  // answered card after a reload, and without it every answered card degraded to
  // "Question unavailable".
  it.each(["restart", "agent-restart", "cancelled", "failed", "existing-note"])("Pending AskUser becomes a durable interruption note (%s)", async (cause) => {
    const base = await temporaryRoot(); cleanup.push(base); const stateDir = join(base, "state");
    const open = () => WebStore.open({ stateDir, clock: () => new Date("2000-01-01T00:00:00.000Z") });
    let store = await open(); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one"), turn = store.beginTurn({ threadId: thread.id, text: "Fictional question task.", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "tool_call_started", id: "fictional-ask", name: "mcp__host__ask_user", arguments: { message: "Fictional question." } } }]);
    if (cause === "existing-note") store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: "The question was interrupted. Answer in a new message; no tool was replayed." }]);
    if (cause === "agent-restart") store.interruptTurnForRestart(turn.turnId);
    else if (cause !== "restart") store.failTurn(turn.turnId, { message: "Fictional interruption.", cancelled: cause === "cancelled" });
    store.close(); store = await open();
    const message = store.getMessage(turn.assistantMessageId)!;
    // Quoted provider text is not a stored interruption marker.
    expect(message.parts.filter((part) => part.type === "text" && part.text === INTERRUPTED_QUESTION_NOTE)).toHaveLength(cause === "existing-note" ? 2 : 1);
    expect(message.parts.filter((part) => part.type === "text" && part.interruptedQuestion)).toHaveLength(1);
    expect(message.parts.find((part) => part.type === "tool-call")).toEqual({ type: "tool-call", toolCallId: "fictional-ask", toolName: "mcp__host__ask_user", args: { message: "Fictional question." }, status: "failed" });
    store.interruptTurn(turn.turnId); store.close(); store = await open();
    expect(store.getMessage(turn.assistantMessageId)).toEqual(message); store.close();
  });

  it.each(["answered", "expired", "result", "completed"])("does not interrupt an AskUser card with %s evidence", async (kind) => {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state"), clock: () => new Date("2000-01-01T00:00:00.000Z") });
    store.replaceAgents([agent()]); const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Fictional task.", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_started", id: "fictional-ask", name: "AskUser" } },
      ...(kind === "completed" ? [] : [{ kind: "event" as const, event: { type: "tool_call_completed" as const, id: "fictional-ask", name: "AskUser",
        ...(kind === "result" ? { content: "Fictional terminal result." } : { structuredContent: { status: kind, answered: kind === "answered", interactionId: "fictional-ask" } }) } }]),
    ]);
    const before = store.getMessage(turn.assistantMessageId)!.parts.find((part) => part.type === "tool-call");
    if (kind === "completed") store.completeTurn(turn.turnId, "Fictional reply."); else store.interruptTurn(turn.turnId);
    const parts = store.getMessage(turn.assistantMessageId)!.parts;
    expect(parts.find((part) => part.type === "tool-call")).toEqual(before);
    expect(JSON.stringify(parts)).not.toContain("The question was interrupted."); store.close();
  });

  it("persists an MCP tool's structuredContent beside its text result", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.selectThread(thread.id);
    const turn = store.beginTurn({ threadId: thread.id, text: "ask me", attachmentIds: [] });

    const structuredContent = {
      ok: true,
      answered: true,
      interactionId: "ask-1-NH9j2kc1WkMl",
      answers: [{ questionId: "q0", selectedOptionIds: ["q0o0"] }],
    };
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_started", id: "t1", name: "AskUser", arguments: {} } },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "t1",
          name: "AskUser",
          content: "The user answered:\n- Delivery: Send",
          structuredContent,
        },
      },
    ]);
    const detail = store.completeTurn(turn.turnId, "done");
    const tool = detail.messages.at(-1)?.parts.find((part) => part.type === "tool-call");

    expect(tool).toMatchObject({
      type: "tool-call",
      toolCallId: "t1",
      toolName: "AskUser",
      result: "The user answered:\n- Delivery: Send",
      structuredResult: structuredContent,
      status: "complete",
    });
    store.close();
  });

  it.each(["complete", "failed", "cancelled", "interrupted"] as const)(
    "persists a process-job start receipt only on its %s launching assistant response",
    async (status) => {
      const base = await temporaryRoot();
      cleanup.push(base);
      const stateDir = join(base, "state");
      const store = await WebStore.open({ stateDir });
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      store.selectThread(thread.id);
      const turn = store.beginTurn({ threadId: thread.id, text: "run it", attachmentIds: [] });
      const receipt = {
        schema: "mono-agent.process-job-start-receipt.v1",
        jobId: "job-1",
        tool: "Exec",
        state: "running",
        startedAt: "2026-09-08T10:00:00.000Z",
      } as const;
      store.applyStreamFrames(turn.turnId, [
        { kind: "event", event: { type: "tool_call_started", id: "launch-1", name: "Exec", arguments: {} } },
        { kind: "event", event: { type: "tool_call_completed", id: "launch-1", name: "Exec", content: "Background process job started.", structuredContent: receipt } },
      ]);
      const finished = status === "complete"
        ? store.completeTurn(turn.turnId, "started")
        : status === "interrupted"
          ? store.interruptTurn(turn.turnId)
          : store.failTurn(turn.turnId, { message: status, cancelled: status === "cancelled" });
      expect(finished.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({
        type: "tool-call",
        toolCallId: "launch-1",
        structuredResult: receipt,
      }));
      expect(finished.messages.filter((entry) => entry.role === "user").some((entry) =>
        entry.parts.some((part) => part.type === "tool-call" && part.structuredResult !== undefined))).toBe(false);
      store.close();

      const reopened = await WebStore.open({ stateDir });
      expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({
        type: "tool-call",
        toolCallId: "launch-1",
        structuredResult: receipt,
      }));
      reopened.close();
    },
  );

  it("omits structuredResult when the tool returned no structured payload", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.selectThread(thread.id);
    const turn = store.beginTurn({ threadId: thread.id, text: "read it", attachmentIds: [] });

    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_completed", id: "t1", name: "Read", content: "file body" } },
    ]);
    const detail = store.completeTurn(turn.turnId, "done");
    const tool = detail.messages.at(-1)?.parts.find((part) => part.type === "tool-call");

    expect(tool).toEqual({
      type: "tool-call",
      toolCallId: "t1",
      toolName: "Read",
      result: "file body",
      status: "complete",
    });
    store.close();
  });

  it("deletes only archived threads, removes attachment files, and sweeps crash orphans", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.selectThread(thread.id);
    await expect(store.deleteArchivedThread(thread.id)).rejects.toMatchObject({ code: "thread_not_archived" });

    const attachment = store.createUpload({
      name: "notes.txt",
      contentType: "text/plain",
      kind: "document",
      declaredSize: 5,
    });
    const attachmentPath = store.attachmentPath(attachment);
    await writeFile(attachmentPath, "hello", { mode: 0o600 });
    store.markUploadComplete(attachment.id, 5);
    const turn = store.beginTurn({ threadId: thread.id, text: "", attachmentIds: [attachment.id] });
    store.completeTurn(turn.turnId, "done");
    store.patchThread(thread.id, { archived: true });

    await expect(store.deleteArchivedThread(thread.id)).resolves.toEqual({ orphanedFiles: 0 });
    expect(store.getThread(thread.id)).toBeUndefined();
    expect(store.getStoredAttachment(attachment.id)).toBeUndefined();
    expect(store.currentThreadId()).toBeUndefined();
    await expect(lstat(attachmentPath)).rejects.toMatchObject({ code: "ENOENT" });

    const orphan = join(store.paths.uploads, "11111111-1111-4111-8111-111111111111.bin");
    await writeFile(orphan, "orphan", { mode: 0o600 });
    await expect(store.purgeUnreferencedAttachmentFiles()).resolves.toBe(1);
    await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    store.close();
  });

  it("conditionally deletes only conversations with no authoritative activity", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const empty = store.createThread("agent-one");
    store.patchThread(empty.id, { archived: true });

    await expect(store.deleteArchivedThread(empty.id, { emptyOnly: true }))
      .resolves.toEqual({ orphanedFiles: 0 });

    const used = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: used.id, text: "hello", attachmentIds: [] });
    store.completeTurn(turn.turnId, "world");
    store.patchThread(used.id, { archived: true });

    await expect(store.deleteArchivedThread(used.id, { emptyOnly: true }))
      .rejects.toMatchObject({ code: "thread_not_empty" });
    expect(store.getThread(used.id)).toBeDefined();

    const ledgerOnly = store.createThread("agent-one");
    store.claimWebSubmission({
      threadId: ledgerOnly.id,
      submissionId: "11111111-1111-4111-8111-111111111111",
      payloadSha256: "a".repeat(64),
      create: () => ({ outcome: "rejected", reason: "active_attachments_unsupported" }),
    });
    store.patchThread(ledgerOnly.id, { archived: true });
    await expect(store.deleteArchivedThread(ledgerOnly.id, { emptyOnly: true }))
      .rejects.toMatchObject({ code: "thread_not_empty" });
    await expect(store.deleteArchivedThread(ledgerOnly.id)).resolves.toEqual({ orphanedFiles: 0 });
    expect(store.getThread(ledgerOnly.id)).toBeUndefined();
    store.close();
  });

  it("reopens and replays a durable submission ledger entry without recreating it", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const submissionId = "11111111-1111-4111-8111-111111111111";
    const payloadSha256 = "a".repeat(64);
    expect(store.claimWebSubmission({
      threadId: thread.id,
      submissionId,
      payloadSha256,
      create: () => ({ outcome: "rejected", reason: "active_attachments_unsupported" }),
    })).toMatchObject({ created: true });
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.webSubmission(thread.id, submissionId)).toEqual({
      threadId: thread.id,
      submissionId,
      payloadSha256,
      outcome: "rejected",
      reason: "active_attachments_unsupported",
    });
    expect(reopened.claimWebSubmission({
      threadId: thread.id,
      submissionId,
      payloadSha256,
      create: () => { throw new Error("must not recreate"); },
    })).toMatchObject({ created: false });
    expect(() => reopened.claimWebSubmission({
      threadId: thread.id,
      submissionId,
      payloadSha256: "b".repeat(64),
      create: () => ({ outcome: "turn" }),
    })).toThrowError(expect.objectContaining({ code: "submission_conflict" }));
    reopened.close();
  });

  it("enforces one active turn per thread while allowing parallel threads", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const one = store.createThread("agent-one");
    const two = store.createThread("agent-one");
    const first = store.beginTurn({ threadId: one.id, text: "one", attachmentIds: [] });
    expect(() => store.beginTurn({ threadId: one.id, text: "again", attachmentIds: [] })).toThrowError(/active turn/u);
    expect(store.beginTurn({ threadId: two.id, text: "parallel", attachmentIds: [] }).turnId).toBeTruthy();
    store.interruptTurn(first.turnId);
    store.close();
  });

  it("persists live follow-ups on the active turn and records proven consumption", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({
      threadId: thread.id,
      text: "Initial request",
      attachmentIds: [],
      model: "provider/default",
      effort: "high",
    });

    const reserved = store.reserveLiveInput(thread.id, "Use the second approach");
    expect(reserved).toMatchObject({
      offered: true,
      input: { status: "offered", text: "Use the second approach" },
      message: { turnId: turn.turnId, liveInputStatus: "pending" },
    });
    expect(store.markLiveInputApplied(reserved.input.id)).toMatchObject({
      id: reserved.message.id,
      liveInputStatus: "applied",
    });
    expect(store.queuedLiveInputThreadIds()).toEqual([]);
    store.completeTurn(turn.turnId, "Applied");

    const detail = store.getThreadDetail(thread.id);
    expect(detail?.messages.map((message) => [message.role, message.liveInputStatus])).toEqual([
      ["user", undefined],
      ["user", "applied"],
      ["assistant", undefined],
    ]);
    store.close();
  });

  it("keeps a quoted follow-up's quote across every live-input settlement", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Initial request", attachmentIds: [] });
    const quote = { text: "the sync approach", messageId: turn.userMessageId };

    const applied = store.reserveLiveInput(thread.id, "Applied steer", quote);
    const queued = store.reserveLiveInput(thread.id, "Queued steer", quote);
    expect(store.markLiveInputApplied(applied.input.id)).toMatchObject({
      liveInputStatus: "applied",
      quote,
    });
    expect(store.queueLiveInput(queued.input.id)).toMatchObject({
      liveInputStatus: "queued",
      quote,
    });
    // A reopened store reads the same durable quote back, not a stripped row.
    store.close();
    const reopened = await WebStore.open({ stateDir: join(base, "state") });
    expect(reopened.getMessage(applied.message.id)).toMatchObject({ quote });
    expect(reopened.getMessage(queued.message.id)).toMatchObject({ quote });
    reopened.close();
  });

  it("does not elevate a host wake through a steer; typed and promoted owner turns still qualify", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    try {
      store.replaceAgents([agent()]);
      const threadId = store.createThread("agent-one").id;
      const typed = store.beginTurn({ threadId, text: "Run the check", attachmentIds: [] });
      expect(store.isOwnerConsoleTurn(threadId, typed.turnId)).toBe(true);
      expect(store.isOwnerConsoleTurn(threadId, typed.turnId, typed.userMessageId)).toBe(true);
      store.completeTurn(typed.turnId, "Checked");
      const wake = store.beginAssistantTurn({ threadId, prompt: "Check progress" });
      const applied = store.reserveLiveInput(threadId, "Use the short version");
      store.markLiveInputApplied(applied.input.id);
      expect(store.isOwnerConsoleTurn(threadId, wake.turnId)).toBe(false);
      expect(store.isOwnerConsoleTurn(threadId, wake.turnId, applied.message.id)).toBe(false);
      const queued = store.reserveLiveInput(threadId, "Follow up");
      store.queueLiveInput(queued.input.id);
      store.completeTurn(wake.turnId, "Finished");
      const promoted = store.promoteNextQueuedLiveInput(threadId)!;
      expect(store.isOwnerConsoleTurn(threadId, promoted.turnId)).toBe(true);
      expect(store.isOwnerConsoleTurn(threadId, promoted.turnId, queued.message.id)).toBe(true);
    } finally { store.close(); }
  });

  it("promotes a queued follow-up with the idle thread's captured route", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.patchThread(thread.id, { model: "provider/queued", effort: "high" });
    const reserved = store.reserveLiveInput(thread.id, "Run after the current work");
    expect(reserved).toMatchObject({ offered: false, message: { liveInputStatus: "queued" } });

    const promoted = store.promoteNextQueuedLiveInput(thread.id);
    expect(promoted).toMatchObject({ text: "Run after the current work", userMessageId: reserved.message.id });
    expect(promoted?.thread.runState).toMatchObject({
      status: "running",
      model: "provider/queued",
      effort: "high",
    });
    expect(store.getThreadDetail(thread.id)?.messages).toEqual([
      expect.objectContaining({
        id: reserved.message.id,
        role: "user",
        turnId: promoted?.turnId,
        parts: [{ type: "text", text: "Run after the current work" }],
      }),
      expect.objectContaining({ role: "assistant", status: "running" }),
    ]);
    if (promoted !== undefined) store.completeTurn(promoted.turnId, "Done");
    store.close();
  });

  it("keeps an active default-routed turn's null route when its follow-up is promoted", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.patchThread(thread.id, { model: "provider/thread", effort: "high" });
    const active = store.beginTurn({
      threadId: thread.id,
      text: "Use the agent defaults for this turn",
      attachmentIds: [],
    });
    const reserved = store.reserveLiveInput(thread.id, "Keep the active route");
    expect(reserved.offered).toBe(true);
    expect(store.queueLiveInput(reserved.input.id)?.liveInputStatus).toBe("queued");
    store.completeTurn(active.turnId, "Done");

    const promoted = store.promoteNextQueuedLiveInput(thread.id);
    expect(promoted?.thread.runState.status).toBe("running");
    expect(promoted?.thread.runState.model).toBeUndefined();
    expect(promoted?.thread.runState.effort).toBeUndefined();
    if (promoted !== undefined) store.completeTurn(promoted.turnId, "Done");
    store.close();
  });

  it("recovers an unsettled live follow-up as queued after restart", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.beginTurn({ threadId: thread.id, text: "Still running", attachmentIds: [] });
    const live = store.reserveLiveInput(thread.id, "Do not lose this");
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThread(thread.id)?.runState.status).toBe("interrupted");
    expect(reopened.getThreadDetail(thread.id)?.messages.find((message) => message.id === live.message.id))
      .toMatchObject({ liveInputStatus: "queued", parts: [{ type: "text", text: "Do not lose this" }] });
    expect(reopened.queuedLiveInputThreadIds()).toEqual([thread.id]);
    reopened.close();
  });

  it("recovers a dispatch-marked follow-up as uncertain without promotion", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Still running", attachmentIds: [] });
    const live = store.reserveLiveInput(thread.id, "Maybe delivered");
    expect(store.markLiveInputDispatchStarted(live.input.id, "wrong-turn")).toBe(false);
    expect(store.markLiveInputDispatchStarted(live.input.id, turn.turnId)).toBe(true);
    expect(store.markLiveInputDispatchStarted(live.input.id, turn.turnId)).toBe(false);
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.find((message) => message.id === live.message.id))
      .toMatchObject({ liveInputStatus: "uncertain", parts: [{ type: "text", text: "Maybe delivered" }] });
    expect(reopened.queuedLiveInputThreadIds()).toEqual([]);
    reopened.close();
  });

  it("clears a dispatch marker only in the proved-safe requeue transaction", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Still running", attachmentIds: [] });
    const live = store.reserveLiveInput(thread.id, "Safely removed");
    expect(store.markLiveInputDispatchStarted(live.input.id, turn.turnId)).toBe(true);
    expect(store.queueLiveInput(live.input.id)?.liveInputStatus).toBe("queued");
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getMessage(live.message.id)?.liveInputStatus).toBe("queued");
    expect(reopened.queuedLiveInputThreadIds()).toEqual([thread.id]);
    reopened.close();
  });

  it("cancels unmarked live input but permanently marks dispatch-started input uncertain", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Still running", attachmentIds: [] });
    const unmarked = store.reserveLiveInput(thread.id, "Definitely not dispatched");
    const marked = store.reserveLiveInput(thread.id, "Dispatch may have started");
    expect(store.markLiveInputDispatchStarted(marked.input.id, turn.turnId)).toBe(true);

    const cancelled = store.cancelLiveInputs(thread.id);

    expect(cancelled.find((message) => message.id === unmarked.message.id)?.liveInputStatus).toBe("cancelled");
    expect(cancelled.find((message) => message.id === marked.message.id)?.liveInputStatus).toBe("uncertain");
    expect(store.queuedLiveInputThreadIds()).toEqual([]);
    store.close();
  });

  it("round-trips persisted and deferred canonical history metadata on the same rendered tool record", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: "tool-history-1",
          name: "Bash",
          arguments: { command: "false" },
          history: {
            recordId: "sth1_start",
            sequence: 1,
            persistence: "persisted",
            originalBytes: 19,
            retainedBytes: 19,
            untrusted: true,
          },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "tool-history-1",
          name: "Bash",
          content: "exit 1",
          isError: true,
          history: {
            persistence: "deferred",
            terminalState: "exit_nonzero",
            artifactReferences: [{ id: "stha1_output", available: false }],
            untrusted: true,
          },
        },
      },
    ]);
    store.completeTurn(turn.turnId, "done");
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts).toContainEqual({
      type: "tool-call",
      toolCallId: "tool-history-1",
      toolName: "Bash",
      args: { command: "false" },
      result: "exit 1",
      status: "failed",
      history: {
        persistence: "deferred",
        terminalState: "exit_nonzero",
        artifactReferences: [{ id: "stha1_output", available: false }],
        untrusted: true,
      },
    });
    reopened.close();
  });

  it("canonicalizes or drops adversarial started/completed history before reopen", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    const oversizedRecordId = "x".repeat(4_097);
    store.applyStreamFrames(turn.turnId, [
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: "stale-after-complete",
          name: "Bash",
          history: {
            recordId: "sth1_valid_start",
            sequence: 1,
            persistence: "persisted",
            untrusted: true,
          },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "stale-after-complete",
          name: "Bash",
          content: "done",
          history: {
            persistence: "persisted",
            terminalState: "future-terminal-state",
            untrusted: true,
          },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: "bad-start",
          name: "Read",
          history: { recordId: oversizedRecordId, persistence: "persisted", untrusted: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "bad-complete",
          name: "Write",
          content: "done",
          history: {
            persistence: "persisted",
            artifactReferences: [{ id: "artifact\ncontrol", available: true }],
            untrusted: true,
          },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "canonical-complete",
          name: "Search",
          content: "done",
          history: {
            recordId: "sth1_canonical",
            sequence: 9,
            persistence: "persisted",
            terminalState: "success",
            artifactReferences: [{ id: "stha1_output", available: true, staleLocation: "/private/tmp/out" }],
            untrusted: true,
            staleProducerField: "must not persist",
          },
        },
      },
    ] as never);
    store.completeTurn(turn.turnId, "done");
    const databasePath = store.paths.database;
    store.close();

    const inspected = new DatabaseSync(databasePath);
    const stored = inspected.prepare("SELECT parts_json FROM messages WHERE id = ?")
      .get(turn.assistantMessageId) as unknown as { parts_json: string };
    inspected.close();
    expect(stored.parts_json).not.toContain("future-terminal-state");
    expect(stored.parts_json).not.toContain("staleProducerField");
    expect(stored.parts_json).not.toContain("staleLocation");
    expect(stored.parts_json).not.toContain(oversizedRecordId);

    const reopened = await WebStore.open({ stateDir });
    const calls = reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts
      .filter((part) => part.type === "tool-call") ?? [];
    expect(calls.find((part) => part.toolCallId === "stale-after-complete")).not.toHaveProperty("history");
    expect(calls.find((part) => part.toolCallId === "bad-start")).not.toHaveProperty("history");
    expect(calls.find((part) => part.toolCallId === "bad-complete")).not.toHaveProperty("history");
    expect(calls.find((part) => part.toolCallId === "canonical-complete")).toMatchObject({
      history: {
        recordId: "sth1_canonical",
        sequence: 9,
        persistence: "persisted",
        terminalState: "success",
        artifactReferences: [{ id: "stha1_output", available: true }],
        untrusted: true,
      },
    });
    reopened.close();
  });

  it("persists quote metadata without exposing its storage telemetry as message content", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const otherThread = store.createThread("agent-one");
    const first = store.beginTurn({ threadId: thread.id, text: "Source prompt", attachmentIds: [] });
    store.completeTurn(first.turnId, "A source response");
    const other = store.beginTurn({ threadId: otherThread.id, text: "Other", attachmentIds: [] });
    store.completeTurn(other.turnId, "Other response");

    const quoted = store.beginTurn({
      threadId: thread.id,
      text: "Please expand on this.",
      attachmentIds: [],
      quote: { text: "source response", messageId: first.assistantMessageId },
    });
    const userMessage = store.getThreadDetail(thread.id)?.messages.at(-2);
    expect(quoted.quote).toEqual({
      text: "source response",
      messageId: first.assistantMessageId,
    });
    expect(userMessage).toMatchObject({
      quote: { text: "source response", messageId: first.assistantMessageId },
      parts: [{ type: "text", text: "Please expand on this." }],
    });
    expect(() => store.beginTurn({
      threadId: otherThread.id,
      text: "Cross-thread quote",
      attachmentIds: [],
      quote: { text: "source response", messageId: first.assistantMessageId },
    })).toThrowError(expect.objectContaining({ code: "invalid_quote" }));
    store.interruptTurn(quoted.turnId);
    store.close();

    const reopened = await WebStore.open({ stateDir: join(base, "state") });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-2)).toMatchObject({
      quote: { text: "source response", messageId: first.assistantMessageId },
      parts: [{ type: "text", text: "Please expand on this." }],
    });
    reopened.close();
  });

  it("recovers running turns as interrupted after an unclean restart", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.beginTurn({ threadId: thread.id, text: "unfinished", attachmentIds: [] });
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThread(thread.id)?.runState).toMatchObject({ status: "interrupted", error: { code: "interrupted" } });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.status).toBe("interrupted");
    reopened.close();
  });

  it("commits ten uploads at exactly 200 MiB; refuses one more byte or file atomically", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const { id: threadId } = store.createThread("agent-one");
    const ids = Array.from({ length: 11 }, (_, i) => {
      const { id } = store.createUpload({ name: `file-${i}`, contentType: "application/octet-stream", kind: "document" });
      return store.markUploadComplete(id, i === 0 ? 209715191 : i === 10 ? 2 : 1).id;
    });
    const begin = (attachmentIds: string[]) => store.beginTurn({ threadId, text: "", attachmentIds });
    expect(() => begin(ids)).toThrow(/10 distinct/u);
    expect(() => begin([...ids.slice(0, 9), ids[10]!])).toThrow(/200 MiB/u);
    expect(begin(ids.slice(0, 10)).attachments.map(item => item.id)).toEqual(ids.slice(0, 10));
    store.close();
  });

  it("rechecks sweep candidates after each wait before removing a newly active PUT", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    const ids = ["first", "second"].map(name => store.createUpload({ name, contentType: "text/plain", kind: "document" }).id);
    const active = new Map<string, number>();
    const purge = store.purgeStagedAttachments("9999-01-01T00:00:00.000Z", active);
    for (const id of ids) active.set(id, 1);
    expect(await purge).toBe(1);
    expect(ids.filter(id => !!store.getStoredAttachment(id))).toHaveLength(1);
    store.close();
  });

  it("commits ready staged attachments to the user message and never purges them", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const committed = store.createUpload({ name: "notes.txt", contentType: "text/plain", kind: "document", declaredSize: 5 });
    await writeFile(store.attachmentPath(committed), "hello", { mode: 0o600 });
    store.markUploadComplete(committed.id, 5);
    const staged = store.createUpload({ name: "stale.txt", contentType: "text/plain", kind: "document", declaredSize: 1 });

    const turn = store.beginTurn({ threadId: thread.id, text: "", attachmentIds: [committed.id] });
    expect(store.getThreadDetail(thread.id)?.messages[0]?.attachments[0]).toMatchObject({ name: "notes.txt", status: "committed", uploaded: true });
    expect(store.getStoredAttachment(committed.id)?.threadId).toBe(thread.id);
    expect(await store.purgeStagedAttachments("9999-01-01T00:00:00.000Z")).toBe(1);
    expect(store.getStoredAttachment(staged.id)).toBeUndefined();
    expect(store.getStoredAttachment(committed.id)).toBeDefined();
    store.interruptTurn(turn.turnId);
    store.close();
  });

  it("disables sends when the bound agent goes offline and uploads for legacy agents", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent("legacy", false)]);
    const thread = store.createThread("legacy");
    expect(store.getThread(thread.id)).toMatchObject({ canSend: true, canUpload: false });

    store.replaceAgents([]);
    expect(store.getThread(thread.id)).toMatchObject({ canSend: false, canUpload: false, sourceId: "legacy" });
    expect(() => store.beginTurn({ threadId: thread.id, text: "offline", attachmentIds: [] })).toThrowError(/offline/u);
    store.close();
  });

  it("keeps staged rows recoverable when file removal fails", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    const attachment = store.createUpload({ name: "keep.txt", contentType: "text/plain", kind: "document", declaredSize: 4 });
    await writeFile(store.attachmentPath(attachment), "keep", { mode: 0o600 });
    await chmod(store.paths.uploads, 0o500);
    try {
      await expect(store.removeStagedAttachment(attachment.id)).rejects.toBeDefined();
      expect(store.getStoredAttachment(attachment.id)).toBeDefined();
    } finally {
      await chmod(store.paths.uploads, 0o700);
    }
    await expect(store.removeStagedAttachment(attachment.id)).resolves.toBeUndefined();
    store.close();
  });

  it("maps warnings/failover/usage and persists runtime telemetry payloads", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({
      threadId: thread.id,
      text: "telemetry",
      attachmentIds: [],
      model: "primary",
      effort: "high",
      requestedModel: "primary",
      requestedEffort: "high",
    });
    const streamed = store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "runtime_warning", message: "fallback", warningKind: "provider" } },
      { kind: "event", event: { type: "runtime_telemetry", kind: "provider_execution_config", data: { model: "primary", effort: "high", effectiveEffort: "high" } } },
      { kind: "event", event: { type: "provider_status", kind: "retry_started", model: "primary", retryIndex: 1, reason: "overloaded" } },
      { kind: "event", event: { type: "provider_status", kind: "failover_started", from: "primary", to: "actual", attemptIndex: 1, reason: "overloaded" } },
      { kind: "event", event: { type: "usage_update", model: "two", cumulativeUsd: 0.01 } },
      { kind: "event", event: { type: "runtime_telemetry", kind: "provider_execution_config", data: { model: "actual", effort: "xhigh", effectiveEffort: "max" } } },
      {
        kind: "event",
        event: {
          type: "runtime_telemetry",
          kind: "context_usage",
          data: { contextWindow: 372_000, tokens: { total: 12_345 } },
        },
      },
    ]);
    expect(streamed.attributionChanged).toBe(true);
    expect(streamed.delta?.attribution).toMatchObject({
      requested: { model: "primary", effort: "high" },
      attempted: { model: "actual", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback",
      transitions: [{ from: "primary", to: "actual", attemptIndex: 1, reason: "overloaded" }],
      retries: [{ model: "primary", retryIndex: 1, reason: "overloaded" }],
    });
    expect(streamed.delta?.attribution).not.toHaveProperty("executed");
    const detail = store.completeTurn(turn.turnId, "", {
      runtime: { model: "actual", effort: "xhigh", effectiveEffort: "max" },
    });
    expect(detail.thread.runState).toMatchObject({
      model: "actual",
      effort: "xhigh",
      attribution: {
        requested: { model: "primary", effort: "high" },
        attempted: { model: "actual", effort: "xhigh", effectiveEffort: "max" },
        executed: { model: "actual", effort: "xhigh", effectiveEffort: "max" },
        disposition: "fallback",
      },
    });
    expect(detail.messages.at(-1)?.attribution).toEqual(detail.thread.runState.attribution);
    expect(detail.messages.at(-1)?.parts.map((part) => part.type === "telemetry" ? part.event : part.type)).toEqual([
      "runtime_warning", "runtime_telemetry", "provider_status", "provider_status", "usage_update", "runtime_telemetry", "runtime_telemetry",
    ]);
    expect(detail.messages.at(-1)?.parts.at(-1)).toEqual({
      type: "telemetry",
      event: "runtime_telemetry",
      data: {
        type: "runtime_telemetry",
        kind: "context_usage",
        data: { contextWindow: 372_000, tokens: { total: 12_345 } },
      },
    });
    store.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.attribution)
      .toEqual(detail.thread.runState.attribution);
    reopened.close();
  });

  it("keeps failed routes unexecuted and bounds fallback history first-plus-newest", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({
      threadId: thread.id,
      text: "telemetry",
      attachmentIds: [],
      requestedModel: "route-0",
    });
    const frames = Array.from({ length: 40 }, (_, index) => ({
      kind: "event" as const,
      event: {
        type: "provider_status" as const,
        kind: "failover_started" as const,
        from: `route-${String(index)}`,
        to: `route-${String(index + 1)}`,
        attemptIndex: index + 1,
        reason: `classified-${String(index)}-${"x".repeat(200)}`,
      },
    }));
    store.applyStreamFrames(turn.turnId, frames);
    const detail = store.failTurn(turn.turnId, { message: "all routes failed", cancelled: false });
    const attribution = detail.thread.runState.attribution;

    expect(attribution).toMatchObject({ disposition: "fallback", truncated: true });
    expect(attribution?.transitions).toHaveLength(32);
    expect(attribution?.transitions[0]).toMatchObject({ from: "route-0", to: "route-1" });
    expect(attribution?.transitions.at(-1)).toMatchObject({ from: "route-39", to: "route-40" });
    expect(attribution?.transitions.at(-1)?.reason).toHaveLength(128);
    expect(attribution).not.toHaveProperty("executed");
    store.close();
  });

  it("does not label a same-model retry as fallback", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({
      threadId: thread.id,
      text: "retry",
      attachmentIds: [],
      model: "primary",
      requestedModel: "primary",
    });
    store.applyStreamFrames(turn.turnId, [{
      kind: "event",
      event: { type: "provider_status", kind: "retry_started", model: "primary", retryIndex: 1, reason: "overloaded" },
    }]);
    const detail = store.completeTurn(turn.turnId, "done", { runtime: { model: "primary" } });
    expect(detail.thread.runState.attribution).toMatchObject({
      disposition: "requested",
      executed: { model: "primary" },
      transitions: [],
      retries: [{ model: "primary", retryIndex: 1, reason: "overloaded" }],
    });
    store.close();
  });

  it("labels a terminal model mismatch as fallback without inventing a reason", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({
      threadId: thread.id,
      text: "bridge without route events",
      attachmentIds: [],
      model: "primary",
      requestedModel: "primary",
    });
    const detail = store.completeTurn(turn.turnId, "done", { runtime: { model: "fallback" } });

    expect(detail.thread.runState.attribution).toEqual({
      requested: { model: "primary" },
      attempted: { model: "fallback" },
      executed: { model: "fallback" },
      disposition: "fallback",
      transitions: [],
      retries: [],
    });
    store.close();
  });

  it("persists manual markers and keeps usage telemetry on the last settled answer", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const other = store.createThread("agent-one");
    expect(store.recordManualCompaction(thread.id, { status: "skipped", trigger: "manual", operationId: "no-answer", reason: "nothing_to_compact" })).toBeUndefined();
    const turn = store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
    store.completeTurn(turn.turnId, "answer");
    const id = store.recordManualCompaction(thread.id, {
      status: "succeeded", trigger: "manual", operationId: "c1", tokensBefore: 50_000, tokensAfter: 10_000,
    });
    expect(id).toBe(turn.assistantMessageId);
    expect(store.getThreadDetail(thread.id)?.messages.find((m) => m.parts[0]?.type === "conversation-marker" && m.parts[0].kind === "compaction" && m.parts[0].operationId === "no-answer")?.parts[0]).toMatchObject({ reason: "nothing_to_compact" });
    store.recordManualCompaction(thread.id, { status: "succeeded", trigger: "manual", operationId: "c1", tokensBefore: 50_000, tokensAfter: 10_000 });
    store.recordManualCompaction(thread.id, { status: "failed", trigger: "manual", operationId: "unknown-reason", reason: "synthetic-provider-detail" as never });
    const markers = store.getThreadDetail(thread.id)?.messages.filter((m) => m.role === "system" && m.parts[0]?.type === "conversation-marker" && m.parts[0].kind === "compaction");
    expect(markers).toHaveLength(3);
    expect(markers?.find((m) => m.parts[0]?.type === "conversation-marker" && m.parts[0].kind === "compaction" && m.parts[0].operationId === "unknown-reason")?.parts[0]).not.toHaveProperty("reason");
    expect(JSON.stringify(store.getThreadDetail(thread.id))).not.toContain("synthetic-provider-detail");
    const next = store.beginTurn({ threadId: thread.id, text: "follow up", attachmentIds: [] });
    expect(store.conversationMarkersForTurn(next.turnId)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "compaction", operationId: "c1" })]));
    expect(JSON.stringify(store.getThreadDetail(thread.id)?.messages.find((m) => m.id === id)?.parts)).toContain('"status":"succeeded"');
    expect(store.getThreadDetail(other.id)?.messages).toEqual([]);
    store.close();
  });

  it("round-trips every allow-listed compaction reason from the store to the webapp detail", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Fictional inventory check", attachmentIds: [] });
      for (const reason of [...manualCompactionReasons, "unknown_future_code"]) {
        store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "runtime_telemetry", kind: "context_compaction",
          data: { operationId: reason === "unknown_future_code" ? "fictional-future" : reason, status: "failed",
            trigger: "proactive", reason, message: "Fictional unsafe provider text", httpStatus: reason === "rate_limited" ? 429 : "unsafe" } } }]);
      }
      store.completeTurn(turn.turnId, "Done");
      for (const reason of manualCompactionReasons) {
        store.recordManualCompaction(thread.id, { status: "failed", trigger: "manual", operationId: `manual-${reason}`, reason });
      }
      const messages = store.getThreadDetail(thread.id, { limit: 100 })!.messages;
      const markers = messages.flatMap(message => message.parts)
        .filter(part => part.type === "conversation-marker" && part.kind === "compaction");
      expect(markers).toHaveLength(manualCompactionReasons.length * 2 + 1);
      for (const marker of markers) {
        if (marker.operationId === "fictional-future") {
          expect(marker).not.toHaveProperty("reason");
          expect(marker).not.toHaveProperty("httpStatus");
          expect(compactionFailureDetail(marker)).toBeUndefined();
        } else {
          const reason = marker.operationId.replace(/^manual-/, "") as (typeof manualCompactionReasons)[number];
          expect(marker.reason).toBe(reason);
          const label = compactionReasonLabels[reason];
          expect(label).toBeTruthy();
          if (marker.trigger === "automatic" && reason === "rate_limited") {
            expect(marker.httpStatus).toBe(429);
            expect(compactionFailureDetail(marker)).toBe("Provider rate limit reached (HTTP 429).");
          } else {
            expect(compactionFailureDetail(marker)).toBe(label);
            expect(marker).not.toHaveProperty("httpStatus");
          }
        }
      }
      expect(JSON.stringify(messages)).not.toMatch(/unknown_future_code|Fictional unsafe provider text/);
    } finally { store.close(); }
  });

  it("hides unpaid automatic no-ops and their inline running rows, but keeps paid skips and refusals", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Fictional inventory check", attachmentIds: [] });
      const apply = (operationId: string, status: string, reason?: string, accounting?: unknown) => store.applyStreamFrames(turn.turnId, [{
        kind: "event", event: { type: "runtime_telemetry", kind: "context_compaction", data: { operationId, status, trigger: "proactive", reason, accounting } },
      }]);
      apply("fictional-unpaid", "running");
      expect(JSON.stringify(store.getThreadDetail(thread.id))).toContain("fictional-unpaid");
      apply("fictional-unpaid", "skipped", "nothing_to_compact", { requests: [] });
      apply("fictional-guard", "skipped", "below_trigger");
      apply("fictional-paid", "skipped", "nothing_to_compact", { requests: [{ providerInvoked: true }] });
      apply("fictional-refused", "skipped", "protected_tuples_missing");
      apply("fictional-cut-off", "failed", "output_truncated");
      apply("fictional-over-budget", "skipped", "summary_budget_exceeded");
      apply("fictional-degraded", "succeeded", "protected_tuples_missing");
      apply("fictional-overshoot", "succeeded", "summary_budget_exceeded");
      apply("fictional-unsafe-note", "succeeded", "provider_error");
      const detail = store.getThreadDetail(thread.id)!;
      const markers = detail.messages.flatMap(message => message.parts)
        .filter(part => part.type === "conversation-marker" && part.kind === "compaction");
      expect(markers.map(({ operationId, status, reason }) => [operationId, status, reason])).toEqual([
        ["fictional-paid", "skipped", "nothing_to_compact"], ["fictional-refused", "skipped", "protected_tuples_missing"],
        ["fictional-cut-off", "failed", "output_truncated"], ["fictional-over-budget", "skipped", "summary_budget_exceeded"],
        ["fictional-degraded", "succeeded", "protected_tuples_missing"], ["fictional-overshoot", "succeeded", "summary_budget_exceeded"],
        ["fictional-unsafe-note", "succeeded", undefined],
      ]);
      expect(JSON.stringify(detail)).not.toMatch(/fictional-unpaid|fictional-guard/);
    } finally { store.close(); }
  });

  it("persists additive session boundary facts as opaque telemetry across reopen", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
    const event = { type: "runtime_telemetry" as const, kind: "session_boundary", data: {
      kind: "resume_replay", reason: "model_change", context: "reconstructed", replayedMessageCount: 4,
      toolProjectionBytes: 100, toolProjectionRecords: 1, coverageStartTimestamp: "2030-01-01T00:00:00Z",
    } };
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event }]);
    store.completeTurn(turn.turnId, "done");
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const assistant = reopened.getThreadDetail(thread.id)?.messages.find((message) => message.id === turn.assistantMessageId);
      expect(assistant?.parts).toContainEqual({ type: "telemetry", event: "runtime_telemetry", data: event });
    } finally { reopened.close(); }
  });

  it("retains a lost manual compaction response as an unknown timeline row across restart", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    store.recordManualCompactionFailure(thread.id, "outcome_unknown");
    expect(store.getThreadDetail(thread.id)?.messages[0]?.parts[0]).toMatchObject({
      kind: "compaction", status: "failed", reason: "outcome_unknown", trigger: "manual",
    });
    store.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages[0]?.parts[0]).toMatchObject({
      kind: "compaction", status: "failed", reason: "outcome_unknown",
    });
    reopened.close();
  });

  it("updates a compaction lifecycle in place while keeping distinct operations", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "compact", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: {
      type: "runtime_telemetry", kind: "context_compaction",
      data: { operationId: "compact-1", status: "running", sdk: "pi", trigger: "proactive" },
    } }]);
    expect(store.getThreadDetail(thread.id)?.messages.filter((m) => m.role === "system")).toHaveLength(0);
    store.applyStreamFrames(turn.turnId, [
      {
        kind: "event",
        event: {
          type: "runtime_telemetry",
          kind: "context_compaction",
          data: {
            operationId: "compact-1",
            status: "succeeded",
            sdk: "pi",
            trigger: "proactive",
            tokensBefore: 80_000,
            tokensAfter: 20_000,
            tokenCountsExact: false,
          },
        },
      },
      {
        kind: "event",
        event: {
          type: "runtime_telemetry",
          kind: "context_compaction",
          data: { operationId: "compact-2", status: "skipped", sdk: "pi", trigger: "manual", reason: "model_changed" },
        },
      },
    ]);

    const markers = () => store.getThreadDetail(thread.id)?.messages.filter((m) => m.role === "system" && m.parts[0]?.type === "conversation-marker" && m.parts[0].kind === "compaction");
    expect(markers()).toHaveLength(2);
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "runtime_telemetry", kind: "context_compaction", data: { operationId: "compact-1", status: "succeeded", sdk: "pi", trigger: "proactive", tokensBefore: 80_000, tokensAfter: 20_000, tokenCountsExact: false } } }]);
    expect(markers()).toHaveLength(2);
    store.completeTurn(turn.turnId, "done");
    const next = store.beginTurn({ threadId: thread.id, text: "next", attachmentIds: [] });
    expect(store.conversationMarkersForTurn(next.turnId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "compaction", operationId: "compact-1", trigger: "automatic" }),
      expect.objectContaining({ kind: "compaction", operationId: "compact-2", status: "skipped", reason: "model_changed" }),
    ]));
    const assistant = store.getThreadDetail(thread.id)?.messages.find((m) => m.id === turn.assistantMessageId);
    expect(assistant?.parts).toEqual(expect.arrayContaining([
      {
        type: "telemetry",
        event: "runtime_telemetry",
        data: {
          type: "runtime_telemetry",
          kind: "context_compaction",
          data: {
            operationId: "compact-1",
            status: "succeeded",
            sdk: "pi",
            trigger: "proactive",
            tokensBefore: 80_000,
            tokensAfter: 20_000,
            tokenCountsExact: false,
          },
        },
      },
      {
        type: "telemetry",
        event: "runtime_telemetry",
        data: {
          type: "runtime_telemetry",
          kind: "context_compaction",
          data: { operationId: "compact-2", status: "skipped", sdk: "pi", trigger: "manual", reason: "model_changed" },
        },
      },
    ]));
    store.close();
  });

  it("keeps first inline and durable compaction facts, and never revives a benign skip across flushes", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Check the fictional inventory", attachmentIds: [] });
      const success = "abcdef01-2345-4678-89ab-cdef01234567", skip = "abcdef02-2345-4678-89ab-cdef01234567";
      const write = (operationId: string, data: object) => store.applyStreamFrames(turn.turnId, [{ kind: "event", event: {
        type: "runtime_telemetry", kind: "context_compaction", data: { operationId, trigger: "overflow", ...data },
      } }]);
      const prepare = (operationId: string) => ({ status: "running", progress: { stage: "prepare", operationId, sequence: 1 } });
      write(success, prepare(success));
      const accounting = { requests: [{ providerInvoked: true }] };
      write(success, { status: "succeeded", tokensBefore: 13_579, tokensAfter: 502, previewSupported: true, accounting });
      write(success, { status: "succeeded", tokensBefore: 99_999, tokensAfter: 99 });
      write(success, prepare(success));
      write(skip, prepare(skip));
      write(skip, { status: "skipped", reason: "nothing_to_compact", accounting: { requests: [] } });
      const replay = write(skip, prepare(skip));
      expect(replay.delta?.ops).toEqual([]);
      write(skip, { status: "succeeded", tokensBefore: 999, tokensAfter: 1 });
      const messages = store.getThreadDetail(thread.id)!.messages;
      expect(JSON.stringify(messages)).not.toContain(skip);
      expect(messages.find(message => message.id === turn.assistantMessageId)?.parts).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ data: expect.objectContaining({ operationId: success, status: "succeeded", tokensBefore: 13_579,
          tokensAfter: 502, previewSupported: true, accounting }) }),
      }));
      const markers = messages.filter(message => message.role === "system");
      expect(markers).toHaveLength(1);
      expect(markers[0]?.parts[0]).toMatchObject({ operationId: success, tokensBefore: 13_579, tokensAfter: 502, previewSupported: true });
      store.completeTurn(turn.turnId, "Done");
      expect(write(skip, prepare(skip)).delta).toBeUndefined();
    } finally { store.close(); }
  });

  it("hides unknown future marker kinds from persisted messages and snapshots", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "hello", attachmentIds: [] });
    store.completeTurn(turn.turnId, "answer");
    const next = store.beginTurn({ threadId: thread.id, text: "next", attachmentIds: [] });
    const databasePath = store.paths.database;
    store.close();
    const raw = new DatabaseSync(databasePath);
    const future = { type: "conversation-marker", kind: "future", at: "2026-01-15T10:00:00Z" };
    raw.prepare(`INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status)
      VALUES (?, ?, NULL, 'system', ?, ?, ?, 'complete')`).run("fictional-future-marker", thread.id, JSON.stringify([future]), "2026-01-15T10:00:00Z", "2026-01-15T10:00:00Z");
    raw.prepare("UPDATE turns SET conversation_markers_json = ? WHERE id = ?").run(JSON.stringify([future]), next.turnId);
    raw.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.find((message) => message.id === "fictional-future-marker")?.parts).toEqual([]);
    expect(reopened.conversationMarkersForTurn(next.turnId)).toEqual([]);
    reopened.close();
  });

  it("reconciles a divergent replace frame across interleaved text without dropping tools", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "replace", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "a" },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: { q: "x" } } },
      { kind: "append", delta: "b" },
      { kind: "replace", text: "X" },
    ]);
    const detail = store.completeTurn(turn.turnId, "");
    const assistant = detail.messages.at(-1);
    expect(assistant?.parts).toEqual([
      {
        type: "tool-call",
        toolCallId: "tool-1",
        toolName: "Search",
        args: { q: "x" },
        status: "running",
      },
      { type: "text", text: "X" },
    ]);
    store.close();
  });

  it("keeps prose in one part when invisible telemetry lands between two deltas", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "help", attachmentIds: [] });
    // Deltas do not respect word boundaries, so a part started behind a status
    // frame or an unmapped event renders as a sentence broken in half.
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "I'm re" },
      { kind: "status", text: "Thinking" },
      { kind: "event", event: { type: "usage_update", cumulativeUsd: 0.01 } },
      { kind: "append", delta: "ally sorry" },
    ]);
    const detail = store.completeTurn(turn.turnId, "");
    const assistant = detail.messages.at(-1);

    expect(assistant?.parts.filter((part) => part.type === "text")).toEqual([
      { type: "text", text: "I'm really sorry" },
    ]);
    // The telemetry itself still has to survive; the context display reads it.
    expect(assistant?.parts.some((part) => part.type === "telemetry" && part.event === "status")).toBe(true);
    store.close();
  });

  it("still separates the text either side of a rendered part", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "Let me check. " },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: { q: "x" } } },
      { kind: "append", delta: "You have 12 tasks." },
      {
        kind: "event",
        event: {
          type: "runtime_telemetry",
          kind: "context_compaction",
          data: { operationId: "compact-1", status: "succeeded", sdk: "pi", trigger: "proactive" },
        },
      },
      { kind: "append", delta: "Anything else?" },
    ]);
    const detail = store.completeTurn(turn.turnId, "");
    const assistant = detail.messages.find((message) => message.id === turn.assistantMessageId);

    expect(assistant?.parts.map((part) => part.type)).toEqual([
      "text",
      "tool-call",
      "text",
      "telemetry",
      "text",
    ]);
    store.close();
  });

  it("leaves narration between tool calls alone when the answer is reconciled", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "clean up", attachmentIds: [] });
    // `finalText` is only the LAST assistant message's text, while every block the
    // model wrote — narration included — was streamed as a delta. Reconciling by
    // character length therefore re-sliced the answer across the narration slots:
    // each slot kept its length and received a contiguous piece of the answer,
    // frequently cut mid-word, and the narration itself was overwritten.
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "I'll load the journal." },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "ReadSkill", arguments: {} } },
      { kind: "append", delta: "Batch 1 committed." },
      { kind: "event", event: { type: "tool_call_started", id: "tool-2", name: "Bash", arguments: {} } },
      { kind: "append", delta: "Both done. Every entry now carries its real date." },
    ]);
    const detail = store.completeTurn(turn.turnId, "Both done. Every entry now carries its real date.");
    const assistant = detail.messages.at(-1);

    expect(assistant?.parts.filter((part) => part.type === "text")).toEqual([
      { type: "text", text: "I'll load the journal." },
      { type: "text", text: "Batch 1 committed." },
      { type: "text", text: "Both done. Every entry now carries its real date." },
    ]);
    expect(assistant?.parts.map((part) => part.type)).toEqual([
      "text",
      "tool-call",
      "text",
      "tool-call",
      "text",
    ]);
    store.close();
  });

  it.each([
    { restart: false, before: "The draft is ready.", terminal: "" },
    { restart: false, before: "The draft is ready.", terminal: "An offline copy is available too." },
    { restart: true, before: "The draft is ready.", terminal: "" },
    { restart: true, before: "The draft is ready.", terminal: "An offline copy is available too." },
    { restart: false, before: "", terminal: "The draft is ready." },
  ])("stores selected presentation prose once, preserving earlier responses (%j)", async ({ restart, before, terminal }) => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Prepare a draft", attachmentIds: [] });
    const messages = [
      { text: "Checking the draft.", tool: "Read" },
      { text: before, tool: "mcp__reply__SuggestReplies" },
      ...(restart ? [{ text: "Restart proposed.", tool: "ProposeRestart" }] : []),
      { text: terminal },
    ];
    const nativeMessages = messages.map(({ text, tool }) => ({
      role: "assistant",
      content: [
        { type: "text", text },
        ...(tool ? [{ type: "toolCall", name: tool }] : []),
      ],
    }));
    const frames: AgentStreamWireFrame[] = messages.flatMap(({ text, tool }, index) => [
      ...(text ? [{ kind: "append" as const, delta: text }] : []),
      ...(tool ? [{ kind: "event" as const, event: {
        type: "tool_call_started" as const, id: `tool-${index}`, name: tool, arguments: {},
      } }] : []),
    ]);
    store.applyStreamFrames(turn.turnId, frames);
    const answer = finalReplyText(nativeMessages, messages.map(({ text }) => text));
    expect(answer).toBe([before, ...(restart ? ["Restart proposed."] : []), terminal].filter(Boolean).join("\n\n"));
    const detail = store.completeTurn(turn.turnId, answer);
    const expected = [
      { type: "text", text: "Checking the draft." },
      { type: "text", text: answer },
    ];
    // Ordinary tool prose stays visible in its streamed slot; the selected
    // answer moves into canonical storage exactly once, even with no ending.
    expect(detail.messages.at(-1)?.parts.filter((part) => part.type === "text")).toEqual(expected);
    expect(detail.messages.at(-1)?.parts.filter((part) => part.type === "tool-call")).toHaveLength(restart ? 3 : 2);
    store.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts.filter((part) => part.type === "text"))
      .toEqual(expected);
    reopened.close();
  });

  it("appends only the text the runtime added after the stream closed", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "Working." },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: {} } },
      { kind: "append", delta: " Done." },
    ]);
    // The harness appends the failover attribution after the stream has closed,
    // so it reaches the store only on the finish frame.
    const detail = store.completeTurn(
      turn.turnId,
      "Working. Done.\n\n⚠️ Answered by fallback/model, not the configured primary/model.",
    );

    expect(detail.messages.at(-1)?.parts.filter((part) => part.type === "text")).toEqual([
      { type: "text", text: "Working." },
      { type: "text", text: " Done.\n\n⚠️ Answered by fallback/model, not the configured primary/model." },
    ]);
    store.close();
  });

  it("keeps prose in one part when a thought lands mid-sentence", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    // One assistant message can carry `thinking, text, thinking, text`, and the
    // provider reports every text block of it as the same answer: prose that
    // resumes after the thought joins the run in front of it, so the reader
    // sees the whole sentence and then the thought row.
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "Looking." },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: {} } },
      { kind: "append", delta: "First half. " },
      { kind: "event", event: { type: "assistant_thought", text: "hmm" } },
      { kind: "append", delta: "Second half." },
    ]);
    const detail = store.completeTurn(turn.turnId, "First half. Second half.");

    expect(detail.messages.at(-1)?.parts).toEqual([
      { type: "text", text: "Looking." },
      { type: "tool-call", toolCallId: "tool-1", toolName: "Search", args: {}, status: "running" },
      { type: "text", text: "First half. Second half." },
      { type: "reasoning", text: "hmm" },
    ]);
    store.close();
  });

  it("joins a sentence a thought interrupts with no tool call in between", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    // The live reply that motivated this: one sentence split around a
    // content-free thought must persist as one text part, never two blocks.
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "The" },
      { kind: "event", event: { type: "assistant_thought", text: "." } },
      { kind: "append", delta: " targeted search only surfaced invoice threads." },
    ]);
    const detail = store.completeTurn(turn.turnId, "");

    expect(detail.messages.at(-1)?.parts).toEqual([
      { type: "text", text: "The targeted search only surfaced invoice threads." },
      { type: "reasoning", text: "." },
    ]);
    store.close();
  });

  it("keeps two thoughts around prose as two reasoning parts", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    // The join is asymmetric: prose between two thoughts still separates them,
    // so distinct thoughts cannot merge into one reasoning part and lose their
    // chronology.
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "assistant_thought", text: "first thought" } },
      { kind: "append", delta: "hi" },
      { kind: "event", event: { type: "assistant_thought", text: "second thought" } },
    ]);
    const detail = store.completeTurn(turn.turnId, "hi");

    expect(detail.messages.at(-1)?.parts).toEqual([
      { type: "reasoning", text: "first thought" },
      { type: "text", text: "hi" },
      { type: "reasoning", text: "second thought" },
    ]);
    store.close();
  });

  it("replaces only the last text part when the final answer diverges from everything streamed", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "Draft one." },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: {} } },
      { kind: "append", delta: "Draft two." },
    ]);
    const detail = store.completeTurn(turn.turnId, "Completely different answer.");

    // Never a new part: the webapp joins adjacent text before folding, so one
    // pushed here would render glued to the prose in front of it.
    expect(detail.messages.at(-1)?.parts.filter((part) => part.type === "text")).toEqual([
      { type: "text", text: "Draft one." },
      { type: "text", text: "Completely different answer." },
    ]);
    store.close();
  });

  describe("settles in-place references the host rewrote after the stream", () => {
    const PART = "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a6b";
    const OTHER = "0a1b2c3d-0000-4000-8000-000000000001";
    type Frame = Parameters<WebStore["applyStreamFrames"]>[1][number];
    const text = (delta: string): Frame => ({ kind: "append", delta });
    const tool = (id: string): Frame => ({ kind: "event", event: { type: "tool_call_started", id, name: "Bash", arguments: {} } });
    const settle = async (frames: Frame[], finalText: string) => {
      const base = await temporaryRoot();
      cleanup.push(base);
      const store = await WebStore.open({ stateDir: join(base, "state") });
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "show it", attachmentIds: [] });
      store.applyStreamFrames(turn.turnId, frames);
      const parts = store.completeTurn(turn.turnId, finalText).messages.at(-1)!.parts;
      store.close();
      return {
        texts: parts.flatMap((part) => part.type === "text" ? [part.text] : []),
        types: parts.map((part) => part.type),
      };
    };

    it("replaces one part holding one reference", async () => {
      const { texts } = await settle([text("The chart: ![Latency](tmp/latency.png)")], `The chart: ![Latency](reply-part:${PART})`);
      expect(texts).toEqual([`The chart: ![Latency](reply-part:${PART})`]);
    });

    it("absorbs a reference of a different length in an earlier part, success longer and failure shorter", async () => {
      const finalText = `Before ![A](reply-part:${PART}) done.\n\nAfter ![B](reply-part:failed-limit) end.`;
      const { texts, types } = await settle([
        text("Before ![A](a.png) done."),
        tool("tool-1"),
        text("After ![B](tmp/a/very/long/path/to/the-second-picture.png) end."),
      ], finalText);
      // One part, the final text exactly: no raw path survives and nothing is
      // spliced at an offset that only existed in the streamed copy.
      expect(texts).toEqual([finalText]);
      expect(types).toEqual(["tool-call", "text"]);
    });

    it("absorbs text, a tool call and text with the reference in the first part", async () => {
      const finalText = `Here is the layout ![Layout](reply-part:${PART})\n\nThat is all.`;
      const { texts } = await settle([
        text("Here is the layout ![Layout](tmp/layout.png)"),
        tool("tool-1"),
        text("That is all."),
      ], finalText);
      expect(texts).toEqual([finalText]);
    });

    it("leaves narration before a tool call untouched", async () => {
      const finalText = `Done: ![Result](reply-part:${PART})`;
      const { texts } = await settle([
        text("I'll render the chart first."),
        tool("tool-1"),
        text("Done: ![Result](tmp/result.png)"),
      ], finalText);
      expect(texts).toEqual(["I'll render the chart first.", finalText]);
    });

    it("keeps a rollover notice in front and a failover line behind", async () => {
      const finalText = `Note: context was compacted.\n\nSee ![One](reply-part:${PART})\n\nAnd ![Two](reply-part:failed-not_found)\n\n_Answered by a fallback model._`;
      const { texts } = await settle([
        text("See ![One](tmp/one.png)"),
        tool("tool-1"),
        text("And ![Two](tmp/missing.png)"),
      ], finalText);
      expect(texts).toEqual([finalText]);
    });

    it.each([
      ["a longer reference", `reply-part:${PART}`, ""],
      ["a shorter failure", "reply-part:failed-not_found", ""],
      ["a reference and a line added at the end", `reply-part:${PART}`, "\n\n_Answered by a fallback model._"],
    ])("absorbs a whole run joined with no separator: %s", async (_name, destination, added) => {
      const finalText = `Before ![A](${destination})After.${added}`;
      const { texts, types } = await settle([text("Before ![A](tmp/a.png)"), tool("tool-1"), text("After.")], finalText);
      expect(texts).toEqual([finalText]);
      expect(types).toEqual(["tool-call", "text"]);
    });

    it("absorbs a whole run whose written path is longer than the reference", async () => {
      const finalText = "Before ![A](reply-part:failed-limit)After.";
      const { texts } = await settle([text("Before ![A](tmp/a/much/longer/path/than/the/reference.png)"), tool("tool-1"), text("After.")], finalText);
      expect(texts).toEqual([finalText]);
    });

    it("absorbs a whole run joined with no separator behind a notice", async () => {
      const finalText = `Note: context was compacted.\n\nBefore ![A](reply-part:${PART})After.`;
      const { texts } = await settle([text("Before ![A](tmp/a.png)"), tool("tool-1"), text("After.")], finalText);
      expect(texts).toEqual([finalText]);
    });

    it.each([
      ["remote pictures", "![Map](https://example.test/old.png)", "![Map](https://example.test/new.png)", "\n\n![Map](https://example.test/detail.png)"],
      ["bracketed remote pictures", "![Map](<https://example.test/old.png>)", "![Map](<https://example.test/new.png>)", "\n\n![Map](<https://example.test/detail.png>)"],
      ["code examples", "`![Chart](tmp/old.png)` ", "`![Chart](tmp/new.png)`", " `![Chart](tmp/other.png)`"],
    ])("keeps earlier %s that only share a title with the answer's", async (_name, earlier, streamed, rest) => {
      const { texts } = await settle([text(earlier), tool("tool-1"), text(streamed)], `${streamed}${rest}`);
      expect(texts).toEqual([earlier, `${streamed}${rest}`]);
    });

    it("keeps an earlier remote picture the final answer does not repeat", async () => {
      const finalText = "Now: ![Map](https://example.test/new.png)";
      const { texts } = await settle([
        text("Was: ![Map](https://example.test/old.png)"),
        tool("tool-1"),
        text("Now: ![Map](https://example.test/new.png)"),
      ], finalText);
      expect(texts).toEqual(["Was: ![Map](https://example.test/old.png)", finalText]);
    });

    it("keeps an earlier remote picture whose address differs only in the path", async () => {
      const finalText = "![Map](https://example.test/new.png)";
      const { texts } = await settle([
        text("![Map](https://example.test/old.png)"),
        tool("tool-1"),
        text("![Map](https://example.test/new.png)"),
      ], finalText);
      expect(texts).toEqual(["![Map](https://example.test/old.png)", finalText]);
    });

    it("settles a stream cut inside a reference", async () => {
      const finalText = `Intro ![Pic](reply-part:${PART})\n\nThen ![Chart](reply-part:${OTHER}) and more.`;
      const { texts } = await settle([
        text("Intro ![Pic](tmp/pic.png)"),
        tool("tool-1"),
        text("Then ![Chart](tmp/ch"),
      ], finalText);
      expect(texts).toEqual([finalText]);
    });
  });

  it("keeps the whole stream when the final text repeats it", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    // The runtime falls back to the whole run's concatenation when the last
    // assistant message carried no text of its own.
    store.applyStreamFrames(turn.turnId, [
      { kind: "append", delta: "a" },
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: {} } },
      { kind: "append", delta: "b" },
    ]);
    const detail = store.completeTurn(turn.turnId, "ab");

    expect(detail.messages.at(-1)?.parts.filter((part) => part.type === "text")).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ]);
    store.close();
  });

  it("records the answer as its own part when the turn streamed no prose", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "check", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: {} } },
    ]);
    const detail = store.completeTurn(turn.turnId, "Answer");

    expect(detail.messages.at(-1)?.parts).toEqual([
      { type: "tool-call", toolCallId: "tool-1", toolName: "Search", args: {}, status: "running" },
      { type: "text", text: "Answer" },
    ]);
    store.close();
  });

  it("exposes a marked assistant-only notification only after durable-history completion", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const selected = store.createThread("agent-one");
    const reservation = store.reserveNotification({
      sourceId: "agent-one",
      triggerKind: "cron",
      deliveryKey: "cron:daily:2026-07-21T09:00:00.000Z:success",
      text: "Morning brief",
    });
    expect(reservation.threadId).toBeDefined();
    const notificationThreadId = reservation.threadId!;

    expect(store.getThread(notificationThreadId)).toBeUndefined();
    expect(store.currentThreadId()).toBe(selected.id);
    const completed = store.completeNotification(reservation);
    expect(completed).toMatchObject({
      duplicate: false,
      thread: {
        id: notificationThreadId,
        title: "Cron notification",
        trigger: { kind: "cron" },
        messageCount: 1,
        runState: { status: "complete" },
      },
    });
    expect(store.getThreadDetail(notificationThreadId)?.messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        status: "complete",
        parts: [{ type: "text", text: "Morning brief" }],
      }),
    ]);
    expect(store.currentThreadId()).toBe(selected.id);
    expect(store.completeNotification(reservation)).toMatchObject({ duplicate: true });
    expect(() => store.reserveNotification({
      ...reservation,
      text: "Conflicting brief",
    })).toThrowError(expect.objectContaining({ code: "notification_idempotency_conflict" }));
    store.close();

    const reopened = await WebStore.open({ stateDir });
    reopened.replaceAgents([agent()]);
    const duplicate = reopened.reserveNotification({
      sourceId: "agent-one",
      triggerKind: "cron",
      deliveryKey: reservation.deliveryKey,
      text: "Morning brief",
    });
    expect(duplicate.duplicate).toBe(true);
    expect(reopened.completeNotification(duplicate)).toMatchObject({ duplicate: true });
    reopened.close();
  });

  it("lists only the job cards that have not settled, oldest first and bounded", async () => {
    const stateDir = join(await temporaryRoot(), "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent(), agent("agent-two")]);
    const thread = store.createThread("agent-one");
    const otherAgent = store.createThread("agent-two");
    const card = (sourceId: string, threadId: string, job: ReturnType<typeof fakeProcessJob>) =>
      store.upsertProcessJobCard({
        sourceId, threadId, processJob: job, deliveryKey: job.wake.deliveryKey,
      });
    const running = fakeProcessJob({
      state: "running", jobId: "11111111-1111-4111-8111-111111111110",
      conversationId: "web:" + thread.id,
    });
    const queued = fakeProcessJob({
      state: "queued", jobId: "11111111-1111-4111-8111-111111111111",
      conversationId: "web:" + thread.id,
    });
    const settled = fakeProcessJob({
      state: "succeeded", jobId: "11111111-1111-4111-8111-111111111112",
      conversationId: "web:" + thread.id,
    });
    card("agent-one", thread.id, running);
    card("agent-one", thread.id, queued);
    card("agent-one", thread.id, settled);
    card("agent-two", otherAgent.id, fakeProcessJob({
      state: "running", jobId: "11111111-1111-4111-8111-111111111113",
      conversationId: "web:" + otherAgent.id,
    }));

    const unsettled = store.listUnsettledProcessJobCards("agent-one", 10);
    // Only this agent's, only the ones still claiming to run, and each carries
    // the projection and the delivery key a re-ask has to preserve.
    expect(unsettled.map((item) => item.jobId)).toEqual([running.jobId, queued.jobId]);
    expect(unsettled[0]).toMatchObject({
      threadId: thread.id,
      deliveryKey: running.wake.deliveryKey,
      job: { state: "running", jobId: running.jobId },
    });
    expect(store.listUnsettledProcessJobCards("agent-one", 1).map((item) => item.jobId))
      .toEqual([running.jobId]);

    // Settling one takes it out of the set, which is how a bounded sweep gets
    // through more than its limit over successive passes.
    card("agent-one", thread.id, fakeProcessJob({
      state: "cancelled", jobId: running.jobId, conversationId: "web:" + thread.id,
    }));
    expect(store.listUnsettledProcessJobCards("agent-one", 10).map((item) => item.jobId))
      .toEqual([queued.jobId]);
    store.close();
  });

  it("resumes an unsettled-card page after the card a previous pass stopped on", async () => {
    const stateDir = join(await temporaryRoot(), "state");
    // One frozen instant, so all three cards tie on the timestamp and the
    // resume has nothing but the job id to break the tie with.
    const store = await WebStore.open({ stateDir, clock: () => new Date("2026-09-10T10:00:00.000Z") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const jobIds = ["a", "b", "c"].map((suffix) => `11111111-1111-4111-8111-00000000000${suffix}`);
    for (const jobId of jobIds) {
      const job = fakeProcessJob({ state: "running", jobId, conversationId: "web:" + thread.id });
      store.upsertProcessJobCard({
        sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey,
      });
    }

    const first = store.listUnsettledProcessJobCards("agent-one", 2);
    expect(first.map((item) => item.jobId)).toEqual([jobIds[0], jobIds[1]]);
    // The card carries its own ordering key, so the caller can say where it
    // stopped without holding the whole page.
    const after = { updatedAt: first[1]!.updatedAt, jobId: first[1]!.jobId };

    // None of them settled, so an unresumed page would be the same two again.
    const second = store.listUnsettledProcessJobCards("agent-one", 2, after);
    expect(second.map((item) => item.jobId)).toEqual([jobIds[2]]);
    expect(first[1]!.updatedAt).toBe(second[0]!.updatedAt);
    // Past the end of the set is empty rather than wrapping: wrapping is the
    // caller's decision, and it has to know it reached the end to make it.
    expect(store.listUnsettledProcessJobCards("agent-one", 2, {
      updatedAt: second[0]!.updatedAt, jobId: second[0]!.jobId,
    })).toEqual([]);
    store.close();
  });

  it("summarizes jobs across the full thread without loading their output into the listing", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const unrelated = store.createThread("agent-one");
    expect(thread.jobActivity).toBeUndefined();
    const projections = (["running", "starting", "queued"] as const).map((state, index) =>
      fakeProcessJob({
        state,
        jobId: "11111111-1111-4111-8111-11111111111" + index,
        conversationId: "web:" + thread.id,
        preview: "Process output stays out of the summary",
      }));
    const upsert = (processJob: ReturnType<typeof fakeProcessJob>, responseText?: string) =>
      store.upsertProcessJobCard({
        sourceId: "agent-one", threadId: thread.id, processJob,
        deliveryKey: processJob.wake.deliveryKey,
        ...(responseText === undefined ? {} : { responseText }),
      });
    const cardIds = projections.map((job) => upsert(job).messageId);
    expect(store.getThread(thread.id)?.jobActivity).toEqual({ queued: 1, starting: 1, running: 1 });
    const revision = store.getThread(thread.id)?.revision;
    expect(upsert(projections[0]!).duplicate).toBe(true);
    expect(store.getThread(thread.id)?.revision).toBe(revision);
    expect(store.getThread(unrelated.id)?.jobActivity).toBeUndefined();

    for (let index = 0; index < 20; index += 1) {
      const turn = store.beginTurn({ threadId: thread.id, text: "Later prompt", attachmentIds: [] });
      store.completeTurn(turn.turnId, "Later reply");
    }
    expect(store.getThreadDetail(thread.id)?.messages.some((message) => cardIds.includes(message.id))).toBe(false);
    const page = store.listThreadsPage({ sourceId: "agent-one", archived: false });
    expect(page.threads.find((item) => item.id === thread.id)?.jobActivity)
      .toEqual({ queued: 1, starting: 1, running: 1 });
    expect(JSON.stringify(page)).not.toContain("Process output stays out of the summary");

    const completed = fakeProcessJob({
      state: "succeeded", jobId: projections[0]!.jobId, conversationId: "web:" + thread.id,
    });
    const reply = "  Results\n are ready.  " + "x".repeat(200);
    upsert(completed, reply);
    const expected = {
      queued: 1, starting: 1, running: 0,
      latestTerminal: {
        state: "succeeded", completedAt: completed.timestamps.completedAt,
        replyPreview: reply.replace(/\s+/gu, " ").trim().slice(0, 160),
      },
    };
    expect(store.getThread(thread.id)?.jobActivity).toEqual(expected);
    expect(store.getThread(thread.id)!.revision).toBeGreaterThan(revision!);
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThread(thread.id)?.jobActivity).toEqual(expected);
    expect(reopened.getThread(thread.id)?.runState.status).toBe("complete");
    reopened.close();
  });

  it("plans active membership and job summaries from cards without scanning message JSON", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const job = fakeProcessJob({ conversationId: `web:${thread.id}` });
    store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey });
    const db = (store as unknown as { database: DatabaseSync }).database;
    const prepare = db.prepare.bind(db);
    const plans: string[][] = [];
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("WITH active AS") || sql.includes("WITH jobs AS")) {
        expect(sql).not.toContain("parts_json");
        const bindings = sql.includes("WITH jobs AS") ? [JSON.stringify([thread.id])] : [];
        plans.push(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings).map((row) => String(row.detail)));
      }
      return prepare(sql);
    });
    expect(store.listActiveThreads().total).toBe(1);
    spy.mockRestore();
    expect(plans).toHaveLength(2);
    expect(plans[0]!.join("\n")).toContain("process_job_cards_by_state");
    expect(plans[1]!.join("\n")).toContain("process_job_cards_by_thread");
    for (const plan of plans) expect(plan.join("\n")).not.toMatch(/SCAN m\b/);
    store.close();
  });

  it.each(["succeeded", "failed", "timed_out", "cancelled", "spawn_failed", "queue_expired", "interrupted"] as const)(
    "projects terminal job state %s without marking the foreground as running", async (state) => {
      const base = await temporaryRoot();
      cleanup.push(base);
      const store = await WebStore.open({ stateDir: join(base, "state") });
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const processJob = fakeProcessJob({ state, conversationId: "web:" + thread.id });
      store.upsertProcessJobCard({
        sourceId: "agent-one", threadId: thread.id, processJob, deliveryKey: processJob.wake.deliveryKey,
      });
      const db = (store as unknown as { database: DatabaseSync }).database;
      expect(db.prepare("SELECT state, completed_at FROM process_job_cards").get())
        .toEqual({ state, completed_at: processJob.timestamps.completedAt });
      expect(store.getThreadDetail(thread.id)?.messages[0]?.parts[0]).toMatchObject({ type: "process-job", job: { state } });
      expect(store.getThread(thread.id)).toMatchObject({
        runState: { status: "idle" },
        jobActivity: {
          queued: 0, starting: 0, running: 0,
          latestTerminal: { state, completedAt: processJob.timestamps.completedAt },
        },
      });
      store.close();
    },
  );

  it("round trips internal job progress through persisted web message parts", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const job = { ...fakeProcessJob({ conversationId: "web:" + thread.id }), tool: "Agent" as const,
      kind: "internal" as const, instanceId: "helper", childStillBusy: false,
      subagentProgress: { revision: 3, profile: "helper", toolCalls: 1, failedCalls: 0,
        recent: [{ id: "call", toolName: "Read", status: "complete" as const, argsSummary: "src/file.ts" }], answerHead: "Safe report",
        usage: { input: 8, output: 3, cacheRead: 2, cacheWrite: 1 } } };
    store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey });
    expect(() => store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id,
      processJob: { ...job, subagentProgress: { ...job.subagentProgress, privateField: "never" } } as unknown as ProcessJobProjection,
      deliveryKey: job.wake.deliveryKey })).toThrow();
    store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id,
      processJob: { ...job, subagentProgress: { ...job.subagentProgress, revision: 1, recent: [], toolCalls: 0 } }, deliveryKey: job.wake.deliveryKey });
    store.close();
    const reopened = await WebStore.open({ stateDir });
    const parts = reopened.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts);
    expect(parts.find((part) => part.type === "process-job")).toMatchObject({ job: { subagentProgress: job.subagentProgress } });
    reopened.close();
  });

  it("retains settled steer facts when a stale surface publication arrives", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const initial = { ...fakeProcessJob({ conversationId: "web:" + thread.id }), tool: "Agent" as const,
      kind: "internal" as const, instanceId: "helper", childStillBusy: false };
    const update = (processJob: ProcessJobProjection) => store.upsertProcessJobCard({
      sourceId: "agent-one", threadId: thread.id, processJob, deliveryKey: initial.wake.deliveryKey,
    });
    update(initial);
    const steerSettlements = [{ offerId: "11111111-1111-4111-8111-111111111111", status: "applied" as const,
      settledAt: initial.timestamps.admittedAt }];
    update({ ...initial, steerSettlements });
    update(initial);
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const parts = reopened.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts);
      expect(parts.find((part) => part.type === "process-job")).toMatchObject({ job: { steerSettlements } });
    } finally { reopened.close(); }
  });

  it("persists unknown job money as browser markers and reopens its nullable accounting", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const job: ProcessJobProjection = { ...fakeProcessJob({ conversationId: `web:${thread.id}` }),
      tool: "Agent", kind: "internal", instanceId: "synthetic-helper", childStillBusy: false,
      subagentProgress: { revision: 1, profile: "Synthetic helper", toolCalls: 0, failedCalls: 0, recent: [], costUsd: null, knownCostUsd: 2 } };
    store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey });
    const raw = new DatabaseSync(store.paths.database);
    const rows = raw.prepare("SELECT parts_json FROM messages WHERE thread_id = ?").all(thread.id);
    expect(JSON.stringify(rows)).toContain("costUnknown");
    expect(JSON.stringify(rows)).not.toContain('costUsd\\":null');
    raw.close(); store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const cost = await reopened.threadUsage(thread.id);
      expect(cost.total).toMatchObject({ costUsd: null, knownCostUsd: 2 });
      const parts = reopened.getThreadDetail(thread.id)?.messages.flatMap((message) => message.parts);
      expect(parts).toContainEqual(expect.objectContaining({ type: "process-job", job: expect.objectContaining({
        subagentProgress: expect.objectContaining({ costUsd: null, knownCostUsd: 2 }),
      }) }));
    } finally { reopened.close(); }
  });

  it("replaces thought snapshots on their card, rolls the window and seals on interruption", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir }); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Check", attachmentIds: [] });
    const subagent = { id: "child", name: "reviewer", callIndex: 1 };
    const snapshot = (id: string, text: string, revision = 1, status = "complete", afterTools = 0): AgentStreamWireFrame => ({
      kind: "event", event: { type: "runtime_telemetry", kind: "subagent_thought", data: { subagentId: "child",
        thought: { id, text, revision, afterTools, status } } },
    });
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "tool_call_started", id: "agent:child", name: "reviewer",
      metadata: { synthetic: true, subagent, subagentLifecycle: true } } },
      ...Array.from({ length: 70 }, (_, id) => snapshot(String(id), "old " + id)),
      snapshot("latest", "live", 2, "running"), snapshot("latest", "late"), snapshot("latest", "sealed", 3),
      snapshot("latest", "reopened", 4, "running"), snapshot("wrong", "bad-anchor", 1, "running", 2),
      snapshot("too-big", "🌊".repeat(2001)), snapshot("tail", "still working", 1, "running")]);
    const live = store.getMessage(turn.assistantMessageId)!.parts;
    expect(live).toHaveLength(1);
    const group = live[0]!;
    if (group.type !== "subagent") throw new Error("Expected a subagent card");
    expect(group.calls).toHaveLength(0);
    expect(group.thoughts).toHaveLength(64);
    expect(group.thoughtsTruncated).toBe(true);
    const push = { kind: "response.ready", parts: [...live, { type: "text", text: "Final report" }] } as const;
    expect(formatNotification(push)?.body).toContain("Final report");
    expect(JSON.stringify([formatInboxPreview(push), formatNotification(push)])).not.toContain("still working");
    expect(group.thoughts?.slice(-2)).toMatchObject([{ text: "sealed" }, { text: "still working", status: "running" }]);
    store.interruptTurn(turn.turnId); store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const text = JSON.stringify(reopened.getMessage(turn.assistantMessageId)?.parts);
      expect(text).toContain("still working");
      expect(text).not.toMatch(/subagent_thought|bad-anchor|reopened|🌊|still working","revision":1,"afterTools":0,"status":"running/u);
    } finally { reopened.close(); }
  });

  it("reopens opt-in activity outside the strict v1 job and ignores a malformed adjacent marker", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir }); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const job = { ...fakeProcessJob({ conversationId: `web:${thread.id}` }), kind: "internal", tool: "Agent", instanceId: "reader", childStillBusy: false } as const;
    const input = { sourceId: "agent-one", threadId: thread.id, deliveryKey: job.wake.deliveryKey };
    const row = { id: "row", toolName: "Edit", status: "complete" } as const;
    const progress = { revision: 4, profile: "helper", toolCalls: 1, failedCalls: 0, recent: [row] };
    const rich = { ...progress, roleTurn: { alias: "first", fresh: true, source: "native" as const },
      thoughts: [{ id: "thinking", revision: 2, afterTools: 1, text: "Checking the map", status: "running" as const }],
      recent: [{ ...row, resultPreview: "Visible", argsSummary: "map.txt", diffExcerpt: "- old\n+ new" }] };
    const { messageId } = store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: rich } });
    store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: { ...progress, revision: 5 } } });
    store.close();
    const reopened = await WebStore.open({ stateDir });
    const db = new DatabaseSync(reopened.paths.database);
    try {
      expect(reopened.listUnsettledProcessJobCards("agent-one", 1)[0]?.job).toMatchObject({ subagentProgress: { ...rich, revision: 5 } });
      const raw = JSON.parse(String(db.prepare("SELECT parts_json FROM messages WHERE id = ?").get(messageId)!.parts_json));
      expect(parseProcessJobProjection(raw[0].job)).toEqual(raw[0].job);
      expect(JSON.stringify(raw[0])).not.toMatch(/Visible|map.txt|Checking/u);
      expect(raw[2].kind).toBe("subagent-web-activity");
      const terminal = fakeProcessJob({ state: "succeeded", conversationId: job.origin.conversationId });
      reopened.upsertProcessJobCard({ ...input, processJob: { ...job, state: terminal.state, timestamps: terminal.timestamps, subagentProgress: progress } });
      expect(reopened.getMessage(messageId)?.parts).toMatchObject([{ job: { subagentProgress: { revision: 5, recent: rich.recent,
        thoughts: [{ text: "Checking the map", status: "complete" }] } } }]);
      raw[2].steps[0].status = "failed";
      db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify(raw), messageId);
      expect(reopened.getMessage(messageId)?.parts).toMatchObject([{ job: { subagentProgress: { recent: [row] } } }]);
      expect(JSON.stringify(reopened.getMessage(messageId)?.parts)).not.toContain("Visible");
    } finally { db.close(); reopened.close(); }
  });

  it("keeps completed operator previews on a matching web card across wake refresh and reload, outside its strict job", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir }); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const roleTurn = { alias: "remote", source: "antigravity-cli", fresh: true } as const;
    const call = { id: "parent:agy-1", toolName: "read", status: "complete" } as const;
    const progress = { revision: 1, profile: "helper", runner: "antigravity-cli" as const, toolCalls: 1, failedCalls: 0, recent: [call] };
    const job = { ...fakeProcessJob({ conversationId: `web:${thread.id}` }), tool: "Agent", kind: "internal", instanceId: "helper", childStillBusy: false } as const;
    const input = { sourceId: "agent-one", threadId: thread.id, deliveryKey: job.wake.deliveryKey };
    const preview = { ...call, argsSummary: "orbit.md", resultPreview: "sunrise" };
    const first = store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: { ...progress, roleTurn, recent: [preview] } } });
    store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: { ...progress, revision: 2 } } });
    const raw = new DatabaseSync(store.paths.database);
    const row = raw.prepare("SELECT parts_json FROM messages WHERE id = ?").get(first.messageId);
    const [card] = JSON.parse(String(row!.parts_json));
    expect(card.job.subagentProgress.recent[0]).not.toHaveProperty("resultPreview");
    raw.close(); store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.listUnsettledProcessJobCards("agent-one", 1)[0]?.job).toMatchObject({ subagentProgress: { roleTurn, recent: [preview] } });
      expect(reopened.getMessage(first.messageId)?.parts).toMatchObject([{ type: "process-job", job: { subagentProgress: {
        roleTurn, revision: 2, recent: [preview],
      } } }]);
      reopened.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: { ...progress, revision: 3,
        recent: [{ ...call, id: "parent:agy-2" }] } } });
      expect(JSON.stringify(reopened.getMessage(first.messageId)?.parts)).not.toContain("sunrise");
    } finally { reopened.close(); }
  });

  it("retains immutable role-turn evidence with a single card, without extending older readers' job records", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir }); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = { alias: "remote", source: "antigravity-cli", fresh: true } as const;
    const progress = { revision: 1, profile: "helper", label: "local · same source", runner: "antigravity-cli" as const, toolCalls: 0, failedCalls: 0, recent: [] };
    const job = { ...fakeProcessJob({ conversationId: `web:${thread.id}`, state: "queued" }), tool: "Agent", kind: "internal", instanceId: "helper", childStillBusy: false } as const;
    const input = { sourceId: "agent-one", threadId: thread.id, deliveryKey: job.wake.deliveryKey };
    const first = store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: { ...progress, roleTurn: turn } } });
    store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: { ...progress, revision: 2 } } });
    expect(() => store.upsertProcessJobCard({ ...input, processJob: { ...job, subagentProgress: {
      ...progress, revision: 3, roleTurn: { ...turn, fresh: false },
    } } })).toThrow(/cannot change/u);
    const raw = new DatabaseSync(store.paths.database);
    const row = raw.prepare("SELECT parts_json FROM messages WHERE id = ?").get(first.messageId);
    const [card, marker] = JSON.parse(String(row!.parts_json));
    expect(card.job.subagentProgress).not.toHaveProperty("roleTurn");
    expect(marker).toMatchObject({ type: "conversation-marker", kind: "subagent-role-turn", jobId: job.jobId, roleTurn: turn });
    raw.close(); store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.listUnsettledProcessJobCards("agent-one", 1)[0]?.job).toMatchObject({ subagentProgress: { roleTurn: turn } });
      const parts = reopened.getMessage(first.messageId)?.parts;
      expect(parts).toHaveLength(1);
      expect(parts?.[0]).toMatchObject({ type: "process-job", job: { subagentProgress: { revision: 2, roleTurn: turn } } });
    } finally { reopened.close(); }
  });

  it("reads future or malformed persisted job token usage without relaxing ingest", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    try {
      const insert = raw.prepare(`INSERT INTO messages
        (id, thread_id, role, parts_json, created_at, updated_at, status)
        VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')`);
      const usage = { input: 8, output: 2, cacheRead: 1, cacheWrite: 0 };
      for (const [index, sample] of [
        { ...usage, future: 17 }, { ...usage, input: -4 },
      ].entries()) {
        const id = `${index + 1}${index + 1}${index + 1}${index + 1}${index + 1}${index + 1}${index + 1}${index + 1}-1111-4111-8111-111111111111`;
        const job = { ...fakeProcessJob({ conversationId: `web:${thread.id}`, jobId: id }),
          tool: "Agent", kind: "internal", instanceId: "helper", childStillBusy: false,
          subagentProgress: { revision: 1, profile: "helper", toolCalls: 0, failedCalls: 0, recent: [], usage: sample } };
        if (index === 0) expect(() => store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id,
          processJob: job as unknown as ProcessJobProjection, deliveryKey: job.wake.deliveryKey })).toThrow();
        insert.run(`persisted-job-${index}`, thread.id, JSON.stringify([{ type: "process-job", job }]),
          `2026-07-21T09:00:0${index}Z`, `2026-07-21T09:00:0${index}Z`);
      }
      const cards = store.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "process-job");
      expect(cards).toHaveLength(2);
      const progress = (part: (typeof cards)[number] | undefined) => part?.job.kind === "internal"
        ? part.job.subagentProgress : undefined;
      expect(progress(cards[0])?.usage).toEqual(usage);
      expect(progress(cards[1])).not.toHaveProperty("usage");
      const aggregate = await store.threadUsage(thread.id);
      expect(aggregate.subagents).toMatchObject({ runs: 2, runsWithTokens: 1, tokensPartial: true });
    } finally { raw.close(); store.close(); }
  });

  it("orders terminal jobs by completion instead of card creation or wake retries", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const first = fakeProcessJob({ conversationId: "web:" + thread.id });
    const second = fakeProcessJob({
      state: "failed", jobId: "22222222-2222-4222-8222-222222222222", conversationId: "web:" + thread.id,
    });
    const upsert = (job: ReturnType<typeof fakeProcessJob>) => store.upsertProcessJobCard({
      sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey,
    });
    upsert(first);
    upsert(second);
    const completed = fakeProcessJob({ state: "succeeded", conversationId: "web:" + thread.id });
    upsert({ ...completed, timestamps: { ...completed.timestamps, completedAt: "2026-07-21T09:00:05.000Z" } });
    // This older failure's delivery can be updated after the successful job.
    upsert({ ...second, wake: { ...second.wake, state: "delivered", attempts: 1,
      lastAttemptAt: "2026-07-21T09:00:06.000Z" } });
    expect(store.getThread(thread.id)?.jobActivity?.latestTerminal)
      .toEqual({ state: "succeeded", completedAt: "2026-07-21T09:00:05.000Z" });
    store.close();
  });

  it("breaks equal job completion ties by non-success state, then newest message ordinal", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const olderFailure = fakeProcessJob({ state: "failed", conversationId: `web:${thread.id}` });
    const newerSuccess = fakeProcessJob({ state: "succeeded", conversationId: `web:${thread.id}`,
      jobId: "22222222-2222-4222-8222-222222222222" });
    const newestFailure = fakeProcessJob({ state: "failed", conversationId: `web:${thread.id}`,
      jobId: "33333333-3333-4333-8333-333333333333" });
    const upsert = (job: ReturnType<typeof fakeProcessJob>, responseText?: string) => store.upsertProcessJobCard({
      sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey,
      ...(responseText === undefined ? {} : { responseText }),
    });
    try {
      upsert(olderFailure, "older failure");
      upsert(newerSuccess, "newer success");
      expect(olderFailure.timestamps.completedAt).toBe(newerSuccess.timestamps.completedAt);
      expect(store.getThread(thread.id)?.jobActivity?.latestTerminal).toEqual({
        state: "failed", completedAt: olderFailure.timestamps.completedAt, replyPreview: "older failure",
      });
      upsert(newestFailure, "newest failure");
      expect(newestFailure.timestamps.completedAt).toBe(olderFailure.timestamps.completedAt);
      // A later wake update must not change the older message's ordinal.
      upsert({ ...olderFailure, wake: { ...olderFailure.wake, state: "delivered", attempts: 1,
        lastAttemptAt: "2026-07-21T09:00:06.000Z" } });
      expect(store.getThread(thread.id)?.jobActivity?.latestTerminal).toEqual({
        state: "failed", completedAt: newestFailure.timestamps.completedAt, replyPreview: "newest failure",
      });
    } finally { store.close(); }
  });

  it("uses a completed job response as its message preview", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const processJob = fakeProcessJob({ state: "succeeded", conversationId: "web:" + thread.id });
    store.upsertProcessJobCard({
      sourceId: "agent-one", threadId: thread.id, processJob, deliveryKey: processJob.wake.deliveryKey,
      responseText: "  Worker\n results are ready. ",
    });
    expect(store.getThread(thread.id)?.lastMessagePreview).toBe("Worker results are ready.");
    store.close();
  });

  it("retains one evolving process-job card without synthesizing a web turn", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const running = fakeProcessJob({ conversationId: `web:${thread.id}` });

    expect(store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: running.wake.deliveryKey,
      processJob: running,
    })).toMatchObject({ duplicate: false, thread: { messageCount: 1 } });
    const runningDetail = store.getThreadDetail(thread.id);
    expect(runningDetail?.thread.runState).toEqual({ status: "idle" });
    expect(runningDetail?.messages).toHaveLength(1);
    expect(runningDetail?.messages[0]).toMatchObject({
      role: "assistant",
      status: "running",
      parts: [{ type: "process-job", job: { state: "running" } }],
    });

    const terminal = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
    });
    const replyParts = [
      {
        type: "attachment",
        id: "job-attachment",
        reference: { scheme: "mono-agent-artifact", id: "job-artifact" },
        name: "report.txt",
        mediaType: "text/plain",
        sizeBytes: 12,
        integrityId: `sha256:${"a".repeat(64)}`,
      },
      {
        type: "mcp_app",
        id: "11111111-1111-4111-8111-111111111111",
        invocationId: "11111111-1111-4111-8111-111111111111",
        connectionId: "job-connection",
        serverName: "widgets",
        toolName: "show_chart",
        resourceUri: "ui://widgets/chart",
        mediaType: "text/html;profile=mcp-app",
        protocolVersion: "2026-01-26",
        title: "Job chart",
      },
      {
        type: "failure",
        id: "job-failure",
        code: "artifact_missing",
        message: "One optional artifact expired.",
      },
    ] as const satisfies readonly AgentReplyPart[];
    expect(store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: terminal.wake.deliveryKey,
      processJob: terminal,
      responseText: "The worker completed safely.",
      replyParts,
    })).toMatchObject({ duplicate: false, thread: { messageCount: 1 } });
    const terminalDetail = store.getThreadDetail(thread.id);
    expect(terminalDetail?.messages).toHaveLength(1);
    expect(terminalDetail?.messages[0]).toMatchObject({
      id: runningDetail?.messages[0]?.id,
      status: "complete",
      parts: [
        {
          type: "process-job",
          job: { state: "succeeded", wake: { state: "pending" } },
          responseText: "The worker completed safely.",
        },
        { type: "attachment", id: "job-attachment", artifactId: "job-artifact", name: "report.txt" },
        { type: "mcp_app", id: "11111111-1111-4111-8111-111111111111", connectionId: "job-connection" },
        replyParts[2],
      ],
    });
    expect(store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: terminal.wake.deliveryKey,
      processJob: terminal,
      responseText: "The worker completed safely.",
      replyParts,
    })).toMatchObject({ duplicate: true });
    expect(() => store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: terminal.wake.deliveryKey,
      processJob: terminal,
      responseText: "The worker completed safely.",
      replyParts: [{ ...replyParts[2], message: "A conflicting second outcome." }],
    })).toThrowError(expect.objectContaining({ code: "notification_idempotency_conflict" }));
    expect(() => store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: terminal.wake.deliveryKey,
      processJob: terminal,
      responseText: "A conflicting second answer.",
      replyParts,
    })).toThrowError(expect.objectContaining({ code: "notification_idempotency_conflict" }));

    const settled = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      state: "succeeded",
      wakeState: "delivered",
    });
    expect(store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: settled.wake.deliveryKey,
      processJob: settled,
    })).toMatchObject({ duplicate: false });
    const settledParts = store.getThreadDetail(thread.id)?.messages[0]?.parts;
    expect(settledParts).toMatchObject([
      { type: "process-job", job: { wake: { state: "delivered" } }, responseText: "The worker completed safely." },
      { type: "attachment", id: "job-attachment", artifactId: "job-artifact" },
      { type: "mcp_app", id: "11111111-1111-4111-8111-111111111111" },
      replyParts[2],
    ]);
    expect(() => store.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: thread.id,
      deliveryKey: running.wake.deliveryKey,
      processJob: running,
    })).toThrowError(expect.objectContaining({ code: "notification_idempotency_conflict" }));

    const raw = new DatabaseSync(store.paths.database);
    const row = raw.prepare("SELECT parts_json FROM messages WHERE id = ?")
      .get(runningDetail!.messages[0]!.id) as unknown as { parts_json: string };
    raw.close();
    expect(row.parts_json).not.toMatch(/mono-agent-artifact|contentUrl|resourceUrl|bridgeUrl|token/u);
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages[0]?.parts).toEqual(settledParts);
    reopened.close();
  });

  it("creates an assistant-only wake turn without a fake user row", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");

    const started = store.beginAssistantTurn({ threadId: thread.id, prompt: "Process the worker result" });
    expect(started.text).toBe("Process the worker result");
    expect(store.getThreadDetail(thread.id)?.messages).toEqual([
      expect.objectContaining({
        id: started.assistantMessageId,
        role: "assistant",
        status: "running",
        parts: [],
      }),
    ]);
    expect(store.getThreadDetail(thread.id)?.messages.some((message) => message.role === "user")).toBe(false);
    store.close();
  });

  it("persists completed and ambiguous process-job wake claims across reopen", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const completed = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      jobId: "11111111-1111-4111-8111-111111111111",
    });
    const uncertain = fakeProcessJob({
      conversationId: `web:${thread.id}`,
      jobId: "22222222-2222-4222-8222-222222222222",
    });
    for (const processJob of [completed, uncertain]) {
      store.upsertProcessJobCard({
        sourceId: "agent-one",
        threadId: thread.id,
        deliveryKey: processJob.wake.deliveryKey,
        processJob,
      });
      expect(store.reserveProcessJobWake({
        sourceId: "agent-one",
        threadId: thread.id,
        jobId: processJob.jobId,
        deliveryKey: processJob.wake.deliveryKey,
      })).toEqual({ kind: "new" });
    }
    const admitted = store.beginAssistantTurn({
      threadId: thread.id,
      prompt: "Process the completed job",
    });
    store.associateProcessJobWakeTurn(completed.wake.deliveryKey, admitted.turnId);
    store.completeProcessJobWake({
      sourceId: "agent-one",
      jobId: completed.jobId,
      deliveryKey: completed.wake.deliveryKey,
      disposition: "follow_up",
      turnId: admitted.turnId,
    });
    expect(store.turnStatus(admitted.turnId)).toBe("running");
    store.close();

    const reopened = await WebStore.open({ stateDir });
    reopened.replaceAgents([agent()]);
    expect(reopened.reserveProcessJobWake({
      sourceId: "agent-one",
      threadId: thread.id,
      jobId: completed.jobId,
      deliveryKey: completed.wake.deliveryKey,
    })).toEqual({ kind: "completed", disposition: "follow_up" });
    expect(reopened.turnStatus(admitted.turnId)).toBe("interrupted");
    expect(reopened.reserveProcessJobWake({
      sourceId: "agent-one",
      threadId: thread.id,
      jobId: uncertain.jobId,
      deliveryKey: uncertain.wake.deliveryKey,
    })).toEqual({ kind: "uncertain" });
    expect(reopened.abandonProcessJobWake({
      sourceId: "agent-one",
      jobId: uncertain.jobId,
      deliveryKey: uncertain.wake.deliveryKey,
    })).toBe(true);
    expect(reopened.abandonProcessJobWake({
      sourceId: "agent-one",
      jobId: uncertain.jobId,
      deliveryKey: uncertain.wake.deliveryKey,
    })).toBe(false);
    expect(reopened.reserveProcessJobWake({
      sourceId: "agent-one",
      threadId: thread.id,
      jobId: uncertain.jobId,
      deliveryKey: uncertain.wake.deliveryKey,
    })).toEqual({ kind: "new" });
    reopened.close();
  });

  it("migrates a seeded schema v10 database to v21 keeping its thread rows", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const seeded = await WebStore.open({ stateDir });
    seeded.replaceAgents([agent()]);
    const thread = seeded.createThread("agent-one");
    seeded.patchThread(thread.id, { title: "kept title" });
    const databasePath = seeded.paths.database;
    seeded.close();

    // Wind the file back to schema 10 by removing the v11 columns, so the
    // guarded ALTER has to re-add them while the seeded row stays untouched.
    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      ALTER TABLE threads DROP COLUMN run_model;
      ALTER TABLE threads DROP COLUMN run_effort;
      PRAGMA user_version = 10;
    `);
    legacy.close();

    const migrated = await WebStore.open({ stateDir });
    const threads = migrated.listThreadsPage({ sourceId: "agent-one", archived: false }).threads;
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ title: "kept title", runModel: null, runEffort: null });
    migrated.close();

    const inspected = new DatabaseSync(databasePath);
    const version = inspected.prepare("PRAGMA user_version").get() as unknown as { user_version: number };
    const columns = inspected.prepare("PRAGMA table_info(threads)").all() as unknown as Array<{ name: string }>;
    // v12 adds the agent provider summary. `agentSelectSql` uses `a.*`, so the
    // column is readable the moment it exists -- but only if the ALTER ran.
    const agentColumns = new Set((inspected.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>)
      .map((column) => column.name));
    inspected.close();
    expect(version.user_version).toBe(WEB_STORAGE_SCHEMA_VERSION);
    expect(agentColumns.has("providers_json")).toBe(true);
    expect(agentColumns.has("discovered")).toBe(true);
    expect(columns.map((column) => column.name)).toEqual(expect.arrayContaining(["run_model", "run_effort"]));
  });

  it("re-runs the v11-v17 migrations without failing when current columns and tables already exist", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const seeded = await WebStore.open({ stateDir });
    seeded.replaceAgents([agent()]);
    const thread = seeded.createThread("agent-one");
    const databasePath = seeded.paths.database;
    seeded.close();

    // Columns already exist at the current schema; winding back only the
    // version stamp forces initialize() to replay the < 11 block against them.
    const legacy = new DatabaseSync(databasePath);
    legacy.exec("PRAGMA user_version = 10");
    legacy.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThread(thread.id)).toMatchObject({ id: thread.id, runModel: null, runEffort: null });
    reopened.close();
    expect(
      new DatabaseSync(databasePath, { readOnly: true }).prepare("PRAGMA user_version").get(),
    ).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
  });

  it("migrates schema v15 agents as discovered without losing their threads", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const seeded = await WebStore.open({ stateDir });
    seeded.replaceAgents([agent()]);
    const thread = seeded.createThread("agent-one");
    const databasePath = seeded.paths.database;
    seeded.close();

    const legacy = new DatabaseSync(databasePath);
    legacy.exec("ALTER TABLE agents DROP COLUMN discovered; PRAGMA user_version = 15");
    legacy.close();

    const migrated = await WebStore.open({ stateDir });
    expect(migrated.listAgents()).toEqual([
      expect.objectContaining({ sourceId: "agent-one" }),
    ]);
    expect(migrated.listThreadsPage({ sourceId: "agent-one", archived: false }).threads).toEqual([
      expect.objectContaining({ id: thread.id, sourceId: "agent-one" }),
    ]);
    migrated.close();

    const inspected = new DatabaseSync(databasePath, { readOnly: true });
    expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
    expect(inspected.prepare(
      "SELECT discovered FROM agents WHERE source_id = 'agent-one'",
    ).get()).toMatchObject({ discovered: 1 });
    inspected.close();
  });

  it("sets, merges, and clears per-thread model and effort overrides", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state"), clock: () => new Date(0) });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");

    const withModel = store.patchThread(thread.id, { model: "anthropic:claude-sonnet-5" });
    expect(withModel).toMatchObject({ runModel: "anthropic:claude-sonnet-5", runEffort: null });

    const withEffort = store.patchThread(thread.id, { effort: "high" });
    expect(withEffort).toMatchObject({ runModel: "anthropic:claude-sonnet-5", runEffort: "high" });

    const clearedModel = store.patchThread(thread.id, { model: null });
    expect(clearedModel).toMatchObject({ runModel: null, runEffort: "high" });

    const clearedEffort = store.patchThread(thread.id, { effort: null });
    expect(clearedEffort).toMatchObject({ runModel: null, runEffort: null });
  });

  it("persists per-agent defaults and snapshots only newly created interactive threads", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir, clock: () => new Date("2026-09-05T12:00:00.000Z") });
    store.replaceAgents([agent()]);

    expect(store.getAgent("agent-one")?.runSettings).toEqual({
      config: { model: "provider/default" },
      override: null,
      effective: { model: "provider/default", modelSource: "config", effortSource: "config" },
    });
    const saved = store.setAgentRunOverride("agent-one", { model: "provider/default", effort: "high" });
    expect(saved.runSettings).toEqual({
      config: { model: "provider/default" },
      override: { model: "provider/default", effort: "high" },
      effective: {
        model: "provider/default",
        modelSource: "override",
        effort: "high",
        effortSource: "override",
      },
    });

    const inherited = store.createThread("agent-one");
    const explicitConfigModel = store.createThread("agent-one", { model: null });
    expect(inherited).toMatchObject({ runModel: "provider/default", runEffort: "high" });
    expect(explicitConfigModel).toMatchObject({ runModel: null, runEffort: "high" });

    store.setAgentRunOverride("agent-one", { model: null, effort: "low" });
    expect(store.getThread(inherited.id)).toMatchObject({ runModel: "provider/default", runEffort: "high" });
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getAgent("agent-one")?.runSettings.override).toEqual({ effort: "low" });
    const afterRestart = reopened.createThread("agent-one");
    expect(afterRestart).toMatchObject({ runModel: null, runEffort: "low" });

    const reservation = reopened.reserveNotification({
      sourceId: "agent-one",
      triggerKind: "webhook",
      deliveryKey: "webhook:web-default-isolation",
      text: "Triggered outside the browser",
    });
    const notification = reopened.completeNotification(reservation).thread;
    expect(notification).toMatchObject({ runModel: null, runEffort: null, trigger: { kind: "webhook" } });

    const reverted = reopened.clearAgentRunOverride("agent-one");
    expect(reverted.runSettings.override).toBeNull();
    expect(reopened.createThread("agent-one")).toMatchObject({ runModel: null, runEffort: null });
    expect(() => reopened.setAgentRunOverride("agent-one", { model: null, effort: null }))
      .toThrowError(expect.objectContaining({ code: "invalid_request" }));
    reopened.close();
  });

  it("migrates a schema v16 database by adding the per-agent run-default table", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const seeded = await WebStore.open({ stateDir });
    seeded.replaceAgents([agent()]);
    const thread = seeded.createThread("agent-one");
    const databasePath = seeded.paths.database;
    seeded.close();

    const legacy = new DatabaseSync(databasePath);
    legacy.exec("DROP TABLE agent_run_overrides; PRAGMA user_version = 16");
    legacy.close();

    const migrated = await WebStore.open({ stateDir });
    expect(migrated.getThread(thread.id)).toMatchObject({ runModel: null, runEffort: null });
    expect(migrated.getAgent("agent-one")?.runSettings.override).toBeNull();
    migrated.setAgentRunOverride("agent-one", { model: "provider/default", effort: null });
    migrated.close();

    const inspected = new DatabaseSync(databasePath, { readOnly: true });
    expect(inspected.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
    expect(inspected.prepare("SELECT model, effort FROM agent_run_overrides WHERE source_id = ?")
      .get("agent-one")).toEqual({ model: "provider/default", effort: null });
    inspected.close();
  });

  it("keeps updated_at stable and records run_config_changed for a model-only patch", async () => {
    let clockMs = 3_000_000;
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state"), clock: () => new Date(clockMs) });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const createdAt = store.getThread(thread.id)!.updatedAt;

    clockMs += 60_000;
    const patched = store.patchThread(thread.id, { model: "anthropic:claude-sonnet-5" });
    expect(patched.updatedAt).toBe(createdAt);
    expect(patched.revision).toBe(2);
    const cleared = store.patchThread(thread.id, { effort: null });
    expect(cleared.updatedAt).toBe(createdAt);

    const database = new DatabaseSync(store.paths.database, { readOnly: true });
    const lastEvent = database.prepare(`
      SELECT event FROM revisions
      WHERE entity_kind = 'thread' AND entity_id = ?
      ORDER BY revision DESC, id DESC LIMIT 1
    `).get(thread.id) as unknown as { event: string };
    database.close();
    expect(lastEvent.event).toBe("run_config_changed");
  });

  it("keeps updated_at advancing for title/archive patches and emits title_changed then archived", async () => {
    let clockMs = 4_000_000;
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state"), clock: () => new Date(clockMs) });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const createdAt = store.getThread(thread.id)!.updatedAt;

    clockMs += 60_000;
    const renamed = store.patchThread(thread.id, { title: "renamed" });
    expect(renamed.updatedAt).not.toBe(createdAt);
    clockMs += 60_000;
    const archived = store.patchThread(thread.id, { archived: true });
    expect(archived.updatedAt).not.toBe(renamed.updatedAt);
    expect(archived.archivedAt).not.toBeNull();

    const database = new DatabaseSync(store.paths.database, { readOnly: true });
    const events = (database.prepare(`
      SELECT event FROM revisions
      WHERE entity_kind = 'thread' AND entity_id = ?
      ORDER BY revision
    `).all(thread.id) as unknown as Array<{ event: string }>).map((entry) => entry.event);
    database.close();
    expect(events.filter((event) => event !== "created")).toEqual(["title_changed", "archived"]);
  });

  it("migrates schema v1 state through notification, live-input, and search storage", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const initial = await WebStore.open({ stateDir });
    const databasePath = initial.paths.database;
    initial.close();

    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`
      DROP TABLE live_inputs;
      DROP TABLE notification_deliveries;
      DROP TABLE process_job_cards;
      ALTER TABLE threads DROP COLUMN trigger_kind;
      PRAGMA user_version = 1;
    `);
    legacy.close();

    const migrated = await WebStore.open({ stateDir });
    migrated.close();
    const inspected = new DatabaseSync(databasePath);
    const version = inspected.prepare("PRAGMA user_version").get() as unknown as { user_version: number };
    const columns = inspected.prepare("PRAGMA table_info(threads)").all() as unknown as Array<{ name: string }>;
    const ledger = inspected.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notification_deliveries'").get();
    const liveInputs = inspected.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_inputs'").get();
    const processJobCards = inspected.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'process_job_cards'").get();
    inspected.close();
    expect(version.user_version).toBe(WEB_STORAGE_SCHEMA_VERSION);
    expect(columns.map((column) => column.name)).toContain("trigger_kind");
    expect(ledger).toBeDefined();
    expect(liveInputs).toBeDefined();
    expect(processJobCards).toBeDefined();
  });

  it("migrates schema v6 state through v9 process-job wake delivery and search", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const initial = await WebStore.open({ stateDir });
    const databasePath = initial.paths.database;
    initial.close();

    const legacy = new DatabaseSync(databasePath);
    legacy.exec("DROP TABLE process_job_cards; PRAGMA user_version = 6");
    legacy.close();

    const migrated = await WebStore.open({ stateDir });
    migrated.close();
    const inspected = new DatabaseSync(databasePath);
    const version = inspected.prepare("PRAGMA user_version").get() as unknown as { user_version: number };
    const processJobCards = inspected.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'process_job_cards'",
    ).get();
    inspected.close();
    expect(version.user_version).toBe(WEB_STORAGE_SCHEMA_VERSION);
    expect(processJobCards).toBeDefined();
  });

  it("rejects a future schema without retaining the failed database handle", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const initial = await WebStore.open({ stateDir });
    const databasePath = initial.paths.database;
    initial.close();

    const future = new DatabaseSync(databasePath);
    future.exec(`PRAGMA user_version = ${String(WEB_STORAGE_SCHEMA_VERSION + 1)}`);
    future.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "unsupported_storage_schema" });

    const restored = new DatabaseSync(databasePath);
    restored.exec("PRAGMA user_version = 3");
    restored.close();
    const reopened = await WebStore.open({ stateDir });
    reopened.close();
  });

  it("salvages legacy messages whose optional history metadata is malformed", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const initial = await WebStore.open({ stateDir });
    initial.replaceAgents([agent()]);
    const thread = initial.createThread("agent-one");
    const turn = initial.beginTurn({ threadId: thread.id, text: "persist", attachmentIds: [] });
    initial.completeTurn(turn.turnId, "answer");
    const databasePath = initial.paths.database;
    initial.close();

    const legacyParts = [
      { type: "text", text: "before" },
      {
        type: "tool-call",
        toolCallId: "legacy-tool",
        toolName: "Read",
        status: "complete",
        history: { persistence: "persisted", sequence: 0, untrusted: true },
      },
      {
        type: "subagent",
        toolCallId: "legacy-agent",
        name: "researcher",
        status: "complete",
        history: null,
        calls: [{
          toolCallId: "legacy-child",
          toolName: "Search",
          status: "complete",
          history: { persistence: "persisted", errorCode: "bad\ncode", untrusted: true },
        }],
      },
      { type: "text", text: "after" },
    ];
    const legacy = new DatabaseSync(databasePath);
    legacy.prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
      .run(JSON.stringify(legacyParts), turn.assistantMessageId);
    legacy.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts).toEqual([
      { type: "text", text: "before" },
      {
        type: "tool-call",
        toolCallId: "legacy-tool",
        toolName: "Read",
        status: "complete",
      },
      {
        type: "subagent",
        toolCallId: "legacy-agent",
        name: "researcher",
        status: "complete",
        calls: [{ toolCallId: "legacy-child", toolName: "Search", status: "complete" }],
      },
      { type: "text", text: "after" },
    ]);
    reopened.close();
  });

  it("fails closed on malformed persisted message parts and recovers after external repair", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const initial = await WebStore.open({ stateDir });
    initial.replaceAgents([agent()]);
    const thread = initial.createThread("agent-one");
    const turn = initial.beginTurn({ threadId: thread.id, text: "persist", attachmentIds: [] });
    initial.completeTurn(turn.turnId, "answer");
    const assistantId = initial.getThreadDetail(thread.id)?.messages.at(-1)?.id;
    if (assistantId === undefined) throw new Error("Expected a persisted assistant message.");
    const databasePath = initial.paths.database;
    initial.close();

    const corrupt = new DatabaseSync(databasePath);
    corrupt.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run("{not-json", assistantId);
    corrupt.close();
    await expect(WebStore.open({ stateDir })).rejects.toMatchObject({ code: "storage_corrupt" });

    const repaired = new DatabaseSync(databasePath);
    repaired.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run("[]", assistantId);
    repaired.close();
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts).toEqual([]);
    reopened.close();
  });
});

describe("WebStore subagent parts", () => {
  const subagent = (id: string, name: string, label?: string) => ({
    subagent: { id, name, callIndex: 0, ...(label === undefined ? {} : { label }) },
    synthetic: true,
  });
  const launch = (id: string, name: string) => ({
    kind: "event" as const,
    event: {
      type: "tool_call_started" as const,
      id,
      name: "Agent",
      arguments: { name, prompt: "find X", description: "read the router" },
    },
  });
  const bookend = (id: string, name: string, label?: string, attribution?: unknown) => ({
    kind: "event" as const,
    event: {
      type: "tool_call_started" as const,
      id: `agent:${id}`,
      name: `Agent(${name})`,
      metadata: {
        subagent: { id, name, callIndex: 0, ...(label === undefined ? {} : { label }),
          ...(attribution === undefined ? {} : { attribution }) },
        synthetic: true,
        subagentLifecycle: true,
      },
    },
  });
  const childCall = (id: string, name: string, toolId: string, tool: string, args: unknown) => ({
    kind: "event" as const,
    event: {
      type: "tool_call_started" as const,
      id: `agent:${id}:${toolId}`,
      name: `${name}▸${tool}`,
      arguments: args,
      metadata: subagent(id, name),
    },
  });

  async function turnWith(frames: readonly { kind: "event"; event: unknown }[]) {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, frames as never);
    const detail = store.completeTurn(turn.turnId, "done");
    store.close();
    return detail.messages.at(-1)?.parts ?? [];
  }

  // "AgentSend" is retained history only: the tool was renamed to
  // "AgentManage" with no alias, and stored transcripts still carry it.
  it.each(["Agent", "AgentManage", "AgentSend"])("preserves an exact detached %s receipt against late child bookends and calls", async (tool) => {
    const receipt = { schema: "mono-agent.process-job-start-receipt.v1", tool, jobId: "job", state: "running", startedAt: "2026-09-13T10:00:00.000Z" };
    const parts = await turnWith([
      { kind: "event", event: { type: "tool_call_started", id: "launch", name: tool } },
      { kind: "event", event: { type: "tool_call_completed", id: "launch", name: tool, structuredContent: receipt } },
      bookend("launch", "helper"), childCall("launch", "helper", "c", "Read", { path: "x" }),
      { kind: "event", event: { type: "tool_call_completed", id: "agent:launch:c", name: "helper▸Read", metadata: subagent("launch", "helper") } },
    ]);
    expect(parts.filter((part) => part.type === "subagent")).toEqual([]);
    expect(parts.find((part) => part.type === "tool-call")).toMatchObject({ toolCallId: "launch", structuredResult: receipt });
  });

  it("uses only matching synthetic bookends, never role-shaped arguments, results or descriptions", async () => {
    const roleTurn = { alias: "local", fresh: false, source: "native" };
    const rows = await turnWith(["trusted", "legacy", "wrong-source", "invalid", "bad-runner"].flatMap((id) => [
      { kind: "event" as const, event: { type: "tool_call_started", id, name: "AgentManage", arguments: { roleTurn } } },
      { kind: "event" as const, event: { type: "tool_call_started", id: `agent:${id}`, name: "Agent(reviewer)", metadata: {
        synthetic: true, subagentLifecycle: true, subagent: { id, name: "reviewer", label: "external · fresh session", callIndex: 1,
          ...(id === "trusted" ? { roleTurn } : id === "wrong-source" ? { roleTurn, runner: "antigravity-cli" }
            : id === "invalid" ? { roleTurn: { ...roleTurn, extra: true } } : {}) },
      } } },
      { kind: "event" as const, event: { type: "tool_call_completed", id, name: "AgentManage", content: { roleTurn } } },
    ]));
    expect(rows.filter((part) => part.type === "subagent").map((part) => part.roleTurn)).toEqual([roleTurn, undefined, undefined, undefined, undefined]);
  });

  it("reloads only the admitted foreground turn and cleans its receipt and transfer before any live or retained copy", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir }); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    const roleTurn = { alias: "remote", source: "antigravity-cli", fresh: true };
    const stamp = "be".repeat(32);
    const args = { id: "helper", model: "remote", handoff: { from: stamp, remaining: ["private transfer"] }, message: "private task" };
    const metadata = { subagent: { id: "one", name: "reviewer", roleTurn, runner: "antigravity-cli", callIndex: 1 }, synthetic: true, subagentLifecycle: true };
    const frames = [
      { type: "tool_call_started", id: "one", name: "AgentManage", arguments: args },
      { type: "tool_call_started", id: "agent:one", name: "Agent(reviewer)", arguments: { name: "reviewer" }, metadata },
      { type: "tool_call_completed", id: "agent:one", name: "Agent(reviewer)", metadata },
      { type: "tool_call_completed", id: "one", content: `switchStamp: ${stamp}\nReport text.` },
    ];
    for (const event of frames) {
      const update = store.applyStreamFrames(turn.turnId, [{ kind: "event", event }] as never);
      expect(JSON.stringify(update)).not.toMatch(/bebebebe|switchStamp|private transfer|private task/u);
    }
    store.completeTurn(turn.turnId, "done");
    const raw = new DatabaseSync(store.paths.database);
    const rows = raw.prepare("SELECT parts_json FROM messages WHERE thread_id = ?").all(thread.id);
    expect(JSON.stringify(rows)).not.toMatch(/bebebebe|switchStamp|private transfer|private task/u);
    raw.close(); store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const part = reopened.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts).find((part) => part.type === "subagent");
      expect(part).toMatchObject({ roleTurn, runner: "antigravity-cli", args: { id: "helper", message: "[task withheld]" }, result: "Report text." });
      expect(args.handoff.from).toBe(stamp);
    } finally { reopened.close(); }
  });

  it("merges late Antigravity input and output on the same foreground tool row", async () => {
    const metadata = { subagent: { id: "call", name: "helper", callIndex: 1, runner: "antigravity-cli" }, synthetic: true };
    const tool = { id: "agent:call:agy-1", name: "helper▸read", metadata };
    const parts = await turnWith([
      launch("call", "helper"),
      { kind: "event", event: { type: "tool_call_started", ...tool } },
      { kind: "event", event: { type: "tool_call_completed", ...tool, arguments: "map.md", content: "sunrise" } },
    ]);
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({ calls: [
      { toolCallId: tool.id, toolName: "read", args: "map.md", result: "sunrise", status: "complete" },
    ] });
  });

  it("retains only explicit bounded successful edit excerpts, separately from prose", async () => {
    const metadata = { subagent: { id: "call", name: "helper", callIndex: 1, runner: "antigravity-cli" }, synthetic: true };
    const tool = { type: "tool_call_completed", name: "helper▸Edit", metadata };
    const diffExcerpt = "- north\n+ west";
    const content = "- Revised the lunar map";
    const parts = await turnWith([
      launch("call", "helper"),
      { kind: "event", event: { ...tool, id: "edit", diffExcerpt } },
      { kind: "event", event: { ...tool, id: "prose", content } },
      { kind: "event", event: { ...tool, id: "failed", diffExcerpt, isError: true } },
      { kind: "event", event: { ...tool, id: "oversize", diffExcerpt: "🌄".repeat(257) } },
    ]);
    const calls = parts.find((part) => part.type === "subagent")!.calls;
    expect(calls[0]).toMatchObject({ toolName: "Edit", diffExcerpt });
    expect(calls[0]).not.toHaveProperty("result");
    expect(calls[1]).toMatchObject({ result: content });
    for (const call of calls.slice(1)) expect(call).not.toHaveProperty("diffExcerpt");
  });

  it("keeps an Antigravity CLI delegation's runner label and pricing provenance through the store", async () => {
    const parts = await turnWith([
      { kind: "event", event: { type: "tool_call_started", id: "call-agy", name: "Agent", arguments: { name: "gemini-builder", prompt: "fictional" } } },
      { kind: "event", event: { type: "tool_call_started", id: "agent:call-agy", name: "Agent(gemini-builder)",
        metadata: { subagent: { id: "call-agy", name: "gemini-builder", callIndex: 1, runner: "antigravity-cli" }, synthetic: true, subagentLifecycle: true } } },
      { kind: "event", event: { type: "tool_call_completed", id: "agent:call-agy", name: "Agent(gemini-builder)",
        metadata: { subagent: { id: "call-agy", name: "gemini-builder", callIndex: 1, runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", costUsd: 0.002,
          usage: { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 }, reasoning: 200 }, synthetic: true, subagentLifecycle: true } } },
    ]);
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({ runner: "antigravity-cli", pricedAs: "google:gemini-2.5-flash", costUsd: 0.002,
      usage: { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 }, reasoning: 200 });
  });

  it("keeps a subagent's reported reasoning across reload only as a subset of its own output", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    const bookend = (id: string, reasoning: number) => [
      { kind: "event", event: { type: "tool_call_started", id: `agent:${id}`, name: "Agent(gemini-builder)",
        metadata: { subagent: { id, name: "gemini-builder", callIndex: 1, runner: "antigravity-cli" }, synthetic: true, subagentLifecycle: true } } },
      { kind: "event", event: { type: "tool_call_completed", id: `agent:${id}`, name: "Agent(gemini-builder)",
        metadata: { subagent: { id, name: "gemini-builder", callIndex: 1, runner: "antigravity-cli", costUsd: 0.002,
          usage: { input: 600, output: 300, cacheRead: 400, cacheWrite: 0 }, reasoning }, synthetic: true, subagentLifecycle: true } } },
    ];
    store.applyStreamFrames(turn.turnId, [...bookend("call-a", 200), ...bookend("call-b", 900)] as never);
    store.completeTurn(turn.turnId, "done");
    const job = { ...fakeProcessJob({ conversationId: `web:${thread.id}`, jobId: "33333333-3333-4333-8333-333333333333" }),
      tool: "Agent", kind: "internal", instanceId: "helper", childStillBusy: false,
      subagentProgress: { revision: 1, profile: "helper", runner: "antigravity-cli", toolCalls: 0, failedCalls: 0, recent: [],
        usage: { input: 8, output: 4, cacheRead: 1, cacheWrite: 0, reasoning: 3 } } };
    store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, processJob: job as unknown as ProcessJobProjection, deliveryKey: job.wake.deliveryKey });
    const before = await store.threadUsage(thread.id);
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const parts = reopened.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts);
      const subagents = parts.filter((part) => part.type === "subagent");
      expect(subagents.find((part) => part.toolCallId === "call-a")).toMatchObject({ reasoning: 200 });
      // More reasoning than output is not a subset: dropped, the rest of the part kept.
      expect(subagents.find((part) => part.toolCallId === "call-b")).not.toHaveProperty("reasoning");
      const card = parts.find((part) => part.type === "process-job");
      expect(card?.type === "process-job" && card.job.kind === "internal" ? card.job.subagentProgress?.usage : undefined).toEqual({ input: 8, output: 4, cacheRead: 1, cacheWrite: 0, reasoning: 3 });
      // Informational only: totals are the same tokens before and after reload, with reasoning never added.
      expect({ ...await reopened.threadUsage(thread.id), computedAt: before.computedAt }).toEqual(before);
      expect(before.subagents).toMatchObject({ runs: 3, runsWithTokens: 3 });
    } finally { reopened.close(); }
  });

  it("does not suppress foreground activity for receipt-shaped noncanonical data", async () => {
    const parts = await turnWith([
      launch("launch", "helper"),
      { kind: "event", event: { type: "tool_call_completed", id: "launch", name: "Agent", structuredContent: {
        schema: "mono-agent.process-job-start-receipt.v1", tool: "Agent", jobId: "job", state: "running", startedAt: "invalid" } } },
      bookend("launch", "helper"),
    ]);
    expect(parts.some((part) => part.type === "subagent")).toBe(true);
  });

  it("converts the parent Agent tool call in place and owns its subagent's calls", async () => {
    const parts = await turnWith([
      { kind: "event", event: { type: "tool_call_started", id: "own", name: "Search", arguments: { q: "x" } } },
      launch("call-1", "researcher"),
      bookend("call-1", "researcher", "read the router"),
      childCall("call-1", "researcher", "t1", "Read", { file_path: "/repo/a.ts" }),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1:t1",
          name: "researcher▸Read",
          content: "file body",
          metadata: subagent("call-1", "researcher"),
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1",
          name: "Agent(researcher)",
          executionMs: 12_400,
          metadata: { ...subagent("call-1", "researcher"), subagentLifecycle: true },
        },
      },
      {
        kind: "event",
        event: { type: "tool_call_completed", id: "call-1", name: "Agent", content: "<subagent: researcher · ok>" },
      },
    ]);

    // The delegation keeps the position its tool-call part held, after the
    // agent's own earlier call.
    expect(parts.map((part) => part.type)).toEqual(["tool-call", "subagent", "text"]);
    expect(parts.find((part) => part.type === "subagent")).toEqual({
      type: "subagent",
      toolCallId: "call-1",
      name: "researcher",
      label: "read the router",
      args: { name: "researcher", prompt: "find X", description: "read the router" },
      result: "<subagent: researcher · ok>",
      executionMs: 12_400,
      status: "complete",
      calls: [{
        toolCallId: "agent:call-1:t1",
        // The group header names the profile, so the `researcher▸` prefix goes.
        toolName: "Read",
        args: { file_path: "/repo/a.ts" },
        result: "file body",
        status: "complete",
      }],
    });
  });

  it("keeps durable metadata on the parent Agent record while child activity stays presentation-only", async () => {
    const frames = [
      {
        ...launch("call-history", "researcher"),
        event: {
          ...launch("call-history", "researcher").event,
          history: { recordId: "sth1_parent_start", sequence: 1, persistence: "persisted", untrusted: true },
        },
      },
      bookend("call-history", "researcher"),
      childCall("call-history", "researcher", "child-read", "Read", { file_path: "/repo/a.ts" }),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "call-history",
          name: "Agent",
          content: "child summary",
          history: {
            recordId: "sth1_parent_result",
            sequence: 2,
            persistence: "persisted",
            terminalState: "success",
            untrusted: true,
          },
        },
      },
    ] as const;
    expect((await turnWith(frames.slice(0, 2))).find((part) => part.type === "subagent")).toMatchObject({
      type: "subagent",
      history: {
        recordId: "sth1_parent_start",
        sequence: 1,
        persistence: "persisted",
        untrusted: true,
      },
    });
    const parts = await turnWith(frames);
    const group = parts.find((part) => part.type === "subagent");
    expect(group).toMatchObject({
      type: "subagent",
      history: {
        recordId: "sth1_parent_result",
        sequence: 2,
        persistence: "persisted",
        terminalState: "success",
        untrusted: true,
      },
      calls: [{ toolName: "Read" }],
    });
    if (group?.type === "subagent") expect(group.calls[0]).not.toHaveProperty("history");
  });

  it("keeps canonical history from a started nested subagent call", async () => {
    const started = childCall(
      "call-started-history",
      "researcher",
      "child-read",
      "Read",
      { file_path: "/repo/a.ts" },
    );
    const parts = await turnWith([
      launch("call-started-history", "researcher"),
      bookend("call-started-history", "researcher"),
      {
        ...started,
        event: {
          ...started.event,
          history: {
            recordId: "sth1_child_start",
            sequence: 3,
            persistence: "persisted",
            artifactReferences: [{ id: "stha1_child", available: true, staleLocation: "/private/tmp/out" }],
            untrusted: true,
            staleProducerField: "must not persist",
          },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-started-history:child-read",
          name: "researcher▸Read",
          content: "file body",
          metadata: subagent("call-started-history", "researcher"),
        },
      },
    ] as never);

    const group = parts.find((part) => part.type === "subagent");
    expect(group).toMatchObject({
      type: "subagent",
      calls: [{
        toolCallId: "agent:call-started-history:child-read",
        status: "complete",
        history: {
          recordId: "sth1_child_start",
          sequence: 3,
          persistence: "persisted",
          artifactReferences: [{ id: "stha1_child", available: true }],
          untrusted: true,
        },
      }],
    });
    if (group?.type === "subagent") {
      expect(group.calls[0]?.history).not.toHaveProperty("staleProducerField");
    }
  });

  it("drops adversarial subagent history on lifecycle and child paths before reopen", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      {
        ...launch("call-adversarial", "researcher"),
        event: {
          ...launch("call-adversarial", "researcher").event,
          history: { recordId: "sth1_parent_start", sequence: 1, persistence: "persisted", untrusted: true },
        },
      },
      {
        ...bookend("call-adversarial", "researcher"),
        event: {
          ...bookend("call-adversarial", "researcher").event,
          history: { persistence: "persisted", sequence: -1, untrusted: true },
        },
      },
      {
        ...childCall("call-adversarial", "researcher", "child-read", "Read", { file_path: "/repo/a.ts" }),
        event: {
          ...childCall("call-adversarial", "researcher", "child-read", "Read", { file_path: "/repo/a.ts" }).event,
          history: { persistence: "persisted", recordId: "bad\u0000child", untrusted: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-adversarial:child-read",
          name: "researcher▸Read",
          content: "file body",
          metadata: subagent("call-adversarial", "researcher"),
          history: { persistence: "failed", errorCode: "x".repeat(257), untrusted: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-adversarial",
          name: "Agent(researcher)",
          metadata: { ...subagent("call-adversarial", "researcher"), subagentLifecycle: true },
          history: { persistence: "persisted", truncated: "yes", untrusted: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "call-adversarial",
          name: "Agent",
          content: "child summary",
          history: { persistence: "unknown", untrusted: true },
        },
      },
    ] as never);
    store.completeTurn(turn.turnId, "done");
    store.close();

    const reopened = await WebStore.open({ stateDir });
    const group = reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts.find(
      (part) => part.type === "subagent",
    );
    expect(group).toMatchObject({
      type: "subagent",
      toolCallId: "call-adversarial",
      result: "child summary",
      status: "complete",
      calls: [{ toolCallId: "agent:call-adversarial:child-read", result: "file body", status: "complete" }],
    });
    expect(group).not.toHaveProperty("history");
    if (group?.type === "subagent") expect(group.calls[0]).not.toHaveProperty("history");
    reopened.close();
  });

  it("keeps a background group running until its lifecycle terminal arrives", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      launch("call-1", "researcher"),
      bookend("call-1", "researcher", "read the router"),
      childCall("call-1", "researcher", "t1", "Read", { file_path: "/repo/a.ts" }),
    ] as never);

    expect(store.getThreadDetail(thread.id)?.messages.at(-1)?.parts.find(
      (part) => part.type === "subagent",
    )).toMatchObject({
      type: "subagent",
      toolCallId: "call-1",
      status: "running",
      calls: [{ toolName: "Read", status: "running" }],
    });

    store.applyStreamFrames(turn.turnId, [{
      kind: "event",
      event: {
        type: "tool_call_completed",
        id: "agent:call-1",
        name: "Agent(researcher)",
        content: "Review complete",
        metadata: { ...subagent("call-1", "researcher"), subagentLifecycle: true },
      },
    }] as never);
    expect(store.getThreadDetail(thread.id)?.messages.at(-1)?.parts.find(
      (part) => part.type === "subagent",
    )).toMatchObject({
      type: "subagent",
      toolCallId: "call-1",
      status: "complete",
    });

    store.completeTurn(turn.turnId, "done");
    store.close();
  });

  it("groups native activity by the parent tool id when the provider task id differs", async () => {
    const canonicalId = "toolu_parent";
    const nativeId = "provider-task-42";
    const nativeMetadata = {
      subagent: {
        id: canonicalId,
        nativeId,
        name: "researcher",
        callIndex: 0,
        agentPath: "root/researcher",
      },
      synthetic: true,
    };
    const parts = await turnWith([
      launch(canonicalId, "researcher"),
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: `agent:${canonicalId}`,
          name: "Agent(researcher)",
          metadata: { ...nativeMetadata, subagentLifecycle: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: `agent:${canonicalId}:read-1`,
          name: "researcher▸Read",
          arguments: { file_path: "/repo/a.ts" },
          metadata: nativeMetadata,
        },
      },
    ]);

    const groups = parts.filter((part) => part.type === "subagent");
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      type: "subagent",
      toolCallId: canonicalId,
      calls: [{ toolCallId: `agent:${canonicalId}:read-1`, toolName: "Read" }],
    });
    expect(parts.some((part) => "toolCallId" in part && part.toolCallId === nativeId)).toBe(false);
  });

  it("keeps concurrent subagents in separate groups as their events interleave", async () => {
    const parts = await turnWith([
      launch("a", "researcher"),
      launch("b", "reviewer"),
      childCall("a", "researcher", "t1", "Read", { file_path: "/repo/a.ts" }),
      childCall("b", "reviewer", "t2", "Grep", { pattern: "x" }),
      childCall("a", "researcher", "t3", "Glob", { pattern: "*.ts" }),
    ]);

    const groups = parts.filter((part) => part.type === "subagent");
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.type === "subagent" ? group.calls.map((call) => call.toolName) : []))
      .toEqual([["Read", "Glob"], ["Grep"]]);
  });

  it("marks a failed delegation and keeps the activity it managed to record", async () => {
    const parts = await turnWith([
      launch("call-1", "researcher"),
      childCall("call-1", "researcher", "t1", "Read", { file_path: "/repo/a.ts" }),
      {
        kind: "event",
        event: { type: "tool_call_completed", id: "call-1", name: "Agent", isError: true, content: "timed out" },
      },
    ]);

    expect(parts.find((part) => part.type === "subagent")).toMatchObject({
      type: "subagent",
      status: "failed",
      result: "timed out",
      calls: [{ toolName: "Read", status: "running" }],
    });
  });

  it("opens a group from child activity alone when the launch was never observed", async () => {
    const parts = await turnWith([childCall("call-1", "researcher", "t1", "Read", { file_path: "/repo/a.ts" })]);

    expect(parts.find((part) => part.type === "subagent")).toMatchObject({
      type: "subagent",
      toolCallId: "call-1",
      name: "researcher",
      status: "running",
      calls: [{ toolName: "Read" }],
    });
  });

  it("falls back to a plain tool-call part when subagent metadata is malformed", async () => {
    const parts = await turnWith([
      {
        kind: "event",
        event: {
          type: "tool_call_started",
          id: "t1",
          name: "Read",
          arguments: { file_path: "/repo/a.ts" },
          // An open wire record: a non-string id must never key a group.
          metadata: { subagent: { id: 42, name: "researcher" }, synthetic: true },
        },
      },
    ]);

    expect(parts.find((part) => part.type === "tool-call")).toMatchObject({ type: "tool-call", toolCallId: "t1", toolName: "Read" });
  });

  it("persists safe token counts from the closing delegation bookend", async () => {
    const usage = { input: 42, output: 9, cacheRead: 7, cacheWrite: 2 };
    const parts = await turnWith([
      launch("call-1", "researcher"), bookend("call-1", "researcher"),
      { kind: "event", event: { type: "tool_call_completed", id: "agent:call-1", name: "Agent(researcher)",
        metadata: { subagent: { id: "call-1", name: "researcher", usage }, subagentLifecycle: true } } },
    ]);
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({ usage });
  });

  it.each([
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    { input: -1, output: 2, cacheRead: 0, cacheWrite: 0 },
    { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, future: 99 },
  ])("drops invalid synchronous usage at ingest without losing the delegation %j", async (usage) => {
    const parts = await turnWith([
      launch("call-1", "researcher"), bookend("call-1", "researcher"),
      { kind: "event", event: { type: "tool_call_completed", id: "agent:call-1", name: "Agent(researcher)",
        metadata: { subagent: { id: "call-1", name: "researcher", usage }, subagentLifecycle: true } } },
    ]);
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({ status: "complete" });
    expect(parts.find((part) => part.type === "subagent")).not.toHaveProperty("usage");
  });

  it("records what a delegation cost from its closing bookend", async () => {
    const parts = await turnWith([
      launch("call-1", "researcher"),
      bookend("call-1", "researcher"),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1",
          name: "Agent(researcher)",
          executionMs: 4_200,
          metadata: {
            subagent: { id: "call-1", name: "researcher", callIndex: 0, costUsd: 0.0042 },
            synthetic: true,
            subagentLifecycle: true,
          },
        },
      },
    ]);

    expect(parts.find((part) => part.type === "subagent")).toMatchObject({
      executionMs: 4_200,
      costUsd: 0.0042,
      status: "complete",
    });
  });

  it("keeps child routing attribution on the nested delegation only", async () => {
    const attribution = {
      requested: { model: "child-primary", effort: "high" },
      attempted: { model: "child-fallback", effort: "xhigh", effectiveEffort: "max" },
      executed: { model: "child-fallback", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback",
      transitions: [{ from: "child-primary", to: "child-fallback", reason: "overloaded" }],
      retries: [],
    };
    const parts = await turnWith([
      launch("call-1", "researcher"),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1",
          name: "Agent(researcher)",
          metadata: {
            subagent: { id: "call-1", name: "researcher", callIndex: 0, attribution },
            synthetic: true,
            subagentLifecycle: true,
          },
        },
      },
    ] as never);

    expect(parts.find((part) => part.type === "subagent")).toMatchObject({ attribution });
  });

  it("badges a delegation from its started bookend while it runs", async () => {
    const launchAttribution = {
      requested: { model: "child-primary", effort: "high" },
      disposition: "unknown",
      transitions: [],
      retries: [],
    };
    const parts = await turnWith([
      launch("call-1", "researcher"),
      bookend("call-1", "researcher", undefined, launchAttribution),
      childCall("call-1", "researcher", "t1", "Read", { file_path: "/repo/a.ts" }),
    ]);

    // The launch badge survives the child's own tool calls rather than being
    // dropped by the activity updates.
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({
      type: "subagent",
      status: "running",
      attribution: launchAttribution,
      calls: [{ toolName: "Read", status: "running" }],
    });
  });

  it("replaces the launch badge with the executed route on the completed bookend", async () => {
    const launchAttribution = {
      requested: { model: "child-primary", effort: "high" },
      disposition: "unknown",
      transitions: [],
      retries: [],
    };
    const executedAttribution = {
      requested: { model: "child-primary", effort: "high" },
      executed: { model: "child-primary", effort: "high", effectiveEffort: "high" },
      disposition: "requested",
      transitions: [],
      retries: [],
    };
    const parts = await turnWith([
      launch("call-1", "researcher"),
      bookend("call-1", "researcher", undefined, launchAttribution),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1",
          name: "Agent(researcher)",
          executionMs: 1_200,
          metadata: {
            subagent: { id: "call-1", name: "researcher", callIndex: 0, attribution: executedAttribution },
            synthetic: true,
            subagentLifecycle: true,
          },
        },
      },
    ] as never);

    expect(parts.find((part) => part.type === "subagent")).toMatchObject({
      type: "subagent",
      status: "complete",
      executionMs: 1_200,
      attribution: executedAttribution,
    });
  });

  it("keeps the launch badge when the completed bookend reports no route", async () => {
    const launchAttribution = {
      requested: { model: "child-primary", effort: "high" },
      disposition: "unknown",
      transitions: [],
      retries: [],
    };
    const parts = await turnWith([
      launch("call-1", "researcher"),
      bookend("call-1", "researcher", undefined, launchAttribution),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1",
          name: "Agent(researcher)",
          executionMs: 1_200,
          metadata: { ...subagent("call-1", "researcher"), subagentLifecycle: true },
        },
      },
    ]);

    // The runtime learned nothing by completion; the launch route stays, still
    // marked requested-only rather than rewritten as a confirmed run.
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({
      type: "subagent",
      status: "complete",
      attribution: launchAttribution,
    });
  });

  it("leaves the cost off a delegation the runtime never priced", async () => {
    const parts = await turnWith([
      launch("call-1", "researcher"),
      bookend("call-1", "researcher"),
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "agent:call-1",
          name: "Agent(researcher)",
          metadata: { ...subagent("call-1", "researcher"), subagentLifecycle: true },
        },
      },
    ]);

    expect(parts.find((part) => part.type === "subagent")).not.toHaveProperty("costUsd");
  });

  it("round-trips a persisted subagent part through validation", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "start", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      launch("call-1", "researcher"),
      childCall("call-1", "researcher", "t1", "Read", { file_path: "/repo/a.ts" }),
    ] as never);
    store.completeTurn(turn.turnId, "done");
    store.close();

    const reopened = await WebStore.open({ stateDir });
    const parts = reopened.getThreadDetail(thread.id)?.messages.at(-1)?.parts ?? [];
    expect(parts.find((part) => part.type === "subagent")).toMatchObject({ type: "subagent", calls: [{ toolName: "Read" }] });
    reopened.close();
  });
});

describe("WebStore tool durations", () => {
  it("preserves the runtime's reported duration on plain and subagent calls", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "time it", attachmentIds: [] });

    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_started", id: "tool-1", name: "Search", arguments: { q: "x" } } },
      { kind: "event", event: { type: "tool_call_completed", id: "tool-1", name: "Search", content: "done", executionMs: 450 } },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "child-1",
          name: "Read",
          content: "body",
          executionMs: 120,
          metadata: { subagent: { id: "agent-call", name: "researcher" } },
        },
      },
    ] as never);
    const detail = store.completeTurn(turn.turnId, "Final answer");

    expect(detail.messages[1]?.parts).toContainEqual({
      type: "tool-call",
      toolCallId: "tool-1",
      toolName: "Search",
      args: { q: "x" },
      result: "done",
      executionMs: 450,
      status: "complete",
    });
    expect(detail.messages[1]?.parts.find((part) => part.type === "subagent"))
      .toMatchObject({ calls: [expect.objectContaining({ executionMs: 120 })] });
    store.close();

    // A duration recorded once has to survive the reload the console does on
    // resume, which re-validates every persisted part.
    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages[1]?.parts).toContainEqual(
      expect.objectContaining({ toolCallId: "tool-1", executionMs: 450 }),
    );
    reopened.close();
  });

  it("opens a database whose durations were serialized as null", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "legacy", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_completed", id: "t1", name: "Search", content: "ok", executionMs: 12 } },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "child",
          name: "Read",
          content: "ok",
          executionMs: 12,
          metadata: { subagent: { id: "agent-call", name: "researcher" } },
        },
      },
    ] as never);
    store.completeTurn(turn.turnId, "Final answer");
    const databasePath = store.paths.database;
    store.close();

    // `JSON.stringify` writes NaN and Infinity as `null`, and releases before
    // durations were canonicalized persisted them unchecked. `validateStorage()`
    // re-parses every message at open, so a strict guard here would refuse the
    // whole store over a value nothing renders.
    const legacy = new DatabaseSync(databasePath);
    const row = legacy.prepare("SELECT id, parts_json FROM messages WHERE role = 'assistant'")
      .get() as unknown as { id: string; parts_json: string };
    legacy.prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
      .run(row.parts_json.replaceAll('"executionMs":12', '"executionMs":null'), row.id);
    legacy.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages).toHaveLength(2);
    reopened.close();
  });

  it("drops a hostile duration at the write boundary instead of refusing to reopen", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "bad clocks", attachmentIds: [] });

    // The stream wire validates `type` and nothing else, and providers derive
    // this from raw wall-clock subtraction, so a backward clock step really can
    // produce these. None may reach SQLite: `validateStorage()` re-parses every
    // message at open, so one poisoned row would refuse the entire store.
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_completed", id: "neg", name: "Search", content: "a", executionMs: -1 } },
      { kind: "event", event: { type: "tool_call_completed", id: "nan", name: "Search", content: "b", executionMs: Number.NaN } },
      { kind: "event", event: { type: "tool_call_completed", id: "inf", name: "Search", content: "c", executionMs: Number.POSITIVE_INFINITY } },
      { kind: "event", event: { type: "tool_call_completed", id: "str", name: "Search", content: "d", executionMs: "500" } },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "child",
          name: "Read",
          content: "e",
          executionMs: -7,
          metadata: { subagent: { id: "agent-call", name: "researcher" } },
        },
      },
    ] as never);
    const detail = store.completeTurn(turn.turnId, "Final answer");

    for (const part of detail.messages[1]?.parts ?? []) {
      if (part.type === "tool-call") expect(part).not.toHaveProperty("executionMs");
      if (part.type === "subagent") {
        for (const call of part.calls) expect(call).not.toHaveProperty("executionMs");
      }
    }
    store.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.getThreadDetail(thread.id)?.messages).toHaveLength(2);
    reopened.close();
  });

  it("omits the duration entirely when the runtime reported none", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "no timing", attachmentIds: [] });

    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_completed", id: "tool-1", name: "Search", content: "done" } },
    ] as never);
    const detail = store.completeTurn(turn.turnId, "Final answer");

    expect(detail.messages[1]?.parts.find((part) => part.type === "tool-call"))
      .not.toHaveProperty("executionMs");
    store.close();
  });
});

describe("WebStore conversation search", () => {
  // Duplicated in `webapp/src/thread-search.ts`, which cannot import this
  // package. Both sides pin the literals so a change to one is a red test
  // rather than silently broken highlighting in the browser.
  it("pins the highlight sentinels the webapp mirrors", () => {
    expect(WEB_SEARCH_HIGHLIGHT_OPEN).toBe("\u0002");
    expect(WEB_SEARCH_HIGHLIGHT_CLOSE).toBe("\u0003");
    expect(WEB_THREAD_SEARCH_MIN_QUERY).toBe(2);
  });

  const openSearchStore = async (): Promise<{
    readonly store: WebStore;
    readonly stateDir: string;
    readonly threadId: string;
  }> => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent(), agent("agent-two")]);
    return { store, stateDir, threadId: store.createThread("agent-one").id };
  };

  const say = (store: WebStore, threadId: string, prompt: string, answer: string): void => {
    const turn = store.beginTurn({ threadId, text: prompt, attachmentIds: [] });
    store.completeTurn(turn.turnId, answer);
  };

  it("finds a conversation by words only its messages contain", async () => {
    const { store, threadId } = await openSearchStore();
    store.patchThread(threadId, { title: "Unrelated title" });
    say(store, threadId, "how do I reach the exporter", "Point it at the Tailscale address.");

    const page = store.searchThreads({ sourceId: "agent-one", query: "tailscale" });

    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]?.thread.id).toBe(threadId);
    expect(page.hits[0]).toMatchObject({ titleMatch: false, messageMatches: 1 });
    expect(page.hits[0]?.snippet).toContain("Tailscale");
    expect(page.truncated).toBe(false);
    store.close();
  });

  it("indexes and previews an in-place reference by its title, not its id", async () => {
    const { store, threadId } = await openSearchStore();
    const id = "6f1c2a4e-9b0d-4e5f-8a7b-1c2d3e4f5a6b";
    say(store, threadId, "chart it", `Latency rose. ![Latency by release](reply-part:${id}) ![Tablet layout](reply-part:failed-not_found)`);

    const [hit] = store.searchThreads({ sourceId: "agent-one", query: "tablet" }).hits;
    expect(hit?.snippet).toContain("Latency by release");
    expect(hit?.snippet).not.toContain("reply-part");
    // An id is not a word anyone searches for.
    expect(store.searchThreads({ sourceId: "agent-one", query: "6f1c2a4e" }).hits).toEqual([]);
    expect(store.getThread(threadId)?.lastMessagePreview).toBe("Latency rose. Latency by release Tablet layout");
    store.close();
  });

  it("wraps each match in the highlight sentinels", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "reach the exporter", "Point it at the Tailscale address.");

    const [hit] = store.searchThreads({ sourceId: "agent-one", query: "tailscale" }).hits;

    expect(hit?.snippet).toContain(
      `${WEB_SEARCH_HIGHLIGHT_OPEN}Tailscale${WEB_SEARCH_HIGHLIGHT_CLOSE}`,
    );
    store.close();
  });

  it("matches a title even when no message repeats it", async () => {
    const { store, threadId } = await openSearchStore();
    store.patchThread(threadId, { title: "Quarterly planning" });
    say(store, threadId, "kick this off", "Sure.");

    const page = store.searchThreads({ sourceId: "agent-one", query: "quarterly" });

    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]).toMatchObject({ titleMatch: true, messageMatches: 0 });
    expect(page.hits[0]?.snippet).toBeUndefined();
    store.close();
  });

  it("narrows as terms are added, and matches on a prefix as it is typed", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "deploy the phoenix exporter", "Done.");
    const other = store.createThread("agent-one");
    say(store, other.id, "deploy the docs website", "Done.");

    expect(store.searchThreads({ sourceId: "agent-one", query: "deploy" }).hits).toHaveLength(2);
    expect(store.searchThreads({ sourceId: "agent-one", query: "deploy phoen" }).hits)
      .toMatchObject([{ thread: { id: threadId } }]);
    store.close();
  });

  it("scopes results to the addressed agent", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "shared vocabulary", "Done.");
    const elsewhere = store.createThread("agent-two");
    say(store, elsewhere.id, "shared vocabulary", "Done.");

    expect(store.searchThreads({ sourceId: "agent-one", query: "vocabulary" }).hits)
      .toMatchObject([{ thread: { id: threadId } }]);
    store.close();
  });

  it("returns archived conversations, so archiving stops hiding them from search", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "the archived subject", "Done.");
    store.patchThread(threadId, { archived: true });

    const page = store.searchThreads({ sourceId: "agent-one", query: "archived subject" });

    expect(page.hits).toHaveLength(1);
    expect(page.hits[0]?.thread.archivedAt).not.toBeNull();
    store.close();
  });

  it("indexes conversation prose only, not reasoning or tool payloads", async () => {
    const { store, threadId } = await openSearchStore();
    const turn = store.beginTurn({ threadId, text: "look around", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "assistant_thought", text: "considering zymurgy carefully" } },
      {
        kind: "event",
        event: {
          type: "tool_call_completed",
          id: "t1",
          name: "Search",
          arguments: { q: "kumquat" },
          content: "rutabaga",
        },
      },
    ] as never);
    store.completeTurn(turn.turnId, "All set.");

    expect(store.searchThreads({ sourceId: "agent-one", query: "zymurgy" }).hits).toEqual([]);
    expect(store.searchThreads({ sourceId: "agent-one", query: "kumquat" }).hits).toEqual([]);
    expect(store.searchThreads({ sourceId: "agent-one", query: "rutabaga" }).hits).toEqual([]);
    expect(store.searchThreads({ sourceId: "agent-one", query: "all set" }).hits).toHaveLength(1);
    store.close();
  });

  it("folds diacritics so an unaccented query still matches accented prose", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "rename the héro button", "Renamed.");

    expect(store.searchThreads({ sourceId: "agent-one", query: "hero" }).hits).toHaveLength(1);
    store.close();
  });

  it("indexes an answer when its turn settles, not on every streaming snapshot", async () => {
    const { store, threadId } = await openSearchStore();
    const turn = store.beginTurn({ threadId, text: "first wording", attachmentIds: [] });

    // Re-extracting a large message's text on every ~50ms snapshot costs several
    // times the row write, so a running answer stays out of the index. Interim
    // wording is transient and never worth indexing on its own.
    store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: "the phoenix exporter" }] as never);
    expect(store.searchThreads({ sourceId: "agent-one", query: "phoenix" }).hits).toEqual([]);

    // Appending more while still running keeps it out; only settling admits it.
    store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: " and the grafana one" }] as never);
    expect(store.searchThreads({ sourceId: "agent-one", query: "grafana" }).hits).toEqual([]);

    store.completeTurn(turn.turnId, "the grafana exporter");
    expect(store.searchThreads({ sourceId: "agent-one", query: "grafana" }).hits).toHaveLength(1);
    store.close();
  });

  it("indexes an interrupted answer, so a crashed turn is not lost to search", async () => {
    const { store, stateDir, threadId } = await openSearchStore();
    const turn = store.beginTurn({ threadId, text: "start", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: "the phoenix exporter" }] as never);
    // Close without completing the turn: the process died mid-answer.
    store.close();

    const reopened = await WebStore.open({ stateDir });

    expect(reopened.searchThreads({ sourceId: "agent-one", query: "phoenix" }).hits)
      .toHaveLength(1);
    reopened.close();
  });

  it("re-indexes an edited answer and forgets a deleted conversation", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "first prompt", "the phoenix exporter");
    expect(store.searchThreads({ sourceId: "agent-one", query: "phoenix" }).hits).toHaveLength(1);

    store.patchThread(threadId, { archived: true });
    await store.deleteArchivedThread(threadId);
    expect(store.searchThreads({ sourceId: "agent-one", query: "phoenix" }).hits).toEqual([]);
    store.close();
  });

  it("reserves room for message hits when many titles match the same word", async () => {
    const { store } = await openSearchStore();
    // Titles are auto-derived from first prompts, so a common word matches many
    // of them. The one conversation that says the word only inside a message is
    // exactly what this feature exists to find; it must not be crowded out.
    for (let index = 0; index < 60; index += 1) {
      const noisy = store.createThread("agent-one");
      store.patchThread(noisy.id, { title: `report ${String(index)}` });
      say(store, noisy.id, "unrelated body", "Nothing here.");
    }
    const buried = store.createThread("agent-one");
    store.patchThread(buried.id, { title: "zzz" });
    say(store, buried.id, "the report is inside the message", "Filed.");

    const page = store.searchThreads({ sourceId: "agent-one", query: "report" });

    expect(page.hits).toHaveLength(WEB_THREAD_SEARCH_MAX);
    expect(page.hits.map((hit) => hit.thread.id)).toContain(buried.id);
    expect(page.truncated).toBe(true);
    store.close();
  });

  it("still fills the page from titles alone when no message matched", async () => {
    const { store } = await openSearchStore();
    for (let index = 0; index < 5; index += 1) {
      const named = store.createThread("agent-one");
      store.patchThread(named.id, { title: `budget ${String(index)}` });
      say(store, named.id, "unrelated body", "Nothing here.");
    }

    const page = store.searchThreads({ sourceId: "agent-one", query: "budget" });

    expect(page.hits).toHaveLength(5);
    expect(page.hits.every((hit) => hit.titleMatch)).toBe(true);
    expect(page.truncated).toBe(false);
    store.close();
  });

  it("strips the highlight sentinels from indexed text so a snippet cannot lie", async () => {
    const { store, threadId } = await openSearchStore();
    say(
      store,
      threadId,
      `injected ${WEB_SEARCH_HIGHLIGHT_OPEN}fake${WEB_SEARCH_HIGHLIGHT_CLOSE} sentinel needle`,
      "Filed.",
    );

    const [hit] = store.searchThreads({ sourceId: "agent-one", query: "needle" }).hits;

    // Exactly one highlighted run, and it is the term that actually matched.
    expect(hit?.snippet?.split(WEB_SEARCH_HIGHLIGHT_OPEN)).toHaveLength(2);
    expect(hit?.snippet).toContain(
      `${WEB_SEARCH_HIGHLIGHT_OPEN}needle${WEB_SEARCH_HIGHLIGHT_CLOSE}`,
    );
    expect(hit?.snippet).toContain("injected fake sentinel");
    store.close();
  });

  it("reports truncation only when matches were actually cut", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "one solitary needle", "Filed.");

    expect(store.searchThreads({ sourceId: "agent-one", query: "needle" }).truncated).toBe(false);
    store.close();
  });

  it("treats a too-short or wordless query as no query at all", async () => {
    const { store, threadId } = await openSearchStore();
    say(store, threadId, "anything at all", "Done.");

    for (const query of ["a", "  ", '"*(-)']) {
      expect(store.searchThreads({ sourceId: "agent-one", query }))
        .toEqual({ hits: [], truncated: false });
    }
    store.close();
  });

  it("rejects a search against an agent it does not know", async () => {
    const { store } = await openSearchStore();

    expect(() => store.searchThreads({ sourceId: "ghost", query: "anything" }))
      .toThrowError(/Agent not found/u);
    store.close();
  });

  it("backfills the index for a database written before it existed", async () => {
    const { store, stateDir, threadId } = await openSearchStore();
    say(store, threadId, "the migrated subject", "Done.");
    store.close();

    // Wind a real database back to schema 8 by removing the index and its
    // triggers, so initialize() has to rebuild and repopulate them.
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    for (const trigger of ["insert", "update", "delete"]) {
      database.exec(`DROP TRIGGER message_search_${trigger}`);
    }
    database.exec("DROP TABLE message_search");
    database.exec("PRAGMA user_version = 8");
    database.close();

    const reopened = await WebStore.open({ stateDir });
    expect(reopened.searchThreads({ sourceId: "agent-one", query: "migrated" }).hits)
      .toHaveLength(1);
    expect(
      new DatabaseSync(join(stateDir, "state.sqlite"), { readOnly: true })
        .prepare("PRAGMA user_version").get(),
    ).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
    reopened.close();
  });
});

describe("WebStore turn timing", () => {
  it("exposes the turn's finish stamp on the assistant message once the turn settles", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    let clockMs = Date.parse("2026-09-04T10:00:00.000Z");
    const store = await WebStore.open({ stateDir: join(base, "state"), clock: () => new Date(clockMs) });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "time me", attachmentIds: [] });
    clockMs += 4_000;
    const { message: running } = store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "assistant_thought", text: "Thinking" } },
    ]);
    expect(running.createdAt).toBe("2026-09-04T10:00:00.000Z");
    expect(running.finishedAt).toBeUndefined();

    clockMs += 8_000;
    const detail = store.completeTurn(turn.turnId, "Done");
    const assistant = detail.messages.find((message) => message.role === "assistant");
    expect(assistant?.finishedAt).toBe("2026-09-04T10:00:12.000Z");
    expect(assistant?.finishedAt).toBe(detail.thread.runState.finishedAt);
    expect(detail.messages.find((message) => message.role === "user")?.finishedAt).toBeUndefined();

    // A failed turn is finished too: the window is still known.
    const second = store.beginTurn({ threadId: thread.id, text: "again", attachmentIds: [] });
    clockMs += 1_500;
    const failed = store.failTurn(second.turnId, { message: "boom", code: "provider_unavailable" });
    expect(failed.messages.at(-1)?.finishedAt).toBe("2026-09-04T10:00:13.500Z");
    store.close();
  });
});

/**
 * The shared delta table, read as this package's own types.
 *
 * The annotation is the point: it is a compile-time proof that every vector in
 * the dependency-free table is a valid {@link WebMessagePart} and a valid
 * {@link WebMessageDeltaOp} here, so the console cannot hold the diff to a
 * contract the store does not share.
 */
const DELTA_VECTORS: readonly {
  readonly name: string;
  readonly prev: readonly WebMessagePart[];
  readonly next: readonly WebMessagePart[];
  readonly ops: readonly WebMessageDeltaOp[];
}[] = MESSAGE_DELTA_VECTORS;

describe("WebStore message sequence and part deltas", () => {
  interface StreamingStore {
    readonly store: WebStore;
    readonly stateDir: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly messageId: string;
    readonly userMessageId: string;
  }

  /** One conversation with a running turn, ready to be streamed into. */
  async function openStreamingStore(): Promise<StreamingStore> {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "stream it", attachmentIds: [] });
    return {
      store,
      stateDir,
      threadId: thread.id,
      turnId: turn.turnId,
      messageId: turn.assistantMessageId,
      userMessageId: turn.userMessageId,
    };
  }

  /**
   * Apply `frames` and return the write's delta, having first proved that its
   * ops rebuild the persisted parts from the parts a reader held beforehand.
   *
   * The round trip is the whole contract, and it fails in both directions: a
   * wrong op reconstructs the wrong array, and a part helper that ever mutated
   * a part IN PLACE would compare reference-equal, emit no op at all, and leave
   * the replay holding stale content.
   */
  function stream(
    context: Pick<StreamingStore, "store" | "turnId" | "messageId">,
    frames: readonly AgentStreamWireFrame[],
  ): WebMessageDelta {
    const before = context.store.getMessage(context.messageId);
    if (before === undefined) throw new Error("The assistant message is missing.");
    const { message, delta } = context.store.applyStreamFrames(context.turnId, frames);
    if (delta === undefined) throw new Error("A parts write reported no delta.");
    expect(delta.messageId).toBe(context.messageId);
    expect(delta.baseSeq).toBe(before.seq);
    expect(delta.seq).toBe(before.seq + 1);
    expect(message.seq).toBe(delta.seq);
    expect(message).toEqual(context.store.getMessage(context.messageId));
    expect(delta.updatedAt).toBe(message.updatedAt);
    expect(delta.status).toBe(message.status);
    expect(applyDeltaOps(before.parts, delta.ops)).toEqual(message.parts);
    return delta;
  }

  function deepFreeze(value: unknown): void {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
  }

  it("refuses a delta whose ops and version describe different writes", async () => {
    // Every caller reads the base and writes inside one transaction on a
    // single-writer database, so this cannot happen today. It is guarded
    // because the failure is silent if it ever does: ops diffed against one
    // version, carrying the sequence number of another, are a self-consistent
    // description of a transcript that never existed, and a console applies
    // that without complaint. A detectable gap is the only safe answer.
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "a" }]);

    const internals = context.store as unknown as {
      writeMessageParts: (
        id: string,
        parts: readonly WebMessagePart[],
        now: string,
        columns?: unknown,
      ) => { readonly baseSeq: number; readonly seq: number };
      database: DatabaseSync;
    };
    const write = internals.writeMessageParts.bind(context.store);
    const spy = vi.spyOn(internals, "writeMessageParts").mockImplementation((id, parts, now, columns) => {
      // Another writer moved the row after the parts were derived from it.
      internals.database.prepare("UPDATE messages SET seq = seq + 1 WHERE id = ?").run(id);
      return write(id, parts, now, columns);
    });
    try {
      expect(() => context.store.completeTurn(context.turnId, "ab"))
        .toThrow(WebConsoleError);
      expect(() => context.store.completeTurn(context.turnId, "ab"))
        .toThrow(/moved from 1 to 2 while its delta was built/u);
    } finally {
      spy.mockRestore();
    }

    // The refused write rolled back with its transaction: the row still holds
    // the version, and the parts, the last honest delta described.
    const message = context.store.getMessage(context.messageId);
    expect(message?.seq).toBe(1);
    expect(message?.parts).toEqual([{ type: "text", text: "a" }]);
    context.store.close();
  });

  it("invalidates a stale stream snapshot and replays once against the durable sequence", async () => {
    const context = await openStreamingStore();
    const first = context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "cached" }]);
    const db = (context.store as unknown as { database: DatabaseSync }).database;
    db.prepare("UPDATE messages SET parts_json = ?, seq = seq + 1 WHERE id = ?")
      .run(JSON.stringify([{ type: "text", text: "external" }]), context.messageId);
    const durable = context.store.getMessage(context.messageId)!;
    const prepare = db.prepare.bind(db);
    let guardedWrites = 0;
    let rereads = 0;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql.includes("AND seq = ? RETURNING seq")) guardedWrites++;
      if (sql === "SELECT * FROM messages WHERE id = ?") rereads++;
      return prepare(sql);
    });
    const next = context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "+new" }]);
    spy.mockRestore();
    expect(guardedWrites).toBe(2);
    expect(rereads).toBe(1);
    expect(next.delta).toMatchObject({ baseSeq: durable.seq, seq: durable.seq + 1 });
    expect(applyDeltaOps(durable.parts, next.delta!.ops)).toEqual(next.message.parts);
    expect(next.message).toEqual(context.store.getMessage(context.messageId));
    expect(next.message.parts).toEqual([{ type: "text", text: "external+new" }]);
    expect(first.message.parts).toEqual([{ type: "text", text: "cached" }]);
    const read = vi.spyOn(db, "prepare");
    context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "+cached-again" }]);
    expect(read.mock.calls.some(([sql]) => sql === "SELECT * FROM messages WHERE id = ?")).toBe(false);
    read.mockRestore();
    context.store.close();
  });

  /** Release the first writer's lock before injecting a genuine second-connection commit. */
  function interleaveAfterStreamConflict(
    context: StreamingStore, change: (writer: DatabaseSync) => void, afterCommit?: () => void,
  ): {
    readonly count: () => number; readonly close: () => void;
  } {
    const db = (context.store as unknown as { database: DatabaseSync }).database;
    const writer = new DatabaseSync(join(context.stateDir, "state.sqlite"));
    writer.exec("PRAGMA foreign_keys = ON");
    // Make the cached sequence stale so the first guarded attempt must roll back.
    writer.prepare("UPDATE messages SET seq = seq + 1 WHERE id = ?").run(context.messageId);
    const exec = db.exec.bind(db);
    let count = 0;
    const spy = vi.spyOn(db, "exec").mockImplementation((sql) => {
      exec(sql);
      if (sql === "ROLLBACK" && count === 0) {
        count++;
        writer.exec("BEGIN IMMEDIATE");
        try { change(writer); writer.exec("COMMIT"); }
        catch (error) { writer.exec("ROLLBACK"); throw error; }
        afterCommit?.();
      }
    });
    return { count: () => count, close: () => { spy.mockRestore(); writer.close(); } };
  }

  it("does not replay frames when a second writer settles between conflict and retry", async () => {
    const context = await openStreamingStore();
    context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "cached" }]);
    const interleave = interleaveAfterStreamConflict(context, (writer) => {
      writer.prepare("UPDATE turns SET status = 'complete', finished_at = ? WHERE id = ?")
        .run("2026-09-21T00:00:00.000Z", context.turnId);
      writer.prepare("UPDATE messages SET status = 'complete', parts_json = ?, seq = seq + 1 WHERE id = ?")
        .run(JSON.stringify([{ type: "text", text: "settled by second writer" }]), context.messageId);
    });
    try {
      const write = context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "must not append" }]);
      expect(interleave.count()).toBe(1);
      expect(write.delta).toBeUndefined();
      expect(write.message).toEqual(context.store.getMessage(context.messageId));
      expect(write.message).toMatchObject({ seq: 3, status: "complete",
        parts: [{ type: "text", text: "settled by second writer" }] });
      expect((context.store as unknown as { streamSnapshots: Map<string, WebMessage> }).streamSnapshots.has(context.turnId)).toBe(false);
    } finally { interleave.close(); context.store.close(); }
  });

  it.each(["thread", "turn", "both"] as const)(
    "rejects a second writer reparenting the assistant %s between conflict and retry", async (moved) => {
      const context = await openStreamingStore();
      context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "cached" }]);
      const otherThread = context.store.createThread("agent-one");
      const other = context.store.beginTurn({ threadId: otherThread.id, text: "other turn", attachmentIds: [] });
      let reparented: WebMessage | undefined;
      const interleave = interleaveAfterStreamConflict(context, (writer) => {
        writer.prepare("UPDATE messages SET thread_id = ?, turn_id = ?, seq = seq + 1 WHERE id = ?")
          .run(moved === "turn" ? context.threadId : otherThread.id,
            moved === "thread" ? context.turnId : other.turnId, context.messageId);
      }, () => { reparented = context.store.getMessage(context.messageId); });
      try {
        expect(() => context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "must not append" }]))
          .toThrow(expect.objectContaining({ code: "storage_corrupt" }));
        expect(interleave.count()).toBe(1);
        expect(context.store.getMessage(context.messageId)).toEqual(reparented);
        expect(reparented).toMatchObject({ seq: 3, parts: [{ type: "text", text: "cached" }] });
      } finally { interleave.close(); context.store.close(); }
    },
  );

  it.each(["thread", "turn"] as const)(
    "guards cached ownership when a second writer moves only the %s without changing seq", async (moved) => {
      const context = await openStreamingStore();
      context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "cached" }]);
      const otherThread = context.store.createThread("agent-one");
      const other = context.store.beginTurn({ threadId: otherThread.id, text: "other turn", attachmentIds: [] });
      const writer = new DatabaseSync(join(context.stateDir, "state.sqlite"));
      try {
        writer.prepare(`UPDATE messages SET ${moved === "thread" ? "thread_id" : "turn_id"} = ? WHERE id = ?`)
          .run(moved === "thread" ? otherThread.id : other.turnId, context.messageId);
        const reparented = context.store.getMessage(context.messageId);
        expect(() => context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: "must not append" }]))
          .toThrow(expect.objectContaining({ code: "storage_corrupt" }));
        expect(context.store.getMessage(context.messageId)).toEqual(reparented);
      } finally { writer.close(); context.store.close(); }
    },
  );

  it("indexes a large settled snapshot exactly once and rolls search back with a failed settlement", async () => {
    const context = await openStreamingStore();
    const db = (context.store as unknown as { database: DatabaseSync }).database;
    const text = "searchneedle " + "x".repeat(4_000_000) + "\u0002 final\u0003";
    context.store.applyStreamFrames(context.turnId, [{ kind: "append", delta: text }]);
    expect(db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH 'searchneedle'").get()).toEqual({ n: 0 });
    db.exec(`CREATE TRIGGER force_settle_failure BEFORE UPDATE OF status ON messages
      WHEN new.status = 'complete' BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
    expect(() => context.store.completeTurn(context.turnId)).toThrow("forced failure");
    expect(db.prepare("SELECT * FROM message_search_writes").all()).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH 'searchneedle'").get()).toEqual({ n: 0 });
    db.exec("DROP TRIGGER force_settle_failure");
    context.store.completeTurn(context.turnId);
    expect(db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH 'searchneedle'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT body FROM message_search WHERE message_search MATCH 'searchneedle'").get())
      .toEqual({ body: text.replace(/[\u0002\u0003]/gu, "") });
    expect(db.prepare("SELECT * FROM message_search_writes").all()).toEqual([]);
    // Direct SQL callers still get the trigger-owned fallback, never a stale body.
    db.prepare("UPDATE messages SET parts_json = ? WHERE id = ?")
      .run(JSON.stringify([{ type: "text", text: "replacementneedle" }]), context.messageId);
    expect(db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH 'searchneedle'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH 'replacementneedle'").get()).toEqual({ n: 1 });
    context.store.close();
  });

  it.each(DELTA_VECTORS)("diffs and replays a vector that $name", ({ prev, next, ops }) => {
    expect(diffParts(prev, next)).toEqual(ops);
    expect(applyDeltaOps(prev, ops)).toEqual(next);
  });

  /**
   * As {@link stream}, for the write that settles a turn — the most rewritten
   * of them all: final-text reconciliation splices absorbed parts away, reply
   * parts land after them, and an error part is pushed on the end.
   */
  function finish(
    context: Pick<StreamingStore, "store" | "messageId">,
    run: () => StoredTurnFinish,
  ): WebMessageDelta {
    const before = context.store.getMessage(context.messageId);
    if (before === undefined) throw new Error("The assistant message is missing.");
    const detail = run();
    const write = detail.write;
    if (write?.delta === undefined) throw new Error("A finish reported no delta.");
    expect(write.delta.messageId).toBe(context.messageId);
    expect(write.delta.baseSeq).toBe(before.seq);
    expect(write.delta.seq).toBe(before.seq + 1);
    expect(write.message.seq).toBe(write.delta.seq);
    expect(write.delta.status).toBe(write.message.status);
    expect(applyDeltaOps(before.parts, write.delta.ops)).toEqual(write.message.parts);
    // The transcript the console renders and the delta it applies are the same
    // message; a delta that disagreed with the read would desync the browser.
    expect(detail.messages.at(-1)?.parts).toEqual(write.message.parts);
    return write.delta;
  }

  it("describes the final-text write when prose already joined across a thought", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "Part one." }]);
    stream(context, [{ kind: "event", event: { type: "assistant_thought", text: "Thinking." } }]);
    stream(context, [{ kind: "append", delta: "Part two." }]);

    // The stream already joined the prose around the thought into one part, so
    // reconciliation only rewrites that part's text; the thought stays after it.
    const delta = finish(context, () =>
      context.store.completeTurn(context.turnId, "Here goes: Part one.Part two."));

    expect(delta.ops).toEqual([
      { op: "set", index: 0, part: { type: "text", text: "Here goes: Part one.Part two." } },
    ]);
    expect(delta.status).toBe("complete");
    expect(context.store.getMessage(context.messageId)?.parts).toEqual([
      { type: "text", text: "Here goes: Part one.Part two." },
      { type: "reasoning", text: "Thinking." },
    ]);
    context.store.close();
  });

  it("describes the reply parts a finish appends after the answer", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "Rendered it." }]);

    const delta = finish(context, () => context.store.completeTurn(
      context.turnId,
      "Rendered it.",
      undefined,
      [
        {
          type: "attachment",
          id: "chart",
          reference: { scheme: "mono-agent-artifact", id: "artifact-one" },
          name: "chart.png",
          mediaType: "image/png",
          sizeBytes: 24,
          integrityId: `sha256:${"b".repeat(64)}`,
        },
        {
          type: "failure",
          id: "second-chart",
          code: "artifact_missing",
          message: "The second chart was gone.",
        },
      ] as const satisfies readonly AgentReplyPart[],
    ));

    expect(delta.ops).toEqual([
      {
        op: "set",
        index: 1,
        part: {
          type: "attachment",
          id: "chart",
          artifactId: "artifact-one",
          name: "chart.png",
          mediaType: "image/png",
          sizeBytes: 24,
          integrityId: `sha256:${"b".repeat(64)}`,
        },
      },
      {
        op: "set",
        index: 2,
        part: {
          type: "failure",
          id: "second-chart",
          code: "artifact_missing",
          message: "The second chart was gone.",
        },
      },
    ]);
    context.store.close();
  });

  it("describes the error part a failed turn pushes onto the transcript", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "Working on it." }]);

    const delta = finish(context, () => context.store.failTurn(context.turnId, {
      message: "The provider went away.",
      code: "provider_unavailable",
    }));

    expect(delta.ops).toEqual([{
      op: "set",
      index: 1,
      part: { type: "error", code: "provider_unavailable", message: "The provider went away." },
    }]);
    expect(delta.status).toBe("failed");
    context.store.close();
  });

  it("sequences the reconciliation writes that carry no delta of their own", async () => {
    const context = await openStreamingStore();
    const { store, threadId, turnId } = context;

    // Promotion rewrites the queued follow-up's parts as it attaches the row
    // to the turn it just started.
    const queued = store.reserveLiveInput(threadId, "and then this");
    expect(store.queueLiveInput(queued.input.id)?.seq).toBe(1);
    store.completeTurn(turnId, "first");
    expect(store.promoteNextQueuedLiveInput(threadId)).toBeDefined();
    expect(store.getMessage(queued.message.id)?.seq).toBe(2);

    // Restart recovery re-queues a follow-up the stopped turn had offered.
    const offered = store.reserveLiveInput(threadId, "offered when it stopped");
    expect(store.getMessage(offered.message.id)?.seq).toBe(0);
    store.close();
    const reopened = await WebStore.open({ stateDir: context.stateDir });
    expect(reopened.getMessage(offered.message.id)).toMatchObject({ seq: 1, liveInputStatus: "queued" });

    // A process-job card is one message rewritten in place as the job moves.
    const jobThread = reopened.createThread("agent-one");
    const running = fakeProcessJob({ conversationId: `web:${jobThread.id}` });
    const card = reopened.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: jobThread.id,
      deliveryKey: running.wake.deliveryKey,
      processJob: running,
    });
    expect(reopened.getMessage(card.messageId)?.seq).toBe(0);
    reopened.upsertProcessJobCard({
      sourceId: "agent-one",
      threadId: jobThread.id,
      deliveryKey: running.wake.deliveryKey,
      processJob: fakeProcessJob({ conversationId: `web:${jobThread.id}`, state: "succeeded" }),
    });
    expect(reopened.getMessage(card.messageId)?.seq).toBe(1);
    reopened.close();
  });

  it("describes an append-only text stream as one append op per write", async () => {
    const context = await openStreamingStore();

    // The first write has no part to grow, so it sets the new index instead.
    expect(stream(context, [{ kind: "append", delta: "Hello" }])).toMatchObject({
      baseSeq: 0,
      seq: 1,
      ops: [{ op: "set", index: 0, part: { type: "text", text: "Hello" } }],
    });
    expect(stream(context, [{ kind: "append", delta: ", world" }])).toMatchObject({
      baseSeq: 1,
      seq: 2,
      ops: [{ op: "append", index: 0, delta: ", world" }],
    });
    expect(stream(context, [{ kind: "append", delta: "!" }]).ops)
      .toEqual([{ op: "append", index: 0, delta: "!" }]);
    expect(context.store.getMessage(context.messageId)?.parts)
      .toEqual([{ type: "text", text: "Hello, world!" }]);
    context.store.close();
  });

  it("sets the tool part at its own index when a tool call is upserted", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "Reading it." }]);

    expect(stream(context, [{
      kind: "event",
      event: { type: "tool_call_started", id: "t1", name: "Read", arguments: { path: "a.ts" } },
    }]).ops).toEqual([{
      op: "set",
      index: 1,
      part: { type: "tool-call", toolCallId: "t1", toolName: "Read", args: { path: "a.ts" }, status: "running" },
    }]);

    // The completion replaces the same slot: transcript indexes are stable,
    // which is what lets a client apply an op without re-reading the thread.
    expect(stream(context, [{
      kind: "event",
      event: { type: "tool_call_completed", id: "t1", name: "Read", content: "file body" },
    }]).ops).toEqual([{
      op: "set",
      index: 1,
      part: {
        type: "tool-call",
        toolCallId: "t1",
        toolName: "Read",
        args: { path: "a.ts" },
        result: "file body",
        status: "complete",
      },
    }]);
    context.store.close();
  });

  it("sets each new index when a write adds parts to the end", async () => {
    const context = await openStreamingStore();

    expect(stream(context, [
      { kind: "status", text: "Thinking" },
      { kind: "append", delta: "done" },
    ]).ops).toEqual([
      { op: "set", index: 0, part: { type: "telemetry", event: "status", data: { text: "Thinking" } } },
      { op: "set", index: 1, part: { type: "text", text: "done" } },
    ]);
    context.store.close();
  });

  it("truncates first when a whole-text replacement drops earlier parts", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "first" }]);
    stream(context, [{
      kind: "event",
      event: { type: "tool_call_completed", id: "t1", name: "Read", content: "body" },
    }]);
    stream(context, [{ kind: "append", delta: "second" }]);

    const replaced = stream(context, [{ kind: "replace", text: "the whole answer" }]);

    // `replaceWholeText` splices the earlier text part away, so the array both
    // shrinks and shifts. Truncate leads, so every index below it names a slot
    // the new array actually has.
    expect(replaced.ops).toEqual([
      { op: "truncate", length: 2 },
      {
        op: "set",
        index: 0,
        part: { type: "tool-call", toolCallId: "t1", toolName: "Read", result: "body", status: "complete" },
      },
      { op: "set", index: 1, part: { type: "text", text: "the whole answer" } },
    ]);
    expect(context.store.getMessage(context.messageId)?.parts).toEqual([
      { type: "tool-call", toolCallId: "t1", toolName: "Read", result: "body", status: "complete" },
      { type: "text", text: "the whole answer" },
    ]);
    context.store.close();
  });

  it("diffs and replays an arbitrary pair of part arrays symmetrically", () => {
    const previous: readonly WebMessagePart[] = [
      { type: "text", text: "alpha" },
      { type: "reasoning", text: "why" },
      { type: "error", message: "boom" },
    ];
    const next: readonly WebMessagePart[] = [previous[0]!, { type: "reasoning", text: "why not" }];

    const ops = diffParts(previous, next);

    expect(ops).toEqual([
      { op: "truncate", length: 2 },
      { op: "append", index: 1, delta: " not" },
    ]);
    expect(applyDeltaOps(previous, ops)).toEqual(next);
    // An untouched array is no ops at all, and replaying none is the identity.
    expect(diffParts(previous, [...previous])).toEqual([]);
    expect(applyDeltaOps(previous, [])).toEqual(previous);
  });

  it("refuses a delta op that names a part it cannot mean", () => {
    const parts: readonly WebMessagePart[] = [{ type: "text", text: "alpha" }];
    const beyondAppend: readonly WebMessageDeltaOp[] = [{ op: "append", index: 4, delta: "x" }];
    const beyondSet: readonly WebMessageDeltaOp[] = [{ op: "set", index: 3, part: { type: "text", text: "x" } }];
    const beyondTruncate: readonly WebMessageDeltaOp[] = [{ op: "truncate", length: 2 }];
    const untextable: readonly WebMessageDeltaOp[] = [{ op: "append", index: 0, delta: "x" }];

    // Plain RangeError/TypeError: a pure replay has no request to answer.
    expect(() => applyDeltaOps(parts, beyondAppend)).toThrowError(RangeError);
    expect(() => applyDeltaOps(parts, beyondSet)).toThrowError(/out of range/u);
    expect(() => applyDeltaOps(parts, beyondTruncate)).toThrowError(/out of range/u);
    expect(() => applyDeltaOps([{ type: "error", message: "boom" }], untextable))
      .toThrowError(TypeError);
    expect(() => applyDeltaOps([{ type: "error", message: "boom" }], untextable))
      .toThrowError(/cannot be appended to/u);
  });

  it("gives every persisted parts write its own sequence number", async () => {
    const context = await openStreamingStore();
    const { store, threadId, turnId, messageId } = context;
    expect(store.getMessage(messageId)?.seq).toBe(0);
    expect(store.getMessage(context.userMessageId)?.seq).toBe(0);

    stream(context, [{ kind: "append", delta: "one" }]);
    expect(store.getMessage(messageId)?.seq).toBe(1);

    // A live follow-up owns its own row, and each transition rewrites its parts.
    const offered = store.reserveLiveInput(threadId, "and one more");
    expect(store.getMessage(offered.message.id)?.seq).toBe(0);
    expect(store.queueLiveInput(offered.input.id)?.seq).toBe(1);

    store.completeTurn(turnId, "one");
    // Reconciliation found nothing to change, but the status write is still a
    // write: a client's copy of this message is now one version behind.
    expect(store.getMessage(messageId)).toMatchObject({ seq: 2, status: "complete" });

    const applied = store.reserveLiveInput(threadId, "apply me");
    expect(store.markLiveInputApplied(applied.input.id)?.seq).toBe(1);
    const cancelled = store.reserveLiveInput(threadId, "cancel me");
    expect(store.cancelLiveInput(cancelled.input.id)?.seq).toBe(1);

    const swept = store.reserveLiveInput(threadId, "sweep me");
    const sweptSeqs = new Map(store.cancelLiveInputs(threadId).map((message) => [message.id, message.seq]));
    expect(sweptSeqs.get(swept.message.id)).toBe(1);
    expect(sweptSeqs.get(offered.message.id)).toBe(2);
    store.close();
  });

  it("sequences the finish write and reconciles the final text into it", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "Half an ans" }]);

    context.store.completeTurn(context.turnId, "Half an answer, then the rest.");

    expect(context.store.getMessage(context.messageId)).toMatchObject({
      seq: 2,
      status: "complete",
      parts: [{ type: "text", text: "Half an answer, then the rest." }],
    });
    context.store.close();
  });

  it.each([16, 17])("adds the sequence column to a schema %i database, whose rows read zero", async (version) => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "written before the migration" }]);
    // Left running on purpose: recovery settles it on reopen, which is a parts
    // write onto a row that predates the column.
    context.store.close();

    const database = new DatabaseSync(join(context.stateDir, "state.sqlite"));
    database.exec("ALTER TABLE messages DROP COLUMN seq");
    database.exec(`PRAGMA user_version = ${version}`);
    database.close();

    const reopened = await WebStore.open({ stateDir: context.stateDir });

    expect(reopened.getMessage(context.userMessageId)?.seq).toBe(0);
    expect(reopened.getMessage(context.messageId)).toMatchObject({ seq: 1, status: "interrupted" });
    expect(
      new DatabaseSync(join(context.stateDir, "state.sqlite"), { readOnly: true })
        .prepare("PRAGMA user_version").get(),
    ).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
    reopened.close();
  });

  it("preserves existing schema 17 sequences and remains stable on reopen", async () => {
    const context = await openStreamingStore();
    stream(context, [{ kind: "append", delta: "persisted before upgrade" }]);
    context.store.completeTurn(context.turnId, "persisted before upgrade");
    const before = context.store.getMessage(context.messageId);
    expect(before?.seq).toBeGreaterThan(0);
    context.store.close();

    const database = new DatabaseSync(join(context.stateDir, "state.sqlite"));
    database.exec("PRAGMA user_version = 17");
    database.close();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reopened = await WebStore.open({ stateDir: context.stateDir });
      expect(reopened.getMessage(context.messageId)).toEqual(before);
      reopened.close();
    }
    const migrated = new DatabaseSync(join(context.stateDir, "state.sqlite"), { readOnly: true });
    expect(migrated.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: WEB_STORAGE_SCHEMA_VERSION });
    expect(migrated.prepare("PRAGMA integrity_check").get()).toMatchObject({ integrity_check: "ok" });
    expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    migrated.close();
  });

  it("never edits a stored part in place, which is what makes the diff sound", async () => {
    const context = await openStreamingStore();
    // Every write path reads its previous parts through `requireMessage`, and
    // the diff calls a part that compares reference-equal unchanged. Freeze what
    // those paths read, so an in-place edit throws instead of vanishing.
    const internal = context.store as unknown as { requireMessage: (id: string) => WebMessage };
    const read = internal.requireMessage.bind(context.store);
    let frozen = 0;
    internal.requireMessage = (id: string): WebMessage => {
      const message = read(id);
      for (const part of message.parts) deepFreeze(part);
      frozen += 1;
      return message;
    };
    const subagent = { subagent: { id: "call-1", name: "researcher", callIndex: 0 }, synthetic: true };

    stream(context, [{ kind: "append", delta: "Looking" }]);
    stream(context, [{ kind: "append", delta: " into it" }]);
    stream(context, [{ kind: "event", event: { type: "assistant_thought", text: "Consider the ladder." } }]);
    stream(context, [{
      kind: "event",
      event: { type: "tool_call_started", id: "t1", name: "Bash", arguments: { command: "ls" } },
    }]);
    stream(context, [{
      kind: "event",
      event: { type: "tool_call_completed", id: "t1", name: "Bash", content: "a.ts" },
    }]);
    // One delegation, from the parent call through the group that replaces it
    // and the child calls that group owns.
    stream(context, [{
      kind: "event",
      event: { type: "tool_call_started", id: "call-1", name: "Agent", arguments: { name: "researcher" } },
    }]);
    stream(context, [{
      kind: "event",
      event: {
        type: "tool_call_started",
        id: "agent:call-1",
        name: "Agent(researcher)",
        metadata: { ...subagent, subagentLifecycle: true },
      },
    }]);
    stream(context, [{
      kind: "event",
      event: {
        type: "tool_call_started",
        id: "agent:call-1:t2",
        name: "researcher▸Read",
        arguments: { file_path: "/repo/a.ts" },
        metadata: subagent,
      },
    }]);
    stream(context, [{
      kind: "event",
      event: {
        type: "tool_call_completed",
        id: "agent:call-1:t2",
        name: "researcher▸Read",
        content: "file body",
        metadata: subagent,
      },
    }]);
    stream(context, [{
      kind: "event",
      event: { type: "tool_call_completed", id: "call-1", name: "Agent", content: "<subagent: researcher · ok>" },
    }]);
    // Compaction upserts one telemetry part per operation id, so the second
    // event replaces the slot the first one took rather than adding another.
    for (const phase of ["started", "completed"]) {
      stream(context, [{
        kind: "event",
        event: {
          type: "runtime_telemetry",
          kind: "context_compaction",
          data: { operationId: "compaction-1", phase },
        },
      }]);
    }
    stream(context, [{ kind: "append", delta: "One file." }]);
    stream(context, [{ kind: "replace", text: "Exactly one file." }]);

    // The finish reconciles text and rich reply parts.
    finish(context, () => context.store.completeTurn(
      context.turnId,
      "Exactly one file. Nothing else.",
      undefined,
      [{
        type: "attachment",
        id: "listing",
        reference: { scheme: "mono-agent-artifact", id: "artifact-two" },
        name: "listing.txt",
        mediaType: "text/plain",
        sizeBytes: 5,
        integrityId: `sha256:${"c".repeat(64)}`,
      }] as const satisfies readonly AgentReplyPart[],
    ));

    expect(frozen).toBeGreaterThan(0);
    expect(context.store.getMessage(context.messageId)?.parts.map((part) => part.type)).toEqual([
      "reasoning",
      "tool-call",
      "subagent",
      "telemetry",
      "text",
      "attachment",
    ]);
    expect(context.store.getMessage(context.messageId)?.parts.at(-2))
      .toEqual({ type: "text", text: "Exactly one file. Nothing else." });
    context.store.close();
  });

  it("lists what is running across agents and archive buckets, counted before the cap", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    let clockMs = Date.parse("2026-09-10T08:00:00.000Z");
    const store = await WebStore.open({
      stateDir: join(base, "state"),
      clock: () => new Date(clockMs += 1_000),
    });
    store.replaceAgents([agent("agent-one"), agent("agent-two")]);

    // A running foreground turn on the FIRST agent.
    const turning = store.createThread("agent-one");
    store.beginTurn({ threadId: turning.id, text: "work", attachmentIds: [] });

    // A job-only conversation on the SECOND agent, which this browser could
    // never have loaded: no turn has ever run in it.
    const jobbing = store.createThread("agent-two");
    const job = fakeProcessJob({ conversationId: `web:${jobbing.id}` });
    store.upsertProcessJobCard({
      sourceId: "agent-two", threadId: jobbing.id, processJob: job, deliveryKey: job.wake.deliveryKey,
    });

    // BOTH at once, and ARCHIVED: one row, and still a member.
    const both = store.createThread("agent-one");
    const bothJob = fakeProcessJob({
      jobId: "33333333-3333-4333-8333-333333333333", conversationId: `web:${both.id}`,
    });
    store.upsertProcessJobCard({
      sourceId: "agent-one", threadId: both.id, processJob: bothJob, deliveryKey: bothJob.wake.deliveryKey,
    });
    store.beginTurn({ threadId: both.id, text: "also work", attachmentIds: [] });
    store.patchThread(both.id, { archived: true });

    // A terminal job and a finished turn are not work in flight.
    const quiet = store.createThread("agent-one");
    const quietTurn = store.beginTurn({ threadId: quiet.id, text: "done", attachmentIds: [] });
    store.completeTurn(quietTurn.turnId, "finished");
    const doneJob = fakeProcessJob({
      state: "succeeded", jobId: "44444444-4444-4444-8444-444444444444", conversationId: `web:${quiet.id}`,
    });
    store.upsertProcessJobCard({
      sourceId: "agent-one", threadId: quiet.id, processJob: doneJob, deliveryKey: doneJob.wake.deliveryKey,
    });

    const listed = store.listActiveThreads();
    expect([...listed.threads].map((thread) => thread.id).sort())
      .toEqual([both.id, jobbing.id, turning.id].sort());
    expect(listed.total).toBe(3);
    expect(listed.truncated).toBe(false);
    // Newest first, and deterministic between two rows sharing a stamp.
    expect(listed.threads.map((thread) => thread.updatedAt))
      .toEqual([...listed.threads].map((thread) => thread.updatedAt).sort().reverse());
    // A zero for the third agent, which has nothing running: an absent key
    // cannot be told apart from an agent the listing forgot.
    store.replaceAgents([agent("agent-one"), agent("agent-two"), agent("agent-three")]);
    expect(store.listActiveThreads().runningCounts)
      .toEqual({ "agent-one": 2, "agent-two": 1, "agent-three": 0 });

    // An agent discovery no longer reports has nowhere to be drawn, so its
    // retained running conversation is neither listed nor counted.
    store.replaceAgents([agent("agent-one")]);
    const narrowed = store.listActiveThreads();
    expect(narrowed.threads.map((thread) => thread.sourceId)).toEqual(["agent-one", "agent-one"]);
    expect(narrowed.total).toBe(2);
    expect(narrowed.runningCounts).toEqual({ "agent-one": 2 });
    store.close();
  });

  it("reads the running listing in the same number of statements for two cards and fifty", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    let clockMs = Date.parse("2026-09-10T08:00:00.000Z");
    const store = await WebStore.open({
      stateDir: join(base, "state"),
      clock: () => new Date(clockMs += 1_000),
    });
    store.replaceAgents([agent()]);

    // Each pair is one of BOTH kinds of membership: a running foreground turn,
    // and a settled turn whose conversation is only active because a retained
    // job is queued. Growing the set by whole pairs keeps the work the listing
    // has to do the same shape, so a count that still moves moved per row.
    let jobs = 0;
    const addPair = (): void => {
      const running = store.createThread("agent-one");
      const live = store.beginTurn({ threadId: running.id, text: "work", attachmentIds: [] });
      store.applyStreamFrames(live.turnId, [
        { kind: "append", delta: "reading the file" },
        { kind: "event", event: { type: "tool_call_started", id: `call-${jobs}`, name: "Read" } },
      ]);
      const queued = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: queued.id, text: "ask", attachmentIds: [] });
      store.completeTurn(turn.turnId, "answered");
      jobs += 1;
      const job = fakeProcessJob({
        state: "queued",
        jobId: `${String(jobs).padStart(8, "0")}-1111-4111-8111-111111111111`,
        conversationId: `web:${queued.id}`,
      });
      store.upsertProcessJobCard({
        sourceId: "agent-one", threadId: queued.id, processJob: job, deliveryKey: job.wake.deliveryKey,
      });
    };

    const measure = (): { statements: number; listed: ReturnType<WebStore["listActiveThreads"]> } => {
      const { statements, value } = measureStatements(store, () => store.listActiveThreads());
      return { statements, listed: value };
    };

    addPair();
    const one = measure();
    for (let index = 1; index < 5; index += 1) addPair();
    const five = measure();
    for (let index = 5; index < 25; index += 1) addPair();
    const full = measure();

    expect(one.listed.threads).toHaveLength(2);
    expect(five.listed.threads).toHaveLength(10);
    expect(full.listed.threads).toHaveLength(50);
    expect(five.statements).toBe(one.statements);
    expect(full.statements).toBe(one.statements);
    // The projection is still the whole answer, not a cheaper one: both kinds
    // of membership, the job activity that put half of them there, and the
    // bounded activity that belongs only to a running turn.
    expect(full.listed.total).toBe(50);
    expect(full.listed.runningCounts).toEqual({ "agent-one": 50 });
    expect(full.listed.threads.filter((thread) => thread.runState.status === "running")).toHaveLength(25);
    expect(full.listed.threads.filter((thread) => thread.jobActivity?.queued === 1)).toHaveLength(25);
    expect(full.listed.threads.every((thread) =>
      (thread.runState.status === "running") === (thread.runState.activity !== undefined))).toBe(true);
    // Each card's own newest message, not one thread's read spread over fifty.
    expect(full.listed.threads.filter((thread) => thread.lastMessagePreview === "reading the file"))
      .toHaveLength(25);
    expect(full.listed.threads.filter((thread) => thread.lastMessagePreview === undefined)).toHaveLength(25);
    expect(full.listed.threads.filter((thread) => thread.runState.activity?.toolCallCount === 1))
      .toHaveLength(25);
    store.close();
  });

  it("reads a silent host history in the same number of statements for one card and fifty", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    let clockMs = Date.parse("2026-09-10T08:00:00.000Z");
    const store = await WebStore.open({
      stateDir: join(base, "state"),
      clock: () => new Date(clockMs += 1_000),
    });
    store.replaceAgents([agent()]);

    // Retained jobs remain bounded when their conversations contain deep
    // histories of silent host turns.
    let cards = 0;
    const addSilentCard = (depth: number): void => {
      cards += 1;
      const thread = store.createThread("agent-one");
      const answered = store.beginTurn({ threadId: thread.id, text: "ask", attachmentIds: [] });
      store.completeTurn(answered.turnId, "the answer that still stands");
      for (let index = 0; index < depth; index += 1) {
        const wake = store.beginAssistantTurn({ threadId: thread.id, prompt: "Host follow-up" });
        store.completeTurn(wake.turnId, "");
      }
      const job = fakeProcessJob({
        state: "queued",
        jobId: `${String(cards).padStart(8, "0")}-1111-4111-8111-111111111111`,
        conversationId: `web:${thread.id}`,
      });
      store.upsertProcessJobCard({
        sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey,
      });
    };

    addSilentCard(9);
    const one = measureStatements(store, () => store.listActiveThreads());
    // The same one card, twice as deep in silence: an eight-turn window used to
    // be asked again for every further block of no-ops.
    addSilentCard(17);
    const deeper = measureStatements(store, () => store.listActiveThreads());
    for (let index = 2; index < 50; index += 1) addSilentCard(9);
    const full = measureStatements(store, () => store.listActiveThreads());

    expect(one.value.threads).toHaveLength(1);
    expect(deeper.value.threads).toHaveLength(2);
    expect(full.value.threads).toHaveLength(50);
    // Fifty silent histories cost what one costs, and a history twice as deep
    // costs the same again: the candidates are read for the whole set down to
    // the first turn nothing can silence, never a window at a time.
    expect(deeper.statements).toBe(one.statements);
    expect(full.statements).toBe(one.statements);
    // The one card is drawn exactly as it was when it was the only card.
    const alone = one.value.threads[0];
    expect(full.value.threads.find((thread) => thread.id === alone?.id)).toEqual(alone);
    // The outcome is the deep one, and it is each card's own. `null` would mean
    // the reader gave up behind the window; `undefined` would mean it settled
    // for the sentinel turn it is standing on.
    const outcomes = full.value.threads.map((thread) => thread.runState.lastOutcome);
    expect(outcomes.every((outcome) => outcome?.status === "complete")).toBe(true);
    expect(new Set(outcomes.map((outcome) => outcome?.finishedAt)).size).toBe(50);
    // The rest of the projection is the same whole answer as any other listing.
    expect(full.value.total).toBe(50);
    expect(full.value.threads.every((thread) => thread.runState.status === "complete")).toBe(true);
    expect(full.value.threads.filter((thread) => thread.jobActivity?.queued === 1)).toHaveLength(50);
    store.close();
  });

  it("caps the running cards at fifty while the counts stay exact", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    let clockMs = Date.parse("2026-09-10T08:00:00.000Z");
    const store = await WebStore.open({
      stateDir: join(base, "state"),
      clock: () => new Date(clockMs += 1_000),
    });
    store.replaceAgents([agent()]);
    const created = Array.from({ length: 53 }, () => {
      const thread = store.createThread("agent-one");
      store.beginTurn({ threadId: thread.id, text: "work", attachmentIds: [] });
      return thread.id;
    });

    const listed = store.listActiveThreads();
    expect(listed.threads).toHaveLength(50);
    expect(listed.total).toBe(53);
    expect(listed.truncated).toBe(true);
    expect(listed.runningCounts).toEqual({ "agent-one": 53 });
    // The cards are the NEWEST fifty, not the first fifty the store happened to
    // scan: the three oldest are the ones cut.
    expect(listed.threads.map((thread) => thread.id)).toEqual([...created].reverse().slice(0, 50));
    store.close();
  });

  it("projects bounded activity onto a running turn and nothing onto a settled one", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });

    expect(store.getThread(thread.id)?.runState.activity)
      .toEqual({ toolCallCount: 0, phase: "working" });

    const frames: AgentStreamWireFrame[] = [
      { kind: "event", event: { type: "tool_call_started", id: "call-1", name: "Read" } },
      { kind: "event", event: { type: "tool_call_completed", id: "call-1", name: "Read", content: "ok" } },
      // The SAME call progressing is still one call.
      { kind: "event", event: { type: "tool_call_started", id: "call-2", name: "Exec" } },
      { kind: "event", event: { type: "tool_call_progress", id: "call-2", name: "Exec", partialResult: "half" } },
      // A delegation and its child: the group owns both, so neither counts.
      {
        kind: "event",
        event: {
          type: "tool_call_started", id: "agent-1", name: "Agent",
          metadata: { subagent: { id: "agent-1", name: "researcher" }, subagentLifecycle: true },
        },
      },
      {
        kind: "event",
        event: {
          type: "tool_call_started", id: "child-1", name: "Grep",
          metadata: { subagent: { id: "agent-1", name: "researcher" } },
        },
      },
      { kind: "append", delta: "thinking out loud" },
      { kind: "event", event: { type: "usage_update", cumulativeUsd: 2.44 } },
    ];
    store.applyStreamFrames(turn.turnId, frames);
    expect(store.getThread(thread.id)?.runState.activity)
      .toEqual({ toolCallCount: 2, phase: "working", cumulativeUsd: 2.44 });

    // However the runtime qualified the name, a RUNNING AskUser is the phase.
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_started", id: "ask-1", name: "mcp__host__ask_user" } },
    ]);
    expect(store.getThread(thread.id)?.runState.activity)
      .toMatchObject({ toolCallCount: 3, phase: "asking" });
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_completed", id: "ask-1", name: "mcp__host__ask_user", content: "yes" } },
    ]);
    expect(store.getThread(thread.id)?.runState.activity).toMatchObject({ phase: "working" });

    // A price that is not a finite non-negative number is not "this run cost
    // nothing", so the last good reading stands and no zero is invented.
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "usage_update", cumulativeUsd: Number.NaN } },
    ]);
    expect(store.getThread(thread.id)?.runState.activity?.cumulativeUsd).toBe(2.44);

    store.completeTurn(turn.turnId, "done");
    expect(store.getThread(thread.id)?.runState.status).toBe("complete");
    expect(store.getThread(thread.id)?.runState.activity).toBeUndefined();
    store.close();
  });

  it("keeps one usage receipt part per run while each cumulative receipt supersedes the last", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    const receipt = (cumulativeUsd: number | null, input: number, extra: Record<string, unknown> = {}) => ({ kind: "event" as const,
      event: { type: "usage_update" as const, model: "atlas/standard", cumulativeUsd, ...extra,
        tokens: { input, output: 1, cacheRead: 0, cacheCreation: 0 } } });
    const usageParts = () => store.getThreadDetail(thread.id)!.messages.at(-1)!.parts
      .filter((part) => part.type === "telemetry" && part.event === "usage_update");
    // "So far" receipts, one per billed request, each cumulative.
    store.applyStreamFrames(turn.turnId, [receipt(null, 10, { knownCostUsd: 0.2 })]);
    store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: "working" }, receipt(null, 30, { knownCostUsd: 0.5 })]);
    store.applyStreamFrames(turn.turnId, [receipt(0.6, 40)]);
    expect(usageParts()).toEqual([{ type: "telemetry", event: "usage_update",
      data: { type: "usage_update", model: "atlas/standard", cumulativeUsd: 0.6, tokens: { input: 40, output: 1, cacheRead: 0, cacheCreation: 0 } } }]);
    // A receipt that would drop a signal the kept one has is appended, so the
    // latest-wins readers still see the earlier token sample.
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", model: "atlas/standard", cumulativeUsd: 0.7 } }]);
    // Another route's receipt is kept beside it.
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", model: "grove/fast", cumulativeUsd: 0.1,
      tokens: { input: 5, output: 1, cacheRead: 0, cacheCreation: 0 } } }]);
    expect(usageParts()).toHaveLength(3);
    const detail = store.completeTurn(turn.turnId, "done");
    expect(messageUsageRollup(detail.messages.at(-1)!).main).toMatchObject({ costUsd: 0.1, tokens: { input: 5 } });
    store.close();
  });

  it("appends a cumulative receipt that would lose the kept receipt's known spend", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const receipt = (cumulativeUsd: number | null, knownCostUsd?: number) => ({ kind: "event" as const,
      event: { type: "usage_update" as const, model: "atlas/standard", cumulativeUsd, ...(knownCostUsd === undefined ? {} : { knownCostUsd }),
        tokens: { input: 10, output: 1, cacheRead: 0, cacheCreation: 0 } } });
    const known = (sequence: Array<ReturnType<typeof receipt>>) => {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
      for (const frame of sequence) store.applyStreamFrames(turn.turnId, [frame]);
      return store.getThreadDetail(thread.id)!.messages.at(-1)!.parts
        .filter((part) => part.type === "telemetry" && part.event === "usage_update")
        .map((part) => { const data = (part as { data: { cumulativeUsd: number | null; knownCostUsd?: number } }).data; return data.cumulativeUsd ?? data.knownCostUsd ?? "unknown"; });
    };
    // An unknown without a known part, or with a smaller one, does not erase the kept floor.
    expect(known([receipt(null, 0.5), receipt(null)])).toEqual([0.5, "unknown"]);
    expect(known([receipt(null, 0.5), receipt(null, 0.3)])).toEqual([0.5, 0.3]);
    expect(known([receipt(0.6), receipt(null)])).toEqual([0.6, "unknown"]);
    // The reverse order loses nothing, so the new receipt still supersedes.
    expect(known([receipt(null), receipt(null, 0.5)])).toEqual([0.5]);
    expect(known([receipt(null, 0.3), receipt(null, 0.5)])).toEqual([0.5]);
    expect(known([receipt(null, 0.5), receipt(null), receipt(null, 0.6)])).toEqual([0.5, 0.6]);
    store.close();
  });

  it("completes a turn on the result's reconciled receipt instead of its last provisional one", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    // The responder forwards a "so far" receipt as cost only, then closes the
    // turn with the result's authoritative receipt.
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", model: "atlas/standard", cumulativeUsd: null, knownCostUsd: 0.2 } }]);
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", model: "atlas/standard", cumulativeUsd: 0.6,
      tokens: { input: 40, output: 2, cacheRead: 0, cacheCreation: 3 } } }]);
    store.completeTurn(turn.turnId, "done");
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const message = reopened.getThreadDetail(thread.id)!.messages.at(-1)!;
      expect(message.parts.filter((part) => part.type === "telemetry" && part.event === "usage_update")).toHaveLength(1);
      const main = messageUsageRollup(message).main;
      expect(main).toMatchObject({ costUsd: 0.6, tokens: { input: 40, output: 2, cacheRead: 0, cacheWrite: 3 } });
      expect(main).not.toHaveProperty("knownCostUsd");
    } finally { reopened.close(); }
  });

  it.each(["cancelled", "failed", "interrupted"] as const)("shows a running turn's priced so-far receipt as a number, then an unknown floor once %s without a final one", async (outcome) => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const earlier = store.beginTurn({ threadId: thread.id, text: "earlier", attachmentIds: [] });
    store.applyStreamFrames(earlier.turnId, [{ kind: "event", event: { type: "usage_update", model: "atlas/standard", cumulativeUsd: 1 } }]);
    store.completeTurn(earlier.turnId, "done");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    const soFar = (cumulativeUsd: number) => ({ kind: "event" as const,
      event: { type: "usage_update" as const, model: "atlas/standard", provisional: true as const, cumulativeUsd } });
    store.applyStreamFrames(turn.turnId, [soFar(0.2)]);
    store.applyStreamFrames(turn.turnId, [soFar(0.4)]);
    // While running: the message, the running card and the conversation total are numeric.
    const running = store.getThreadDetail(thread.id)!.messages.at(-1)!;
    expect(running.status).toBe("running");
    expect(running.parts.filter((part) => part.type === "telemetry" && part.event === "usage_update")).toHaveLength(1);
    expect(messageUsageRollup(running).main).toMatchObject({ costUsd: 0.4 });
    expect(runActivityFromParts(running.parts)).toMatchObject({ cumulativeUsd: 0.4 });
    expect(runActivityFromParts(running.parts)).not.toHaveProperty("knownCostUsd");
    const live = (await store.threadUsage(thread.id)).total;
    expect(live.costUsd).toBeCloseTo(1.4, 12);
    expect(live).not.toHaveProperty("knownCostUsd");
    if (outcome === "cancelled") store.failTurn(turn.turnId, { message: "Cancelled.", cancelled: true });
    else if (outcome === "failed") store.failTurn(turn.turnId, { message: "Synthetic failure." });
    else store.interruptTurn(turn.turnId);
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const ended = reopened.getThreadDetail(thread.id)!.messages.at(-1)!;
      expect(ended.status).not.toBe("running");
      expect(messageUsageRollup(ended).main).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
      expect((await reopened.threadUsage(thread.id)).total).toMatchObject({ costUsd: null, knownCostUsd: 1.4 });
    } finally { reopened.close(); }
  });

  it("completes a running turn on its final receipt after so-far ones", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", model: "atlas/standard", provisional: true, cumulativeUsd: 0.4 } }]);
    store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", model: "atlas/standard", cumulativeUsd: 0.6,
      tokens: { input: 40, output: 2, cacheRead: 0, cacheCreation: 3 } } }]);
    store.completeTurn(turn.turnId, "done");
    try {
      const message = store.getThreadDetail(thread.id)!.messages.at(-1)!;
      expect(messageUsageRollup(message).main).toMatchObject({ costUsd: 0.6 });
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(0.6);
    } finally { store.close(); }
  });

  it("reloads a routed turn's logical total from attempt receipts that carry the earlier attempts", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });
    const update = (model: string, cumulativeUsd: number | null, knownCostUsd?: number, input = 10) => ({ kind: "event" as const,
      event: { type: "usage_update" as const, model, cumulativeUsd, ...(knownCostUsd === undefined ? {} : { knownCostUsd }),
        ...(cumulativeUsd === null ? {} : { tokens: { input, output: 2, cacheRead: 0, cacheCreation: 0 } }) } });
    // The router's receipts for one logical turn: a $0.30 failed attempt on one
    // route, then a backup whose receipts already include it, then the run's
    // final logical receipt.
    for (const frame of [update("atlas/standard", null, 0.3), update("atlas/standard", 0.3),
      update("grove/fast", null, 0.7), update("grove/fast", 1, undefined, 20), update("grove/fast", 1, undefined, 20)]) {
      store.applyStreamFrames(turn.turnId, [frame]);
    }
    store.completeTurn(turn.turnId, "done");
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      const message = reopened.getThreadDetail(thread.id)!.messages.at(-1)!;
      expect(messageUsageRollup(message).main).toMatchObject({ costUsd: 1, tokens: { input: 20 } });
      expect((await reopened.threadUsage(thread.id)).total.costUsd).toBe(1);
    } finally { reopened.close(); }
  });

  it("reports an activity change only when the projection moved, never per text delta", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "run", attachmentIds: [] });

    expect(store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: "Reading" }]).activityChanged)
      .toBeUndefined();
    expect(store.applyStreamFrames(turn.turnId, [{ kind: "append", delta: " the file." }]).activityChanged)
      .toBeUndefined();
    expect(store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_started", id: "call-1", name: "Read" } },
    ]).activityChanged).toBe(true);
    // Completing a call this projection already counted moves nothing it draws.
    expect(store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "tool_call_completed", id: "call-1", name: "Read", content: "ok" } },
    ]).activityChanged).toBeUndefined();
    expect(store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "usage_update", cumulativeUsd: 0.5 } },
    ]).activityChanged).toBe(true);
    // Same total reported again: cumulative, so nothing moved.
    expect(store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "usage_update", cumulativeUsd: 0.5 } },
    ]).activityChanged).toBeUndefined();
    store.close();
  });
});

describe("WebStore conversation projects", () => {
  async function openStore(clockMs = Date.parse("2026-09-15T10:00:00.000Z")): Promise<{
    store: WebStore;
    clock: { now: number };
  }> {
    const base = await temporaryRoot();
    cleanup.push(base);
    const clock = { now: clockMs };
    const store = await WebStore.open({
      stateDir: join(base, "state"),
      clock: () => new Date(clock.now += 1),
    });
    store.replaceAgents([agent(), agent("agent-two")]);
    return { store, clock };
  }

  function pricedTurn(store: WebStore, threadId: string, cost: number): void {
    const turn = store.beginTurn({ threadId, text: "priced work", attachmentIds: [] });
    store.applyStreamFrames(turn.turnId, [
      { kind: "event", event: { type: "usage_update", cumulativeUsd: cost } },
    ]);
    store.completeTurn(turn.turnId, "done", { runtime: { model: "provider/default" } });
  }

  it.each(["complete", "failed", "cancelled", "interrupted"] as const)("applies one last-intent transition after %s, preserving the active context", async (outcome) => {
    const { store } = await openStore();
    try {
      const first = store.createProject({ sourceId: "agent-one", name: "First", context: "Original", color: "blue" });
      const second = store.createProject({ sourceId: "agent-one", name: "Second", context: "Next", color: "rose" });
      const thread = store.createThread("agent-one", { projectId: first.id });
      const turn = store.beginTurn({ threadId: thread.id, text: "work", attachmentIds: [] });
      store.patchProject(first.id, { name: "Edited", context: "Edited context", color: "amber" });
      expect(store.projectContextForThread(thread.id)).toEqual({ name: "First", context: "Original" });
      store.patchThread(thread.id, { projectId: second.id });
      expect(store.getThread(thread.id)).toMatchObject({ projectId: first.id, pendingProject: { projectId: second.id, turnId: turn.turnId } });
      expect(() => store.deleteProject(first.id)).toThrowError(expect.objectContaining({ code: "project_busy" }));
      expect(() => store.deleteProject(second.id)).toThrowError(expect.objectContaining({ code: "project_busy" }));
      expect(() => store.patchProject(second.id, { archived: true })).toThrowError(expect.objectContaining({ code: "project_busy" }));
      store.patchThread(thread.id, { projectId: null });
      store.patchThread(thread.id, { projectId: first.id });
      expect(store.getThread(thread.id)).not.toHaveProperty("pendingProject");
      store.patchThread(thread.id, { projectId: second.id });
      store.patchThread(thread.id, { projectId: second.id });
      expect(transcriptMarkers(store, thread.id, "project")).toHaveLength(1);
      if (outcome === "complete") store.completeTurn(turn.turnId, "done");
      else if (outcome === "interrupted") store.interruptTurn(turn.turnId);
      else store.failTurn(turn.turnId, { message: "stopped", cancelled: outcome === "cancelled" });
      expect(store.getThread(thread.id)).toMatchObject({ projectId: second.id });
      expect(store.getThread(thread.id)).not.toHaveProperty("pendingProject");
      expect(store.projectContextForThread(thread.id)).toEqual({ name: "Second", context: "Next" });
      expect(transcriptMarkers(store, thread.id, "project")).toHaveLength(2);
      expect(transcriptMarkers(store, thread.id, "project")[1]).toMatchObject({
        turnId: undefined,
        before: { id: first.id, name: "Edited", color: "amber" },
        after: { id: second.id, name: "Second", color: "rose" },
      });
      store.deleteProject(second.id);
      expect(transcriptMarkers(store, thread.id, "project")[2]).toMatchObject({ before: { name: "Second", color: "rose" }, after: null });
      expect(JSON.stringify(store.getThreadDetail(thread.id))).not.toContain("Edited context");
    } finally { store.close(); }
  });

  it("freezes no-project context in assistant-only turns and persists color validation", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P", context: "Next" });
      expect(project.color).toBe("default");
      expect(() => store.patchProject(project.id, { color: "url(secret)" as "blue" })).toThrowError(expect.objectContaining({ code: "invalid_project" }));
      const thread = store.createThread("agent-one");
      const turn = store.beginAssistantTurn({ threadId: thread.id, prompt: "wake" });
      store.patchThread(thread.id, { projectId: project.id });
      expect(store.projectContextForThread(thread.id)).toBeUndefined();
      store.completeTurn(turn.turnId, "");
      expect(store.projectContextForThread(thread.id)).toEqual({ name: "P", context: "Next" });
      expect(transcriptMarkers(store, thread.id, "project")[0]).toMatchObject({ kind: "project", turnId: undefined });
    } finally { store.close(); }
  });

  it("pages markers as independent rows including initial and repeated idle membership changes", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P" });
      const thread = store.createThread("agent-one", { projectId: project.id });
      const turn = store.beginTurn({ threadId: thread.id, text: "work", attachmentIds: [] });
      store.completeTurn(turn.turnId, "done");
      store.patchThread(thread.id, { projectId: null });
      store.patchThread(thread.id, { projectId: project.id });
      const messages = [];
      let cursor: string | undefined;
      do {
        const page = store.listMessagesPage(thread.id, { limit: 1, ...(cursor === undefined ? {} : { before: cursor }) });
        messages.unshift(...page.messages);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "system", "system"]);
      expect(messages.filter((m) => m.role === "system").every((m) => m.parts[0]?.type === "conversation-marker")).toBe(true);
      expect(store.getThread(thread.id)?.messageCount).toBe(5);
    } finally { store.close(); }
  });

  it("settles persisted pending membership during restart before the next turn", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const stateDir = join(base, "state");
    let store = await WebStore.open({ stateDir });
    let threadId: string;
    let projectId: string;
    try {
      store.replaceAgents([agent()]);
      const project = store.createProject({ sourceId: "agent-one", name: "After restart", context: "Fresh", color: "purple" });
      projectId = project.id;
      const thread = store.createThread("agent-one");
      threadId = thread.id;
      store.beginTurn({ threadId, text: "work", attachmentIds: [] });
      store.patchThread(threadId, { projectId });
    } finally { store.close(); }
    store = await WebStore.open({ stateDir });
    try {
      expect(store.getThread(threadId)).toMatchObject({ projectId });
      expect(store.getThread(threadId)).not.toHaveProperty("pendingProject");
      expect(transcriptMarkers(store, threadId, "project")).toHaveLength(1);
      expect(store.projectContextForThread(threadId)).toEqual({ name: "After restart", context: "Fresh" });
    } finally { store.close(); }
  });

  it.each(["new", "queued"] as const)("keeps the %s turn after the membership boundary even with a frozen clock", async (mode) => {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state"), clock: () => new Date("2026-09-12T00:00:00Z") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      const project = store.createProject({ sourceId: "agent-one", name: "P" });
      const first = store.beginTurn({ threadId: thread.id, text: "first", attachmentIds: [] });
      store.patchThread(thread.id, { projectId: project.id });
      const queued = mode === "queued" ? store.reserveLiveInput(thread.id, "second") : undefined;
      if (queued !== undefined) store.queueLiveInput(queued.input.id);
      store.completeTurn(first.turnId, "first answer");
      const second = queued === undefined ? store.beginTurn({ threadId: thread.id, text: "second", attachmentIds: [] }) : store.promoteNextQueuedLiveInput(thread.id)!;
      store.completeTurn(second.turnId, "second answer");
      expect(store.listMessagesPage(thread.id).messages.map((item) => item.id)).toEqual([
        first.userMessageId, first.assistantMessageId, expect.any(String), second.userMessageId, second.assistantMessageId,
      ]);
    } finally { store.close(); }
  });

  it("creates, lists, reads and patches projects with revision bumps", async () => {
    const { store } = await openStore();
    try {
      expect(store.listProjects("agent-one")).toEqual([]);
      const project = store.createProject({ sourceId: "agent-one", name: "Web console", context: "Brief" });
      expect(project).toMatchObject({
        sourceId: "agent-one",
        name: "Web console",
        context: "Brief",
        archivedAt: null,
        revision: 1,
        conversationCount: 0,
        runningCount: 0,
      });
      expect(project).not.toHaveProperty("monthUsd");
      expect(store.getProject(project.id)).toEqual(project);
      expect(store.getProject("missing")).toBeUndefined();
      expect(store.listProjects("agent-one")).toEqual([project]);
      expect(store.listProjects("agent-two")).toEqual([]);
      expect(() => store.listProjects("agent-missing")).toThrowError(
        expect.objectContaining({ code: "agent_not_found" }),
      );

      const renamed = store.patchProject(project.id, { name: "Console" });
      expect(renamed).toMatchObject({ name: "Console", context: "Brief", revision: 2 });
      const archived = store.patchProject(project.id, { archived: true });
      expect(archived.archivedAt).toEqual(expect.any(String));
      expect(archived.revision).toBe(3);
      const restored = store.patchProject(project.id, { archived: false, context: "" });
      expect(restored).toMatchObject({ archivedAt: null, context: "", revision: 4 });
      expect(() => store.patchProject("missing", { name: "x" })).toThrowError(
        expect.objectContaining({ code: "project_not_found" }),
      );
      expect(() => store.createProject({ sourceId: "agent-missing", name: "x" })).toThrowError(
        expect.objectContaining({ code: "agent_not_found" }),
      );
    } finally {
      store.close();
    }
  });

  it("joins conversations at creation and enforces membership rules", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P" });
      const other = store.createProject({ sourceId: "agent-two", name: "Q" });
      const archived = store.createProject({ sourceId: "agent-one", name: "A" });
      store.patchProject(archived.id, { archived: true });

      const member = store.createThread("agent-one", { projectId: project.id });
      expect(member.projectId).toBe(project.id);
      expect(store.createThread("agent-one").projectId).toBeNull();
      expect(() => store.createThread("agent-one", { projectId: "missing" })).toThrowError(
        expect.objectContaining({ code: "project_not_found" }),
      );
      expect(() => store.createThread("agent-one", { projectId: other.id })).toThrowError(
        expect.objectContaining({ code: "project_agent_mismatch" }),
      );
      expect(() => store.createThread("agent-one", { projectId: archived.id })).toThrowError(
        expect.objectContaining({ code: "project_archived" }),
      );
    } finally {
      store.close();
    }
  });

  it("moves and detaches membership without reordering the sidebar", async () => {
    const { store } = await openStore();
    try {
      const first = store.createProject({ sourceId: "agent-one", name: "First" });
      const second = store.createProject({ sourceId: "agent-one", name: "Second" });
      const thread = store.createThread("agent-one");
      const before = thread.updatedAt;

      const moved = store.patchThread(thread.id, { projectId: first.id });
      expect(moved.projectId).toBe(first.id);
      expect(moved.revision).toBe(thread.revision + 1);
      // A membership-only patch must not reorder the sidebar.
      expect(moved.updatedAt).toBe(before);

      const again = store.patchThread(thread.id, { projectId: second.id });
      expect(again.projectId).toBe(second.id);
      const detached = store.patchThread(thread.id, { projectId: null });
      expect(detached.projectId).toBeNull();
      expect(detached.updatedAt).toBe(before);

      expect(() => store.patchThread(thread.id, { projectId: "missing" })).toThrowError(
        expect.objectContaining({ code: "project_not_found" }),
      );
      const foreign = store.createProject({ sourceId: "agent-two", name: "Foreign" });
      expect(() => store.patchThread(thread.id, { projectId: foreign.id })).toThrowError(
        expect.objectContaining({ code: "project_agent_mismatch" }),
      );
      store.patchProject(first.id, { archived: true });
      expect(() => store.patchThread(thread.id, { projectId: first.id })).toThrowError(
        expect.objectContaining({ code: "project_archived" }),
      );
      // A failed move leaves the conversation where it was.
      expect(store.getThread(thread.id)?.projectId).toBeNull();
    } finally {
      store.close();
    }
  });

  it("deletes a project by detaching its chats with a revision bump", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "Doomed" });
      const member = store.createThread("agent-one", { projectId: project.id });
      const archivedMember = store.createThread("agent-one", { projectId: project.id });
      store.patchThread(archivedMember.id, { archived: true });
      const outsider = store.createThread("agent-one");
      const memberRevision = store.getThread(member.id)?.revision;

      const detached = store.deleteProject(project.id);
      expect(new Set(detached)).toEqual(new Set([member.id, archivedMember.id]));
      expect(store.getProject(project.id)).toBeUndefined();
      expect(store.getThread(member.id)).toMatchObject({
        projectId: null,
        revision: (memberRevision ?? 0) + 1,
      });
      expect(store.getThread(archivedMember.id)?.projectId).toBeNull();
      expect(store.getThread(outsider.id)?.projectId).toBeNull();
      expect(store.listProjects("agent-one")).toEqual([]);
      expect(() => store.deleteProject(project.id)).toThrowError(
        expect.objectContaining({ code: "project_not_found" }),
      );
    } finally {
      store.close();
    }
  });

  it("filters the thread page by project with bound cursors", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P" });
      const first = store.createThread("agent-one", { projectId: project.id });
      const second = store.createThread("agent-one", { projectId: project.id });
      store.createThread("agent-one");

      const page = store.listThreadsPage({ sourceId: "agent-one", archived: false, projectId: project.id });
      expect(page.threads.map((thread) => thread.id)).toEqual([second.id, first.id]);
      expect(page.threads.every((thread) => thread.projectId === project.id)).toBe(true);

      const one = store.listThreadsPage({ sourceId: "agent-one", archived: false, projectId: project.id, limit: 1 });
      expect(one.threads).toHaveLength(1);
      expect(one.nextCursor).toEqual(expect.any(String));
      const two = store.listThreadsPage({
        sourceId: "agent-one",
        archived: false,
        projectId: project.id,
        limit: 1,
        before: one.nextCursor!,
      });
      expect(two.threads.map((thread) => thread.id)).toEqual([first.id]);

      // Cursors are bound to their filter: the unfiltered bucket cursor and a
      // foreign project's cursor must not walk this page.
      const unfiltered = store.listThreadsPage({ sourceId: "agent-one", archived: false, limit: 1 });
      expect(() => store.listThreadsPage({
        sourceId: "agent-one",
        archived: false,
        projectId: project.id,
        limit: 1,
        before: unfiltered.nextCursor!,
      })).toThrowError(expect.objectContaining({ code: "invalid_page" }));
      const foreign = store.createProject({ sourceId: "agent-two", name: "F" });
      const foreignPage = store.listThreadsPage({ sourceId: "agent-two", archived: false, projectId: foreign.id });
      expect(foreignPage.threads).toEqual([]);
      expect(() => store.listThreadsPage({
        sourceId: "agent-one",
        archived: false,
        projectId: project.id,
      })).not.toThrow();
      expect(() => store.listThreadsPage({
        sourceId: "agent-one",
        archived: false,
        projectId: "missing",
      })).toThrowError(expect.objectContaining({ code: "project_not_found" }));
    } finally {
      store.close();
    }
  });

  it("carries the project's name on every conversation summary that belongs to one", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "Console work" });
      const member = store.createThread("agent-one", { projectId: project.id });
      const direct = store.createThread("agent-one");
      const archivedMember = store.createThread("agent-one", { projectId: project.id });
      store.patchThread(archivedMember.id, { archived: true });

      // A project's conversations are listed with the agent's own, and the
      // name is what tells the two apart on the row.
      const live = store.listThreadsPage({ sourceId: "agent-one", archived: false, scope: "chats" });
      expect(live.threads.map((thread) => thread.id).sort()).toEqual([direct.id, member.id].sort());
      expect(live.threads.find((thread) => thread.id === member.id)?.projectName).toBe("Console work");
      expect(live.threads.find((thread) => thread.id === direct.id)?.projectName).toBeUndefined();

      const shelf = store.listThreadsPage({ sourceId: "agent-one", archived: true, scope: "chats" });
      expect(shelf.threads[0]?.projectName).toBe("Console work");

      // Every other summary path carries it too, from the same row query.
      store.patchThread(member.id, { title: "labelled member" });
      const hit = store.searchThreads({ sourceId: "agent-one", query: "labelled", scope: "chats" })
        .hits.find((item) => item.thread.id === member.id);
      expect(hit?.thread.projectName).toBe("Console work");
      store.beginTurn({ threadId: member.id, text: "work", attachmentIds: [] });
      expect(store.listActiveThreads().threads.find((thread) => thread.id === member.id)?.projectName)
        .toBe("Console work");
      // A rename reaches the rows on their next read.
      store.patchProject(project.id, { name: "Renamed" });
      expect(store.listActiveThreads().threads.find((thread) => thread.id === member.id)?.projectName)
        .toBe("Renamed");
    } finally {
      store.close();
    }
  });

  it("counts members and running turns per project", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P", context: "c" });
      const idle = store.createThread("agent-one", { projectId: project.id });
      const running = store.createThread("agent-one", { projectId: project.id });
      store.beginTurn({ threadId: running.id, text: "work", attachmentIds: [] });
      const archived = store.createThread("agent-one", { projectId: project.id });
      store.patchThread(archived.id, { archived: true });
      void idle;

      expect(store.getProject(project.id)).toMatchObject({
        conversationCount: 2,
        runningCount: 1,
      });
      expect(store.listProjects("agent-one")).toMatchObject([{
        conversationCount: 2,
        runningCount: 1,
      }]);
    } finally {
      store.close();
    }
  });

  it("keeps failed-before-dispatch and historical zero omissions numeric, with detached spend counted once in the month", async () => {
    const { store, clock } = await openStore();
    const raw = new DatabaseSync(store.paths.database);
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "Synthetic project", context: "" });
      const thread = store.createThread("agent-one", { projectId: project.id });
      pricedTurn(store, thread.id, 3);
      const refused = store.beginTurn({ threadId: thread.id, text: "Synthetic refusal", attachmentIds: [] });
      store.failTurn(refused.turnId, { message: "Synthetic pre-dispatch refusal" });
      const parts = JSON.stringify([{ type: "subagent", name: "Synthetic helper", toolCallId: "synthetic-legacy", status: "complete", calls: [] }]);
      const when = new Date(clock.now).toISOString();
      raw.prepare("INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status) VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')")
        .run("synthetic-legacy-zero", thread.id, parts, when, when);
      const job: ProcessJobProjection = { ...fakeProcessJob({ conversationId: `web:${thread.id}`, state: "succeeded" }), tool: "Agent", kind: "internal",
        instanceId: "synthetic-helper", childStillBusy: false, timestamps: { admittedAt: when, startedAt: when, queueDeadlineAt: when, runtimeDeadlineAt: when, completedAt: when },
        subagentProgress: { revision: 1, profile: "Synthetic helper", toolCalls: 0, failedCalls: 0, recent: [] } };
      store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, processJob: job, deliveryKey: job.wake.deliveryKey });
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(3);
      expect(store.getProject(project.id)?.monthUsd).toBe(3);
      const priced: ProcessJobProjection = { ...job, subagentProgress: { revision: 2, profile: "Synthetic helper", toolCalls: 0, failedCalls: 0, recent: [], costUsd: 2 } };
      store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, processJob: priced, deliveryKey: job.wake.deliveryKey });
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(5);
      expect(store.getProject(project.id)?.monthUsd).toBe(5);
      expect(raw.prepare("SELECT parts_json FROM messages WHERE id = 'synthetic-legacy-zero'").get()).toEqual({ parts_json: parts });
    } finally { raw.close(); store.close(); }
  });

  it("folds a project month on each member conversation's own ledger, reload-stable", async () => {
    const { store, clock } = await openStore();
    let raw = new DatabaseSync(store.paths.database);
    let reopened: WebStore | undefined;
    const at = (iso: string) => { clock.now = Date.parse(iso); };
    const insert = (threadId: string, id: string, parts: unknown[], createdAt: string, role = "assistant") =>
      raw.prepare("INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, ?, 'complete')")
        .run(id, threadId, role, JSON.stringify(parts), createdAt, createdAt);
    const agentJob = (threadId: string, jobId: string, state: "running" | "succeeded" | "failed", revision: number,
      cost: { readonly costUsd?: number | null; readonly knownCostUsd?: number } = {}): ProcessJobProjection => ({
      ...fakeProcessJob({ conversationId: `web:${threadId}`, state, jobId, ...(state === "running" ? {} : { wakeState: "delivered" as const }) }),
      tool: "Agent", kind: "internal", instanceId: `atlas-helper-${jobId.slice(0, 8)}`, childStillBusy: false,
      subagentProgress: { revision, profile: "Atlas helper", toolCalls: 0, failedCalls: 0, recent: [], ...cost } });
    const card = (job: ProcessJobProjection) => store.upsertProcessJobCard({ sourceId: "agent-one", threadId: job.origin.conversationId.slice(4), processJob: job, deliveryKey: job.wake.deliveryKey });
    try {
      const atlas = store.createProject({ sourceId: "agent-one", name: "Atlas", context: "" });
      const morgan = store.createThread("agent-one", { projectId: atlas.id });
      const riley = store.createThread("agent-one", { projectId: atlas.id });
      const archived = store.createThread("agent-one", { projectId: atlas.id });
      const moved = store.createThread("agent-one", { projectId: atlas.id });
      pricedTurn(store, morgan.id, 1.5);
      pricedTurn(store, morgan.id, 0);
      pricedTurn(store, riley.id, 1);
      pricedTurn(store, archived.id, 9);
      pricedTurn(store, moved.id, 4);
      store.patchThread(archived.id, { archived: true });
      store.patchThread(moved.id, { projectId: null });
      // One succeeded job seen through repeated progress and a terminal refresh, one failed job, one no-usage command.
      const succeeded = "22222222-2222-4222-8222-222222222222";
      card(agentJob(morgan.id, succeeded, "running", 1));
      card(agentJob(morgan.id, succeeded, "running", 2, { costUsd: 1 }));
      card(agentJob(morgan.id, succeeded, "succeeded", 3, { costUsd: 2 }));
      card(agentJob(morgan.id, succeeded, "succeeded", 3, { costUsd: 2 }));
      card(agentJob(morgan.id, "33333333-3333-4333-8333-333333333333", "failed", 1, { costUsd: 0.5 }));
      card(fakeProcessJob({ conversationId: `web:${riley.id}`, state: "succeeded", jobId: "44444444-4444-4444-8444-444444444444" }));
      const members = async () => [(await store.threadUsage(morgan.id)).total, (await store.threadUsage(riley.id)).total];
      expect((await members()).map((total) => total.costUsd)).toEqual([4, 1]);
      expect(store.getProject(atlas.id)?.monthUsd).toBeCloseTo(5, 10);
      expect(store.listProjects("agent-one")[0]?.monthUsd).toBeCloseTo(5, 10);

      // Months are half-open UTC ranges over message creation.
      insert(morgan.id, "atlas-previous-month", [{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 70 } }], "2026-08-31T23:59:59.999Z");
      insert(riley.id, "atlas-next-month", [{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 100 } }], "2026-10-01T00:00:00.000Z");
      at("2026-09-20T10:00:00.000Z");
      expect(store.getProject(atlas.id)?.monthUsd).toBeCloseTo(5, 10);
      // A job carded before midnight belongs to that month even when it settles after it.
      at("2026-09-30T23:59:59.000Z");
      const midnight = "55555555-5555-4555-8555-555555555555";
      card(agentJob(riley.id, midnight, "running", 1));
      at("2026-10-01T00:00:01.000Z");
      card(agentJob(riley.id, midnight, "succeeded", 2, { costUsd: 0.25 }));
      expect(store.getProject(atlas.id)?.monthUsd).toBe(100);
      at("2026-09-30T23:59:59.500Z");
      expect(store.getProject(atlas.id)?.monthUsd).toBeCloseTo(5.25, 10);

      // A priced child without a parent aggregate is a floor, and an explicitly unknown job stays unknown.
      insert(riley.id, "atlas-floor", [{ type: "subagent", name: "Atlas helper", toolCallId: "atlas-floor", status: "complete", calls: [],
        costUsd: 0.25, usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 } }], "2026-09-25T10:00:00.000Z");
      // Conversation totals are whole-history (70 last month, 100 next month), the project only September.
      expect((await store.threadUsage(riley.id)).total).toMatchObject({ costUsd: 101.5, costPartial: true });
      expect(store.getProject(atlas.id)).toMatchObject({ monthUsd: null, monthKnownUsd: 5.5 });
      card(agentJob(morgan.id, "66666666-6666-4666-8666-666666666666", "succeeded", 1, { costUsd: null, knownCostUsd: 3 }));
      const expected = { monthUsd: null, monthKnownUsd: 8.5 };
      expect(store.getProject(atlas.id)).toMatchObject(expected);
      expect((await store.threadUsage(morgan.id)).total).toMatchObject({ costUsd: null, knownCostUsd: 77 });

      // Old bundles see the marker and the known amount, never a null amount; new ones restore null.
      const wire = JSON.parse(JSON.stringify(browserCostWire(store.getProject(atlas.id)))) as Record<string, unknown>;
      expect(wire).toMatchObject({ monthCostUnknown: true, monthKnownUsd: 8.5 });
      expect(wire).not.toHaveProperty("monthUsd");
      normalizeBrowserCosts(wire);
      expect(wire).toMatchObject(expected);

      // A legacy priced non-assistant row keeps its historical project contribution.
      insert(morgan.id, "atlas-legacy-system", [{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 0.75 } }], "2026-09-26T10:00:00.000Z", "system");
      expect(store.getProject(atlas.id)).toMatchObject({ monthUsd: null, monthKnownUsd: 9.25 });

      raw.close();
      store.close();
      reopened = await WebStore.open({ stateDir: store.paths.root, clock: () => new Date(clock.now) });
      raw = new DatabaseSync(reopened.paths.database);
      expect(reopened.getProject(atlas.id)).toMatchObject({ monthUsd: null, monthKnownUsd: 9.25 });
    } finally { raw.close(); reopened?.close(); store.close(); }
  });

  it("keeps a project month's total unknown separately from its known spend", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "Synthetic project", context: "" });
      const thread = store.createThread("agent-one", { projectId: project.id });
      pricedTurn(store, thread.id, 3);
      const turn = store.beginTurn({ threadId: thread.id, text: "Synthetic unpriced work", attachmentIds: [] });
      store.applyStreamFrames(turn.turnId, [{ kind: "event", event: { type: "usage_update", cumulativeUsd: null } }]);
      store.completeTurn(turn.turnId, "Synthetic reply");
      expect(store.getProject(project.id)).toMatchObject({ monthUsd: null, monthKnownUsd: 3 });
      expect((await store.threadUsage(thread.id)).total).toMatchObject({ costUsd: null, knownCostUsd: 3 });
    } finally { store.close(); }
  });

  it("sums only the current UTC month's priced usage", async () => {
    const { store, clock } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P", context: "c" });
      const first = store.createThread("agent-one", { projectId: project.id });
      const second = store.createThread("agent-one", { projectId: project.id });
      pricedTurn(store, first.id, 1.5);
      pricedTurn(store, second.id, 0.25);
      expect(store.getProject(project.id)?.monthUsd).toBeCloseTo(1.75, 10);

      // Last month's priced turn is out of the window.
      clock.now = Date.parse("2026-08-20T10:00:00.000Z");
      const elder = store.createThread("agent-one", { projectId: project.id });
      pricedTurn(store, elder.id, 9);
      clock.now = Date.parse("2026-09-16T10:00:00.000Z");
      expect(store.getProject(project.id)?.monthUsd).toBeCloseTo(1.75, 10);

      // Archiving a member removes its usage from the month.
      store.patchThread(first.id, { archived: true });
      expect(store.getProject(project.id)?.monthUsd).toBeCloseTo(0.25, 10);

      // An unpriced project omits the month rather than reporting zero.
      const bare = store.createProject({ sourceId: "agent-one", name: "Bare", context: "c" });
      store.createThread("agent-one", { projectId: bare.id });
      expect(store.getProject(bare.id)).not.toHaveProperty("monthUsd");
    } finally {
      store.close();
    }
  });

  it("resolves the dispatch context only for members with real context", async () => {
    const { store } = await openStore();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "Web <console>", context: "  Stay sharp.  " });
      const member = store.createThread("agent-one", { projectId: project.id });
      expect(store.projectContextForThread(member.id)).toEqual({
        name: "Web <console>",
        context: "  Stay sharp.  ",
      });
      expect(store.projectContextForThread(store.createThread("agent-one").id)).toBeUndefined();
      const blank = store.createProject({ sourceId: "agent-one", name: "Blank", context: "   " });
      const blankMember = store.createThread("agent-one", { projectId: blank.id });
      expect(store.projectContextForThread(blankMember.id)).toBeUndefined();
      expect(store.projectContextForThread("missing")).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

describe("WebStore model transitions", () => {
  async function openStore(): Promise<WebStore> {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent()]);
    return store;
  }

  /** One settled turn on an explicitly resolved route, as a dispatch would record it. */
  function ran(store: WebStore, threadId: string, text: string, model: string, effort?: string): { turnId: string; userMessageId: string; assistantMessageId: string } {
    const turn = store.beginTurn({
      threadId,
      text,
      attachmentIds: [],
      requestedModel: model,
      ...(effort === undefined ? {} : { requestedEffort: effort }),
    });
    store.completeTurn(turn.turnId, `answered ${text}`);
    return turn;
  }

  it("records the route change between the turns it sits between, and nothing for the first one", async () => {
    const store = await openStore();
    try {
      const thread = store.createThread("agent-one");
      const first = ran(store, thread.id, "one", "provider/sol", "low");
      expect(transcriptMarkers(store, thread.id, "model")).toEqual([]);
      const second = ran(store, thread.id, "two", "provider/astra", "high");
      expect(transcriptMarkers(store, thread.id, "model")).toHaveLength(1);
      expect(transcriptMarkers(store, thread.id, "model")[0]).toMatchObject({

        turnId: second.turnId,
        before: { model: "provider/sol", effort: "low" },
        after: { model: "provider/astra", effort: "high" },
      });
    } finally { store.close(); }
  });

  it("collapses picker noise: only what the next turn actually ran on is a change", async () => {
    const store = await openStore();
    try {
      const thread = store.createThread("agent-one");
      ran(store, thread.id, "one", "provider/sol", "low");
      // Flipped away and back with no turn in between: nothing happened.
      store.patchThread(thread.id, { model: "provider/astra" });
      store.patchThread(thread.id, { model: "provider/sol" });
      ran(store, thread.id, "two", "provider/sol", "low");
      expect(transcriptMarkers(store, thread.id, "model")).toEqual([]);
      // Effort alone still counts, and it names itself by the pair it changed.
      ran(store, thread.id, "three", "provider/sol", "high");
      expect(transcriptMarkers(store, thread.id, "model")).toHaveLength(1);
      expect(transcriptMarkers(store, thread.id, "model")[0]).toMatchObject({
        before: { model: "provider/sol", effort: "low" },
        after: { model: "provider/sol", effort: "high" },
      });
    } finally { store.close(); }
  });

  it("never claims a change against a route nothing resolved", async () => {
    const store = await openStore();
    try {
      const thread = store.createThread("agent-one");
      // A turn dispatched with no reported model is neither a change nor a
      // baseline: the one before it is what the next turn is measured against.
      const unreported = store.beginTurn({ threadId: thread.id, text: "unreported", attachmentIds: [] });
      store.completeTurn(unreported.turnId, "answered");
      expect(transcriptMarkers(store, thread.id, "model")).toEqual([]);
      const first = ran(store, thread.id, "one", "provider/sol", "low");
      expect(transcriptMarkers(store, thread.id, "model")).toEqual([]);
      const blind = store.beginTurn({ threadId: thread.id, text: "blind", attachmentIds: [] });
      store.completeTurn(blind.turnId, "answered");
      const next = ran(store, thread.id, "two", "provider/astra", "low");
      expect(transcriptMarkers(store, thread.id, "model")).toHaveLength(1);
      expect(transcriptMarkers(store, thread.id, "model")[0]).toMatchObject({

        turnId: next.turnId,
        before: { model: "provider/sol", effort: "low" },
      });
      // An effort only one side reports stays unclaimed while the model holds.
      ran(store, thread.id, "three", "provider/astra");
      expect(transcriptMarkers(store, thread.id, "model")).toHaveLength(1);
    } finally { store.close(); }
  });

  it("records assistant-only and promoted turns, and serves each row with its own page", async () => {
    const store = await openStore();
    try {
      const thread = store.createThread("agent-one");
      const first = ran(store, thread.id, "one", "provider/sol", "low");
      const wake = store.beginAssistantTurn({ threadId: thread.id, prompt: "wake", requestedModel: "provider/astra", requestedEffort: "low" });
      store.completeTurn(wake.turnId, "woke");
      expect(transcriptMarkers(store, thread.id, "model")).toMatchObject([
        { turnId: wake.turnId, after: { model: "provider/astra" } },
      ]);
      const queued = store.reserveLiveInput(thread.id, "queued work");
      store.queueLiveInput(queued.input.id);
      store.patchThread(thread.id, { model: "provider/terra" });
      const promoted = store.promoteNextQueuedLiveInput(thread.id);
      expect(promoted).toBeDefined();
      store.completeTurn(promoted!.turnId, "answered");
      // The queued input froze the agent default, which resolves to no reported
      // route, so the promotion claims nothing; the turn after it is measured
      // against the last route that WAS reported.
      expect(transcriptMarkers(store, thread.id, "model")).toHaveLength(1);
      const last = ran(store, thread.id, "last", "provider/terra", "high");
      const rows = transcriptMarkers(store, thread.id, "model");
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({

        turnId: last.turnId,
        before: { model: "provider/astra" },
        after: { model: "provider/terra", effort: "high" },
      });
      const detail = store.getThreadDetail(thread.id);
      expect(detail?.messages.filter((m) => m.parts[0]?.type === "conversation-marker")).toHaveLength(2);
      const latest = store.listMessagesPage(thread.id, { limit: 1 });
      expect(latest.messages[0]?.role).toBe("assistant");
      const pageWithAnchor = store.listMessagesPage(thread.id, { limit: 3 });
      expect(pageWithAnchor.messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
    } finally { store.close(); }
  });
});

describe("WebStore console discovery tools", () => {
  it("lists and searches only the invoking agent's chats, and reads leave no receipt", async () => {
    const base = await temporaryRoot();
    cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent(), agent("agent-two")]);
    const say = (threadId: string, prompt: string, answer: string): void => {
      store.completeTurn(store.beginTurn({ threadId, text: prompt, attachmentIds: [] }).turnId, answer);
    };
    const other = store.createThread("agent-one");
    store.patchThread(other.id, { title: "Exporter setup" });
    say(other.id, "how do I reach the exporter", "Point it at the Tailscale address.");
    const archived = store.createThread("agent-one");
    store.patchThread(archived.id, { title: "Old tailscale notes" });
    say(archived.id, "keep these", "Kept.");
    store.patchThread(archived.id, { archived: true });
    const foreign = store.createThread("agent-two");
    say(foreign.id, "tailscale on the other agent", "Not yours.");
    const origin = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: origin.id, text: "Find the exporter thread", attachmentIds: [] });
    const scope = { sourceId: "agent-one", threadId: origin.id, turnId: turn.turnId };
    const run = (tool: "ListConversations" | "SearchConversations", args: Record<string, unknown>) =>
      store.consoleToolOperation(scope, { operationId: `op-${tool}-${String(Object.keys(args).length)}-0000000000`, tool, args }).result;

    const search = run("SearchConversations", { query: "tailscale" }) as { conversations: Array<Record<string, unknown>>; truncated: boolean };
    expect(search.truncated).toBe(false);
    expect(search.conversations.map((hit) => hit.id).sort()).toEqual([other.id, archived.id].sort());
    const messageHit = search.conversations.find((hit) => hit.id === other.id)!;
    expect(messageHit).toMatchObject({ title: "Exporter setup", titleMatch: false, messageMatches: 1, archived: false, projectId: null });
    expect(messageHit.snippet).toContain("Tailscale");
    expect(messageHit.snippet).not.toMatch(/[\u0002\u0003]/u);
    expect(search.conversations.find((hit) => hit.id === archived.id)).toMatchObject({ titleMatch: true, archived: true });

    const active = run("ListConversations", {}) as { conversations: Array<Record<string, unknown>>; cursor?: string };
    expect(active.conversations.map((row) => row.id)).toEqual([origin.id, other.id]);
    expect(active.conversations[1]).toMatchObject({ title: "Exporter setup", archived: false, updatedAt: expect.any(String) });
    expect(active.cursor).toBeUndefined();
    expect((run("ListConversations", { archived: true }) as { conversations: Array<{ id: string }> }).conversations.map((row) => row.id)).toEqual([archived.id]);
    const first = run("ListConversations", { limit: 1 }) as { conversations: Array<{ id: string }>; cursor?: string };
    expect(first.conversations.map((row) => row.id)).toEqual([origin.id]);
    expect(first.cursor).toEqual(expect.any(String));
    expect((run("ListConversations", { limit: 1, cursor: first.cursor }) as { conversations: Array<{ id: string }> }).conversations.map((row) => row.id)).toEqual([other.id]);

    expect(() => run("SearchConversations", { query: "t" })).toThrow(WebConsoleError);
    expect(() => run("ListConversations", { limit: 0 })).toThrow(WebConsoleError);
    expect(() => run("ListConversations", { limit: 51 })).toThrow(WebConsoleError);
    const receipts = (store as unknown as { database: DatabaseSync }).database
      .prepare("SELECT COUNT(*) AS count FROM console_tool_operations").get() as { count: number };
    expect(receipts.count).toBe(0);
    store.close();
  });
});

describe("WebStore console wake tools", () => {
  it("gets, creates, replaces and clears only the originating conversation with receipts and revision checks", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    try {
      store.replaceAgents([agent(), agent("agent-two")]);
      const thread = store.createThread("agent-one");
      const other = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Plan a reminder", attachmentIds: [] });
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: turn.turnId };
      let n = 0;
      const run = (tool: import("../console-tools.js").ConsoleToolName, args: Record<string, unknown>) =>
        store.consoleToolOperation(scope, { operationId: `wake-tool-operation-${String(n++)}`, tool, args });
      const count = () => ((store as unknown as { database: DatabaseSync }).database
        .prepare("SELECT COUNT(*) AS count FROM console_tool_operations").get() as { count: number }).count;
      expect(run("GetWakeSchedule", {}).result).toEqual({ schedule: null });
      expect(count()).toBe(0);
      const future = new Date(Date.now() + 15 * 60_000).toISOString().slice(0, 16);
      const create = { operationId: "wake-replay-create", tool: "SetWakeSchedule" as const, args: { kind: "once", timezone: "UTC", localAt: future } };
      const created = store.consoleToolOperation(scope, create);
      expect(created.threads).toEqual([thread.id]);
      expect(created.result).toMatchObject({ schedule: { threadId: thread.id, revision: 1, definition: { kind: "once", timezone: "UTC", localAt: future }, nextFireAt: expect.any(String) } });
      expect(count()).toBe(1);
      expect(store.consoleToolOperation(scope, create)).toEqual({ ...created, threads: [] });
      expect(run("GetWakeSchedule", {}).result).toEqual(created.result);
      expect(count()).toBe(1);
      expect(store.wakeSchedule(other.id)).toBeNull();
      const weekly = { kind: "weekly", timezone: "America/New_York", days: [1, 3], times: ["09:00"], message: "Check status" };
      expect(() => run("SetWakeSchedule", weekly)).toThrowError(expect.objectContaining({ code: "wake_revision_conflict" }));
      expect(() => run("SetWakeSchedule", { ...weekly, expectedRevision: 2 })).toThrowError(expect.objectContaining({ code: "wake_revision_conflict" }));
      const replaced = run("SetWakeSchedule", { ...weekly, expectedRevision: 1 });
      expect(replaced.result).toMatchObject({ schedule: { revision: 2, definition: weekly } });
      expect(() => run("ClearWakeSchedule", { expectedRevision: 1 })).toThrowError(expect.objectContaining({ code: "wake_revision_conflict" }));
      expect(run("ClearWakeSchedule", { expectedRevision: 2 })).toMatchObject({ result: { cleared: true }, threads: [thread.id] });
      expect(run("GetWakeSchedule", {}).result).toEqual({ schedule: null });
      expect(() => run("ClearWakeSchedule", { expectedRevision: 2 })).toThrowError(expect.objectContaining({ code: "wake_schedule_not_found" }));
      expect(() => run("SetWakeSchedule", { ...weekly, conversationId: other.id })).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      expect(() => run("GetWakeSchedule", { conversationId: other.id })).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      expect(() => run("ClearWakeSchedule", { expectedRevision: 2, conversationId: other.id })).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      expect(() => store.consoleToolOperation({ ...scope, sourceId: "agent-two" }, { operationId: "wrong-source-wake-operation", tool: "GetWakeSchedule", args: {} }))
        .toThrowError(expect.objectContaining({ code: "console_tool_revoked" }));
      expect(() => run("SetWakeSchedule", { kind: "once", timezone: "UTC", localAt: new Date(Date.now() + 2 * 60_000).toISOString().slice(0, 16) }))
        .toThrowError(expect.objectContaining({ code: "wake_lead_time" }));
      expect(run("GetWakeSchedule", {}).result).toEqual({ schedule: null });
      expect(() => run("SetWakeSchedule", { ...weekly, localAt: future }))
        .toThrowError(expect.objectContaining({ code: "invalid_wake_schedule" }));
      expect(() => run("SetWakeSchedule", { kind: "once", timezone: "UTC", localAt: future, days: [1] }))
        .toThrowError(expect.objectContaining({ code: "invalid_wake_schedule" }));
      expect(() => run("SetWakeSchedule", { ...weekly, times: Array(9).fill("09:00") }))
        .toThrowError(expect.objectContaining({ code: "invalid_wake_schedule" }));
      expect(() => run("SetWakeSchedule", { ...weekly, message: "é".repeat(501) }))
        .toThrowError(expect.objectContaining({ code: "invalid_wake_schedule" }));
      store.patchThread(thread.id, { archived: true });
      expect(() => run("SetWakeSchedule", weekly)).toThrowError(expect.objectContaining({ code: "console_tool_revoked" }));
    } finally { store.close(); }
  });
});

describe("WebStore conversation tags", () => {
  async function openTags() {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent(), agent("agent-two")]);
    return { store, stateDir };
  }

  it("normalizes names, rejects duplicates per agent, validates colors, and increments revisions", async () => {
    const { store } = await openTags();
    try {
      const tag = store.createTag({ sourceId: "agent-one", name: "  Planning  ", color: "green" });
      expect(tag).toMatchObject({ name: "Planning", color: "green", sourceId: "agent-one", revision: 1 });
      expect(store.createTag({ sourceId: "agent-one", name: `  ${"x".repeat(120)}  ` }).name).toHaveLength(120);
      expect(() => store.createTag({ sourceId: "agent-one", name: "pLANNING" })).toThrowError(expect.objectContaining({ code: "tag_exists", status: 409 }));
      expect(store.createTag({ sourceId: "agent-two", name: "planning" }).color).toBe("default");
      const updated = store.patchTag(tag.id, { name: "Reviewing", color: "teal" });
      expect(updated).toMatchObject({ name: "Reviewing", color: "teal", revision: 2, createdAt: tag.createdAt });
      const other = store.createTag({ sourceId: "agent-one", name: "Other" });
      expect(() => store.patchTag(other.id, { name: "reviewing" })).toThrowError(expect.objectContaining({ code: "tag_exists" }));
      expect(() => store.patchTag(tag.id, { color: "url(no)" as "blue" })).toThrowError(expect.objectContaining({ code: "invalid_tag" }));
      for (const name of [" ", "x".repeat(121), "line\nbreak", "bad\u0001name", "a\u0085b", "a\u2028b", "a\u2029b"]) {
        expect(() => store.createTag({ sourceId: "agent-one", name })).toThrowError(expect.objectContaining({ code: "invalid_tag" }));
      }
      expect(() => store.patchTag("missing", { name: "Name" })).toThrowError(expect.objectContaining({ code: "tag_not_found" }));
      store.deleteTag(tag.id); expect(store.getTag(tag.id)).toBeUndefined();
    } finally { store.close(); }
  });

  it("enforces both caps, deduplicates assignment, and atomically rejects foreign or unknown tags", async () => {
    const { store } = await openTags();
    try {
      const tags = Array.from({ length: 50 }, (_, i) => store.createTag({ sourceId: "agent-one", name: `tag-${String(i).padStart(2, "0")}` }));
      expect(() => store.createTag({ sourceId: "agent-one", name: "overflow" })).toThrowError(expect.objectContaining({ code: "tag_limit" }));
      const thread = store.createThread("agent-one");
      const ten = tags.slice(0, 10).map((tag) => tag.id);
      const assigned = store.patchThread(thread.id, { tagIds: [...ten].reverse().concat(ten) });
      expect(assigned.tagIds).toEqual(ten);
      expect(assigned.revision).toBe(thread.revision + 1);
      expect(assigned.updatedAt).toBe(thread.updatedAt);
      expect(store.patchThread(thread.id, { tagIds: [...ten].reverse().concat(ten) }).revision).toBe(assigned.revision);
      const renamed = store.patchThread(thread.id, { tagIds: ten, title: "Renamed" });
      expect(renamed).toMatchObject({ title: "Renamed", tagIds: ten, revision: assigned.revision + 1 });
      expect(() => store.patchThread(thread.id, { tagIds: tags.slice(0, 11).map((tag) => tag.id) })).toThrowError(expect.objectContaining({ code: "tag_limit" }));
      const foreign = store.createTag({ sourceId: "agent-two", name: "Foreign" });
      for (const id of [foreign.id, "missing"]) {
        expect(() => store.patchThread(thread.id, { tagIds: [id] })).toThrowError(expect.objectContaining({ code: "tag_not_found" }));
      }
      expect(store.getThread(thread.id)?.tagIds).toEqual(ten);
      expect(store.getThread(thread.id)?.revision).toBe(renamed.revision);
      store.patchThread(thread.id, { tagIds: [] }); expect(store.getThread(thread.id)?.tagIds).toEqual([]);
    } finally { store.close(); }
  });

  it("filters before paging, binds tag cursors, and cascades tag and conversation deletion", async () => {
    const { store } = await openTags();
    try {
      const tag = store.createTag({ sourceId: "agent-one", name: "planning" });
      const members = Array.from({ length: 3 }, () => store.createThread("agent-one"));
      for (const thread of members) store.patchThread(thread.id, { tagIds: [tag.id] });
      store.createThread("agent-one");
      const page = store.listThreadsPage({ sourceId: "agent-one", archived: false, tagId: tag.id, limit: 1 });
      expect(page.threads).toHaveLength(1); expect(page.threads[0]?.tagIds).toEqual([tag.id]);
      expect(store.listThreadsPage({ sourceId: "agent-one", archived: false, tagId: tag.id, before: page.nextCursor! }).threads).toHaveLength(2);
      expect(() => store.listThreadsPage({ sourceId: "agent-one", archived: false, before: page.nextCursor! })).toThrowError(expect.objectContaining({ code: "invalid_page" }));
      expect(() => store.listThreadsPage({ sourceId: "agent-two", archived: false, tagId: tag.id })).toThrowError(expect.objectContaining({ code: "tag_not_found" }));
      store.patchThread(members[0]!.id, { archived: true });
      await store.deleteArchivedThread(members[0]!.id);
      const database = (store as unknown as { database: DatabaseSync }).database;
      expect(database.prepare("SELECT * FROM thread_tags WHERE thread_id = ?").all(members[0]!.id)).toEqual([]);
      const before = store.getThread(members[1]!.id)!;
      expect(store.deleteTag(tag.id).sort()).toEqual(members.slice(1).map((thread) => thread.id).sort());
      expect(store.getThread(before.id)).toMatchObject({ tagIds: [], revision: before.revision + 1 });
      expect(database.prepare("SELECT * FROM thread_tags").all()).toEqual([]);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { store.close(); }
  });

  it("freezes tag context for an active turn while edits apply immediately to the next turn", async () => {
    const { store } = await openTags();
    try {
      const thread = store.createThread("agent-one");
      const tag = store.createTag({ sourceId: "agent-one", name: "planning" });
      store.patchThread(thread.id, { tagIds: [tag.id] });
      const turn = store.beginTurn({ threadId: thread.id, text: "Canonical", attachmentIds: [] });
      store.patchTag(tag.id, { name: "implementing" });
      store.deleteTag(tag.id);
      expect(store.getThread(thread.id)?.tagIds).toEqual([]);
      expect(store.getThread(thread.id)).not.toHaveProperty("pendingProject");
      expect(store.projectContextForThread(thread.id)).toEqual({ name: "", context: "", tags: ["planning"] });
      const database = (store as unknown as { database: DatabaseSync }).database;
      expect(JSON.parse((database.prepare("SELECT project_context_json AS snapshot FROM turns WHERE id = ?").get(turn.turnId) as { snapshot: string }).snapshot)).toMatchObject({ tags: ["planning"] });
      expect(store.getThreadDetail(thread.id)?.messages[0]?.parts).toEqual([{ type: "text", text: "Canonical" }]);
      store.completeTurn(turn.turnId, "done");
      const next = store.beginTurn({ threadId: thread.id, text: "Next", attachmentIds: [] });
      expect(store.projectContextForThread(thread.id)).toBeUndefined();
      // Historical snapshots did not carry tags. Neither an old object nor null
      // may acquire the conversation's current tags during resumed dispatch.
      const newTag = store.createTag({ sourceId: "agent-one", name: "reviewing" });
      store.patchThread(thread.id, { tagIds: [newTag.id] });
      database.prepare("UPDATE turns SET project_context_json = ? WHERE id = ?").run(JSON.stringify({ name: "Old", context: "Brief" }), next.turnId);
      expect(store.projectContextForThread(thread.id)).toEqual({ name: "Old", context: "Brief" });
      database.prepare("UPDATE turns SET project_context_json = 'null' WHERE id = ?").run(next.turnId);
      expect(store.projectContextForThread(thread.id)).toBeUndefined();
    } finally { store.close(); }
  });


  it("batches tag projections for list and search and continues a tag-filtered cursor", async () => {
    const { store } = await openTags();
    try {
      const tags = ["planning", "reviewing", "work"].map((name) => store.createTag({ sourceId: "agent-one", name }));
      const threads = Array.from({ length: 3 }, () => store.createThread("agent-one"));
      for (const [i, thread] of threads.entries()) store.patchThread(thread.id, { title: `Tagged conversation ${String(i)}`, tagIds: tags.map((tag) => tag.id) });
      store.createThread("agent-one");
      const thread = threads[0]!;
      const turn = store.beginTurn({ threadId: thread.id, text: "Organize", attachmentIds: [] });
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: turn.turnId };
      const listTags = vi.spyOn(store, "listTags");
      const getTag = vi.spyOn(store, "getTag");
      const projected = tags.map(({ id, name }) => ({ id, name }));
      for (const tool of ["ListConversations", "SearchConversations"] as const) {
        listTags.mockClear(); getTag.mockClear();
        const result = store.consoleToolOperation(scope, { tool, args: tool === "SearchConversations" ? { query: "Tagged" } : {}, operationId: `batch-${tool}` }).result;
        const conversations = result.conversations as Array<{ id: string; tags: unknown[] }>;
        for (const member of threads) expect(conversations.find((item) => item.id === member.id)?.tags).toEqual(projected);
        expect(listTags).toHaveBeenCalledExactlyOnceWith("agent-one");
        expect(getTag).not.toHaveBeenCalled();
      }
      const first = store.consoleToolOperation(scope, { tool: "ListConversations", args: { tagId: tags[0]!.id, limit: 1 }, operationId: "tag-page-one-operation" }).result;
      expect(first.cursor).toEqual(expect.any(String));
      const second = store.consoleToolOperation(scope, { tool: "ListConversations", args: { tagId: tags[0]!.id, cursor: first.cursor, limit: 2 }, operationId: "tag-page-two-operation" }).result;
      const all = [...first.conversations as Array<{ id: string }>, ...second.conversations as Array<{ id: string }>];
      expect(all.map((item) => item.id).sort()).toEqual(threads.map((item) => item.id).sort());
      expect(second.cursor).toBeUndefined();
    } finally { store.close(); }
  });

  it("replays membership and deletion receipts without reapplying and rejects conflicting arguments", async () => {
    const { store } = await openTags();
    try {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Organize", attachmentIds: [] });
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: turn.turnId };
      const tag = store.createTag({ sourceId: "agent-one", name: "planning" });
      const update = { tool: "UpdateConversationTags" as const, args: { add: [tag.id] }, operationId: "replayed-membership" };
      const applied = store.consoleToolOperation(scope, update);
      store.patchThread(thread.id, { tagIds: [] });
      const revision = store.getThread(thread.id)?.revision;
      expect(store.consoleToolOperation(scope, update)).toEqual({ result: applied.result, tags: [], deletedTags: [], projects: [], deletedProjects: [], threads: [] });
      expect(store.getThread(thread.id)).toMatchObject({ tagIds: [], revision });
      expect(() => store.consoleToolOperation(scope, { ...update, args: { remove: [tag.id] } })).toThrowError(expect.objectContaining({ code: "operation_conflict" }));
      store.patchThread(thread.id, { tagIds: [tag.id] });
      const deletion = { tool: "DeleteTag" as const, args: { tagId: tag.id }, operationId: "replayed-deletion" };
      const deleted = store.consoleToolOperation(scope, deletion);
      const afterDeletion = store.getThread(thread.id);
      expect(store.consoleToolOperation(scope, deletion)).toEqual({ result: deleted.result, tags: [], deletedTags: [], projects: [], deletedProjects: [], threads: [] });
      expect(store.getTag(tag.id)).toBeUndefined();
      expect(store.getThread(thread.id)).toEqual(afterDeletion);
    } finally { store.close(); }
  });
  it("exposes scoped tag tools with strict arguments, additive idempotency and replay invalidations", async () => {
    const { store } = await openTags();
    try {
      const thread = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: thread.id, text: "Organize", attachmentIds: [] });
      const scope = { sourceId: "agent-one", threadId: thread.id, turnId: turn.turnId };
      let n = 0;
      const run = (tool: import("../console-tools.js").ConsoleToolName, args: Record<string, unknown>) => store.consoleToolOperation(scope, { tool, args, operationId: `tags-operation-${String(n++)}` });
      const operation = { tool: "CreateTag" as const, args: { name: "planning", color: "red" }, operationId: "tags-replayed-create" };
      const created = store.consoleToolOperation(scope, operation);
      const id = created.tags[0]!;
      expect(store.consoleToolOperation(scope, operation)).toEqual({ result: created.result, tags: [], deletedTags: [], projects: [], deletedProjects: [], threads: [] });
      const other = run("CreateTag", { name: "work" }).tags[0]!;
      expect(run("CreateTag", { name: `  ${"x".repeat(120)}  ` }).result).toMatchObject({ tag: { name: "x".repeat(120) } });
      for (const key of ["add", "remove"] as const) expect(() => run("UpdateConversationTags", { [key]: Array<string>(21).fill(id) })).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      run("UpdateConversationTags", { add: [other] });
      run("UpdateConversationTags", { add: [id, id] });
      expect(store.getThread(thread.id)?.tagIds).toEqual([id, other]);
      const revision = store.getThread(thread.id)?.revision;
      expect(run("UpdateConversationTags", { add: [id], remove: [] }).threads).toEqual([]);
      expect(store.getThread(thread.id)?.revision).toBe(revision);
      expect(run("ListConversations", { tagId: id }).result).toMatchObject({ conversations: [{ tags: [{ id, name: "planning" }, { id: other, name: "work" }] }] });
      expect(run("UpdateTag", { tagId: id, name: "ready", color: "teal" }).tags).toEqual([id]);
      expect(run("ListTags", {}).result).toMatchObject({ tags: [{ name: "ready" }, { name: "work" }, { name: "x".repeat(120) }] });
      for (const tool of ["ListTags", "CreateTag", "UpdateTag", "DeleteTag", "UpdateConversationTags"] as const) {
        expect(() => run(tool, { unknown: true })).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      }
      expect(() => run("UpdateConversationTags", {})).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      expect(() => run("CreateTag", { name: "bad", color: "black" })).toThrowError(expect.objectContaining({ code: "invalid_tag" }));
      const foreign = store.createTag({ sourceId: "agent-two", name: "foreign" });
      for (const tool of ["UpdateTag", "DeleteTag"] as const) expect(() => run(tool, { tagId: foreign.id, ...(tool === "UpdateTag" ? { name: "x" } : {}) })).toThrowError(expect.objectContaining({ code: "tag_not_found" }));
      expect(() => run("UpdateConversationTags", { remove: [foreign.id] })).toThrowError(expect.objectContaining({ code: "tag_not_found" }));
      run("UpdateConversationTags", { add: [id], remove: [id] });
      expect(store.getThread(thread.id)?.tagIds).toEqual([other]);
      expect(run("DeleteTag", { tagId: other })).toMatchObject({ deletedTags: [other], threads: [thread.id] });
    } finally { store.close(); }
  });
});


describe("WebStore conversation read watermark", () => {
  it("marks the current revision durably and idempotently without changing revisions or recent ordering", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    let id: string;
    let revision: number;
    try {
      store.replaceAgents([agent()]);
      const target = store.createThread("agent-one");
      id = target.id;
      const origin = store.createThread("agent-one");
      const turn = store.beginTurn({ threadId: origin.id, text: "Clear the dot", attachmentIds: [] });
      const scope = { sourceId: "agent-one", threadId: origin.id, turnId: turn.turnId };
      const database = new DatabaseSync(join(stateDir, "state.sqlite"));
      try {
        database.prepare("UPDATE threads SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id);
        const before = store.getThread(id)!;
        revision = before.revision;
        const listing = () => store.listThreadsPage({ sourceId: "agent-one", archived: false }).threads.map((t) => ({ id: t.id, updatedAt: t.updatedAt, revision: t.revision }));
        const ordered = listing();
        expect(ordered.map((t) => t.id)).toEqual([origin.id, id]);
        const revisions = database.prepare("SELECT * FROM revisions ORDER BY id").all();
        const operation = { tool: "MarkConversationRead" as const, args: { conversationId: id }, operationId: "mark-read-operation" };
        const commit = store.consoleToolOperation(scope, operation);
        expect(commit.result).toEqual({ conversationId: id, readRevision: revision });
        expect(commit.threads).toEqual([id]);
        expect(store.getThread(id)).toEqual({ ...before, readRevision: revision });
        expect(store.consoleToolOperation(scope, operation)).toMatchObject({ result: commit.result, threads: [] });
        expect(store.consoleToolOperation(scope, { ...operation, operationId: "mark-read-another-call" })).toMatchObject({ result: commit.result, threads: [] });
        expect(listing()).toEqual(ordered);
        expect(database.prepare("SELECT * FROM revisions ORDER BY id").all()).toEqual(revisions);
        // A retry is the original receipt, not permission to dismiss later activity.
        store.patchThread(id, { title: "Later activity" });
        expect(store.consoleToolOperation(scope, operation).result).toEqual(commit.result);
        expect(store.getThread(id)).toMatchObject({ readRevision: revision, revision: revision + 1 });
      } finally { database.close(); }
    } finally { store.close(); }
    const reopened = await WebStore.open({ stateDir });
    try { expect(reopened.getThread(id!)).toMatchObject({ readRevision: revision! }); }
    finally { reopened.close(); }
  });

  it("defaults to the calling conversation and rejects foreign, unknown and invalid targets", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    try {
      store.replaceAgents([agent(), agent("agent-two")]);
      const origin = store.createThread("agent-one");
      const foreign = store.createThread("agent-two");
      const turn = store.beginTurn({ threadId: origin.id, text: "Clear the dot", attachmentIds: [] });
      const scope = { sourceId: "agent-one", threadId: origin.id, turnId: turn.turnId };
      let operation = 0;
      const run = (args: Record<string, unknown>) => store.consoleToolOperation(scope, {
        tool: "MarkConversationRead", args, operationId: `mark-read-operation-${String(++operation)}`,
      });
      expect(run({}).result).toEqual({ conversationId: origin.id, readRevision: store.getThread(origin.id)!.revision });
      for (const conversationId of [foreign.id, "missing-conversation"]) {
        expect(() => run({ conversationId })).toThrowError(expect.objectContaining({ code: "thread_not_found", status: 404 }));
      }
      expect(store.getThread(foreign.id)?.readRevision).toBe(0);
      for (const args of [{ conversationId: null }, { conversationId: "" }, { conversationId: 7 }, { all: true }, { sourceId: "agent-two" }]) {
        expect(() => run(args)).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      }
    } finally { store.close(); }
  });
});

describe("durable conversation markers", () => {
  async function fixture() {
    const root = await temporaryRoot();
    cleanup.push(root);
    let time = Date.parse("2026-09-16T08:00:00Z");
    const store = await WebStore.open({ stateDir: join(root, "state"), clock: () => new Date(time) });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    return { store, thread, setTime: (value: number) => { time = value; }, time };
  }

  it.each([0, 3_600_000, 3_600_001, -1])("only resumes after more than one hour (%s ms), using creation not update time", async (idle) => {
    const { store, thread, setTime, time } = await fixture();
    try {
      const first = store.beginTurn({ threadId: thread.id, text: "first", attachmentIds: [] });
      expect(transcriptMarkers(store, thread.id, "resumed")).toEqual([]);
      setTime(time + 100_000);
      store.completeTurn(first.turnId, "answer");
      setTime(time + idle);
      const next = store.beginTurn({ threadId: thread.id, text: "next", attachmentIds: [] });
      expect(transcriptMarkers(store, thread.id, "resumed")).toHaveLength(idle > 3_600_000 ? 1 : 0);
      if (idle > 3_600_000) {
        const rows = store.listMessagesPage(thread.id).messages;
        expect(rows.map((m) => m.role)).toEqual(["user", "assistant", "system", "user", "assistant"]);
        expect(rows[2]).toMatchObject({ turnId: next.turnId, createdAt: rows[3]!.createdAt, seq: 0,
          parts: [{ type: "conversation-marker", kind: "resumed", idleMs: idle, at: new Date(time + idle).toISOString() }] });
      }
    } finally { store.close(); }
  });

  it("freezes the undispatched marker window, excludes prior admission markers, and keeps rows out of excerpts/search", async () => {
    const { store, thread, setTime, time } = await fixture();
    try {
      const p = store.createProject({ sourceId: "agent-one", name: "Quizzacious", context: "" });
      store.patchThread(thread.id, { projectId: p.id });
      const first = store.beginTurn({ threadId: thread.id, text: "plain", attachmentIds: [], requestedModel: "A" });
      expect(store.conversationMarkersForTurn(first.turnId).map((m) => m.kind)).toEqual(["project"]);
      // Failed attachment preparation never stamps dispatch; the next attempt replays this marker.
      store.failTurn(first.turnId, { message: "attachment unavailable" });
      const retry = store.beginTurn({ threadId: thread.id, text: "retry", attachmentIds: [], requestedModel: "B" });
      expect(store.conversationMarkersForTurn(retry.turnId).map((m) => m.kind)).toEqual(["project", "model"]);
      store.markTurnDispatchStarted(retry.turnId);
      store.completeTurn(retry.turnId, "retained preview");
      setTime(time + 4_000_000);
      store.patchThread(thread.id, { projectId: null });
      expect(store.getThread(thread.id)?.lastMessagePreview).toBe("retained preview");
      expect(store.searchThreads({ sourceId: "agent-one", query: "Quizzacious" }).hits).toEqual([]);
      const next = store.beginTurn({ threadId: thread.id, text: "raw text", attachmentIds: [], requestedModel: "C" });
      expect(store.conversationMarkersForTurn(next.turnId).map((m) => m.kind)).toEqual(["project", "model", "resumed"]);
      expect(store.getMessage(next.userMessageId)?.parts).toEqual([{ type: "text", text: "raw text" }]);
      store.patchThread(thread.id, { projectId: p.id });
      expect(store.conversationMarkersForTurn(next.turnId).map((m) => m.kind)).toEqual(["project", "model", "resumed"]);
      store.markTurnDispatchStarted(next.turnId);
      store.completeTurn(next.turnId, "done");
      const wake = store.beginAssistantTurn({ threadId: thread.id, prompt: "wake" });
      expect(store.conversationMarkersForTurn(wake.turnId).map((m) => m.kind)).toEqual(["project"]);
    } finally { store.close(); }
  });

  it("orders project and admission markers through tied and regressed clocks with one-row backward paging", async () => {
    const { store, thread, setTime, time } = await fixture();
    try {
      const first = store.beginTurn({ threadId: thread.id, text: "one", attachmentIds: [], requestedModel: "A" });
      store.completeTurn(first.turnId, "answer");
      setTime(time - 60_000);
      const p = store.createProject({ sourceId: "agent-one", name: "P" });
      store.patchThread(thread.id, { projectId: p.id });
      const second = store.beginTurn({ threadId: thread.id, text: "two", attachmentIds: [], requestedModel: "B" });
      const expected = store.listMessagesPage(thread.id).messages;
      expect(expected.map((m) => m.role)).toEqual(["user", "assistant", "system", "system", "user", "assistant"]);
      expect(expected[3]?.turnId).toBe(second.turnId);
      expect(expected[2]?.parts[0]).toMatchObject({ at: new Date(time - 60_000).toISOString() });
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = store.listMessagesPage(thread.id, { limit: 1, ...(cursor === undefined ? {} : { before: cursor }) });
        ids.unshift(...page.messages.map((m) => m.id));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(ids).toEqual(expected.map((m) => m.id));
    } finally { store.close(); }
  });

  it("rolls back markers and notifications on complete-prefix overflow, and notifies only after commit", async () => {
    const { store, thread } = await fixture();
    try {
      const first = store.beginTurn({ threadId: thread.id, text: "one", attachmentIds: [], requestedModel: "A" });
      store.completeTurn(first.turnId, "answer");
      const seen: string[] = [];
      store.onConversationMarker = ({ messageId }) => {
        expect(store.getMessage(messageId)).toBeDefined();
        expect((store as unknown as { transactionDepth: number }).transactionDepth).toBe(0);
        seen.push(messageId);
      };
      expect(() => store.beginTurn({ threadId: thread.id, text: "x".repeat(200_000), attachmentIds: [], requestedModel: "B" }))
        .toThrowError(expect.objectContaining({ code: "turn_text_too_large" }));
      expect(seen).toEqual([]);
      expect(transcriptMarkers(store, thread.id, "model")).toEqual([]);
      expect(store.getThread(thread.id)?.runState.status).toBe("complete");
      store.beginTurn({ threadId: thread.id, text: "two", attachmentIds: [], requestedModel: "B" });
      expect(seen).toHaveLength(1);
    } finally { store.close(); }
  });

  it("does not roll back a committed marker when an observer throws, or leak it into the next transaction", async () => {
    const { store, thread } = await fixture();
    try {
      const project = store.createProject({ sourceId: "agent-one", name: "P" });
      store.onConversationMarker = () => { throw new Error("observer failed"); };
      expect(() => store.patchThread(thread.id, { projectId: project.id })).toThrow("observer failed");
      expect(store.getThread(thread.id)?.projectId).toBe(project.id);
      expect(transcriptMarkers(store, thread.id, "project")).toHaveLength(1);
      const seen = vi.fn();
      store.onConversationMarker = seen;
      store.patchThread(thread.id, { title: "renamed" });
      expect(seen).not.toHaveBeenCalled();
      store.patchThread(thread.id, { projectId: null });
      expect(seen).toHaveBeenCalledTimes(1);
    } finally { store.close(); }
  });

  it("never resumes assistant-only admissions or live-input sends during an active turn", async () => {
    const { store, thread, setTime, time } = await fixture();
    try {
      const first = store.beginTurn({ threadId: thread.id, text: "one", attachmentIds: [] });
      setTime(time + 8_000_000);
      store.reserveLiveInput(thread.id, "steer");
      expect(transcriptMarkers(store, thread.id, "resumed")).toEqual([]);
      store.completeTurn(first.turnId, "done");
      store.beginAssistantTurn({ threadId: thread.id, prompt: "wake" });
      expect(transcriptMarkers(store, thread.id, "resumed")).toEqual([]);
    } finally { store.close(); }
  });
});

describe("thread usage aggregation", () => {
  it("retains manual compaction slices through memoization and sequence invalidation", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    try {
      raw.prepare(`INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status)
        VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')`).run("fictional-answer", thread.id,
        JSON.stringify([{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 0.5 } }]), "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(0.5);
      const receipt = { status: "failed" as const, trigger: "manual" as const, operationId: "fictional-summary", accounting: {
        version: 2 as const, usageIncluded: false as const, requests: [{ requestId: "fictional-summary:1", model: "faux:summary", status: "rejected" as const,
          input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 1.25 }] } };
      store.recordManualCompaction(thread.id, receipt);
      store.recordManualCompaction(thread.id, receipt);
      store.recordManualCompaction(thread.id, { ...receipt, operationId: "fictional-local-rejection", accounting: {
        ...receipt.accounting, requests: [{ ...receipt.accounting.requests[0]!, requestId: "fictional-local:1", providerInvoked: false,
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }] } });
      for (let i = 0; i < 2; i += 1) {
        const usage = await store.threadUsage(thread.id);
        expect(usage.total.costUsd).toBe(1.75);
        expect(usage.compaction).toMatchObject({ requests: 1, costUsd: 1.25 });
      }
    } finally { raw.close(); store.close(); }
  });

  it("loads persisted subagent parts with extended or malformed optional usage", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    try {
      const insert = raw.prepare(`INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status)
        VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')`);
      const add = (id: string, usage: unknown) => insert.run(id, thread.id, JSON.stringify([{ type: "subagent",
        toolCallId: id, name: "helper", status: "complete", calls: [], usage }]),
        "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
      add("extended-usage", { input: 8, output: 2, cacheRead: 1, cacheWrite: 0, future: 99 });
      add("malformed-usage", { input: -2, output: 3, cacheRead: 0, cacheWrite: 0 });
      const parts = store.getThreadDetail(thread.id)!.messages.flatMap((message) => message.parts)
        .filter((part) => part.type === "subagent");
      expect(parts[0]?.usage).toEqual({ input: 8, output: 2, cacheRead: 1, cacheWrite: 0 });
      expect(parts[1]).not.toHaveProperty("usage");
      const aggregated = await store.threadUsage(thread.id);
      expect(aggregated.subagents).toMatchObject({ runs: 2, runsWithTokens: 1, tokensPartial: true });
      expect(aggregated.total).toMatchObject({ tokens: { input: 8, output: 2 }, tokensPartial: true });
    } finally { raw.close(); store.close(); }
  });
  it("counts all 90 rows, including suppressed and detached cards, then memoizes by seq and evicts", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    const memo = (store as unknown as { usageMemo: Map<string, unknown> }).usageMemo;
    try {
      const insert = raw.prepare(`INSERT INTO messages
        (id, thread_id, role, parts_json, created_at, updated_at, status)
        VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')`);
      for (let index = 0; index < 90; index++) {
        const parts = index === 0 ? [{ type: "process-job", job: { ...fakeProcessJob(), tool: "Agent", kind: "internal", instanceId: "child-one", childStillBusy: false,
          subagentProgress: { revision: 1, profile: "researcher", toolCalls: 0, failedCalls: 0, recent: [], costUsd: 3 },
        } }] : [{ type: "telemetry", event: "usage_update", data: {
          model: "atlas/standard", cumulativeUsd: 0.5,
          tokens: { input: 10, cacheRead: 2, cacheWrite: 1, output: 4 },
        } },
          ...(index === 1 ? [{ type: "telemetry", event: "cron_run", data: { silent: true } }] : [])];
        insert.run(`usage-${index}`, thread.id, JSON.stringify(parts), `2026-01-01T00:00:${String(index).padStart(2, "0")}Z`, "2026-01-01T00:02:00Z");
      }
      raw.prepare("UPDATE messages SET cron_suppressed = 1 WHERE id = 'usage-1'").run();
      expect(store.getMessage("usage-1")).toBeUndefined();
      expect(store.getThreadDetail(thread.id)?.messages).toHaveLength(30);
      vi.stubEnv("DEBUG", "web");
      const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
      const first = await store.threadUsage(thread.id);
      expect(debug).toHaveBeenCalledWith("web thread usage", expect.objectContaining({ messages: 90, misses: 90, parsedBytes: expect.any(Number), elapsedMs: expect.any(Number) }));
      debug.mockRestore();
      vi.stubEnv("DEBUG", "webpack");
      const unrelatedDebug = vi.spyOn(console, "debug").mockImplementation(() => {});
      await store.threadUsage(thread.id);
      expect(unrelatedDebug).not.toHaveBeenCalled();
      unrelatedDebug.mockRestore();
      vi.unstubAllEnvs();
      expect(first.total.costUsd).toBe(47.5);
      expect(first.total.tokens).toMatchObject({ input: 890, cacheRead: 178, cacheWrite: 89, output: 356 });
      expect(first.total.tokensPartial).toBe(true);
      expect(first.subagents?.costUsd).toBe(3);
      const row = raw.prepare("SELECT rowid FROM messages WHERE id = 'usage-1'").get() as { rowid: number };
      const key = `usage-1:${row.rowid}:0:complete`;
      const held = memo.get(key);
      const holder = store as unknown as { database: DatabaseSync };
      const database = holder.database;
      let partReads = 0;
      holder.database = new Proxy(database, { get(target, property) {
        if (property !== "prepare") return Reflect.get(target, property).bind(target) as unknown;
        return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("SELECT id, parts_json FROM messages")) return statement;
          return new Proxy(statement, { get(inner, method) {
            if (method !== "all") return Reflect.get(inner, method).bind(inner) as unknown;
            return (...args: unknown[]) => { partReads += 1; return inner.all(...args as string[]); };
          } });
        };
      } }) as DatabaseSync;
      try { await store.threadUsage(thread.id); }
      finally { holder.database = database; }
      expect(partReads).toBe(0);
      expect(memo.get(key)).toBe(held);
      raw.prepare("UPDATE messages SET seq = seq + 1, parts_json = ? WHERE id = 'usage-1'")
        .run(JSON.stringify([{ type: "telemetry", event: "usage_update", data: { cumulativeUsd: 1 } }]));
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(48);
      expect(memo.has(`usage-1:${row.rowid}:1:complete`)).toBe(true);
      for (let n = 0; n < 20_000; n++) memo.set(`eviction-${n}`, { main: {}, subagents: [] });
      const afterEviction = await store.threadUsage(thread.id);
      expect(afterEviction.total.costUsd).toBe(48);
      expect(memo.size).toBe(20_000);
      expect(memo.has("eviction-0")).toBe(false);
      await expect(store.threadUsage("unknown-thread")).rejects.toMatchObject({ code: "thread_not_found" });
    } finally { raw.close(); store.close(); }
  });
  it("keeps same-batch hits when misses precede them at LRU capacity, and does not reuse a reinserted id", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    const memo = (store as unknown as { usageMemo: Map<string, unknown> }).usageMemo;
    const insert = raw.prepare(`INSERT INTO messages
      (id, thread_id, role, parts_json, created_at, updated_at, status)
      VALUES (?, ?, 'assistant', ?, ?, ?, 'complete')`);
    const parts = (cost: number) => JSON.stringify([{ type: "telemetry", event: "usage_update", data: {
      model: "atlas/standard", cumulativeUsd: cost, tokens: { input: 10, output: 1 },
    } }]);
    try {
      for (let index = 0; index < 10; index++) {
        insert.run(`memo-${index}`, thread.id, parts(1), `2026-01-01T00:00:${String(index).padStart(2, "0")}Z`, "2026-01-01T00:01:00Z");
      }
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(10);
      for (let index = 0; index < 19_990; index++) memo.set(`other-${index}`, { main: {}, subagents: [] });
      expect(memo.size).toBe(20_000);
      for (let index = 0; index < 3; index++) {
        const row = raw.prepare("SELECT rowid FROM messages WHERE id = ?").get(`memo-${index}`) as { rowid: number };
        memo.delete(`memo-${index}:${row.rowid}:0:complete`);
      }
      for (let index = 0; index < 3; index++) memo.set(`refill-${index}`, { main: {}, subagents: [] });
      expect(memo.size).toBe(20_000);
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(10);
      const before = raw.prepare("SELECT rowid FROM messages WHERE id = 'memo-0'").get() as { rowid: number };
      raw.prepare("DELETE FROM messages WHERE id = 'memo-0'").run();
      // The same cron run keeps its ordering time: id, seq and created_at all recur.
      insert.run("memo-0", thread.id, parts(4), "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z");
      const after = raw.prepare("SELECT rowid FROM messages WHERE id = 'memo-0'").get() as { rowid: number };
      expect(after.rowid).not.toBe(before.rowid);
      expect((await store.threadUsage(thread.id)).total.costUsd).toBe(13);
    } finally { raw.close(); store.close(); }
  });

  it("rereads a memoized so-far receipt when only the message status settles", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const raw = new DatabaseSync(store.paths.database);
    try {
      raw.prepare(`INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status)
        VALUES ('so-far', ?, 'assistant', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'running')`)
        .run(thread.id, JSON.stringify([{ type: "telemetry", event: "usage_update", data: { type: "usage_update", model: "atlas/standard", provisional: true, cumulativeUsd: 0.4 } }]));
      expect((await store.threadUsage(thread.id)).total).toMatchObject({ costUsd: 0.4 });
      raw.prepare("UPDATE messages SET status = 'interrupted' WHERE id = 'so-far'").run();
      expect((await store.threadUsage(thread.id)).total).toMatchObject({ costUsd: null, knownCostUsd: 0.4 });
    } finally { raw.close(); store.close(); }
  });

  it("counts settled assistant turns even when none reported telemetry", async () => {
    const root = await temporaryRoot();
    cleanup.push(root);
    const store = await WebStore.open({ stateDir: join(root, "state") });
    try {
      store.replaceAgents([agent()]);
      const thread = store.createThread("agent-one");
      expect((await store.threadUsage(thread.id)).settledAssistantTurns).toBe(0);
      const turn = store.beginTurn({ threadId: thread.id, text: "Example prompt", attachmentIds: [] });
      expect((await store.threadUsage(thread.id)).settledAssistantTurns).toBe(0);
      store.completeTurn(turn.turnId, "Example answer");
      const usage = await store.threadUsage(thread.id);
      expect(usage).toMatchObject({ settledAssistantTurns: 1 });
      expect(usage.total).not.toHaveProperty("costUsd");
    } finally { store.close(); }
  });

});

describe("parent turn interruption ledger", () => {
  it("migrates an existing database and preserves generation-bound failed and startup-running turns once", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const running = store.createThread("agent-one");
    const interrupted = store.beginTurn({ threadId: running.id, text: "first", attachmentIds: [] });
    store.markTurnDispatchStarted(interrupted.turnId, "old-generation");
    const failedThread = store.createThread("agent-one");
    const failed = store.beginTurn({ threadId: failedThread.id, text: "second", attachmentIds: [] });
    store.markTurnDispatchStarted(failed.turnId, "old-generation");
    store.failTurn(failed.turnId, { message: "terminated", code: "agent_connection_lost" });
    const legacyThread = store.createThread("agent-one");
    const legacy = store.beginTurn({ threadId: legacyThread.id, text: "legacy", attachmentIds: [] });
    store.markTurnDispatchStarted(legacy.turnId);
    store.failTurn(legacy.turnId, { message: "terminated" });
    const cancelledThread = store.createThread("agent-one");
    const cancelled = store.beginTurn({ threadId: cancelledThread.id, text: "stop", attachmentIds: [] });
    store.markTurnDispatchStarted(cancelled.turnId, "old-generation");
    store.recordCancelOrigin(cancelled.turnId, "user-stop");
    store.failTurn(cancelled.turnId, { message: "terminated", cancelled: true });
    store.close();
    const raw = new DatabaseSync(join(stateDir, "state.sqlite"));
    raw.exec("DROP TABLE parent_turn_interruptions; ALTER TABLE turns DROP COLUMN web_recovery_generation_confirmed_at; ALTER TABLE turns DROP COLUMN dispatch_generation; PRAGMA user_version = 38;");
    // The pre-migration schema has no marker; only newly dispatched turns can be proven.
    raw.close();
    const migrated = await WebStore.open({ stateDir });
    try {
      expect(pendingParentInterruptions(migrated, "agent-one")).toEqual([]);
      migrated.markTurnDispatchStarted(interrupted.turnId, "old-generation");
      migrated.markTurnDispatchStarted(failed.turnId, "old-generation");
      migrated.markTurnDispatchStarted(cancelled.turnId, "old-generation");
      expect(migrated.reconcileParentInterruptions("agent-one", "new-generation")).toHaveLength(2);
      expect(migrated.reconcileParentInterruptions("agent-one", "new-generation")).toEqual([]);
      expect(pendingParentInterruptions(migrated, "agent-one").map((row) => row.turnId))
        .toEqual(expect.arrayContaining([
          interrupted.turnId, failed.turnId,
        ]));
      expect(migrated.getThreadDetail(running.id)?.messages.at(-1)?.parts)
        .toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("AgentManage inspect") })]));
      expect(pendingParentInterruptions(migrated, "agent-one")).toHaveLength(2);
      const next = migrated.beginTurn({ threadId: failedThread.id, text: "Fictional explicit request", attachmentIds: [] });
      expect(migrated.markTurnDispatchStarted(next.turnId, "new-generation", true)).toContain("The turn was not replayed");
      expect(migrated.markTurnDispatchStarted(next.turnId, "new-generation", true)).toBe("");
      expect(pendingParentInterruptions(migrated, "agent-one")).toHaveLength(1);
      expect(migrated.getThreadDetail(legacyThread.id)?.messages).toHaveLength(2);
    } finally { migrated.close(); }
  });
});

describe("persisted interruption advisory boundary", () => {
  it("retains one notice after reopen and carries advisory context without expiry", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    let now = new Date("2026-09-01T09:00:00.000Z");
    const store = await WebStore.open({ stateDir, clock: () => now });
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "question", attachmentIds: [] });
    store.markTurnDispatchStarted(turn.turnId, "generation-a");
    store.failTurn(turn.turnId, { message: "terminated", code: "agent_connection_lost" });
    store.close();
    const reopened = await WebStore.open({ stateDir, clock: () => now });
    try {
      expect(reopened.reconcileParentInterruptions("agent-one", "generation-b")).toHaveLength(1);
      expect(reopened.reconcileParentInterruptions("agent-one", "generation-c")).toEqual([]);
      expect(pendingParentInterruptions(reopened, "agent-one")).toHaveLength(1);
      now = new Date(now.getTime() + 24 * 60 * 60_000);
      expect(pendingParentInterruptions(reopened, "agent-one")).toHaveLength(1);
      const next = reopened.beginTurn({ threadId: thread.id, text: "Fictional next request", attachmentIds: [] });
      expect(reopened.markTurnDispatchStarted(next.turnId, "generation-c", true)).toContain("The turn was not replayed");
      expect(reopened.markTurnDispatchStarted(next.turnId, "generation-c", true)).toBe("");
      expect(pendingParentInterruptions(reopened, "agent-one")).toEqual([]);
    } finally { reopened.close(); }
  });
});

describe("web startup versus agent process loss", () => {
  it("does not retro-classify a web-crashed turn after first observing its original agent generation", async () => {
    const root = await temporaryRoot(); cleanup.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]);
    const same = store.createThread("agent-one");
    const sameTurn = store.beginTurn({ threadId: same.id, text: "request", attachmentIds: [] });
    store.markTurnDispatchStarted(sameTurn.turnId, "generation-a");
    const changed = store.createThread("agent-one");
    const changedTurn = store.beginTurn({ threadId: changed.id, text: "request", attachmentIds: [] });
    store.markTurnDispatchStarted(changedTurn.turnId, "generation-b");
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.turnStatus(sameTurn.turnId)).toBe("interrupted");
      expect(reopened.reconcileParentInterruptions("agent-one", "generation-a"))
        .toEqual([expect.objectContaining({ turnId: changedTurn.turnId })]);
      expect(reopened.reconcileParentInterruptions("agent-one", "generation-c")).toEqual([]);
      expect(reopened.getThreadDetail(same.id)?.messages.some((message) => message.parts.some((part) =>
        part.type === "text" && part.text.includes("AgentManage inspect")))).toBe(false);
      const db = new DatabaseSync(reopened.paths.database);
      try {
        expect(db.prepare("SELECT dispatch_generation, web_recovery_generation_confirmed_at FROM turns WHERE id = ?")
          .get(sameTurn.turnId)).toMatchObject({
            dispatch_generation: "generation-a", web_recovery_generation_confirmed_at: expect.any(String),
          });
      } finally { db.close(); }
    } finally { reopened.close(); }
  });
});

describe("nullable 1M context selection", () => {
  it("persists false, copies defaults only into future threads and fences adoption", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state");
    let store = await WebStore.open({ stateDir });
    const ref = "openai-codex:gpt-6.1-sol";
    store.replaceAgents([{ ...agent(), defaultModel: ref, models: [ref], modelOptions: { [ref]: { supportsContext1M: true, context1M: false } } }]);
    const old = store.createThread("agent-one");
    store.setAgentRunOverride("agent-one", { model: null, effort: null, context1M: true });
    const future = store.createThread("agent-one");
    expect(future.runContext1M).toBe(true);
    expect(store.getThread(old.id)?.runContext1M).toBeUndefined();
    store.setAgentRunOverride("agent-one", { model: null, effort: null, context1M: false });
    const off = store.createThread("agent-one");
    expect(off.runContext1M).toBe(false);
    expect(store.patchThreadIfRunConfigUnset(off.id, { context1M: true }).applied).toBe(false);
    expect(store.patchThreadIfRunConfigUnset(old.id, { context1M: false }).applied).toBe(true);
    store.close(); store = await WebStore.open({ stateDir });
    expect(store.getThread(future.id)?.runContext1M).toBe(true);
    expect(store.getThread(off.id)?.runContext1M).toBe(false);
    expect(store.getAgent("agent-one")?.runSettings.effective).toMatchObject({ context1M: false, context1MSource: "override" });
    store.patchThread(off.id, { context1M: null });
    expect(store.getThread(off.id)?.runContext1M).toBeUndefined();
    store.clearAgentRunOverride("agent-one");
    expect(store.getAgent("agent-one")?.runSettings.override).toBeNull();
    expect(store.getAgent("agent-one")?.runSettings.effective).toMatchObject({ context1M: false, context1MSource: "config" });
    store.close();
  });
  it("retains explicit false in the active and queued turn selection", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") }); store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "synthetic question", attachmentIds: [], context1M: false });
    expect(turn.thread.runState.context1M).toBe(false);
    store.patchThread(thread.id, { context1M: true });
    store.reserveLiveInput(thread.id, "synthetic follow-up");
    const db = (store as unknown as { database: DatabaseSync }).database;
    expect(db.prepare("SELECT context_1m FROM live_inputs WHERE thread_id = ?").get(thread.id)).toMatchObject({ context_1m: 0 });
    store.close();
  });
});

describe("wake attempt reconciliation", () => {
  it("migrates legacy reservations fail-closed and atomically fences every stale writer", async () => {
    const base = await temporaryRoot(); cleanup.push(base);
    const stateDir = join(base, "state"); const store = await WebStore.open({ stateDir });
    store.replaceAgents([agent()]); const thread = store.createThread("agent-one");
    const job = fakeProcessJob({ conversationId: `web:${thread.id}` });
    const input = { sourceId: "agent-one", threadId: thread.id, jobId: job.jobId, deliveryKey: job.wake.deliveryKey };
    const old = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; const next = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    store.upsertProcessJobCard({ ...input, processJob: job });
    expect(store.reserveProcessJobWake(input)).toEqual({ kind: "new" }); store.close();
    // Exercise the actual schema-42 -> 43 nullable migration, not a fresh row.
    const database = new DatabaseSync(join(stateDir, "state.sqlite"));
    database.exec("ALTER TABLE process_job_wake_deliveries DROP COLUMN attempt_token; PRAGMA user_version=42"); database.close();
    const reopened = await WebStore.open({ stateDir });
    const proof = { version: 1 as const, token: next, notCrossed: [old] };
    expect(reopened.reserveProcessJobWake({ ...input, wakeRecovery: proof })).toEqual({ kind: "uncertain" });
    expect(reopened.abandonProcessJobWake(input)).toBe(true);
    expect(reopened.reserveProcessJobWake({ ...input, wakeRecovery: { version: 1, token: old, notCrossed: [] } })).toEqual({ kind: "new" });
    expect(reopened.reserveProcessJobWake({ ...input, wakeRecovery: { ...proof, notCrossed: [] } })).toEqual({ kind: "uncertain" });
    expect(reopened.reserveProcessJobWake({ ...input, wakeRecovery: proof })).toEqual({ kind: "new" });
    expect(reopened.ownsProcessJobWake(input.deliveryKey, old)).toBe(false);
    expect(reopened.abandonProcessJobWake({ ...input, attemptToken: old })).toBe(false);
    expect(() => reopened.completeProcessJobWake({ ...input, attemptToken: old, disposition: "follow_up" })).toThrow();
    const started = reopened.beginAssistantTurn({ threadId: thread.id, prompt: "Inspect child", processJobWakeAttempt: next,
      processJobWake: { jobId: job.jobId, deliveryKey: job.wake.deliveryKey, disposition: "follow_up" } });
    expect(() => reopened.associateProcessJobWakeTurn(input.deliveryKey, started.turnId, true, old)).toThrow();
    reopened.releaseProcessJobWakeTurn(input.deliveryKey, started.turnId, old);
    reopened.completeProcessJobWake({ ...input, attemptToken: next, disposition: "follow_up", turnId: started.turnId });
    expect(reopened.reserveProcessJobWake({ ...input, wakeRecovery: proof })).toEqual({ kind: "completed", disposition: "follow_up" });
    reopened.close();
  });
});

it("uses stored interruption markers, not quoted notice text, including user Stop", async () => {
  const base = await temporaryRoot(); cleanup.push(base);
  let store = await WebStore.open({ stateDir: join(base, "state") });
  try {
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const quoted = store.beginTurn({ threadId: thread.id, text: "Fictional task", attachmentIds: [] });
    store.applyStreamFrames(quoted.turnId, [{ kind: "append", delta: INTERRUPTED_QUESTION_NOTE }]);
    store.failTurn(quoted.turnId, { message: "Stopped", cancelled: true });
    expect(store.parentInterruptionNotes(quoted.turnId).questionInterrupted).toBe(false);
    const interrupted = store.beginTurn({ threadId: thread.id, text: "Fictional question", attachmentIds: [] });
    store.applyStreamFrames(interrupted.turnId, [
      { kind: "append", delta: INTERRUPTED_QUESTION_NOTE },
      { kind: "event", event: { type: "tool_call_started", id: "fictional-ask", name: "AskUser", arguments: { message: "Which option?" } } },
    ]);
    store.failTurn(interrupted.turnId, { message: "Stopped", cancelled: true });
    expect(store.parentInterruptionNotes(interrupted.turnId).questionInterrupted).toBe(true);
    const parts = store.getMessage(interrupted.assistantMessageId)!.parts;
    expect(parts.filter((part) => part.type === "text" && part.interruptedQuestion)).toEqual([
      { type: "text", text: INTERRUPTED_QUESTION_NOTE, interruptedQuestion: true },
    ]);
    expect(parts.find((part) => part.type === "tool-call")).toMatchObject({ status: "failed" });
    store.close(); store = await WebStore.open({ stateDir: join(base, "state") });
    expect(store.parentInterruptionNotes(interrupted.turnId).questionInterrupted).toBe(true);
    expect(store.parentInterruptionNotes(quoted.turnId).questionInterrupted).toBe(false);
  } finally { store.close(); }
});

it("opens shipped interruption rows without repeating attempted wakes, and carries expired context once", async () => {
  const root = await temporaryRoot(); cleanup.push(root); const stateDir = join(root, "state");
  const store = await WebStore.open({ stateDir }); store.replaceAgents([agent()]);
  const rows = ["attempted", "expired"].map((state) => {
    const thread = store.createThread("agent-one");
    const turn = store.beginTurn({ threadId: thread.id, text: "Fictional interrupted request", attachmentIds: [] });
    store.markTurnDispatchStarted(turn.turnId, "fictional-old-generation");
    store.failTurn(turn.turnId, { message: "Fictional process loss", code: "agent_connection_lost" });
    return { state, thread, turn };
  });
  store.reconcileParentInterruptions("agent-one", "fictional-new-generation");
  const path = store.paths.database; store.close();
  const legacy = new DatabaseSync(path);
  for (const row of rows) legacy.prepare("UPDATE parent_turn_interruptions SET state = ?, deadline = '2000-01-01T00:00:00.000Z' WHERE turn_id = ?").run(row.state, row.turn.turnId);
  legacy.close();
  const reopened = await WebStore.open({ stateDir });
  try {
    expect(reopened.reconcileParentInterruptions("agent-one", "fictional-new-generation")).toEqual([]);
    expect(pendingParentInterruptions(reopened, "agent-one")).toHaveLength(1);
    for (const row of rows) {
      const next = reopened.beginTurn({ threadId: row.thread.id, text: "Fictional explicit answer", attachmentIds: [] });
      const context = reopened.markTurnDispatchStarted(next.turnId, "fictional-new-generation", true);
      if (row.state === "expired") expect(context).toContain("The turn was not replayed"); else expect(context).toBe("");
      expect(reopened.markTurnDispatchStarted(next.turnId, "fictional-new-generation", true)).toBe("");
    }
    const database = new DatabaseSync(path, { readOnly: true });
    try { expect(database.prepare("SELECT state FROM parent_turn_interruptions ORDER BY state").all()).toEqual([{ state: "attempted" }, { state: "completed" }]); }
    finally { database.close(); }
  } finally { reopened.close(); }
});

describe("ReadConversation scoped prose", () => {
  const at = "2001-01-01T00:00:00.000Z";
  async function fixture() {
    const base = await temporaryRoot(); cleanup.push(base);
    const store = await WebStore.open({ stateDir: join(base, "state") });
    store.replaceAgents([agent(), agent("agent-two")]);
    const thread = store.createThread("agent-one");
    const origin = store.createThread("agent-one");
    const active = store.beginTurn({ threadId: origin.id, text: "Find the sketch", attachmentIds: [] });
    const scope = { sourceId: "agent-one", threadId: origin.id, turnId: active.turnId, readConversation: true as const };
    type Page = { messages: { id: string; text: string; offset: number; textCursor?: string }[]; olderCursor?: string; newerCursor?: string; scanLimited?: true };
    const read = (args: Record<string, unknown> = {}, from = scope) => store.consoleToolOperation(from, {
      operationId: "fixture-read-conversation", tool: "ReadConversation", args: { conversationId: thread.id, ...args },
    }).result as Page;
    const say = (text: string, answer: string, threadId = thread.id) => {
      const turn = store.beginTurn({ threadId, text, attachmentIds: [] });
      store.completeTurn(turn.turnId, answer);
      return turn;
    };
    return { store, thread, active, read, say, scope };
  }

  it("returns archived owner and wake prose, never other parts, attachment metadata or unprovenanced rows", async () => {
    const { store, thread, read, say, scope } = await fixture();
    const raw = new DatabaseSync(store.paths.database);
    try {
      const first = say("Draft the sketch", "First answer");
      const upload = store.createUpload({ name: "FILE_SENTINEL.png", contentType: "image/png", kind: "image", declaredSize: 5 });
      await writeFile(store.attachmentPath(upload), "asset", { mode: 0o600 });
      store.markUploadComplete(upload.id, 5);
      const voiceText = 'Audio transcript 1 ("voice.webm"):\nUse the blue tile.';
      const owner = store.beginTurn({ threadId: thread.id, text: voiceText, attachmentIds: [upload.id],
        quote: { messageId: first.assistantMessageId, text: "QUOTE_SENTINEL" } });
      store.completeTurn(owner.turnId, "Second answer");
      const wake = store.beginAssistantTurn({ threadId: thread.id, prompt: "PROMPT_SENTINEL",
        scheduledWake: { type: "scheduled-wake", occurrenceId: "fictional-wake", scheduledAt: at, firedAt: at,
          timezone: "UTC", message: "WAKE_SENTINEL" } });
      store.completeTurn(wake.turnId, "Mosaic confirmed by the morning check.");
      const put = raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?");
      const ownerParts = raw.prepare("SELECT parts_json FROM messages WHERE id = ?").get(owner.userMessageId)!.parts_json as string;
      put.run(JSON.stringify([...JSON.parse(ownerParts),
        { type: "telemetry", event: "fixture-adornment", data: "NONPROSE_SENTINEL" }]), owner.userMessageId);
      put.run(JSON.stringify([...store.getThreadDetail(thread.id)!.messages.find(m => m.id === wake.assistantMessageId)!.parts,
        { type: "process-job-wake", jobId: "JOB_SENTINEL", deliveryKey: "DELIVERY_SENTINEL", disposition: "follow_up" },
        { type: "tool-call", toolCallId: "tool-fixture", toolName: "Read", result: "RESULT_SENTINEL", status: "complete" },
        { type: "reasoning", text: "REASONING_SENTINEL" }, { type: "text", text: "NOTE_SENTINEL", interruptedQuestion: true }]), wake.assistantMessageId);
      raw.prepare(`INSERT INTO messages (id, thread_id, role, parts_json, created_at, updated_at, status)
        VALUES ('imported-fixture', ?, 'assistant', ?, ?, ?, 'complete')`)
        .run(thread.id, JSON.stringify([{ type: "text", text: "IMPORT_SENTINEL" }]), at, at);
      store.recordManualCompaction(thread.id, { status: "failed", trigger: "manual", operationId: "fictional-compaction" });
      const running = store.beginTurn({ threadId: thread.id, text: "RUNNING_SENTINEL", attachmentIds: [] });
      expect(JSON.stringify(read({ limit: 8 }))).not.toContain("RUNNING_SENTINEL");
      store.interruptTurn(running.turnId);
      store.patchThread(thread.id, { archived: true });
      const before = store.getThread(thread.id);
      const page = read({ limit: 8 });
      expect(page.messages).toHaveLength(5);
      expect(page.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: owner.userMessageId, role: "user", origin: "owner", text: voiceText, omittedParts: 3 }),
        expect.objectContaining({ id: owner.assistantMessageId, role: "assistant", origin: "owner", text: "Second answer" }),
        expect.objectContaining({ id: wake.assistantMessageId, role: "assistant", origin: "wake", text: "Mosaic confirmed by the morning check.", omittedParts: expect.any(Number) }),
      ]));
      expect(JSON.stringify(page)).not.toContain("_SENTINEL");
      const search = store.consoleToolOperation(scope, { operationId: "fixture-search-conversation", tool: "SearchConversations", args: { query: "mosaic" } });
      expect(search.result).toMatchObject({ conversations: [{ id: thread.id, readAnchorMessageId: wake.assistantMessageId }] });
      expect(read({ anchorMessageId: wake.assistantMessageId, limit: 1 }).messages).toMatchObject([{ id: wake.assistantMessageId, origin: "wake" }]);
      expect(raw.prepare("SELECT count(*) AS n FROM console_tool_operations").get()).toEqual({ n: 0 });
      expect(store.getThread(thread.id)).toEqual(before);
      expect(() => store.consoleToolOperation({ kind: "external", channel: "telegram", sourceId: scope.sourceId,
        turnKey: "fixture-external-turn", pid: 123 }, { operationId: "fixture-external-read", tool: "ReadConversation",
        args: { conversationId: thread.id } })).toThrowError(expect.objectContaining({ code: "console_tool_unavailable" }));
      raw.prepare("UPDATE threads SET trigger_kind = 'cron' WHERE id = ?").run(thread.id);
      expect(() => read()).toThrowError(expect.objectContaining({ code: "thread_not_found" }));
    } finally { raw.close(); store.close(); }
  });

  it("shows applied steer prose and omits delivery telemetry and unconsumed inputs", async () => {
    const { store, thread, read } = await fixture();
    try {
      const turn = store.beginTurn({ threadId: thread.id, text: "Start a draft", attachmentIds: [] });
      const applied = store.reserveLiveInput(thread.id, "Use the smaller frame");
      store.markLiveInputApplied(applied.input.id);
      store.reserveLiveInput(thread.id, "PENDING_SENTINEL");
      store.completeTurn(turn.turnId, "The draft fits.");
      const page = read({ limit: 8 });
      expect(page.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: applied.message.id, role: "user", origin: "owner", text: "Use the smaller frame", omittedParts: 1 }),
      ]));
      expect(JSON.stringify(page)).not.toContain("PENDING_SENTINEL");
    } finally { store.close(); }
  });

  function seedSparseRange(raw: DatabaseSync, threadId: string, count: number) {
    // Cheap candidate checks pass, but assistant-only turns with no wake or
    // owner provenance fail at the expensive admission step.
    raw.exec("BEGIN");
    const turn = raw.prepare(`INSERT INTO turns (id, thread_id, status, text, assistant_message_id, started_at, finished_at)
      VALUES (?, ?, 'complete', '', ?, ?, ?)`);
    const message = raw.prepare(`INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status)
      VALUES (?, ?, ?, 'assistant', '[{"type":"text","text":"INELIGIBLE_SENTINEL"}]', ?, ?, 'complete')`);
    for (let i = 1; i <= count; i++) {
      const created = new Date(Date.parse(at) + i * 1000).toISOString();
      const turnId = randomUUID(), id = randomUUID();
      turn.run(turnId, threadId, id, created, created);
      message.run(id, threadId, turnId, created, created);
    }
    raw.exec("COMMIT");
  }

  it("fills a page past multiple batches of ineligible keys", async () => {
    const { store, thread, read, say } = await fixture();
    const raw = new DatabaseSync(store.paths.database);
    try {
      const original = say("Early question", "Early answer");
      raw.prepare("UPDATE turns SET started_at = ? WHERE id = ?").run(at, original.turnId);
      seedSparseRange(raw, thread.id, 48);
      const page = read();
      expect(page.messages.map(m => m.text)).toEqual(["Early question", "Early answer"]);
      expect(page).not.toHaveProperty("scanLimited");
      expect(page).not.toHaveProperty("olderCursor");
    } finally { raw.close(); store.close(); }
  });

  it("resumes from capped sparse pages without skipping evidence, even through an empty page", async () => {
    const { store, thread, read, say } = await fixture();
    const raw = new DatabaseSync(store.paths.database);
    try {
      const original = say("Early question", "Early answer");
      raw.prepare("UPDATE turns SET started_at = ? WHERE id = ?").run(at, original.turnId);
      seedSparseRange(raw, thread.id, 270);
      const late = store.beginAssistantTurn({ threadId: thread.id, prompt: "Check the sketch",
        scheduledWake: { type: "scheduled-wake", occurrenceId: "fixture-wake", scheduledAt: at, firedAt: at, timezone: "UTC" } });
      store.completeTurn(late.turnId, "Latest answer");
      const first = read();
      expect(first).toMatchObject({ messages: [{ text: "Latest answer" }], scanLimited: true, olderCursor: expect.any(String) });
      const gap = read({ cursor: first.olderCursor });
      expect(gap).toMatchObject({ messages: [], scanLimited: true, olderCursor: expect.any(String) });
      expect(gap.olderCursor).not.toBe(first.olderCursor);
      const oldest = read({ cursor: gap.olderCursor });
      expect(oldest.messages.map(m => m.text)).toEqual(["Early question", "Early answer"]);
      expect(oldest.olderCursor).toBeUndefined();
      expect(oldest.newerCursor).toBeTypeOf("string");
      const later = [];
      for (let cursor = oldest.newerCursor, pages = 0; cursor; pages++) {
        expect(pages).toBeLessThan(4);
        const page = read({ cursor });
        later.push(...page.messages.map(m => m.text));
        cursor = page.newerCursor;
      }
      expect(later).toEqual(["Latest answer"]);
    } finally { raw.close(); store.close(); }
  });

  it("pages tied keys in both directions and refuses foreign targets, anchors and cursors", async () => {
    const { store, thread, read, active, say, scope } = await fixture();
    const raw = new DatabaseSync(store.paths.database);
    try {
      const first = say("On the workbench", "Keep the sketch");
      say("What about the color?", "Blue tile");
      const last = say("Anything else?", "No further edits");
      // Make creation and turn timestamps identical; role and storage tie-breaks still make progress.
      raw.prepare("UPDATE turns SET started_at = ? WHERE thread_id = ?").run(at, thread.id);
      raw.prepare("UPDATE messages SET created_at = ? WHERE thread_id = ?").run(at, thread.id);
      const order = store.getThreadDetail(thread.id)!.messages.filter(m => m.role !== "system").map(m => m.id);
      const anchor = read({ anchorMessageId: first.assistantMessageId, limit: 1 });
      expect(anchor.messages.map(m => m.id)).toEqual([first.assistantMessageId]);
      expect(anchor).toMatchObject({ olderCursor: expect.any(String), newerCursor: expect.any(String) });
      const older = [];
      for (let cursor = anchor.olderCursor; cursor;) {
        const page = read({ cursor }); older.unshift(...page.messages.map(m => m.id)); cursor = page.olderCursor;
        expect(older.length).toBeLessThan(order.length);
      }
      const newer = [];
      for (let cursor = anchor.newerCursor; cursor;) {
        const page = read({ cursor }); newer.push(...page.messages.map(m => m.id)); cursor = page.newerCursor;
        expect(newer.length).toBeLessThan(order.length);
      }
      expect([...older, first.assistantMessageId, ...newer]).toEqual(order);
      expect(read({ limit: 1 }).messages.map(m => m.id)).toEqual([last.assistantMessageId]);
      expect(read({ limit: 8 }).messages.map(m => m.id)).toEqual(order);
      expect(read({ limit: 8 })).not.toHaveProperty("olderCursor");
      const other = store.createThread("agent-one");
      const foreign = store.createThread("agent-two");
      say("Another agent", "FOREIGN_SENTINEL", foreign.id);
      const webhook = store.createThread("agent-one");
      raw.prepare("UPDATE threads SET trigger_kind = 'webhook' WHERE id = ?").run(webhook.id);
      for (const id of [scope.threadId, foreign.id, webhook.id, "00000000-0000-4000-8000-000000000001", `web:${thread.id}`]) {
        expect(() => read({ conversationId: id })).toThrowError(expect.objectContaining({ code: "thread_not_found" }));
      }
      expect(() => read({ anchorMessageId: active.userMessageId })).toThrowError(expect.objectContaining({ code: "conversation_anchor_unavailable" }));
      for (const args of [{ conversationId: other.id, cursor: anchor.olderCursor }, { cursor: "bad" },
        { cursor: anchor.olderCursor, limit: 1 }, { cursor: anchor.olderCursor, anchorMessageId: active.userMessageId }]) {
        expect(() => read(args)).toThrowError(expect.objectContaining({ code: "invalid_conversation_cursor" }));
      }
      expect(() => read({ limit: 9 })).toThrowError(expect.objectContaining({ code: "invalid_console_tool" }));
      const next = store.beginTurn({ threadId: other.id, text: "Another owner request", attachmentIds: [] });
      expect(() => read({ cursor: anchor.olderCursor }, { ...scope, threadId: other.id, turnId: next.turnId }))
        .toThrowError(expect.objectContaining({ code: "invalid_conversation_cursor" }));
      store.patchThread(thread.id, { archived: true });
      await store.deleteArchivedThread(thread.id);
      expect(() => read({ cursor: anchor.olderCursor })).toThrowError(expect.objectContaining({ code: "thread_not_found" }));
    } finally { raw.close(); store.close(); }
  });

  it("bounds escaped UTF-8 bytes, resumes an exact long message, and excludes oversized source rows", async () => {
    const { store, thread, read, say } = await fixture();
    const raw = new DatabaseSync(store.paths.database);
    try {
      const contents = "\0".repeat(8191) + "🌿" + "é".repeat(5000);
      const first = say("Start with a long answer", contents);
      const oversized = say("A valid user prompt", "Answer to omit");
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify([
        { type: "text", text: "OVERSIZE_SENTINEL" }, { type: "tool-call", result: "x".repeat(2 * 1024 * 1024) },
      ]), oversized.assistantMessageId);
      const anchored = read({ anchorMessageId: first.assistantMessageId });
      expect(anchored.messages.map(m => m.id)).toEqual([first.assistantMessageId]);
      expect(anchored.messages[0]?.text).toBe("\0".repeat(8191));
      expect(Buffer.byteLength(JSON.stringify({ result: anchored }))).toBeLessThan(64 * 1024);
      let restored = "";
      for (let message = anchored.messages[0]; message;) {
        expect(message.offset).toBe(Buffer.byteLength(restored));
        expect(Buffer.byteLength(message.text)).toBeLessThanOrEqual(8192);
        restored += message.text;
        expect(restored.length).toBeLessThanOrEqual(contents.length);
        message = message.textCursor === undefined ? undefined : read({ cursor: message.textCursor }).messages[0];
      }
      expect(restored).toBe(contents);
      expect(read({ cursor: anchored.newerCursor }).messages.map(m => m.text)).toEqual(["A valid user prompt"]);
      expect(read({ cursor: anchored.olderCursor }).messages.map(m => m.text)).toEqual(["Start with a long answer"]);
      expect(() => read({ anchorMessageId: oversized.assistantMessageId })).toThrowError(expect.objectContaining({ code: "conversation_anchor_unavailable" }));
      raw.prepare("UPDATE messages SET parts_json = ? WHERE id = ?").run(JSON.stringify([{ type: "text", text: "Changed" }]), first.assistantMessageId);
      expect(() => read({ cursor: anchored.messages[0]?.textCursor })).toThrowError(expect.objectContaining({ code: "invalid_conversation_cursor" }));
      expect(JSON.stringify(read({ conversationId: thread.id, limit: 8 }))).not.toContain("OVERSIZE_SENTINEL");
    } finally { raw.close(); store.close(); }
  });
});

it("merges stripped steps by id and status but treats an activity window as authoritative", async () => {
  const root = await temporaryRoot(); cleanup.push(root);
  const store = await WebStore.open({ stateDir: join(root, "state") });
  try {
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const job = { ...fakeProcessJob({ conversationId: `web:${thread.id}` }), kind: "internal", tool: "Agent", instanceId: "helper", childStillBusy: true } as const;
    const write = (subagentProgress: import("@mono-agent/contracts").ProcessJobSubagentProgress) => {
      const { messageId } = store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, deliveryKey: job.wake.deliveryKey,
        processJob: { ...job, subagentProgress } });
      const part = store.getMessage(messageId)?.parts[0];
      if (part?.type !== "process-job" || part.job.kind !== "internal") throw new Error("Missing card");
      return part.job.subagentProgress;
    };
    const step = JSON.parse(await readFile(new URL("./fixtures/subagent-step-merge.json", import.meta.url), "utf8"));
    const base = { profile: "helper", toolCalls: 3, failedCalls: 1, recent: [
      { id: "one", toolName: "Read", status: "failed" }, { id: step.base.id, toolName: "Activity", status: "running" },
      { id: "three", toolName: "Edit", status: "complete" },
    ] } as const;
    const rich = [{ ...base.recent[0], argsSummary: "orbit.txt", resultPreview: "absent file" },
      step.activity,
      { ...base.recent[2], resultPreview: "updated", diffExcerpt: "+ orbit" }];
    write({ ...base, revision: 1, recent: rich, thoughtsTruncated: true,
      thoughts: [{ id: "t", text: "Observing", status: "running", revision: 1, afterTools: 3 }] });
    expect(write({ ...base, revision: 2 })?.recent).toEqual(rich);
    const next = { ...base, revision: 3, toolCalls: 4, failedCalls: 2, recent: [
      { ...base.recent[0], status: "complete" }, step.base,
      { ...base.recent[2], status: "failed" }, { id: "four", toolName: "Read", status: "running" },
    ] } as const;
    const retained = write(next);
    expect(retained?.thoughts?.[0]?.status).toBe("complete");
    expect(retained?.recent).toEqual([{ ...next.recent[0], argsSummary: "orbit.txt" },
      step.expected, next.recent[2], next.recent[3]]);
    expect(write({ ...next, revision: 4, thoughts: [] })).toEqual({ ...next, revision: 4, thoughts: [] });
  } finally { store.close(); }
});

it.each([[5, 0], [13, 0], [13, 1]])("fills missing terminal usage at ledger revision %i and %i calls without rolling back live activity", async (revision, toolCalls) => {
  const root = await temporaryRoot(); cleanup.push(root);
  const store = await WebStore.open({ stateDir: join(root, "state") });
  try {
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const write = (subagentProgress: import("@mono-agent/contracts").ProcessJobSubagentProgress, state: "running" | "interrupted") => {
      const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state });
      const { messageId } = store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, deliveryKey: job.wake.deliveryKey,
        processJob: { ...job, kind: "internal", tool: "Agent", instanceId: "helper", childStillBusy: state === "running", subagentProgress } });
      const part = store.getMessage(messageId)?.parts[0];
      if (part?.type !== "process-job" || part.job.kind !== "internal") throw new Error("Missing card");
      return part.job.subagentProgress;
    };
    const recent = [{ id: "one", toolName: "Read", status: "complete" as const }];
    const ledger = { profile: "helper", revision: 4, toolCalls, failedCalls: 0, recent: recent.slice(0, toolCalls) };
    const live = { ...ledger, revision: 12, toolCalls: 1, recent,
      thoughts: [{ id: "note", revision: 1, afterTools: 1, text: "Reviewing", status: "running" as const }] };
    write({ ...live, costUsd: null }, "running");
    expect(store.listUnsettledProcessJobCards("agent-one", 1)[0]?.job).toMatchObject({ subagentProgress: { ...live, costUsd: null } });
    write({ ...live, revision: 13 }, "running");
    write(ledger, "interrupted");
    const facts = { usage: { input: 24, output: 16, cacheRead: 0, cacheWrite: 0 }, costUsd: null, knownCostUsd: 0.02 };
    const expected = { ...live, revision: 13, thoughts: [{ ...live.thoughts[0], status: "complete" }], ...facts };
    expect(write({ ...ledger, revision, ...facts }, "interrupted")).toEqual(expected);
    expect(write({ ...ledger, revision, costUsd: 1 }, "interrupted")).toEqual(expected);
  } finally { store.close(); }
});

it("settles a live card's unfinished step when an older ledger record ends the job", async () => {
  const root = await temporaryRoot(); cleanup.push(root);
  const store = await WebStore.open({ stateDir: join(root, "state") });
  try {
    store.replaceAgents([agent()]);
    const thread = store.createThread("agent-one");
    const write = (subagentProgress: import("@mono-agent/contracts").ProcessJobSubagentProgress, state: "running" | "interrupted") => {
      const job = fakeProcessJob({ conversationId: `web:${thread.id}`, state });
      const { messageId } = store.upsertProcessJobCard({ sourceId: "agent-one", threadId: thread.id, deliveryKey: job.wake.deliveryKey,
        processJob: { ...job, kind: "internal", tool: "Agent", instanceId: "helper", childStillBusy: state === "running", subagentProgress } });
      const part = store.getMessage(messageId)?.parts[0];
      if (part?.type !== "process-job" || part.job.kind !== "internal") throw new Error("Missing card");
      return part.job.subagentProgress;
    };
    const base = { profile: "helper", toolCalls: 2, failedCalls: 0 };
    const done = { id: "one", toolName: "Read", status: "complete" as const, argsSummary: "orbit.txt" };
    const open = { id: "two", toolName: "Bash", status: "running" as const, argsSummary: "make orbit" };
    write({ ...base, revision: 240, recent: [done, open],
      thoughts: [{ id: "note", revision: 9, afterTools: 2, text: "Building", status: "running" }] }, "running");
    const settled = write({ ...base, revision: 12, failedCalls: 1, answerHead: "Stopped early",
      recent: [{ id: "one", toolName: "Read", status: "complete" }, { id: "two", toolName: "Bash", status: "failed" }] }, "interrupted");
    expect(settled).toMatchObject({ revision: 240, failedCalls: 1, answerHead: "Stopped early",
      recent: [done, { ...open, status: "failed" }], thoughts: [{ id: "note", status: "complete" }] });
  } finally { store.close(); }
});
