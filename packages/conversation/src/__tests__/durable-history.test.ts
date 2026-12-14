import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { ModuleKind, ScriptTarget, transpileModule } from "typescript";

import { afterEach, describe, expect, it } from "vitest";

import { createDurableHistoryStore } from "../history/canonical/store.js";

const tempDirs: string[] = [];
const execFileAsync = promisify(execFile);

interface TestHistoryRecord {
  readonly version: number;
  readonly conversationId: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly providerSession?: Record<string, unknown>;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "durable-history-test-"));
  tempDirs.push(dir);
  return dir;
}

async function compileDurableHistoryFixture(dir: string): Promise<string> {
  const compiledPath = join(dir, "durable-history.mjs");
  const compilerOptions = { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 } as const;
  const contractsUrl = new URL("../../../contracts/dist/index.js", import.meta.url).href;
  const durableSource = (await readFile(new URL("../history/canonical/store.ts", import.meta.url), "utf8"))
    .replaceAll('"@mono-agent/contracts"', JSON.stringify(contractsUrl))
    .replaceAll('"@mono-agent/turn/engine/owned-fs.js"', JSON.stringify(new URL("../../../turn/dist/engine/owned-fs.js", import.meta.url).href))
    .replaceAll('"./process-liveness.js"', '"./history-process-liveness.js"')
    .replaceAll('"./claims.js"', JSON.stringify(new URL("../../dist/history/canonical/claims.js", import.meta.url).href))
    .replaceAll('"./files.js"', JSON.stringify(new URL("../../dist/history/canonical/files.js", import.meta.url).href))
    .replaceAll('"./codec.js"', JSON.stringify(new URL("../../dist/history/canonical/codec.js", import.meta.url).href))
    .replaceAll('"./identity.js"', JSON.stringify(new URL("../../dist/history/canonical/identity.js", import.meta.url).href))
    .replaceAll('"./record-contracts.js"', JSON.stringify(new URL("../../dist/history/canonical/record-contracts.js", import.meta.url).href))
    .replaceAll('"../project-message.js"', JSON.stringify(new URL("../../dist/history/project-message.js", import.meta.url).href))
    .replaceAll('"../conversation-id.js"', JSON.stringify(new URL("../../dist/history/conversation-id.js", import.meta.url).href))
    .replaceAll('"../../tool-history/continuity-purge.js"', JSON.stringify(new URL("../../dist/tool-history/continuity-purge.js", import.meta.url).href))
    .replaceAll('"../../tool-history/continuity-input.js"', JSON.stringify(new URL("../../dist/tool-history/continuity-input.js", import.meta.url).href))
    .replaceAll('"../../sessions/runtime-owner.js"', JSON.stringify(new URL("../../dist/sessions/runtime-owner.js", import.meta.url).href))
    .replaceAll('"../../sessions/model-key.js"', JSON.stringify(new URL("../../dist/sessions/model-key.js", import.meta.url).href))
    .replaceAll('"../pending-turn/payloads.js"', JSON.stringify(new URL("../../dist/history/pending-turn/payloads.js", import.meta.url).href))
    .replaceAll('"../pending-turn/settlement.js"', JSON.stringify(new URL("../../dist/history/pending-turn/settlement.js", import.meta.url).href))
    .replaceAll('"../pending-turn/canonical-record.js"', JSON.stringify(new URL("../../dist/history/pending-turn/canonical-record.js", import.meta.url).href))
    .replaceAll('"../pending-turn/contract.js"', JSON.stringify(new URL("../../dist/history/pending-turn/contract.js", import.meta.url).href))
    .replaceAll('"./native-root.js"', JSON.stringify(new URL("../../dist/history/canonical/native-root.js", import.meta.url).href))
    .replaceAll('"../model-switch/payloads.js"', JSON.stringify(new URL("../../dist/history/model-switch/payloads.js", import.meta.url).href))
    .replaceAll('"../model-switch/contract.js"', JSON.stringify(new URL("../../dist/history/model-switch/contract.js", import.meta.url).href));
  const livenessSource = await readFile(
    new URL("../history/canonical/process-liveness.ts", import.meta.url),
    "utf8",
  );
  await Promise.all([
    writeFile(compiledPath, transpileModule(durableSource, { compilerOptions }).outputText),
    writeFile(
      join(dir, "history-process-liveness.js"),
      transpileModule(livenessSource.replaceAll('"./process-incarnation.js"', '"./history-process-incarnation.js"'), { compilerOptions }).outputText,
    ),
    writeFile(join(dir, "process-incarnation.js"), transpileModule(
      await readFile(new URL("../process-incarnation.ts", import.meta.url), "utf8"), { compilerOptions },
    ).outputText),
    writeFile(join(dir, "history-process-incarnation.js"), transpileModule(
      (await readFile(new URL("../history/canonical/process-incarnation.ts", import.meta.url), "utf8")).replaceAll('"../../process-incarnation.js"', '"./process-incarnation.js"'), { compilerOptions },
    ).outputText),
    writeFile(join(dir, "package.json"), '{"type":"module"}\n'),
  ]);
  return compiledPath;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("DurableConversationHistoryStore", () => {
  it("imports one complete canonical pair and keeps retained retries idempotent", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history"), maxMessages: 2 });
    expect(store.contextImport).toMatchObject({ version: 1, maxTextBytes: 32_768, providerState: "absent" });
    const request = {
      text: "quote \" slash \\ control \u0000 and 東京",
      idempotencyKey: "cron:job-1:run-1",
      timestamp: "2026-09-08T10:00:00.000Z",
    };

    await expect(store.contextImport!.prepareImport("blank-text", { ...request, text: " \t\n" }))
      .rejects.toThrow("context import text must be a non-empty string");
    await expect(store.contextImport!.prepareImport("blank-key", { ...request, idempotencyKey: " \t\n" }))
      .rejects.toThrow("context import idempotencyKey must be a non-empty string");

    const first = await store.contextImport!.prepareImport("web:cron:job-1", request);
    expect(first.result).toEqual({ status: "appended" });
    await first.append!.commit();
    const history = await store.load("web:cron:job-1");
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ role: "system", name: "context-import-provenance" });
    expect(history[1]).toEqual({
      role: "assistant",
      name: "context-import",
      content: request.text,
      timestamp: request.timestamp,
      idempotencyKey: request.idempotencyKey,
    });

    const duplicate = await store.contextImport!.prepareImport("web:cron:job-1", request);
    expect(duplicate).toEqual({ result: { status: "duplicate" } });
    expect(await store.load("web:cron:job-1")).toEqual(history);
    expect((await store.contextImport!.prepareImport("web:cron:job-1", { ...request, text: "changed" })).result)
      .toEqual({ status: "conflict", reason: "idempotency_conflict" });
  });

  it("advertises import only when a full pair fits and preserves bounded retry semantics", async () => {
    const dir = await tempDir();
    expect(createDurableHistoryStore({ root: join(dir, "too-short"), maxMessages: 1 }).contextImport).toBeUndefined();
    expect(createDurableHistoryStore({ root: join(dir, "no-conversations"), maxConversations: 0 }).contextImport).toBeUndefined();

    const store = createDurableHistoryStore({ root: join(dir, "history"), maxMessages: 2 });
    const request = { text: "snapshot", idempotencyKey: "run:1", timestamp: "2026-09-08T10:00:00.000Z" };
    const prepared = await store.contextImport!.prepareImport("c", request);
    await prepared.append!.commit();
    await expect(store.append("c", [{ role: "user", content: "later send" }])).resolves.toBeUndefined();
    expect((await store.contextImport!.prepareImport("c", request)).result).toEqual({
      status: "conflict",
      reason: "conversation_not_empty",
    });

    await store.reset("c");
    const afterDeletionBoundary = await store.contextImport!.prepareImport("c", request);
    expect(afterDeletionBoundary.result).toEqual({ status: "appended" });
    await afterDeletionBoundary.append!.abort();

    const retainedStore = createDurableHistoryStore({ root: join(dir, "retained-history") });
    const retainedImport = await retainedStore.contextImport!.prepareImport("c", request);
    await retainedImport.append!.commit();
    await retainedStore.append("c", [{ role: "user", content: "later send" }]);
    expect((await retainedStore.contextImport!.prepareImport("c", request)).result)
      .toEqual({ status: "duplicate" });
  });

  it("fails strict import closed on a stable truncated record while legacy load stays cold", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.load("corrupt");
    const corruptPath = join(root, `${historyKeyForTest("corrupt")}.history.json`);
    await writeFile(corruptPath, '{"version":2', { mode: 0o600 });
    await expect(store.load("corrupt")).resolves.toEqual([]);
    await expect(store.contextImport!.prepareImport("corrupt", {
      text: "must not overwrite",
      idempotencyKey: "run:1",
      timestamp: "2026-09-08T10:00:00.000Z",
    })).rejects.toThrow();
    expect(await readFile(corruptPath, "utf8")).toBe('{"version":2');
  });

  it("orders import behind a non-provider exclusive turn without holding a physical shard transaction", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history") });
    const firstId = "short-lease-a";
    let secondId = "";
    for (let index = 0; index < 10_000; index += 1) {
      const candidate = `short-lease-b-${String(index)}`;
      if (conversationShardForTest(candidate) === conversationShardForTest(firstId)) {
        secondId = candidate;
        break;
      }
    }
    expect(secondId).not.toBe("");
    const turn = await store.contextImport!.beginExclusiveTurn(firstId);
    const unrelated = await store.contextImport!.prepareImport(secondId, {
      text: "same shard proceeds",
      idempotencyKey: "run:2",
      timestamp: "2026-09-08T10:00:00.000Z",
    });
    await unrelated.append!.commit();

    let sameSettled = false;
    const same = store.contextImport!.prepareImport(firstId, {
      text: "waits",
      idempotencyKey: "run:1",
      timestamp: "2026-09-08T10:00:00.000Z",
    }).then((value) => { sameSettled = true; return value; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sameSettled).toBe(false);
    const commit = await turn.prepareCommit([{ role: "user", content: "send" }]);
    await commit.append.commit();
    const conflict = await same;
    expect(conflict.result).toEqual({ status: "conflict", reason: "conversation_not_empty" });
  });

  it("recovers an independent-process exclusive lease after owner death without duplicating import", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    await compileDurableHistoryFixture(dir);
    const workerPath = join(dir, "exclusive-lease-crash-worker.mjs");
    await writeFile(workerPath, [
      'import { createDurableHistoryStore } from "./durable-history.mjs";',
      "const store = createDurableHistoryStore({ root: process.argv[2] });",
      'await store.contextImport.beginExclusiveTurn("cross-process");',
      'process.stdout.write("HELD\\n");',
      "setInterval(() => undefined, 1000);",
    ].join("\n"));
    const child = spawn(process.execPath, [workerPath, root], { stdio: ["ignore", "pipe", "pipe"] });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    const [held] = await once(child.stdout, "data") as [Buffer];
    expect(held.toString("utf8")).toContain("HELD");

    const store = createDurableHistoryStore({ root });
    let settled = false;
    const importing = store.contextImport!.prepareImport("cross-process", {
      text: "one snapshot",
      idempotencyKey: "run:1",
      timestamp: "2026-09-08T10:00:00.000Z",
    }).then((value) => { settled = true; return value; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);
    child.kill("SIGKILL");
    await once(child, "exit");
    const prepared = await importing;
    expect(prepared.result).toEqual({ status: "appended" });
    await prepared.append!.commit();
    expect((await store.contextImport!.prepareImport("cross-process", {
      text: "one snapshot",
      idempotencyKey: "run:1",
      timestamp: "2026-09-08T10:00:00.000Z",
    })).result).toEqual({ status: "duplicate" });
    expect(Buffer.concat(stderr).toString("utf8")).toBe("");
  }, 20_000);

  it("retires provider state before importing when configured fail-closed", async () => {
    const dir = await tempDir();
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root: join(dir, "history"),
      retireProviderSession: async (id) => { retired.push(id); },
    });
    expect(store.contextImport?.providerState).toBe("retire-fail-closed");
    await store.append("c", []);
    await store.reset("c");
    retired.length = 0;
    const imported = await store.contextImport!.prepareImport("c", {
      text: "snapshot",
      idempotencyKey: "run:1",
      timestamp: "2026-09-08T10:00:00.000Z",
    });
    await imported.append!.commit();
    expect(retired).toHaveLength(1);
    await store.reset("c");
    expect(retired.length).toBeGreaterThan(1);
  });

  it("atomically resets one conversation and retires its provider epoch", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
      },
    });
    const turn = await store.beginProviderSessionTurn("telegram:42", "run-before-reset");
    const prepared = await turn.prepareCommit(
      [{ role: "user", content: "old context" }],
      { providerSessionSynced: true },
    );
    await prepared.commit();
    await store.append("telegram:99", [{ role: "assistant", content: "unrelated" }]);

    await store.reset("telegram:42");

    await expect(store.load("telegram:42")).resolves.toEqual([]);
    await expect(store.load("telegram:99")).resolves.toEqual([{ role: "assistant", content: "unrelated" }]);
    expect(retired).toContain(turn.providerSessionId);
  });

  it("resets every daily bucket in one logical conversation without touching lookalikes", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history") });
    await store.append("chat:42#2026-08-13", [{ role: "assistant", content: "old day" }]);
    await store.append("chat:42#2026-08-14", [{ role: "assistant", content: "current day" }]);
    await store.append("chat:42#not-a-day", [{ role: "assistant", content: "lookalike" }]);
    await store.append("chat:99#2026-08-14", [{ role: "assistant", content: "foreign" }]);

    await store.resetLogicalConversation("chat:42");

    await expect(store.load("chat:42#2026-08-13")).resolves.toEqual([]);
    await expect(store.load("chat:42#2026-08-14")).resolves.toEqual([]);
    await expect(store.load("chat:42#not-a-day")).resolves.toEqual([{ role: "assistant", content: "lookalike" }]);
    await expect(store.load("chat:99#2026-08-14")).resolves.toEqual([{ role: "assistant", content: "foreign" }]);
  });

  it("retires dirty-only rollover provider sessions during logical reset without touching another logical session", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
      },
    });
    const foreign = await store.beginProviderSessionTurn("chat:99#2026-08-14", "aborted-foreign-run");
    const matching = await store.beginProviderSessionTurn("chat:42#2026-08-14", "aborted-matching-run");
    await matching.abort();

    try {
      expect(await historyRecords(root)).toEqual(new Map());
      await store.resetLogicalConversation("chat:42");

      expect(retired).toContain(matching.providerSessionId);
      expect(retired).not.toContain(foreign.providerSessionId);
      expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("chat:99#2026-08-14")]);
    } finally {
      await foreign.abort();
    }
  });

  it("keeps a dirty-only logical-reset fence when provider retirement fails", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    let failRetirement = true;
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
        if (failRetirement) throw new Error("injected logical retirement failure");
      },
    });
    const turn = await store.beginProviderSessionTurn("chat:42#2026-08-14", "dirty-run");
    await turn.abort();

    await expect(store.resetLogicalConversation("chat:42"))
      .rejects.toThrow("injected logical retirement failure");
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("chat:42#2026-08-14")]);

    failRetirement = false;
    retired.length = 0;
    await store.resetLogicalConversation("chat:42");
    expect(retired).toEqual([turn.providerSessionId]);
    expect(await dirtyFenceKeys(root)).toEqual([]);
  });

  it("serializes a dirty-only logical reset with an unrelated root-locked sweep", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    let releaseFirstRetirement!: () => void;
    const firstRetirementReleased = new Promise<void>((resolve) => { releaseFirstRetirement = resolve; });
    let markFirstRetirement!: () => void;
    const firstRetirementStarted = new Promise<void>((resolve) => { markFirstRetirement = resolve; });
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
        if (retired.length === 1) {
          markFirstRetirement();
          await firstRetirementReleased;
        }
      },
    });
    const dirty = await store.beginProviderSessionTurn("chat:42#2026-08-14", "dirty-race-run");
    await dirty.abort();

    const reset = store.resetLogicalConversation("chat:42");
    await firstRetirementStarted;
    const unrelatedSweep = store.append("chat:99", [{ role: "assistant", content: "root sweep" }]);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(retired).toEqual([dirty.providerSessionId]);
    } finally {
      releaseFirstRetirement();
    }
    await expect(Promise.all([reset, unrelatedSweep])).resolves.toEqual([undefined, undefined]);
    expect(retired).toEqual([dirty.providerSessionId]);
    expect(await dirtyFenceKeys(root)).toEqual([]);
    await expect(store.load("chat:99")).resolves.toEqual([{ role: "assistant", content: "root sweep" }]);
  });

  it("resets a date-shaped logical id and exactly one rollover generation without touching lookalikes", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history") });
    const logicalId = "chat:42#2026-08-13";
    const rolloverId = `${logicalId}#2026-08-14`;
    const siblingId = "chat:42#2026-08-12";
    const lookalikeId = `${logicalId}#not-a-day`;
    const deeperId = `${rolloverId}#2026-08-15`;
    await store.append(logicalId, [{ role: "assistant", content: "exact" }]);
    await store.append(rolloverId, [{ role: "assistant", content: "one rollover" }]);
    await store.append(siblingId, [{ role: "assistant", content: "sibling" }]);
    await store.append(lookalikeId, [{ role: "assistant", content: "lookalike" }]);
    await store.append(deeperId, [{ role: "assistant", content: "deeper" }]);

    await store.resetLogicalConversation(`  ${logicalId}  `);

    await expect(store.load(logicalId)).resolves.toEqual([]);
    await expect(store.load(rolloverId)).resolves.toEqual([]);
    await expect(store.load(siblingId)).resolves.toEqual([{ role: "assistant", content: "sibling" }]);
    await expect(store.load(lookalikeId)).resolves.toEqual([{ role: "assistant", content: "lookalike" }]);
    await expect(store.load(deeperId)).resolves.toEqual([{ role: "assistant", content: "deeper" }]);
  });

  it("resets an absent date-shaped exact id without re-entering its rollover child's physical shard", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history") });
    const logicalId = "date-anchor-45#2026-08-13";
    const rolloverId = `${logicalId}#2026-08-14`;
    expect(conversationShardForTest(logicalId)).toBe(conversationShardForTest(rolloverId));
    await store.append(rolloverId, [{ role: "assistant", content: "rollover only" }]);

    await store.resetLogicalConversation(logicalId);

    await expect(store.load(logicalId)).resolves.toEqual([]);
    await expect(store.load(rolloverId)).resolves.toEqual([]);
  });

  it("holds one cross-process logical-session fence across bucket discovery and every reset", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.append("chat:42#2026-08-13", [{ role: "assistant", content: "old day" }]);
    const unseen = await store.prepareAppend("chat:42#2026-08-14", [
      { role: "assistant", content: "committed while reset waits" },
    ]);
    await compileDurableHistoryFixture(dir);
    const workerPath = join(dir, "logical-reset-worker.mjs");
    await writeFile(workerPath, [
      'import { createDurableHistoryStore } from "./durable-history.mjs";',
      "const store = createDurableHistoryStore({ root: process.argv[2] });",
      'process.stdout.write("RESET_STARTING\\n");',
      'await store.resetLogicalConversation("chat:42");',
      'process.stdout.write("RESET_FINISHED\\n");',
    ].join("\n"));

    const child = spawn(process.execPath, [workerPath, root], { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    let resetSettled = false;
    const exited = once(child, "exit").then(([code]) => {
      resetSettled = true;
      return code as number | null;
    });
    const [firstChunk] = await once(child.stdout, "data") as [Buffer];
    expect(firstChunk.toString("utf8")).toContain("RESET_STARTING");
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    expect(resetSettled).toBe(false);

    try {
      await unseen.commit();
      const code = await exited;
      expect(code, Buffer.concat(stderr).toString("utf8")).toBe(0);
      expect(Buffer.concat(stdout).toString("utf8")).toContain("RESET_FINISHED");
      await expect(store.load("chat:42#2026-08-13")).resolves.toEqual([]);
      await expect(store.load("chat:42#2026-08-14")).resolves.toEqual([]);
    } finally {
      await unseen.abort().catch(() => undefined);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 20_000);

  it("blocks a date-shaped exact append until its cross-process logical reset completes", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    const logicalId = "chat:42#2026-08-13";
    const held = await store.prepareAppend(logicalId, [
      { role: "assistant", content: "committed while reset waits" },
    ]);
    await compileDurableHistoryFixture(dir);
    const workerPath = join(dir, "date-shaped-logical-reset-worker.mjs");
    await writeFile(workerPath, [
      'import { createDurableHistoryStore } from "./durable-history.mjs";',
      "const [root, logicalId] = process.argv.slice(2);",
      "const store = createDurableHistoryStore({ root });",
      'process.stdout.write("RESET_STARTING\\n");',
      "await store.resetLogicalConversation(logicalId);",
      'process.stdout.write("RESET_FINISHED\\n");',
    ].join("\n"));

    const child = spawn(
      process.execPath,
      [workerPath, root, logicalId],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    let resetSettled = false;
    const exited = once(child, "exit").then(([code]) => {
      resetSettled = true;
      return code as number | null;
    });

    try {
      await waitForChildOutput(child, "RESET_STARTING", 2_000);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      expect(resetSettled).toBe(false);
      await held.commit();
      const code = await exited;
      expect(code, Buffer.concat(stderr).toString("utf8")).toBe(0);
      expect(Buffer.concat(stdout).toString("utf8")).toContain("RESET_FINISHED");
      await expect(store.load(logicalId)).resolves.toEqual([]);
    } finally {
      await held.abort().catch(() => undefined);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 20_000);

  it("does not block unrelated real processes whose logical ids share the old lock shard", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    const collision = logicalShardCollisionForTest();
    expect(logicalSessionShardForTest(collision.firstLogicalId))
      .toBe(logicalSessionShardForTest(collision.secondLogicalId));
    expect(conversationShardForTest(collision.firstConversationId))
      .not.toBe(conversationShardForTest(collision.secondConversationId));
    const held = await store.prepareAppend(collision.firstConversationId, [
      { role: "assistant", content: "held" },
    ]);
    await compileDurableHistoryFixture(dir);
    const workerPath = join(dir, "logical-collision-worker.mjs");
    await writeFile(workerPath, [
      'import { createDurableHistoryStore } from "./durable-history.mjs";',
      "const [root, conversationId] = process.argv.slice(2);",
      "const store = createDurableHistoryStore({ root });",
      "await store.append(conversationId, [{ role: 'assistant', content: 'unrelated' }]);",
      'process.stdout.write("APPENDED\\n");',
    ].join("\n"));
    const child = spawn(
      process.execPath,
      [workerPath, root, collision.secondConversationId],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));

    try {
      await waitForChildOutput(child, "APPENDED", 2_000);
      const code = child.exitCode ?? (await once(child, "exit") as [number | null])[0];
      expect(code, Buffer.concat(stderr).toString("utf8")).toBe(0);
      await expect(store.load(collision.secondConversationId)).resolves.toEqual([
        { role: "assistant", content: "unrelated" },
      ]);
    } finally {
      await held.abort().catch(() => undefined);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 20_000);

  it("persists normalized exact conversation ids across store recreation in owner-only files", async () => {
    const dir = await tempDir();
    const root = join(dir, ".mono-agent", "history");
    const first = createDurableHistoryStore({ root });

    await first.append("  slack:D123:1700.1#2026-07-14  ", [
      { role: "user", content: "Question", timestamp: "2026-07-14T20:00:00Z", runId: "run-1" },
      { role: "assistant", content: "Answer", timestamp: "2026-07-14T20:00:01Z", runId: "run-1" },
    ]);

    const restarted = createDurableHistoryStore({ root });
    await expect(restarted.load("slack:D123:1700.1#2026-07-14")).resolves.toEqual([
      { role: "user", content: "Question", timestamp: "2026-07-14T20:00:00Z", runId: "run-1" },
      { role: "assistant", content: "Answer", timestamp: "2026-07-14T20:00:01Z", runId: "run-1" },
    ]);

    const rootInfo = await lstat(root);
    expect(rootInfo.mode & 0o777).toBe(0o700);
    const files = (await readdir(root)).filter((name) => name.endsWith(".history.json"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.history\.json$/u);
    expect(files[0]).not.toContain("D123");
    const filePath = join(root, files[0] as string);
    expect((await lstat(filePath)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(filePath, "utf8"))).toMatchObject({
      version: 3,
      conversationId: "slack:D123:1700.1#2026-07-14",
      providerSession: { epoch: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    });
    const locksRoot = join(root, ".locks");
    expect((await lstat(locksRoot)).mode & 0o777).toBe(0o700);
    for (const lockName of await readdir(locksRoot)) {
      expect((await lstat(join(locksRoot, lockName))).mode & 0o777).toBe(0o600);
    }
  });

  // Eighty fsync-backed writes contend with the package's crash fixtures. This
  // tests serialization/retention, not a filesystem throughput guarantee.
  it("serializes concurrent appends and retains 64 messages independently of runtime turn limits", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    const reloadedStore = createDurableHistoryStore({ root });

    await Promise.all(Array.from({ length: 80 }, (_, index) => (index % 2 === 0 ? store : reloadedStore).append("conversation", [
      { role: index % 2 === 0 ? "user" : "assistant", content: `message-${index}` },
    ])));

    const restarted = createDurableHistoryStore({ root });
    const messages = await restarted.load("conversation");
    expect(messages).toHaveLength(64);
    expect(messages.map((message) => message.content)).toEqual(
      Array.from({ length: 64 }, (_, index) => `message-${index + 16}`),
    );
    await expect(createDurableHistoryStore({ root, maxMessages: 2 }).load("conversation"))
      .resolves.toMatchObject([{ content: "message-78" }, { content: "message-79" }]);
    await expect(createDurableHistoryStore({ root, maxMessages: 0 }).load("conversation"))
      .resolves.toEqual([]);
    expect((await readdir(root)).some((name) => name.endsWith(".tmp"))).toBe(false);
  }, 30_000);

  it("recovers cold from a stable truncated record, setting its bytes aside instead of overwriting them", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.append("conversation", [{ role: "assistant", content: "committed before corruption" }]);
    const recordPath = (await historyRecords(root)).get("conversation") as string;
    const original = await readHistoryRecord(root, "conversation");
    const originalEpoch = original.providerSession?.epoch as string;

    const truncated = '{"version":2,"conversationId":"conversation","messages":[';
    await writeFile(recordPath, truncated);

    const restarted = createDurableHistoryStore({ root });
    await expect(restarted.load("conversation")).resolves.toEqual([]);
    expect(await readFile(recordPath, "utf8")).toBe(truncated); // load stays read-only
    const coldTurn = await restarted.beginProviderSessionTurn("conversation", "run-after-truncation");
    expect(coldTurn.providerSessionId).not.toBe(originalEpoch);
    expect(coldTurn.historySetAside).toBe(true);
    expect(await readFile(`${recordPath}.damaged-1`, "utf8")).toBe(truncated);
    const prepared = await coldTurn.prepareCommit(
      [{ role: "user", content: "fresh after truncation" }],
      { providerSessionSynced: true },
    );
    await prepared.commit();

    await expect(createDurableHistoryStore({ root }).load("conversation"))
      .resolves.toEqual([{ role: "user", content: "fresh after truncation" }]);
    const recoveredRecord = JSON.parse(await readFile(recordPath, "utf8")) as TestHistoryRecord;
    expect(recoveredRecord).toMatchObject({
      version: 3,
      conversationId: "conversation",
      providerSession: { revision: 1 },
    });
    expect(recoveredRecord.providerSession?.epoch).not.toBe(originalEpoch);
    const later = await restarted.beginProviderSessionTurn("conversation", "run-later");
    expect(later.historySetAside).toBeUndefined(); await (await later.prepareCommit([], { providerSessionSynced: true })).commit();
    // A plain append also sets a newly truncated record aside, never replacing it.
    await writeFile(recordPath, truncated);
    const plain = createDurableHistoryStore({ root });
    await plain.append("conversation", [{ role: "user", content: "after second truncation" }]);
    expect(await readFile(`${recordPath}.damaged-1`, "utf8")).toBe(truncated);
    expect(await readFile(`${recordPath}.damaged-2`, "utf8")).toBe(truncated);
    await expect(plain.load("conversation")).resolves.toEqual([{ role: "user", content: "after second truncation" }]);
    expect((await plain.stats()).conversations).toBe(1);
  });

  it("rotates missing, legacy V1, and dirty provider epochs before use", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });

    const missing = await store.beginProviderSessionTurn("missing", "run-missing");
    expect(missing.providerSessionId).toMatch(/^[a-f0-9]{64}$/u);
    expect(missing.providerSessionRevision).toBe(0);
    await missing.abort();
    await expect(store.load("missing")).resolves.toEqual([]);
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("missing")]);
    const afterDirty = await store.beginProviderSessionTurn("missing", "run-after-dirty");
    expect(afterDirty.providerSessionId).not.toBe(missing.providerSessionId);
    expect(afterDirty.providerSessionRevision).toBe(0);
    await afterDirty.abort();

    const preparedAbort = await store.beginProviderSessionTurn("prepared-abort", "run-prepared-abort");
    const stagedClean = await preparedAbort.prepareCommit(
      [{ role: "assistant", content: "must remain unpublished" }],
      { providerSessionSynced: true },
    );
    await stagedClean.abort();
    await expect(store.load("prepared-abort")).resolves.toEqual([]);
    expect(await dirtyFenceKeys(root)).toContain(historyKeyForTest("prepared-abort"));

    await store.append("legacy", [{ role: "user", content: "legacy message" }]);
    const legacyPath = (await historyRecords(root)).get("legacy") as string;
    await writeFile(legacyPath, `${JSON.stringify({
      version: 1,
      conversationId: "legacy",
      messages: [{ role: "user", content: "legacy message" }],
    })}\n`);
    const legacy = await store.beginProviderSessionTurn("legacy", "run-legacy");
    const oldDeterministicId = createHash("sha256").update("legacy").digest("hex").slice(0, 32);
    expect(legacy.providerSessionId).not.toBe(oldDeterministicId);
    expect(legacy.providerSessionRevision).toBe(0);
    expect(await readHistoryRecord(root, "legacy")).toMatchObject({
      version: 1,
      messages: [{ content: "legacy message" }],
    });
    expect(await dirtyFenceKeys(root)).toContain(historyKeyForTest("legacy"));
    await legacy.abort();
  });

  it("reuses and increments a clean synced revision, then rotates when the provider did not synchronize", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });

    const first = await store.beginProviderSessionTurn("conversation", "run-1");
    expect(first.providerSessionRevision).toBe(0);
    const firstCommit = await first.prepareCommit([
      { role: "user", content: "question" },
      { role: "assistant", content: "answer" },
    ], { providerSessionSynced: true });
    await firstCommit.commit();
    const cleanRecord = await readHistoryRecord(root, "conversation");
    expect(cleanRecord.providerSession).toEqual({
      epoch: expect.stringMatching(/^[a-f0-9]{64}$/u),
      revision: 1,
    });
    expect(await dirtyFenceKeys(root)).toEqual([]);

    const reused = await createDurableHistoryStore({ root }).beginProviderSessionTurn("conversation", "run-2");
    expect(reused.providerSessionId).toBe(first.providerSessionId);
    expect(reused.providerSessionRevision).toBe(1);
    const secondCommit = await reused.prepareCommit([
      { role: "user", content: "follow-up" },
      { role: "assistant", content: "second answer" },
    ], { providerSessionSynced: true });
    await secondCommit.commit();
    expect((await readHistoryRecord(root, "conversation")).providerSession).toMatchObject({ revision: 2 });

    const unsynced = await createDurableHistoryStore({ root }).beginProviderSessionTurn("conversation", "run-3");
    expect(unsynced.providerSessionId).toBe(first.providerSessionId);
    expect(unsynced.providerSessionRevision).toBe(2);
    const unsyncedCommit = await unsynced.prepareCommit([
      { role: "assistant", content: "local-only answer" },
    ], { providerSessionSynced: false });
    await unsyncedCommit.commit();

    const rotated = await createDurableHistoryStore({ root }).beginProviderSessionTurn("conversation", "run-4");
    expect(rotated.providerSessionId).not.toBe(first.providerSessionId);
    expect(rotated.providerSessionRevision).toBe(0);
    await rotated.abort();
  });

  it("never reuses provider context when durable message retention is disabled", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root, maxMessages: 0 });

    const first = await store.beginProviderSessionTurn("conversation", "run-1");
    const committed = await first.prepareCommit([
      { role: "user", content: "private question" },
      { role: "assistant", content: "private answer" },
    ], { providerSessionSynced: true });
    await committed.commit();

    await expect(store.load("conversation")).resolves.toEqual([]);
    const next = await createDurableHistoryStore({ root, maxMessages: 0 })
      .beginProviderSessionTurn("conversation", "run-2");
    expect(next.providerSessionId).not.toBe(first.providerSessionId);
    await next.abort();
  });

  it("rotates a clean provider epoch after an ordinary host-only append", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    const first = await store.beginProviderSessionTurn("conversation", "run-1");
    const committed = await first.prepareCommit([], { providerSessionSynced: true });
    await committed.commit();

    await store.append("conversation", [{ role: "assistant", content: "verbatim host delivery" }]);
    const afterHostAppend = await store.beginProviderSessionTurn("conversation", "run-2");
    expect(afterHostAppend.providerSessionId).not.toBe(first.providerSessionId);
    await afterHostAppend.abort();
  });

  it("retires superseded provider epochs before host-only rotation and dirty recovery", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
      },
    });
    expect(store.providerSessionRetirement).toBe("fail-closed");

    const first = await store.beginProviderSessionTurn("conversation", "run-1");
    const firstCommit = await first.prepareCommit([
      { role: "assistant", content: "answer" },
    ], { providerSessionSynced: true });
    await firstCommit.commit();

    await store.append("conversation", [{ role: "assistant", content: "verbatim host delivery" }]);
    expect(retired).toEqual([first.providerSessionId]);

    const dirty = await store.beginProviderSessionTurn("dirty", "run-dirty");
    await dirty.abort();
    const recovered = await store.beginProviderSessionTurn("dirty", "run-recovered");
    expect(retired).toContain(dirty.providerSessionId);
    expect(recovered.providerSessionId).not.toBe(dirty.providerSessionId);
    await recovered.abort();
  });

  it("retires an unsynchronized epoch and reclaimed dirty-fence epochs by exact id", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      maxConversations: 1,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
      },
    });

    const unsynced = await store.beginProviderSessionTurn("unsynced", "run-unsynced");
    const unsyncedCommit = await unsynced.prepareCommit([], { providerSessionSynced: false });
    await unsyncedCommit.commit();
    expect(retired).toContain(unsynced.providerSessionId);

    const failedA = await store.beginProviderSessionTurn("failed-a", "run-failed-a");
    await failedA.abort();
    const failedB = await store.beginProviderSessionTurn("failed-b", "run-failed-b");
    expect(retired).toContain(failedA.providerSessionId);
    await failedB.abort();
  });

  it("leaves canonical history and its dirty fence reachable when retirement fails", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seeded = createDurableHistoryStore({ root, retireProviderSession: async () => undefined });
    const first = await seeded.beginProviderSessionTurn("conversation", "run-1");
    const committed = await first.prepareCommit([
      { role: "assistant", content: "canonical" },
    ], { providerSessionSynced: true });
    await committed.commit();
    const before = await readHistoryRecord(root, "conversation");

    const failing = createDurableHistoryStore({
      root,
      retireProviderSession: async () => {
        throw new Error("injected retirement failure");
      },
    });
    await expect(failing.prepareAppend("conversation", [
      { role: "assistant", content: "must not publish" },
    ])).rejects.toThrow("injected retirement failure");
    expect(await readHistoryRecord(root, "conversation")).toEqual(before);

    const dirty = await seeded.beginProviderSessionTurn("dirty", "run-dirty");
    await dirty.abort();
    const fencesBefore = await dirtyFenceKeys(root);
    await expect(failing.beginProviderSessionTurn("dirty", "run-recovery"))
      .rejects.toThrow("injected retirement failure");
    expect(await dirtyFenceKeys(root)).toEqual(fencesBefore);
  });

  it("derives a new provider epoch after retention removes a conversation record", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seed = createDurableHistoryStore({ root });
    const original = await seed.beginProviderSessionTurn("original", "run-original");
    const committed = await original.prepareCommit(
      [{ role: "assistant", content: "original answer" }],
      { providerSessionSynced: true },
    );
    await committed.commit();
    const originalPath = (await historyRecords(root)).get("original") as string;
    await utimes(originalPath, new Date(1_000), new Date(1_000));

    const bounded = createDurableHistoryStore({ root, maxConversations: 1 });
    await bounded.append("newer", [{ role: "assistant", content: "newer answer" }]);
    await expect(bounded.load("original")).resolves.toEqual([]);
    const afterRetention = await bounded.beginProviderSessionTurn("original", "run-after-retention");
    expect(afterRetention.providerSessionId).not.toBe(original.providerSessionId);
    await afterRetention.abort();
  });

  it("retires the provider epoch before retention removes its canonical record", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const retireProviderSession = async (providerSessionId: string): Promise<void> => {
      retired.push(providerSessionId);
    };
    const seed = createDurableHistoryStore({ root, retireProviderSession });
    const original = await seed.beginProviderSessionTurn("original", "run-original");
    const committed = await original.prepareCommit([
      { role: "assistant", content: "original answer" },
    ], { providerSessionSynced: true });
    await committed.commit();
    const originalPath = (await historyRecords(root)).get("original") as string;
    await utimes(originalPath, new Date(1_000), new Date(1_000));

    const bounded = createDurableHistoryStore({ root, maxConversations: 1, retireProviderSession });
    await bounded.append("newer", [{ role: "assistant", content: "newer answer" }]);
    expect(retired).toContain(original.providerSessionId);
    await expect(bounded.load("original")).resolves.toEqual([]);
  });

  it("keeps a retirement fence when history unlink fails so a warm mapping cannot resume blank", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    let victimPath: string | undefined;
    let savedVictimPath: string | undefined;
    const retireProviderSession = async (providerSessionId: string, modelKey?: string): Promise<void> => {
      expect(modelKey).toBe("faux:override");
      retired.push(providerSessionId);
      if (victimPath === undefined || savedVictimPath !== undefined) return;
      savedVictimPath = `${victimPath}.saved`;
      await rename(victimPath, savedVictimPath);
      await mkdir(victimPath);
      await writeFile(join(victimPath, "blocks-unlink"), "occupied", { mode: 0o600 });
    };
    const seed = createDurableHistoryStore({ root, retireProviderSession });
    const victim = await seed.beginProviderSessionTurn("victim", "run-victim", { modelKey: "faux:override" });
    const victimCommit = await victim.prepareCommit([
      { role: "assistant", content: "context that must replay" },
    ], { providerSessionSynced: true });
    await victimCommit.commit();
    victimPath = (await historyRecords(root)).get("victim") as string;
    await utimes(victimPath, new Date(1_000), new Date(1_000));

    const bounded = createDurableHistoryStore({
      root,
      maxConversations: 1,
      retireProviderSession,
    });
    await bounded.append("newer", [{ role: "assistant", content: "newer" }]);

    expect(savedVictimPath).toBeDefined();
    await rm(victimPath, { recursive: true });
    await rename(savedVictimPath as string, victimPath);

    expect(retired).toContain(victim.providerSessionId);
    await expect(seed.load("victim")).resolves.toMatchObject([{ content: "context that must replay" }]);
    expect(await dirtyFenceKeys(root)).toContain(historyKeyForTest("victim"));
    expect(JSON.parse(await readFile(join(root, ".locks", `${historyKeyForTest("victim")}.dirty.json`), "utf8")))
      .toMatchObject({ version: 4, modelKey: "faux:override" });
    const recovered = await seed.beginProviderSessionTurn("victim", "run-recovered");
    expect(recovered.providerSessionId).not.toBe(victim.providerSessionId);
    await recovered.abort();
  });

  it("protects an active provider conversation from root retention", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seed = createDurableHistoryStore({ root });
    await seed.append("protected", [{ role: "assistant", content: "protected history" }]);
    await seed.append("victim", [{ role: "assistant", content: "evictable history" }]);
    const records = await historyRecords(root);
    await utimes(records.get("victim") as string, new Date(1_000), new Date(1_000));
    const active = await seed.beginProviderSessionTurn("protected", "active-run");

    const bounded = createDurableHistoryStore({ root, maxConversations: 2 });
    await bounded.append("newcomer", [{ role: "assistant", content: "new history" }]);
    await expect(bounded.load("protected")).resolves.toMatchObject([{ content: "protected history" }]);
    await expect(bounded.load("victim")).resolves.toEqual([]);
    await expect(bounded.load("newcomer")).resolves.toMatchObject([{ content: "new history" }]);
    await active.abort();
  });

  it("keeps canonical history clean on abort and removes the sidecar only after a clean commit", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.append("conversation", [{ role: "assistant", content: "kept canonical" }]);
    const before = await readHistoryRecord(root, "conversation");

    const aborted = await store.beginProviderSessionTurn("conversation", "run-aborted");
    await aborted.abort();
    expect(await readHistoryRecord(root, "conversation")).toEqual(before);
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("conversation")]);

    const restarted = await createDurableHistoryStore({ root })
      .beginProviderSessionTurn("conversation", "run-restarted");
    expect(restarted.providerSessionId).not.toBe(aborted.providerSessionId);
    expect(restarted.providerSessionRevision).toBe(0);
    const committed = await restarted.prepareCommit(
      [{ role: "assistant", content: "cleanly committed" }],
      { providerSessionSynced: true },
    );
    await committed.commit();

    expect(await dirtyFenceKeys(root)).toEqual([]);
    expect(await readHistoryRecord(root, "conversation")).toMatchObject({
      version: 3,
      messages: [{ content: "kept canonical" }, { content: "cleanly committed" }],
      providerSession: { revision: 1 },
    });
  });

  it("bounds failed-new dirty sidecars without evicting canonical history", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seed = createDurableHistoryStore({ root });
    await seed.append("kept", [{ role: "assistant", content: "must survive" }]);
    const bounded = createDurableHistoryStore({ root, maxConversations: 1 });

    for (const conversationId of ["failed-a", "failed-b", "failed-c"]) {
      const turn = await bounded.beginProviderSessionTurn(conversationId, `run-${conversationId}`);
      await turn.abort();
      expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest(conversationId)]);
      await expect(bounded.load("kept")).resolves.toMatchObject([{ content: "must survive" }]);
      await expect(bounded.load(conversationId)).resolves.toEqual([]);
    }

    // A fence for a canonical conversation is never reclaimed merely to admit
    // another provider attempt.
    const protectedTurn = await bounded.beginProviderSessionTurn("kept", "run-protected");
    await protectedTurn.abort();
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("kept")]);
    await expect(bounded.beginProviderSessionTurn("rejected", "run-rejected"))
      .rejects.toThrow(/dirty fences.*1-conversation quota/iu);
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("kept")]);
    await expect(bounded.load("kept")).resolves.toMatchObject([{ content: "must survive" }]);
  });

  it("uses inactive dirty fences as retirement journals on the next unrelated mutation", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
      },
    });

    const crashed = await store.beginProviderSessionTurn("crashed", "run-crashed");
    await crashed.abort();
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest("crashed")]);

    await store.append("unrelated", [{ role: "assistant", content: "maintenance trigger" }]);
    expect(retired).toContain(crashed.providerSessionId);
    expect(await dirtyFenceKeys(root)).toEqual([]);
  });

  it("preserves a committed provider transcript when only dirty-fence cleanup crashed", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const retired: string[] = [];
    const store = createDurableHistoryStore({
      root,
      retireProviderSession: async (providerSessionId) => {
        retired.push(providerSessionId);
      },
    });

    const turn = await store.beginProviderSessionTurn("committed", "run-committed");
    const fencePath = join(root, ".locks", `${historyKeyForTest("committed")}.dirty.json`);
    const fenceBytes = await readFile(fencePath);
    const commit = await turn.prepareCommit([
      { role: "assistant", content: "durably committed" },
    ], { providerSessionSynced: true });
    await commit.commit();

    // Recreate the exact post-rename/pre-fence-cleanup crash state: canonical
    // history is at revision+1 while the old v2 fence is still visible.
    await writeFile(fencePath, fenceBytes);
    await chmod(fencePath, 0o600);
    await store.append("unrelated", [{ role: "assistant", content: "maintenance trigger" }]);

    expect(retired).not.toContain(turn.providerSessionId);
    expect(await dirtyFenceKeys(root)).toEqual([]);
    const resumed = await store.beginProviderSessionTurn("committed", "run-resumed");
    expect(resumed.providerSessionId).toBe(turn.providerSessionId);
    expect(resumed.providerSessionRevision).toBe(1);
    await resumed.abort();
  });

  it("rejects an impossible projected clean record before publishing a dirty sidecar", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root, maxStoreBytes: 1 });

    await expect(store.beginProviderSessionTurn("conversation", "run-impossible"))
      .rejects.toThrow(/aggregate quota/iu);
    expect(await dirtyFenceKeys(root)).toEqual([]);
    await expect(store.stats()).resolves.toMatchObject({ conversations: 0, activePreparedAppends: 0 });
  });

  it("rotates revision overflow to a fresh epoch at revision zero", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    const first = await store.beginProviderSessionTurn("conversation", "run-first");
    const firstCommit = await first.prepareCommit([], { providerSessionSynced: true });
    await firstCommit.commit();

    const path = (await historyRecords(root)).get("conversation") as string;
    const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const providerSession = record.providerSession as Record<string, unknown>;
    await writeFile(path, `${JSON.stringify({
      ...record,
      providerSession: { ...providerSession, revision: Number.MAX_SAFE_INTEGER },
    })}\n`);

    const overflow = await createDurableHistoryStore({ root })
      .beginProviderSessionTurn("conversation", "run-overflow");
    expect(overflow.providerSessionId).not.toBe(first.providerSessionId);
    expect(overflow.providerSessionRevision).toBe(0);
    const overflowCommit = await overflow.prepareCommit([], { providerSessionSynced: true });
    await overflowCommit.commit();
    expect((await readHistoryRecord(root, "conversation")).providerSession).toMatchObject({ revision: 1 });
  });

  it("serializes 30 independent Node processes appending one conversation", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    await compileDurableHistoryFixture(dir);
    const workerPath = join(dir, "worker.mjs");
    await writeFile(workerPath, [
      'import { createDurableHistoryStore } from "./durable-history.mjs";',
      "const [root, index] = process.argv.slice(2);",
      "const store = createDurableHistoryStore({ root });",
      "await store.append('shared', [{ role: 'user', content: `worker-${index}` }]);",
    ].join("\n"));

    await Promise.all(Array.from({ length: 30 }, async (_, index) => {
      await execFileAsync(process.execPath, [workerPath, root, String(index)], {
        env: { ...process.env },
        maxBuffer: 1024 * 1024,
      });
    }));

    const messages = await createDurableHistoryStore({ root }).load("shared");
    expect(messages).toHaveLength(30);
    expect(messages.map((message) => message.content).sort()).toEqual(
      Array.from({ length: 30 }, (_, index) => `worker-${index}`).sort(),
    );
  }, 30_000);

  it("uses a fixed lock shard table instead of leaking one SQLite file per conversation", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root, maxConversations: 1 });

    const first = await store.beginProviderSessionTurn("aborted-0", "run-0");
    await first.abort();
    const locksRoot = join(root, ".locks");
    const initialSqliteLocks = (await readdir(locksRoot))
      .filter((name) => name.endsWith(".sqlite"))
      .sort();
    expect(initialSqliteLocks).toHaveLength(17);
    expect(initialSqliteLocks).toContain("root.sqlite");
    expect(initialSqliteLocks.filter((name) => /^conversation-shard-[a-f0-9]{2}\.sqlite$/u.test(name)))
      .toHaveLength(0);
    expect(initialSqliteLocks.filter((name) => /^logical-session-shard-[a-f0-9]{2}\.sqlite$/u.test(name)))
      .toHaveLength(16);
    expect(initialSqliteLocks.some((name) => /^[a-f0-9]{64}\.sqlite$/u.test(name))).toBe(false);

    for (let index = 1; index < 25; index += 1) {
      const turn = await store.beginProviderSessionTurn(`aborted-${index}`, `run-${index}`);
      await turn.abort();
    }
    const rolloverTurn = await store.beginProviderSessionTurn(
      "aborted-rollover#2026-08-14",
      "run-rollover",
    );
    await rolloverTurn.abort();

    expect((await readdir(locksRoot)).filter((name) => name.endsWith(".sqlite")).sort())
      .toEqual(initialSqliteLocks);
    expect(await sessionClaimCount(root)).toBe(0);
    for (const name of initialSqliteLocks.filter((entry) => entry.startsWith("logical-session-shard-"))) {
      expect((await lstat(join(locksRoot, name))).size).toBeLessThanOrEqual(1024 * 1024);
    }
    expect(await dirtyFenceKeys(root)).toHaveLength(1);
  });

  it("reclaims a full shard of distinct dead session claims before admitting a new key", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const conversationId = "dead-claim-capacity";
    const store = createDurableHistoryStore({ root });
    await store.append(conversationId, [{ role: "assistant", content: "seed" }]);
    const shardPath = logicalSessionShardPathForTest(root, conversationId);
    const database = new DatabaseSync(shardPath);
    try {
      database.exec("PRAGMA journal_mode=DELETE");
      database.exec("PRAGMA synchronous=FULL");
      database.exec("BEGIN IMMEDIATE");
      const insert = database.prepare(`
        INSERT INTO session_claims (claim_key,pid,token,acquired_at_ms) VALUES (?,?,?,?)
      `);
      for (let index = 0; index < 1_024; index += 1) {
        const deadKey = createHash("sha256")
          .update("mono-agent-dead-session-claim-test-v1\0")
          .update(String(index), "utf8")
          .digest("hex");
        insert.run(deadKey, 2_147_483_647, "a".repeat(32), Date.now());
      }
      database.exec("COMMIT");
    } catch (error) {
      try { database.exec("ROLLBACK"); } catch { /* preserve the seeding failure */ }
      throw error;
    } finally {
      database.close();
    }
    expect(await sessionClaimCount(root)).toBe(1_024);

    await store.append(conversationId, [{ role: "assistant", content: "admitted after recovery" }]);

    expect(await sessionClaimCount(root)).toBe(0);
    expect((await lstat(shardPath)).size).toBeLessThanOrEqual(1024 * 1024);
  });

  it("recovers crash-journaled session-claim acquisition and release mutations", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const conversationId = "claim-journal-crash";
    const store = createDurableHistoryStore({ root });
    await store.append(conversationId, [{ role: "assistant", content: "seed" }]);
    const shardPath = logicalSessionShardPathForTest(root, conversationId);
    const claimKey = sessionClaimKeyForTest("logical", conversationId);
    const workerPath = join(dir, "claim-journal-crash-worker.mjs");
    await writeFile(workerPath, [
      'import { DatabaseSync } from "node:sqlite";',
      "const [path, mode, claimKey] = process.argv.slice(2);",
      "const database = new DatabaseSync(path);",
      'database.exec("PRAGMA journal_mode=DELETE");',
      'database.exec("PRAGMA synchronous=FULL");',
      'const token = "a".repeat(32);',
      'if (mode === "release") {',
      "  database.prepare('INSERT INTO session_claims (claim_key,pid,token,acquired_at_ms) VALUES (?,?,?,?)')",
      "    .run(claimKey, process.pid, token, Date.now());",
      "}",
      'database.exec("BEGIN IMMEDIATE");',
      'if (mode === "acquire") {',
      "  database.prepare('INSERT INTO session_claims (claim_key,pid,token,acquired_at_ms) VALUES (?,?,?,?)')",
      "    .run(claimKey, process.pid, token, Date.now());",
      "} else {",
      "  database.prepare('DELETE FROM session_claims WHERE claim_key=? AND pid=? AND token=?')",
      "    .run(claimKey, process.pid, token);",
      "}",
      'process.stdout.write("MUTATED\\n");',
      "setInterval(() => undefined, 60_000);",
    ].join("\n"));

    for (const mode of ["acquire", "release"] as const) {
      const child = spawn(
        process.execPath,
        [workerPath, shardPath, mode, claimKey],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const stderr: Buffer[] = [];
      child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
      const exited = once(child, "exit");
      let appendSettled = false;
      let pendingAppend: Promise<void> | undefined;
      try {
        await waitForChildOutput(child, "MUTATED", 2_000);
        const journalInfo = await lstat(`${shardPath}-journal`);
        expect(journalInfo.isFile()).toBe(true);
        expect(journalInfo.mode & 0o777).toBe(0o600);
        expect(journalInfo.size).toBeLessThanOrEqual(2 * 1024 * 1024);
        const bystanderId = `claim-journal-bystander-${mode}`;
        expect(logicalSessionShardForTest(bystanderId))
          .not.toBe(logicalSessionShardForTest(conversationId));
        await store.append(bystanderId, [
          { role: "assistant", content: "live journal stayed scanner-safe" },
        ]);
        pendingAppend = store.append(conversationId, [
          { role: "assistant", content: `recovered ${mode}` },
        ]).then(() => {
          appendSettled = true;
        });
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
        expect(appendSettled).toBe(false);
        child.kill("SIGKILL");
        await exited;
        await pendingAppend;
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await exited.catch(() => undefined);
        }
        await pendingAppend?.catch(() => undefined);
      }
      expect(Buffer.concat(stderr).toString("utf8")).not.toContain("Error:");
      expect(await sessionClaimCount(root)).toBe(0);
      expect(await readdir(join(root, ".locks"))).not.toContain(`${basename(shardPath)}-journal`);
      const database = new DatabaseSync(shardPath, { readOnly: true });
      try {
        const integrity = database.prepare("PRAGMA integrity_check").get() as { readonly integrity_check: string };
        expect(integrity.integrity_check).toBe("ok");
      } finally {
        database.close();
      }
    }
  }, 20_000);

  it("fails closed for unsafe or oversized session-claim journals", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const conversationId = "unsafe-claim-journal";
    const store = createDurableHistoryStore({ root });
    await store.append(conversationId, [{ role: "assistant", content: "seed" }]);
    const journalPath = `${logicalSessionShardPathForTest(root, conversationId)}-journal`;
    const outside = join(dir, "outside-journal");
    await writeFile(outside, "outside");
    await symlink(outside, journalPath);

    await expect(store.append(conversationId, [{ role: "assistant", content: "blocked" }]))
      .rejects.toThrow(/non-symlink regular file/iu);

    await rm(journalPath);
    await writeFile(journalPath, Buffer.alloc(2 * 1024 * 1024 + 1));
    await chmod(journalPath, 0o600);
    await expect(store.append(conversationId, [{ role: "assistant", content: "still blocked" }]))
      .rejects.toThrow(/journal .* unexpectedly large/iu);
    await rm(journalPath);
  });

  it("keeps and honors legacy per-conversation lock inodes during migration", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.append("legacy-lock", [{ role: "assistant", content: "kept" }]);
    const legacyLockPath = join(root, ".locks", `${historyKeyForTest("legacy-lock")}.sqlite`);
    await writeFile(legacyLockPath, "");
    await chmod(legacyLockPath, 0o600);

    const turn = await store.beginProviderSessionTurn("legacy-lock", "run-legacy-lock");
    await turn.abort();

    expect((await lstat(legacyLockPath)).isFile()).toBe(true);
    expect((await lstat(legacyLockPath)).mode & 0o777).toBe(0o600);
  });

  for (const legacyShard of [false, true]) {
    it(`isolates physical collisions from a live process (${legacyShard ? "claim-aware legacy shard owner" : "current owner"}) and recovers its death`, async () => {
      const dir = await tempDir();
      const root = join(dir, "history");
      const firstId = "cross-process-provider-0#2026-09-19";
      const secondId = Array.from({ length: 1_000 }, (_, i) => `unrelated-provider-${i}`)
        .find((id) => conversationShardForTest(id) === conversationShardForTest(firstId))!;
      expect(secondId).toBeDefined();
      expect(secondId).not.toBe(firstId);
      expect(conversationShardForTest(secondId)).toBe(conversationShardForTest(firstId));
      await compileDurableHistoryFixture(dir);
      const workerPath = join(dir, "collision-owner.mjs");
      // Protocol fixture for >=0.20.0 co-owners: the real store owns the same
      // logical/exact rows and dirty fence, plus the old lifetime shard lock.
      // Do not claim compatibility with pre-claim writers.
      await writeFile(workerPath, [
        'import { createDurableHistoryStore } from "./durable-history.mjs";',
        'import { DatabaseSync } from "node:sqlite";',
        'import { writeFile } from "node:fs/promises";',
        'import { join } from "node:path";',
        'const [root, id, shard, legacy] = process.argv.slice(2);',
        'const turn = await createDurableHistoryStore({ root }).beginProviderSessionTurn(id, "held");',
        'if (legacy === "true") await writeFile(join(root, ".locks", `conversation-shard-${shard}.sqlite`), "", { mode: 0o600 });',
        'const db = legacy === "true" ? new DatabaseSync(join(root, ".locks", `conversation-shard-${shard}.sqlite`)) : undefined;',
        'db?.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");',
        'process.stdout.write(`HELD:${turn.providerSessionId}\\n`);',
        'setInterval(() => {}, 60_000);',
      ].join("\n"));
      const child = spawn(process.execPath, [workerPath, root, firstId,
        conversationShardForTest(firstId).toString(16).padStart(2, "0"), String(legacyShard)],
      { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      const exited = once(child, "exit");
      const retired: string[] = [];
      const store = createDurableHistoryStore({ root, retireProviderSession: async (id) => { retired.push(id); } });
      let unrelated: ReturnType<typeof store.beginProviderSessionTurn> | undefined;
      let same: ReturnType<typeof store.beginProviderSessionTurn> | undefined;
      try {
        await waitForChildOutput(child, "HELD:", 2_000);
        const crashedId = stdout.match(/HELD:([a-f0-9]{64})/u)![1]!;
        let unrelatedReady = false;
        unrelated = store.beginProviderSessionTurn(secondId, "unrelated").then(async (turn) => {
          const prepared = await turn.prepareCommit([{ role: "assistant", content: "independent commit" }], { providerSessionSynced: true });
          await prepared.commit();
          unrelatedReady = true;
          return turn;
        });
        await expect.poll(() => unrelatedReady, { timeout: 2_000 }).toBe(true);
        expect((await store.load(secondId))[0]?.content).toBe("independent commit");
        let sameReady = false;
        same = store.beginProviderSessionTurn(firstId, "recover").then((turn) => {
          sameReady = true;
          return turn;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(sameReady).toBe(false);
        expect(retired).not.toContain(crashedId);
        child.kill("SIGKILL");
        await exited;
        const recovered = await same;
        expect(recovered.providerSessionId).not.toBe(crashedId);
        expect(retired).toContain(crashedId);
        await recovered.abort();
        expect(await sessionClaimCount(root)).toBe(0);
        expect(stderr).not.toContain("Error");
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await exited;
        await (await unrelated)?.abort();
        await (await same)?.abort();
      }
    }, 15_000);
  }

  it("waits for a live cross-process owner and recovers its dirty epoch after process death", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const conversationId = "shared#2026-08-14";
    await compileDurableHistoryFixture(dir);
    const workerPath = join(dir, "crash-worker.mjs");
    await writeFile(workerPath, [
      'import { createDurableHistoryStore } from "./durable-history.mjs";',
      "const store = createDurableHistoryStore({ root: process.argv[2] });",
      "const turn = await store.beginProviderSessionTurn(process.argv[3], 'crashed-run');",
      "process.stdout.write(`${turn.providerSessionId}\\n`);",
      "setInterval(() => undefined, 60_000);",
    ].join("\n"));

    const child = spawn(
      process.execPath,
      [workerPath, root, conversationId],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const [firstChunk] = await once(child.stdout, "data") as [Buffer];
    const crashedSessionId = firstChunk.toString("utf8").trim();
    let recovered = false;
    const recovery = createDurableHistoryStore({ root })
      .beginProviderSessionTurn(conversationId, "recovered-run")
      .then((turn) => {
        recovered = true;
        return turn;
      });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recovered).toBe(false);

    child.kill();
    await once(child, "exit");
    const recoveredTurn = await recovery;
    expect(recoveredTurn.providerSessionId).not.toBe(crashedSessionId);
    expect(recoveredTurn.providerSessionRevision).toBe(0);
    await expect(createDurableHistoryStore({ root }).load(conversationId)).resolves.toEqual([]);
    expect(await dirtyFenceKeys(root)).toEqual([historyKeyForTest(conversationId)]);
    await recoveredTurn.abort();
    expect(await sessionClaimCount(root)).toBe(0);
  }, 20_000);

  it("keeps prepared history invisible until commit and supports abort, restart, and idempotent settlement", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.append("conversation", [{ role: "user", content: "committed" }]);

    const aborted = await store.prepareAppend("conversation", [{ role: "assistant", content: "staged-abort" }]);
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toHaveLength(1);
    await expect(createDurableHistoryStore({ root }).load("conversation"))
      .resolves.toMatchObject([{ content: "committed" }]);
    await expect(store.stats()).resolves.toMatchObject({ activePreparedAppends: 1, conversations: 1 });
    await aborted.abort();
    await aborted.abort();
    await expect(createDurableHistoryStore({ root }).load("conversation"))
      .resolves.toMatchObject([{ content: "committed" }]);
    expect((await readdir(root)).some((name) => name.endsWith(".tmp"))).toBe(false);

    const committed = await store.prepareAppend("conversation", [{ role: "assistant", content: "staged-commit" }]);
    await expect(createDurableHistoryStore({ root }).load("conversation"))
      .resolves.toMatchObject([{ content: "committed" }]);
    await committed.commit();
    await committed.commit();
    await committed.abort();
    await expect(createDurableHistoryStore({ root }).load("conversation")).resolves.toMatchObject([
      { content: "committed" },
      { content: "staged-commit" },
    ]);
    await expect(store.stats()).resolves.toMatchObject({
      activePreparedAppends: 0,
      conversations: 1,
      postCommitMaintenanceFailures: 0,
    });
  });

  it("bounds aggregate live staging bytes independently of committed-history retention", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({
      root,
      maxStoreBytes: 1024 * 1024,
      maxStagedBytes: 8 * 1024,
    });
    const payload = "x".repeat(5 * 1024);
    const first = await store.prepareAppend("first", [{ role: "assistant", content: payload }]);

    await expect(store.prepareAppend("second", [{ role: "assistant", content: payload }]))
      .rejects.toThrow(/staging quota/iu);
    await first.abort();

    const afterRelease = await store.prepareAppend("second", [{ role: "assistant", content: payload }]);
    await afterRelease.abort();
    await expect(store.stats()).resolves.toMatchObject({
      activePreparedAppends: 0,
      limits: { maxStagedBytes: 8 * 1024 },
    });
  });

  it("reaps a dead-owner stage immediately when no active marker protects it", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await store.append("seed", [{ role: "assistant", content: "seed" }]);
    const orphan = join(
      root,
      `.${historyKeyForTest("orphan")}.2147483647.${"a".repeat(24)}.tmp`,
    );
    await writeFile(orphan, "recent crash stage");
    await chmod(orphan, 0o600);

    const prepared = await store.prepareAppend("trigger", [{ role: "assistant", content: "trigger" }]);
    expect((await readdir(root)).some((name) => name === orphan.split("/").at(-1))).toBe(false);
    await prepared.abort();
  });

  it("releases active capacity when abort cannot unlink its staged file", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root, maxStagedBytes: 16 * 1024 });
    const prepared = await store.prepareAppend("aborted", [{ role: "user", content: "staged" }]);
    const stagedName = (await readdir(root)).find((name) => name.endsWith(".tmp")) as string;
    const stagedPath = join(root, stagedName);
    const savedPath = `${stagedPath}.saved`;
    await rename(stagedPath, savedPath);
    await mkdir(stagedPath);
    await writeFile(join(stagedPath, "blocks-unlink"), "occupied", { mode: 0o600 });

    await expect(prepared.abort()).rejects.toThrow();

    await rm(stagedPath, { recursive: true });
    await rename(savedPath, stagedPath);
    await expect(store.stats()).resolves.toMatchObject({ activePreparedAppends: 0 });
    const admitted = await store.prepareAppend("later", [{ role: "assistant", content: "not wedged" }]);
    expect(await readdir(root)).not.toContain(stagedName);
    await admitted.abort();
  });

  it("does not evict committed retention victims when a prepared replacement is aborted", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seed = createDurableHistoryStore({ root });
    await seed.append("committed-a", [{ role: "assistant", content: "must survive" }]);

    const bounded = createDurableHistoryStore({ root, maxConversations: 1 });
    const prepared = await bounded.prepareAppend("staged-b", [{ role: "assistant", content: "never commit" }]);
    await expect(bounded.load("committed-a")).resolves.toMatchObject([{ content: "must survive" }]);
    await expect(bounded.load("staged-b")).resolves.toEqual([]);
    await prepared.abort();

    const restarted = createDurableHistoryStore({ root });
    await expect(restarted.load("committed-a")).resolves.toMatchObject([{ content: "must survive" }]);
    await expect(restarted.load("staged-b")).resolves.toEqual([]);
    await expect(restarted.stats()).resolves.toMatchObject({ conversations: 1, activePreparedAppends: 0 });
  });

  it("does not prune on behalf of another unpublished stage that later aborts", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const bounded = createDurableHistoryStore({ root, maxConversations: 2 });
    await bounded.append("a", [{ role: "assistant", content: "committed a" }]);

    const stagedB = await bounded.prepareAppend("b", [{ role: "assistant", content: "unpublished b" }]);
    await bounded.append("c", [{ role: "assistant", content: "committed c" }]);
    await expect(bounded.load("a")).resolves.toMatchObject([{ content: "committed a" }]);
    await expect(bounded.load("c")).resolves.toMatchObject([{ content: "committed c" }]);

    await stagedB.abort();
    const restarted = createDurableHistoryStore({ root, maxConversations: 2 });
    await expect(restarted.load("a")).resolves.toMatchObject([{ content: "committed a" }]);
    await expect(restarted.load("b")).resolves.toEqual([]);
    await expect(restarted.load("c")).resolves.toMatchObject([{ content: "committed c" }]);
    await expect(restarted.stats()).resolves.toMatchObject({ conversations: 2, activePreparedAppends: 0 });
  });

  it("returns committed success and exposes diagnostics when post-rename maintenance fails", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({
      root,
      now: () => {
        throw new Error("injected post-rename retention failure");
      },
    });

    const prepared = await store.prepareAppend("conversation", [{ role: "assistant", content: "published" }]);
    await expect(prepared.commit()).resolves.toBeUndefined();
    await expect(createDurableHistoryStore({ root }).load("conversation"))
      .resolves.toMatchObject([{ content: "published" }]);
    await expect(store.stats()).resolves.toMatchObject({
      activePreparedAppends: 0,
      postCommitMaintenanceFailures: 1,
      lastPostCommitMaintenanceError: "injected post-rename retention failure",
    });
  });

  it("accepts exactly 64 KiB of UTF-8 content while independently bounding metadata", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history") });
    const exact = "x".repeat(64 * 1024);

    await store.append("exact", [{ role: "user", content: exact }]);
    await expect(store.load("exact")).resolves.toEqual([{ role: "user", content: exact }]);
    await expect(store.append("too-large", [
      { role: "user", content: `${exact}x` },
    ])).rejects.toThrow(/content.*65536/iu);
    await expect(store.append("metadata", [
      { role: "user", content: "small", name: "n".repeat(17 * 1024) },
    ])).rejects.toThrow(/metadata.*16384/iu);
  });

  it("prunes deterministically by age, conversation count, and aggregate bytes", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seed = createDurableHistoryStore({ root });
    await seed.append("a", [{ role: "assistant", content: "same" }]);
    await seed.append("b", [{ role: "assistant", content: "same" }]);
    const records = await historyRecords(root);
    const a = records.get("a") as string;
    const b = records.get("b") as string;
    await utimes(a, new Date(1_000), new Date(1_000));
    await utimes(b, new Date(2_000), new Date(2_000));
    const oneRecordBytes = (await lstat(a)).size;

    const bounded = createDurableHistoryStore({
      root,
      maxStoreBytes: oneRecordBytes * 2,
      maxConversations: 2,
      maxAgeMs: 2_500,
      now: () => 4_000,
    });
    await bounded.append("c", [{ role: "assistant", content: "same" }]);
    await expect(bounded.load("a")).resolves.toEqual([]);
    await expect(bounded.load("b")).resolves.toMatchObject([{ content: "same" }]);
    await expect(bounded.load("c")).resolves.toMatchObject([{ content: "same" }]);
    await expect(bounded.stats()).resolves.toMatchObject({
      conversations: 2,
      bytes: oneRecordBytes * 2,
      limits: { maxStoreBytes: oneRecordBytes * 2, maxConversations: 2, maxAgeMs: 2_500 },
    });

    const countOnly = createDurableHistoryStore({ root, maxConversations: 2, now: () => 5_000 });
    await countOnly.append("d", [{ role: "assistant", content: "same" }]);
    await expect(countOnly.load("b")).resolves.toEqual([]);
    await expect(countOnly.load("c")).resolves.toMatchObject([{ content: "same" }]);
    await expect(countOnly.load("d")).resolves.toMatchObject([{ content: "same" }]);
  });

  it("protects every active staged conversation from retention and stale-temp cleanup", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const seed = createDurableHistoryStore({ root });
    await seed.append("protected", [{ role: "user", content: "old protected" }]);
    await seed.append("victim", [{ role: "user", content: "old victim" }]);

    const prepared = await seed.prepareAppend("protected", [{ role: "assistant", content: "not visible" }]);
    const stagedName = (await readdir(root)).find((name) => name.endsWith(".tmp")) as string;
    await utimes(join(root, stagedName), new Date(0), new Date(0));
    const pruningStore = createDurableHistoryStore({ root, maxConversations: 2, now: () => 2 * 86_400_000 });
    await pruningStore.append("newcomer", [{ role: "assistant", content: "new" }]);

    expect((await readdir(root)).some((name) => name === stagedName)).toBe(true);
    await expect(pruningStore.load("protected")).resolves.toMatchObject([{ content: "old protected" }]);
    await expect(pruningStore.load("victim")).resolves.toEqual([]);
    await expect(pruningStore.load("newcomer")).resolves.toMatchObject([{ content: "new" }]);
    await prepared.abort();
    await expect(pruningStore.load("protected")).resolves.toMatchObject([{ content: "old protected" }]);
  });

  it("rejects an unreservable prepared append without leaking stage bytes or locks", async () => {
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root, maxStoreBytes: 1 });

    await expect(store.prepareAppend("conversation", [{ role: "user", content: "too much" }]))
      .rejects.toThrow(/staging quota/iu);
    expect((await readdir(root)).filter((name) => name.endsWith(".history.json"))).toEqual([]);
    await expect(store.stats()).resolves.toMatchObject({ activePreparedAppends: 0, conversations: 0 });

    const roomy = createDurableHistoryStore({ root });
    await roomy.append("protected", [{ role: "user", content: "keep protected" }]);
    await roomy.append("victim", [{ role: "user", content: "keep victim" }]);
    const active = await roomy.prepareAppend("protected", [{ role: "assistant", content: "active" }]);
    const impossible = createDurableHistoryStore({ root, maxConversations: 1 });
    await expect(impossible.prepareAppend("newcomer", [{ role: "assistant", content: "cannot fit" }]))
      .rejects.toThrow(/conversation quota/iu);
    await expect(roomy.load("victim")).resolves.toMatchObject([{ content: "keep victim" }]);
    await active.abort();
  });

  it("keeps conversation ids path-opaque and collision-free", async () => {
    const dir = await tempDir();
    const store = createDurableHistoryStore({ root: join(dir, "history") });

    await store.append("../same", [{ role: "assistant", content: "one" }]);
    await store.append("..\\same", [{ role: "assistant", content: "two" }]);

    await expect(store.load("../same")).resolves.toMatchObject([{ content: "one" }]);
    await expect(store.load("..\\same")).resolves.toMatchObject([{ content: "two" }]);
    expect((await readdir(join(dir, "history"))).filter((name) => name.endsWith(".history.json"))).toHaveLength(2);
  });

  it("rejects relative roots, oversized inputs, and unsafe retained files", async () => {
    expect(() => createDurableHistoryStore({ root: "relative/history" })).toThrow(/absolute path/iu);
    const dir = await tempDir();
    const root = join(dir, "history");
    const store = createDurableHistoryStore({ root });
    await expect(store.append("conversation", [
      { role: "user", content: "x".repeat(64 * 1024 + 1) },
    ])).rejects.toThrow(/65536/iu);
    await expect(store.load("x".repeat(4097))).rejects.toThrow(/4096/iu);

    await store.append("conversation", [{ role: "assistant", content: "safe" }]);
    const fileName = (await readdir(root)).find((name) => name.endsWith(".history.json")) as string;
    await chmod(join(root, fileName as string), 0o644);
    await expect(store.load("conversation")).rejects.toThrow(/0600/iu);
    await chmod(join(root, fileName), 0o600);
    const conversationLock = "root.sqlite";
    await chmod(join(root, ".locks", conversationLock), 0o644);
    await expect(store.append("conversation", [{ role: "assistant", content: "unsafe lock" }]))
      .rejects.toThrow(/0600/iu);
  });

  it("fails closed for symlink roots and symlink conversation files", async () => {
    const dir = await tempDir();
    const realRoot = join(dir, "real-history");
    const linkedRoot = join(dir, "linked-history");
    const realStore = createDurableHistoryStore({ root: realRoot });
    await realStore.append("conversation", [{ role: "assistant", content: "safe" }]);
    await symlink(realRoot, linkedRoot, "dir");
    await expect(createDurableHistoryStore({ root: linkedRoot }).load("conversation")).rejects.toThrow(/symbolic link/iu);

    const fileName = (await readdir(realRoot)).find((name) => name.endsWith(".history.json")) as string;
    const filePath = join(realRoot, fileName as string);
    await rm(filePath);
    await symlink(join(dir, "outside.json"), filePath);
    await expect(realStore.load("conversation")).rejects.toThrow(/non-symlink regular file/iu);
  });
});

async function historyRecords(root: string): Promise<Map<string, string>> {
  const records = new Map<string, string>();
  for (const name of await readdir(root)) {
    if (!name.endsWith(".history.json")) continue;
    const path = join(root, name);
    const parsed = JSON.parse(await readFile(path, "utf8")) as { conversationId: string };
    records.set(parsed.conversationId, path);
  }
  return records;
}

async function readHistoryRecord(
  root: string,
  conversationId: string,
): Promise<TestHistoryRecord> {
  const path = (await historyRecords(root)).get(conversationId);
  if (path === undefined) throw new Error(`Missing history record for ${conversationId}.`);
  return JSON.parse(await readFile(path, "utf8")) as TestHistoryRecord;
}

function historyKeyForTest(conversationId: string): string {
  return createHash("sha256")
    .update("mono-agent-history-v1\0")
    .update(conversationId.trim(), "utf8")
    .digest("hex");
}

function logicalSessionShardForTest(logicalConversationId: string): number {
  return Number.parseInt(historyKeyForTest(logicalConversationId).slice(0, 8), 16) % 16;
}

function logicalSessionShardPathForTest(root: string, logicalConversationId: string): string {
  const shard = logicalSessionShardForTest(logicalConversationId);
  return join(root, ".locks", `logical-session-shard-${shard.toString(16).padStart(2, "0")}.sqlite`);
}

function sessionClaimKeyForTest(kind: "exact" | "logical", conversationId: string): string {
  return createHash("sha256")
    .update("mono-agent-history-session-claim-v1\0")
    .update(kind, "utf8")
    .update("\0")
    .update(conversationId.trim(), "utf8")
    .digest("hex");
}

function conversationShardForTest(conversationId: string): number {
  return Number.parseInt(historyKeyForTest(conversationId).slice(0, 8), 16) % 16;
}

function logicalShardCollisionForTest(): {
  readonly firstLogicalId: string;
  readonly firstConversationId: string;
  readonly secondLogicalId: string;
  readonly secondConversationId: string;
} {
  const byLogicalShard = new Map<number, Array<{
    readonly logicalId: string;
    readonly conversationId: string;
    readonly conversationShard: number;
  }>>();
  for (let index = 0; index < 1_000; index += 1) {
    const logicalId = `logical-collision-${String(index)}`;
    const conversationId = `${logicalId}#2026-08-14`;
    const logicalShard = logicalSessionShardForTest(logicalId);
    const conversationShard = conversationShardForTest(conversationId);
    const prior = byLogicalShard.get(logicalShard) ?? [];
    const match = prior.find((candidate) => candidate.conversationShard !== conversationShard);
    if (match !== undefined) {
      return {
        firstLogicalId: match.logicalId,
        firstConversationId: match.conversationId,
        secondLogicalId: logicalId,
        secondConversationId: conversationId,
      };
    }
    prior.push({ logicalId, conversationId, conversationShard });
    byLogicalShard.set(logicalShard, prior);
  }
  throw new Error("Could not find a deterministic logical-shard collision for the test.");
}

async function waitForChildOutput(
  child: ReturnType<typeof spawn>,
  marker: string,
  timeoutMs: number,
): Promise<void> {
  let output = "";
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`Timed out waiting for child marker ${marker}: ${output}`));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString("utf8");
      if (!output.includes(marker)) return;
      cleanup();
      resolvePromise();
    };
    const onExit = (code: number | null): void => {
      cleanup();
      rejectPromise(new Error(`Child exited ${String(code)} before ${marker}: ${output}`));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
  });
}

async function sessionClaimCount(root: string): Promise<number> {
  const locksRoot = join(root, ".locks");
  let total = 0;
  for (const name of await readdir(locksRoot)) {
    if (!/^logical-session-shard-[a-f0-9]{2}\.sqlite$/u.test(name)) continue;
    const database = new DatabaseSync(join(locksRoot, name), { readOnly: true });
    try {
      const table = database.prepare(`
        SELECT count(*) AS count FROM sqlite_master
        WHERE type='table' AND name='session_claims'
      `).get() as { readonly count: number };
      if (table.count === 0) continue;
      const claims = database.prepare("SELECT count(*) AS count FROM session_claims")
        .get() as { readonly count: number };
      total += claims.count;
    } finally {
      database.close();
    }
  }
  return total;
}

async function dirtyFenceKeys(root: string): Promise<string[]> {
  const locksRoot = join(root, ".locks");
  return (await readdir(locksRoot))
    .flatMap((name) => {
      const match = /^([a-f0-9]{64})\.dirty\.json$/u.exec(name);
      return match === null ? [] : [match[1] as string];
    })
    .sort();
}

describe("durable provider model binding", () => {
  const a = { modelKey: "faux:base" };
  const b = { modelKey: "faux:override" };

  it("loads a pre-binding v2 history fixture and binds only after a cold reseed", async () => {
    const root = join(await tempDir(), "history");
    const retired: Array<[string, string | undefined]> = [];
    const store = createDurableHistoryStore({ root,
      retireProviderSession: async (id, key) => { retired.push([id, key]); } });
    await store.append("legacy-unbound", []);
    const file = (await historyRecords(root)).get("legacy-unbound")!;
    const fixture = await readFile(new URL("./fixtures/history-v2-unbound.json", import.meta.url));
    await writeFile(file, fixture, { mode: 0o600 });
    expect(await store.load("legacy-unbound")).toHaveLength(2);
    const old = await readHistoryRecord(root, "legacy-unbound");
    const turn = await store.beginProviderSessionTurn("legacy-unbound", "bind", b);
    expect(turn).toMatchObject({
      modelKey: b.modelKey,
      previousModelWasUnbound: true,
      providerSessionRevision: 0,
    });
    expect(turn.previousModelKey).toBeUndefined();
    expect(retired).toEqual([[expect.any(String), undefined]]);
    await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
    expect((await readHistoryRecord(root, "legacy-unbound")).providerSession)
      .toMatchObject({ modelKey: b.modelKey, revision: 1 });
    expect((await readHistoryRecord(root, "legacy-unbound")).providerSession?.epoch).not.toBe(old.providerSession?.epoch);
    const next = await createDurableHistoryStore({ root }).beginProviderSessionTurn("legacy-unbound", "next", b);
    expect(next.providerSessionId).toBe(turn.providerSessionId);
    await next.abort();
  });

  it("retires both committed and dirty-only epochs with their original model keys", async () => {
    const root = join(await tempDir(), "history");
    const retired: Array<[string, string | undefined]> = [];
    const store = createDurableHistoryStore({ root,
      retireProviderSession: async (id, key) => { retired.push([id, key]); } });
    const first = await store.beginProviderSessionTurn("c", "one", a);
    await (await first.prepareCommit([{ role: "user", content: "canonical" }], { providerSessionSynced: true })).commit();
    const second = await store.beginProviderSessionTurn("c", "two", b);
    expect(second.previousModelKey).toBe(a.modelKey);
    await second.abort();
    retired.length = 0;
    const recovered = await store.beginProviderSessionTurn("c", "three", { modelKey: "faux:third" });
    expect(retired).toContainEqual([first.providerSessionId, a.modelKey]);
    expect(retired).toContainEqual([second.providerSessionId, b.modelKey]);
    expect(recovered.providerSessionId).not.toBe(second.providerSessionId);
    expect(await store.load("c")).toEqual([{ role: "user", content: "canonical" }]);
    await recovered.abort();
  });

  it("fails closed when model-change retirement cannot complete", async () => {
    const root = join(await tempDir(), "history");
    let fail = false;
    const store = createDurableHistoryStore({ root, retireProviderSession: async () => {
      if (fail) throw new Error("owner unavailable");
    } });
    const first = await store.beginProviderSessionTurn("c", "one", a);
    await (await first.prepareCommit([], { providerSessionSynced: true })).commit();
    const before = await readHistoryRecord(root, "c");
    fail = true;
    await expect(store.beginProviderSessionTurn("c", "two", b)).rejects.toThrow("owner unavailable");
    expect(await readHistoryRecord(root, "c")).toEqual(before);
    fail = false;
    const next = await store.beginProviderSessionTurn("c", "three", b);
    expect(next.providerSessionId).not.toBe(first.providerSessionId);
    await next.abort();
  });

  it("preserves binding through unsynced commit host-only rotation and revision overflow", async () => {
    const root = join(await tempDir(), "history");
    const store = createDurableHistoryStore({ root, retireProviderSession: async () => undefined });
    const first = await store.beginProviderSessionTurn("c", "one", b);
    await (await first.prepareCommit([], { providerSessionSynced: false })).commit();
    expect((await readHistoryRecord(root, "c")).providerSession).toMatchObject({ ...b, revision: 0 });
    await store.append("c", [{ role: "user", content: "host-only" }]);
    const record = await readHistoryRecord(root, "c");
    expect(record.providerSession).toMatchObject(b);
    await writeFile((await historyRecords(root)).get("c")!, JSON.stringify({ ...record,
      providerSession: { ...record.providerSession, revision: Number.MAX_SAFE_INTEGER } }));
    const next = await store.beginProviderSessionTurn("c", "next", b);
    expect(next).toMatchObject({ ...b, providerSessionRevision: 0 });
    expect(next.previousModelKey).toBeUndefined();
    await next.abort();
  });

  it("strictly validates bound history and version four dirty fences", async () => {
    const root = join(await tempDir(), "history");
    const store = createDurableHistoryStore({ root });
    const turn = await store.beginProviderSessionTurn("c", "one", b);
    const fencePath = join(root, ".locks", `${historyKeyForTest("c")}.dirty.json`);
    const fence = JSON.parse(await readFile(fencePath, "utf8"));
    expect(fence).toMatchObject({ version: 4, ...b });
    await (await turn.prepareCommit([], { providerSessionSynced: true })).commit();
    const file = (await historyRecords(root)).get("c")!;
    const record = await readHistoryRecord(root, "c");
    for (const bad of [{ ...record.providerSession, extra: true }, { ...record.providerSession, modelKey: null },
      { ...record.providerSession, modelKey: "pi:faux:override" }, { epoch: record.providerSession?.epoch, ...b }]) {
      await writeFile(file, JSON.stringify({ ...record, providerSession: bad }));
      await expect(store.load("c")).rejects.toThrow();
    }
    await writeFile(file, JSON.stringify(record));
    await expect(store.beginProviderSessionTurn("c", "oversized", { modelKey: `faux:${"a".repeat(2000)}` })).rejects.toThrow();
    for (const bad of [{ ...fence, extra: true }, { ...fence, modelKey: null },
      { ...fence, modelKey: "pi:faux:override" }, { ...fence, runIdDigest: "invalid" }]) {
      await writeFile(fencePath, JSON.stringify(bad), { mode: 0o600 });
      await expect(store.beginProviderSessionTurn("c", "bad-fence", b)).rejects.toThrow();
    }
    await rm(fencePath);
  });
  it("carries model ownership through retention logical reset and fence recovery", async () => {
    const root = join(await tempDir(), "history");
    const retired: Array<[string, string | undefined]> = [];
    const retireProviderSession = async (id: string, key?: string) => { retired.push([id, key]); };
    const store = createDurableHistoryStore({ root, retireProviderSession });
    const dirty = await store.beginProviderSessionTurn("c#2026-09-09", "dirty", b);
    await dirty.abort();
    await store.resetLogicalConversation("c");
    expect(retired).toEqual([[dirty.providerSessionId, b.modelKey]]);
    expect(await dirtyFenceKeys(root)).toEqual([]);
    const first = await store.beginProviderSessionTurn("victim", "first", b);
    await (await first.prepareCommit([], { providerSessionSynced: true })).commit();
    const path = (await historyRecords(root)).get("victim")!;
    await utimes(path, new Date(1000), new Date(1000));
    const bounded = createDurableHistoryStore({ root, maxConversations: 1, retireProviderSession });
    await bounded.append("new", [{ role: "user", content: "new" }]);
    expect(retired).toContainEqual([first.providerSessionId, b.modelKey]);
    expect(await store.load("victim")).toEqual([]);

    // A matching epoch/revision with another model is not proof of commit.
    const active = await store.beginProviderSessionTurn("proof", "one", b);
    const fencePath = join(root, ".locks", `${historyKeyForTest("proof")}.dirty.json`);
    const fence = JSON.parse(await readFile(fencePath, "utf8"));
    await (await active.prepareCommit([], { providerSessionSynced: true })).commit();
    await writeFile(fencePath, JSON.stringify({ ...fence, modelKey: a.modelKey }), { mode: 0o600 });
    await expect(store.beginProviderSessionTurn("proof", "mismatch", b)).rejects.toThrow("conflicting model bindings");
    expect(JSON.parse(await readFile(fencePath, "utf8")).modelKey).toBe(a.modelKey);
    retired.length = 0;
    // The unrelated mutation's maintenance sweep must reject the same conflict.
    await expect(store.append("maintenance", [{ role: "user", content: "trigger" }]))
      .rejects.toThrow("conflicting model bindings");
    expect(retired).toEqual([]);
    expect(JSON.parse(await readFile(fencePath, "utf8")).modelKey).toBe(a.modelKey);
  });

});

it("commits recovered continuity at the same epoch and next revision without recovery metadata", async () => {
  const root = await tempDir();
  const retired: string[] = [];
  const store = createDurableHistoryStore({ root, retireProviderSession: async (id) => { retired.push(id); } });
  expect(store.readProviderSessionBinding).toBeTypeOf("function");
  const first = await store.beginProviderSessionTurn("recovered", "run-one", { modelKey: "faux:fixture" });
  await (await first.prepareCommit([{ role: "user", content: "cancelled ask" }, { role: "assistant", content: "continuity account" }], { providerSessionSynced: true })).commit();
  const next = await store.beginProviderSessionTurn("recovered", "run-two", { modelKey: "faux:fixture" });
  expect(next.providerSessionId).toBe(first.providerSessionId);
  expect(next.providerSessionRevision).toBe(1);
  await expect(next.prepareCommit([], { providerSessionSynced: "yes" } as never)).rejects.toThrow("providerSessionSynced must be a boolean");
  await (await next.prepareCommit([{ role: "user", content: "unsafe tail" }], { providerSessionSynced: false })).commit();
  expect(retired).toContain(first.providerSessionId);
  const cold = await store.beginProviderSessionTurn("recovered", "run-three", { modelKey: "faux:fixture" });
  expect(cold.providerSessionId).not.toBe(first.providerSessionId);
  expect(cold.providerSessionRevision).toBe(0);
  await cold.abort();
  const record = JSON.parse(await readFile(join(root, `${createHash("sha256").update("mono-agent-history-v1\0recovered").digest("hex")}.history.json`), "utf8"));
  expect(Object.keys(record.providerSession).sort()).toEqual(["epoch", "modelKey", "revision"]);
});
