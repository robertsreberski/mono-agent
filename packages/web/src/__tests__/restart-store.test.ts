import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WEB_STORAGE_SCHEMA_VERSION } from "../store-migrations.js";
import { afterEach, describe, expect, it } from "vitest";
import { WebStore } from "../store.js";
import { temporaryRoot } from "./helpers.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(async (root) => rm(root, { recursive: true, force: true }))); });
const requestedAt = "2026-09-23T10:00:00.000Z";
const deadline = "2026-09-23T10:02:00.000Z";
const input = { sourceId: "one", generation: "generation-1", requestedAt, deadline, approximateRunningTurns: 2 };

describe("durable restart operations", () => {
  it("upgrades retained schema 35 with a private per-part binding table", async () => {
    const root = await temporaryRoot(); roots.push(root);
    const stateDir = join(root, "state");
    const old = await WebStore.open({ stateDir });
    const databasePath = old.paths.database;
    old.close();
    const raw = new DatabaseSync(databasePath);
    try { raw.exec("DROP TABLE restart_proposal_bindings; PRAGMA user_version = 35;"); }
    finally { raw.close(); }
    const upgraded = await WebStore.open({ stateDir });
    try {
      expect(upgraded.restartProposalBinding("missing-message", "part")).toBeUndefined();
      const db = new DatabaseSync(upgraded.paths.database);
      try { expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(WEB_STORAGE_SCHEMA_VERSION); }
      finally { db.close(); }
    } finally { upgraded.close(); }
  });
  it("atomically binds one sanitized reply part to its persisted thread source and originating process across reopen", async () => {
    const root = await temporaryRoot(); roots.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    const agent = (sourceId: string) => ({
      sourceId, generation: "generation-1", label: sourceId, status: "online" as const,
      supportsAttachments: false, updatedAt: requestedAt,
      runSettings: { config: {}, override: null, effective: { modelSource: "config" as const, effortSource: "config" as const } },
    });
    store.replaceAgents([agent("one"), agent("other")]);
    const thread = store.createThread("one");
    const turn = store.beginTurn({ threadId: thread.id, text: "question", attachmentIds: [] });
    store.completeTurn(turn.turnId, "reply", {}, [{ type: "restart_proposal", id: "proposal-one", reason: "Short\nreason" },
      { type: "restart_proposal", id: "second", reason: "Another" }] as never,
    { replyProcessGeneration: "generation-1" });
    const part = store.getMessage(turn.assistantMessageId)?.parts.find((p) => p.type === "restart_proposal");
    expect(part).toEqual({ type: "restart_proposal", id: "proposal-one", reason: "Short reason" });
    expect(store.getMessage(turn.assistantMessageId)?.parts.filter((p) => p.type === "restart_proposal")).toHaveLength(1);
    expect(store.restartProposalBinding(turn.assistantMessageId, "proposal-one")).toMatchObject({
      sourceId: "one", threadId: thread.id, generation: "generation-1",
    });
    const forged = store.beginTurn({ threadId: thread.id, text: "next", attachmentIds: [] });
    store.completeTurn(forged.turnId, "reply", {}, [{ type: "restart_proposal", id: "forged",
      sourceId: "other", generation: "generation-other", url: "http://elsewhere" }] as never,
    { replyProcessGeneration: "generation-1" });
    expect(store.getMessage(forged.assistantMessageId)?.parts.some((p) => p.type === "restart_proposal")).toBe(false);
    expect(store.restartProposalBinding(forged.assistantMessageId, "forged")).toBeUndefined();
    const operation = store.createRestartOperation({ ...input, sourceId: "one" }).operation;
    expect(store.claimRestartProposalOperation(turn.assistantMessageId, "proposal-one", "other", "generation-1", operation.id)).toBe(false);
    expect(store.claimRestartProposalOperation(turn.assistantMessageId, "proposal-one", "one", "generation-1", operation.id)).toBe(true);
    expect(store.claimRestartProposalOperation(turn.assistantMessageId, "proposal-one", "one", "generation-1", operation.id)).toBe(false);
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.restartProposalBinding(turn.assistantMessageId, "proposal-one"))
        .toMatchObject({ sourceId: "one", operationId: operation.id });
      expect(reopened.latestRestartOperation("one")?.id).toBe(operation.id);
      expect(reopened.getMessage(turn.assistantMessageId)?.parts).toContainEqual(part);
      expect(reopened.restartProposalBinding(turn.assistantMessageId, "second")).toBeUndefined();
    } finally { reopened.close(); }
  });

  it("writes before dispatch, deduplicates active requests and retains accepted state across reopen", async () => {
    const root = await temporaryRoot(); roots.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    const first = store.createRestartOperation(input);
    expect(first.created).toBe(true);
    expect(first.operation).toMatchObject({ sourceId: "one", generation: "generation-1", stage: "requesting", approximateRunningTurns: 2 });
    expect(store.createRestartOperation(input)).toEqual({ operation: first.operation, created: false });
    store.updateRestartOperation(first.operation.id, { stage: "restarting", operationId: "agent-op" });
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.restartOperation(first.operation.id)).toMatchObject({ stage: "restarting", operationId: "agent-op" });
      reopened.updateRestartOperation(first.operation.id, { stage: "back_online", outcome: "success" });
      expect(reopened.createRestartOperation(input).created).toBe(true);
    } finally { reopened.close(); }
  });

  it("recovers a crashed in-flight request as not confirmed without fabricating acceptance", async () => {
    const root = await temporaryRoot(); roots.push(root);
    const stateDir = join(root, "state");
    const store = await WebStore.open({ stateDir });
    const first = store.createRestartOperation(input).operation;
    store.close();
    const reopened = await WebStore.open({ stateDir });
    try {
      expect(reopened.restartOperation(first.id)).toMatchObject({ stage: "requesting", outcome: "not_confirmed", uncertain: true });
      expect(reopened.activeRestartOperation("one")).toBeUndefined();
    } finally { reopened.close(); }
  });
});

it("adds 45's kind and parent columns to a schema-44 database without losing restart rows or proposal bindings", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const stateDir = join(root, "state");
  const store = await WebStore.open({ stateDir });
  store.replaceAgents([{ sourceId: "one", generation: input.generation, label: "Fixture", status: "online", supportsAttachments: false,
    updatedAt: requestedAt, runSettings: { config: {}, override: null, effective: { modelSource: "config", effortSource: "config" } } }]);
  const thread = store.createThread("one");
  const turn = store.beginTurn({ threadId: thread.id, text: "Review this restart", attachmentIds: [] });
  store.completeTurn(turn.turnId, "Ready", {}, [{ type: "restart_proposal", id: "fixture-part" }], { replyProcessGeneration: input.generation });
  const op = store.createRestartOperation(input).operation;
  expect(store.claimRestartProposalOperation(turn.assistantMessageId, "fixture-part", "one", input.generation, op.id)).toBe(true);
  store.updateRestartOperation(op.id, { stage: "restarting", operationId: "fixture-accepted" });
  const database = store.paths.database;
  store.close();
  const raw = new DatabaseSync(database);
  try {
    raw.exec("ALTER TABLE restart_operations DROP COLUMN parent_operation_id; ALTER TABLE restart_operations DROP COLUMN kind; PRAGMA user_version=44;");
    expect(raw.prepare("PRAGMA table_info(restart_operations)").all().map(row => row.name)).not.toContain("kind");
  } finally { raw.close(); }
  const reopened = await WebStore.open({ stateDir });
  try {
    expect(reopened.restartOperation(op.id)).toMatchObject({ kind: "restart", sourceId: "one", stage: "restarting", operationId: "fixture-accepted" });
    expect(reopened.activeRestartOperation("one")?.id).toBe(op.id);
    expect(reopened.restartProposalBinding(turn.assistantMessageId, "fixture-part")).toMatchObject({ operationId: op.id, sourceId: "one" });
    const db = new DatabaseSync(database);
    try {
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_list(restart_operations)").all()).toContainEqual(
        expect.objectContaining({ table: "restart_operations", from: "parent_operation_id", to: "id" }),
      );
    } finally { db.close(); }
  } finally { reopened.close(); }
});

it("transfers a settings reservation atomically, rejects foreign owners and rolls back an id collision", async () => {
  const root = await temporaryRoot(); roots.push(root);
  const store = await WebStore.open({ stateDir: join(root, "state") });
  try {
    const parent = store.createRestartOperation({ ...input, kind: "settings-save-restart" }).operation;
    const foreign = store.createRestartOperation({ ...input, sourceId: "two", kind: "settings-save-restart" }).operation;
    const candidate = { id: "fixture-restore", sourceId: "one", parentOperationId: parent.id, requestedAt, deadline };
    expect(store.claimSettingsRestore({ ...candidate, parentOperationId: foreign.id })).toBe(false);
    expect(store.claimSettingsRestore({ ...candidate, sourceId: "two" })).toBe(false);
    expect(() => store.claimSettingsRestore({ ...candidate, id: foreign.id })).toThrow("already in progress");
    expect(store.activeRestartOperation("one")?.id).toBe(parent.id);
    expect(store.restartOperation(parent.id)?.outcome).toBeUndefined();
    expect(store.claimSettingsRestore(candidate)).toBe(true);
    expect(store.restartOperation(parent.id)).toMatchObject({ outcome: "not_confirmed", uncertain: true });
    expect(store.activeRestartOperation("one")).toMatchObject({ id: candidate.id, kind: "settings-undo-restart", parentOperationId: parent.id });
    expect(store.claimSettingsRestore({ ...candidate, id: "fixture-restore-2" })).toBe(false);
    expect(store.activeRestartOperation("two")?.id).toBe(foreign.id);
  } finally { store.close(); }
});
