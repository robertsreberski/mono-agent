import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { ConsoleToolName } from "../console-tools.js";
import { WebStore } from "../store.js";
import { temporaryRoot } from "./helpers.js";

// RUN_CONVERSATION_READ_BENCH=1 pnpm --filter @mono-agent/web exec vitest run src/__tests__/conversation-read.bench-opt-in.test.ts
// Local synchronous store timings only; neither regular tests nor this run assert latency.
it.runIf(process.env.RUN_CONVERSATION_READ_BENCH === "1")("benchmarks cross-chat reads on tool-heavy retained history", async () => {
  const base = await temporaryRoot("mono-web-read-bench-");
  const store = await WebStore.open({ stateDir: join(base, "state") });
  const db = new DatabaseSync(store.paths.database);
  try {
    const sourceId = "fixture-source";
    store.replaceAgents([{ sourceId, label: "Fixture Agent", status: "online", health: "running", supportsAttachments: false,
      models: ["fixture/model"], efforts: [], updatedAt: "2001-01-01T00:00:00.000Z",
      runSettings: { config: { model: "fixture/model" }, override: null,
        effective: { model: "fixture/model", modelSource: "config", effortSource: "config" } } }]);
    const origin = store.createThread(sourceId);
    const target = store.createThread(sourceId);
    const sideThreads = Array.from({ length: 19 }, () => store.createThread(sourceId));
    const live = store.beginTurn({ threadId: origin.id, text: "Find the earlier notes", attachmentIds: [] });
    const scope = { sourceId, threadId: origin.id, turnId: live.turnId, readConversation: true as const };
    const addTurn = db.prepare(`INSERT INTO turns (id, thread_id, status, text, assistant_message_id, started_at, finished_at)
      VALUES (?, ?, 'complete', '', ?, ?, ?)`);
    const addMessage = db.prepare(`INSERT INTO messages (id, thread_id, turn_id, role, parts_json, created_at, updated_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'complete')`);
    const text = (value: string) => ({ type: "text", text: value });
    const tools = (size: number) => ({ type: "tool-call", toolName: "Read", toolCallId: "fixture-tool", status: "complete", result: "x".repeat(size) });
    const tool = tools(100 * 1024);
    const oversized = tools(2 * 1024 * 1024);
    const plain = JSON.stringify([text("Retained assistant prose."), tool]);
    const wake = JSON.stringify([text("Retained scheduled answer."), tool, { type: "scheduled-wake", occurrenceId: "fixture-occurrence" }]);
    const large = JSON.stringify([text("Oversized retained row."), oversized]);
    const searchHit = JSON.stringify([text("Cerulean mosaic"), tool]);
    const long = JSON.stringify([text("A longer quote. ".repeat(900)), tool]);
    const seed = (threadId: string, index: number, replyParts: string, assistantOnly = false) => {
      const at = new Date(Date.UTC(2001, 0, 1) + index * 1000).toISOString();
      const turnId = randomUUID(), assistantId = randomUUID();
      addTurn.run(turnId, threadId, assistantId, at, at);
      if (!assistantOnly) addMessage.run(randomUUID(), threadId, turnId, "user", JSON.stringify([text("Make a note")]), at, at);
      addMessage.run(assistantId, threadId, turnId, "assistant", replyParts, at, at);
      return assistantId;
    };
    db.exec("BEGIN");
    let anchor = "", longMessage = "";
    for (let i = 0; i < 2_000; i++) {
      const message = seed(target.id, i, i === 1000 ? searchHit : i === 1750 ? long : i % 381 === 0 ? wake : i % 527 === 0 ? large : plain, i % 381 === 0);
      if (i === 1000) anchor = message;
      if (i === 1750) longMessage = message;
    }
    for (const thread of sideThreads) seed(thread.id, 0, searchHit);
    db.exec("COMMIT");

    const call = (tool: ConsoleToolName, args: Record<string, unknown>) => store.consoleToolOperation(scope, {
      operationId: randomUUID(), tool, args,
    }).result;
    const read = (args: Record<string, unknown> = {}) => call("ReadConversation", { conversationId: target.id, ...args });
    const anchored = read({ anchorMessageId: anchor });
    const textPage = read({ anchorMessageId: longMessage, limit: 1 });
    const textCursor = (textPage.messages as { textCursor: string }[])[0]?.textCursor;
    expect(anchored.olderCursor).toBeTypeOf("string");
    expect(anchored.newerCursor).toBeTypeOf("string");
    expect(textCursor).toBeTypeOf("string");
    const scenarios = {
      newest: () => read(),
      anchored: () => read({ anchorMessageId: anchor }),
      older: () => read({ cursor: anchored.olderCursor }),
      newer: () => read({ cursor: anchored.newerCursor }),
      text: () => read({ cursor: textCursor }),
      search20: () => call("SearchConversations", { query: "cerulean mosaic", limit: 20 }),
    };
    expect(scenarios.search20().conversations).toEqual(Array.from({ length: 20 }, () => expect.objectContaining({ readAnchorMessageId: expect.any(String) })));
    const samples = 15;
    for (const [scenario, run] of Object.entries(scenarios)) {
      for (let warmup = 0; warmup < 2; warmup++) run();
      const results = Array.from({ length: samples }, () => { const start = performance.now(); run(); return performance.now() - start; })
        .sort((a, b) => a - b);
      console.log(JSON.stringify({ scenario, samples, p50Ms: Number(results[Math.floor(samples / 2)]!.toFixed(2)), maxMs: Number(results.at(-1)!.toFixed(2)) }));
    }
  } finally {
    db.close(); store.close(); await rm(base, { recursive: true, force: true });
  }
}, 240_000);
