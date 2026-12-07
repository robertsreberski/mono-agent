import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import {
  acquireToolHistoryWriter,
  continuityGenerationId,
  continuityRecordId,
  CONTINUITY_USER_VERSION,
  ToolHistoryReader,
  ToolHistoryWriter,
  TOOL_HISTORY_APPLICATION_ID,
  TOOL_HISTORY_DATABASE,
  TOOL_HISTORY_DIRECTORY,
  TOOL_HISTORY_OWNER_DATABASE,
  TOOL_HISTORY_USER_VERSION,
  type ContinuityPreparation,
  type ToolHistoryWriterOptions,
} from "@mono-agent/conversation";
import { afterEach, describe, expect, it, vi } from "vitest";

import { lazyConfiguredToolHistory } from "../composition/configured-tool-history.js";
import { validateMonoAgentFolder } from "../doctor/doctor.js";
import { sessionToolHistorySection } from "../doctor/doctor-session-history.js";
import { ensureStartable } from "../service/start-preflight.js";

const tempDirs: string[] = [];

/**
 * `ToolHistoryWriter.persist` waits at most `persistenceCeilingMs` (default
 * 250 ms) before returning a `deferred` receipt while the accepted worker
 * request continues toward reconciliation. Under the full repo gate every
 * package's vitest runs at once, and a first round-trip that includes worker
 * startup plus SQLite open can exceed 250 ms. That turns a lifecycle assertion
 * into a wall-clock race. These tests are about lifecycle semantics, not the
 * foreground deferral boundary, so lift it.
 */
const HISTORY_CEILING_MS = 30_000;

async function openWriter(
  root: string,
  options: Omit<ToolHistoryWriterOptions, "root" | "persistenceCeilingMs"> = {},
): Promise<ToolHistoryWriter> {
  return await ToolHistoryWriter.open({ ...options, root, persistenceCeilingMs: HISTORY_CEILING_MS });
}

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Fictional continuity generation for one logical conversation. */
function continuityPreparation(conversationId: string, texts: readonly string[]): ContinuityPreparation {
  return {
    generationId: continuityGenerationId(),
    conversationId,
    logicalConversationId: conversationId,
    beforeDigest: digest(`${conversationId}:before`),
    afterDigest: digest(`${conversationId}:after`),
    records: texts.map((text, sequence) => ({
      recordId: continuityRecordId(conversationId, `source-${String(sequence)}`),
      runId: "fiction-run",
      kind: "assistant" as const,
      sequence,
      text,
      provenance: "assistant" as const,
    })),
  };
}

async function publishContinuity(writer: ToolHistoryWriter, input: ContinuityPreparation): Promise<void> {
  await writer.prepareContinuity(input);
  await writer.commitContinuity({
    generationId: input.generationId,
    conversationId: input.conversationId,
    canonicalDigest: input.afterDigest,
  });
}

async function pinFirstRecord(writer: ToolHistoryWriter, input: ContinuityPreparation): Promise<void> {
  await writer.pinContinuity({
    logicalConversationId: input.logicalConversationId,
    recordId: input.records[0]!.recordId,
    ownerKind: "handoff",
    ownerId: `fictional-${input.conversationId}`,
  });
}

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mono-agent-history-doctor-"));
  tempDirs.push(dir);
  return join(dir, "history");
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })));
});

const binding = {
  conversationId: "chat:42",
  logicalConversationId: "chat:42",
  runId: "prior-run",
  isolated: false,
} as const;

describe("sessionToolHistorySection", () => {
  it("skips only the full scan in supervised restart preflight, not ordinary validation", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true });
    try {
      const cwd = join(root, "..");
      const configPath = join(cwd, "mono-agent.config.json");
      await writeFile(join(cwd, "IDENTITY.md"), "# Example agent\n");
      await writeFile(configPath, JSON.stringify({
        runtime: { model: "openai-codex:gpt-6.1-terra" },
        context: { identityPath: "./IDENTITY.md" },
        artifacts: { dir: join(cwd, "artifacts") },
      }));
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        await expect(ensureStartable({ configPath }, {}, { cwd, supervisedRestartPreflight: true }))
          .resolves.toEqual({ ok: true });
        expect(prepare).not.toHaveBeenCalledWith("PRAGMA integrity_check");
        expect(prepare).toHaveBeenCalledWith("PRAGMA application_id");
        expect(prepare).toHaveBeenCalledWith("PRAGMA user_version");
        expect(prepare).toHaveBeenCalledWith("PRAGMA journal_mode");
        expect(prepare).toHaveBeenCalledWith(expect.stringContaining("SELECT name FROM sqlite_master"));

        prepare.mockClear();
        const report = await validateMonoAgentFolder({ cwd, configPath, env: {}, liveness: false });
        expect(report.structurallyValid).toBe(true);
        expect(prepare).toHaveBeenCalledWith("PRAGMA integrity_check");
      } finally { prepare.mockRestore(); }
    } finally { await writer.close(); }
  });

  it("reports pending and invalid purge counts without ids or paths, even with no active continuity writer", async () => {
    const root = await tempRoot(); await mkdir(root, { recursive: true, mode: 0o700 });
    const pending = join(root, ".continuity-purge-" + "a".repeat(64) + ".json");
    const invalid = join(root, ".continuity-purge-" + "b".repeat(64) + ".json");
    await writeFile(pending, JSON.stringify({ scope: "logical", conversationId: "web:purge-doctor-fixture" }), { mode: 0o600 });
    await writeFile(invalid, "{invalid", { mode: 0o600 });
    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status).toBe("waiting");
    expect(section.details).toContain("Continuity purge journals: 1 pending, 1 invalid. Coverage is degraded; affected evidence is unavailable until purged.");
    expect(section.details.join(" ")).not.toContain("purge-doctor-fixture");
    expect(section.details.join(" ")).not.toContain(root);
    await rm(pending); await rm(invalid);
    const clean = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(clean.status).toBe("ok"); expect(clean.details.join(" ")).not.toContain("purge journals");
  });

  it.each(["logical", "physical"] as const)("does not report a stale conflict after a %s purge", async purgeScope => {
    const root = await tempRoot(), writer = await openWriter(root, { continuityEnabled: true });
    const input = continuityPreparation("web:purged-conflict", ["An original fictional quotation."]);
    await publishContinuity(writer, input);
    await expect(writer.prepareContinuity({ ...input, records: input.records.map(record => ({ ...record, text: "A conflicting fictional quotation." })) }))
      .rejects.toMatchObject({ code: "continuity_conflict" });
    expect((await writer.stats()).idempotencyConflicts).toBe(1);
    await writer.close();
    const before = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(before.status).toBe("error");
    const key = digest(JSON.stringify([purgeScope, input.conversationId]));
    await writeFile(join(root, `.continuity-purge-${key}.json`), JSON.stringify({ scope: purgeScope, conversationId: input.conversationId }), { mode: 0o600 });
    const recovered = await openWriter(root, { continuityEnabled: true });
    try { expect((await recovered.stats()).idempotencyConflicts).toBe(0); }
    finally { await recovered.close(); }
    const after = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(after.status).toBe("ok");
    expect(after.details.join(" ")).not.toContain("unresolved lifecycle idempotency conflict");
  });

  it("reports separate zero-byte stores before first use and flags only unsupported direct routes", async () => {
    const root = await tempRoot();
    const supported = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(supported).toMatchObject({ id: "session-tool-history", status: "ok" });
    expect(supported.details).toContain("Message history: 0 files, 0 bytes.");
    expect(supported.details).toContain("Tool history: not created yet (0 bytes).");

    const unsupported = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: false });
    expect(unsupported.status).toBe("waiting");
    expect(unsupported.details.join("\n")).toMatch(/unsupported_route.*persist.*cold-project.*cannot expose History/iu);
  });

  it("reports message bytes separately from retained payload and physical tool-history bytes", async () => {
    const root = await tempRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(join(root, "conversation.history.json"), "{}\n");
    const writer = await openWriter(root);
    await writer.persist(binding, { phase: "invocation", toolCallId: "call-1", toolName: "Read", arguments: { path: "README.md" } });
    await writer.persist(binding, { phase: "result", toolCallId: "call-1", state: "success", content: "ok" });
    await writer.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status, section.details.join("\n")).toBe("ok");
    expect(section.details).toContain("Message history: 1 files, 3 bytes.");
    expect(section.details.join("\n")).toMatch(/Tool history physical storage: 2 files, \d+ bytes/iu);
    expect(section.details.join("\n")).toMatch(/Tool history: 1 calls, 2 records, 0 tombstones, \d+ retained payload bytes, \d+ database bytes/iu);
    // A v2 sidecar keeps today's report: no continuity lines at all.
    expect(section.details.join("\n")).not.toMatch(/continuity/iu);
  });

  it("returns a bounded path-safe diagnostic when the configured history parent is not a directory", async () => {
    const root = await tempRoot();
    await writeFile(root, "private-content-must-not-escape");
    const configuredHistory = join(root, "private-history-child");

    const section = await sessionToolHistorySection({
      historyRoot: configuredHistory,
      requestScopedToolSupported: true,
    });

    expect(section).toEqual({
      id: "session-tool-history",
      label: "Session tool history",
      status: "error",
      details: ["Session tool history could not be inspected (ENOTDIR)."],
    });
    expect(section.details.join("\n")).not.toContain(configuredHistory);
    expect(section.details.join("\n")).not.toContain("private-content-must-not-escape");
  });

  it.skipIf(process.platform === "win32")("rejects a symlinked history root that writer startup would reject", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.close();
    const alias = `${root}-alias`;
    await symlink(root, alias, "dir");

    try {
      const real = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
      const linked = await sessionToolHistorySection({ historyRoot: alias, requestScopedToolSupported: true });

      expect(real.status, real.details.join("\n")).toBe("ok");
      expect(linked.status).toBe("error");
      expect(linked.details).toEqual([
        "Session tool history could not be inspected (HISTORY_ROOT_INSECURE).",
      ]);
      expect(linked.details.join("\n")).not.toContain("Tool history: 0 calls");
    } finally {
      await rm(alias, { force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "returns a bounded path-safe diagnostic when configured history is inaccessible",
    async () => {
      const root = await tempRoot();
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o000);
      const section = await (async () => {
        try {
          return await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
        } finally {
          await chmod(root, 0o700);
        }
      })();

      expect(section).toEqual({
        id: "session-tool-history",
        label: "Session tool history",
        status: "error",
        details: ["Session tool history could not be inspected (EACCES)."],
      });
      expect(section.details.join("\n")).not.toContain(root);
    },
  );

  it("treats a crash-stale zero-byte content database as pristine and writer-recoverable", async () => {
    const root = await tempRoot();
    const initialized = await openWriter(root);
    await initialized.close();
    const path = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);
    await writeFile(path, "", { mode: 0o600 });

    const pristine = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(pristine.status, pristine.details.join("\n")).toBe("ok");
    expect(pristine.details).toContain(
      "Tool history database is a pristine zero-byte file; the next writer can initialize it safely.",
    );
    expect(pristine.details.join("\n")).not.toMatch(/unsupported.*schema|downgrade/iu);

    const recovered = await openWriter(root);
    await expect(recovered.stats()).resolves.toMatchObject({ calls: 0, records: 0 });
    await recovered.close();
    const healthy = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(healthy.status, healthy.details.join("\n")).toBe("ok");
  });

  it("treats a journal beside a pristine zero-byte database as stale recoverable state, not a foreign schema", async () => {
    const root = await tempRoot();
    const initialized = await openWriter(root);
    await initialized.close();
    const path = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);
    await writeFile(path, "", { mode: 0o600 });
    const interrupted = new DatabaseSync(path);
    interrupted.exec(`
      PRAGMA journal_mode=DELETE;
      PRAGMA synchronous=FULL;
      BEGIN IMMEDIATE;
      PRAGMA application_id=${String(TOOL_HISTORY_APPLICATION_ID)};
      CREATE TABLE interrupted(value TEXT);
    `);
    const journalBytes = await readFile(`${path}-journal`);
    expect(journalBytes.byteLength).toBeGreaterThan(0);
    interrupted.exec("ROLLBACK");
    interrupted.close();
    await writeFile(path, "", { mode: 0o600 });
    await writeFile(`${path}-journal`, journalBytes, { mode: 0o600 });

    const stale = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(stale.status, stale.details.join("\n")).toBe("waiting");
    expect(stale.details).toContain(
      "A crash-stale DELETE journal accompanies the pristine tool-history database; the next writer can recover and initialize it safely.",
    );
    expect(stale.details.join("\n")).not.toMatch(/foreign tool-history schema|purged before adoption|downgrade/iu);

    const recovered = await openWriter(root);
    await expect(recovered.stats()).resolves.toMatchObject({ calls: 0, records: 0 });
    await recovered.close();
  });

  it("reports zero-byte owner and live pristine initialization windows as waiting without false corruption", async () => {
    const root = await tempRoot();
    const toolDirectory = join(root, TOOL_HISTORY_DIRECTORY);
    const locksDirectory = join(root, ".locks");
    const contentPath = join(toolDirectory, TOOL_HISTORY_DATABASE);
    const ownerPath = join(locksDirectory, TOOL_HISTORY_OWNER_DATABASE);
    await mkdir(toolDirectory, { recursive: true, mode: 0o700 });
    await mkdir(locksDirectory, { recursive: true, mode: 0o700 });
    await writeFile(contentPath, "", { mode: 0o600 });
    await writeFile(ownerPath, "", { mode: 0o600 });

    const unpublished = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(unpublished.status, unpublished.details.join("\n")).toBe("waiting");
    expect(unpublished.details.join("\n")).toContain("Tool history owner database is a pristine zero-byte file");
    expect(unpublished.details.join("\n")).not.toMatch(/owner database cannot be inspected|foreign tool-history schema|purge/iu);

    const owner = new DatabaseSync(ownerPath);
    owner.exec("CREATE TABLE writer_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pid INTEGER NOT NULL, token TEXT NOT NULL, acquired_at_ms INTEGER NOT NULL)");
    owner.prepare("INSERT INTO writer_owner (singleton,pid,token,acquired_at_ms) VALUES (1,?,?,?)")
      .run(process.pid, "doctor-live-initialization", Date.now());
    owner.close();
    await writeFile(`${contentPath}-journal`, "", { mode: 0o600 });

    const live = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(live.status, live.details.join("\n")).toBe("waiting");
    expect(live.details).toContain("A live writer is still initializing the pristine tool-history database.");
    expect(live.details).toContain(
      "An in-flight DELETE journal is present while the live writer initializes the pristine tool-history database.",
    );
    expect(live.details.join("\n")).not.toMatch(/cannot be inspected|foreign tool-history schema|purge/iu);
  });

  it.each(["absent", "pristine", "live"] as const)(
    "treats missing content as unpublished with owner state %s", async (ownerState) => {
      const root = await tempRoot();
      const toolDirectory = join(root, TOOL_HISTORY_DIRECTORY);
      const locksDirectory = join(root, ".locks");
      const ownerPath = join(locksDirectory, TOOL_HISTORY_OWNER_DATABASE);
      await mkdir(toolDirectory, { recursive: true, mode: 0o700 });
      await mkdir(locksDirectory, { recursive: true, mode: 0o700 });
      if (ownerState !== "absent") {
        await writeFile(ownerPath, "", { mode: 0o600 });
      }
      if (ownerState === "live") {
        const owner = new DatabaseSync(ownerPath);
        try {
          owner.exec("CREATE TABLE writer_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pid INTEGER NOT NULL, token TEXT NOT NULL, acquired_at_ms INTEGER NOT NULL)");
          owner.prepare("INSERT INTO writer_owner (singleton,pid,token,acquired_at_ms) VALUES (1,?,?,?)")
            .run(process.pid, "doctor-owner-before-content", Date.now());
        } finally { owner.close(); }
      }

      const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
      expect(section.status, section.details.join("\n")).toBe("waiting");
      expect(section.details).toContain(ownerState === "live"
        ? "A live writer owns the sidecar and is still initializing the tool-history database."
        : ownerState === "pristine"
          ? "The zero-byte owner database is still initializing before the tool-history database is published."
          : "Tool history database has not been published; the next writer can initialize it safely.");
      if (ownerState !== "live") {
        const initialized = await openWriter(root);
        try { await expect(initialized.stats()).resolves.toMatchObject({ calls: 0, records: 0 }); }
        finally { await initialized.close(); }
      }
    },
  );

  it.each(["dead", "absent"] as const)(
    "rejects deleted content with a non-empty owner database and %s writer", async (ownerState) => {
      const root = await tempRoot();
      const writer = await openWriter(root);
      await writer.close();
      await rm(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE));
      if (ownerState === "dead") {
        const owner = new DatabaseSync(join(root, ".locks", TOOL_HISTORY_OWNER_DATABASE));
        try {
          owner.prepare("INSERT INTO writer_owner (singleton,pid,token,acquired_at_ms) VALUES (1,?,?,?)")
            .run(2_147_483_647, "doctor-dead-owner", Date.now());
        } finally { owner.close(); }
      }

      const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
      expect(section.status, section.details.join("\n")).toBe("error");
      expect(section.details).toContain(
        "Tool history database is missing although a writer previously owned it; restore it or move the history directory aside before starting.",
      );
      expect(section.details.join("\n")).not.toContain("can initialize it safely");
    },
  );

  it("lets a historical recovery failure await the next writer's successful recovery", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.close();
    const database = new DatabaseSync(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE));
    try {
      database.prepare("INSERT INTO writer_stats (key,value,last_detail,updated_at_ms) VALUES (?,?,?,?)")
        .run("recovery_failures", 1, "prior recovery outage", Date.now());
    } finally { database.close(); }
    const before = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(before.status, before.details.join("\n")).toBe("waiting");
    expect(before.details.join("\n")).toContain("1 recovery failure(s) remain");
    const recovered = await openWriter(root);
    try { await expect(recovered.stats()).resolves.toMatchObject({ recoveryFailures: 0 }); }
    finally { await recovered.close(); }
    expect((await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true })).status).toBe("ok");
  });

  it.each([false, true])("leaves a secure crash-stale DELETE journal (hot=%s) for owned writer recovery", async (hot) => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.close();
    const path = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);
    const database = new DatabaseSync(path);
    database.exec("PRAGMA cache_size=1; CREATE TABLE crash_probe (payload BLOB)");
    database.exec("INSERT INTO crash_probe VALUES (zeroblob(262144))");
    database.exec("BEGIN IMMEDIATE; UPDATE crash_probe SET payload=randomblob(262144)");
    const content = await readFile(path);
    const journal = await readFile(`${path}-journal`);
    database.exec("ROLLBACK");
    database.close();
    if (hot) {
      await writeFile(path, content, { mode: 0o600 });
    } else {
      // An unspilled DELETE journal has no valid hot-journal header.
      journal.fill(0, 0, 8);
    }
    await writeFile(`${path}-journal`, journal, { mode: 0o600 });
    const before = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(before.status, before.details.join("\n")).toBe("waiting");
    expect(before.details.join("\n")).toContain(hot
      ? "read-only inspection cannot recover it"
      : "the next writer will recover it before use");
    // Doctor must not consume or alter the journal.
    expect(await readFile(`${path}-journal`)).toEqual(journal);
    const recovered = await openWriter(root);
    await recovered.close();
    expect((await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true })).status).toBe("ok");
  });

  it("reports unresolved writer incidents and returns to healthy after matching operations succeed", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.persist(binding, {
      phase: "invocation", toolCallId: "conflicted-call", toolName: "Read", arguments: { path: "README.md" },
    });
    await writer.persist(binding, {
      phase: "invocation", toolCallId: "conflicted-call", toolName: "Bash", arguments: {},
    });
    await writer.persist(binding, {
      phase: "invocation", toolCallId: "missing-call", toolName: "", arguments: {},
    });
    await writer.close();

    const database = new DatabaseSync(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE));
    const insertStat = database.prepare(`
      INSERT INTO writer_stats (key,value,last_detail,updated_at_ms) VALUES (?,?,?,?)
    `);
    try {
      insertStat.run("maintenance_failures", 1, "prior retention outage", Date.now());
      insertStat.run("recovery_failures", 1, "prior recovery outage", Date.now());
    } finally {
      database.close();
    }

    const degraded = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(degraded.status, degraded.details.join("\n")).toBe("error");
    expect(degraded.details.join("\n")).toContain("1 unresolved lifecycle write incident(s); only the matching tool-phase retry or a retry of the failed run finalization clears that incident.");
    expect(degraded.details.join("\n")).toContain("1 unresolved lifecycle idempotency conflict(s); only the matching tool-phase retry or canonical run-binding retry clears that incident.");
    expect(degraded.details.join("\n")).toContain("1 retention failure(s) remain");
    expect(degraded.details.join("\n")).toContain("1 recovery failure(s) remain");

    const unrelated = await openWriter(root);
    await unrelated.persist({ ...binding, runId: "unrelated-run" }, {
      phase: "invocation", toolCallId: "healthy-call", toolName: "Read", arguments: { path: "README.md" },
    });
    await unrelated.persist({ ...binding, runId: "unrelated-run" }, {
      phase: "result", toolCallId: "healthy-call", state: "success", content: "ok",
    });
    await unrelated.close();

    const stillDegraded = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(stillDegraded.status, stillDegraded.details.join("\n")).toBe("error");
    expect(stillDegraded.details.join("\n")).toContain("1 unresolved lifecycle write incident(s)");
    expect(stillDegraded.details.join("\n")).toContain("1 unresolved lifecycle idempotency conflict(s)");
    expect(stillDegraded.details.join("\n")).not.toContain("retention failure(s) remain");
    expect(stillDegraded.details.join("\n")).not.toContain("recovery failure(s) remain");

    const recoveredWriter = await openWriter(root);
    await recoveredWriter.persist(binding, {
      phase: "invocation", toolCallId: "conflicted-call", toolName: "Read", arguments: { path: "README.md" },
    });
    await recoveredWriter.persist(binding, {
      phase: "invocation", toolCallId: "missing-call", toolName: "Read", arguments: {},
    });
    await recoveredWriter.close();

    const recovered = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(recovered.status, recovered.details.join("\n")).toBe("ok");
    expect(recovered.details.join("\n")).not.toContain("unresolved lifecycle");
  });

  it("returns to healthy when reset retires conflicted and failed lifecycle identities", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.persist(binding, {
      phase: "invocation", toolCallId: "reset-call", toolName: "Read", arguments: {},
    });
    await writer.persist(binding, {
      phase: "invocation", toolCallId: "reset-call", toolName: "Bash", arguments: {},
    });
    await writer.persist(binding, {
      phase: "invocation", toolCallId: "failed-call", toolName: "", arguments: {},
    });
    await writer.close();

    const degraded = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(degraded.status, degraded.details.join("\n")).toBe("error");
    expect(degraded.details.join("\n")).toContain("1 unresolved lifecycle write incident(s)");
    expect(degraded.details.join("\n")).toContain("1 unresolved lifecycle idempotency conflict(s)");

    const reset = await openWriter(root);
    await reset.resetConversation(binding.logicalConversationId);
    await reset.close();
    const healthy = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(healthy.status, healthy.details.join("\n")).toBe("ok");
    expect(healthy.details.join("\n")).not.toContain("unresolved lifecycle");
  });

  it("returns to healthy when retention makes a conflicted call unretryable", async () => {
    const root = await tempRoot();
    const writer = await ToolHistoryWriter.open({
      root,
      retention: { maxCompletedCalls: 1, maxBytes: 1024 * 1024, maxTombstones: 0 },
    });
    const victim = { ...binding, runId: "a-pruned-conflict" };
    const trigger = { ...binding, runId: "z-retention-trigger" };
    await writer.persist(victim, {
      phase: "invocation", toolCallId: "victim-call", toolName: "Read", arguments: {},
    });
    await writer.persist(victim, {
      phase: "result", toolCallId: "victim-call", state: "success", content: "victim",
    });
    await writer.persist(victim, {
      phase: "invocation", toolCallId: "victim-call", toolName: "Bash", arguments: {},
    });
    await writer.persist(trigger, {
      phase: "invocation", toolCallId: "trigger-call", toolName: "Read", arguments: {},
    });
    await writer.persist(trigger, {
      phase: "result", toolCallId: "trigger-call", state: "success", content: "trigger",
    });
    await writer.close();

    const healthy = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(healthy.status, healthy.details.join("\n")).toBe("ok");
    expect(healthy.details.join("\n")).not.toContain("unresolved lifecycle idempotency conflict");
  });

  it("does not classify a graceful close of a dangling invocation as crash recovery", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.persist(binding, { phase: "invocation", toolCallId: "dangling", toolName: "Bash", arguments: {} });
    await writer.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status, section.details.join("\n")).toBe("ok");
    expect(section.details.join("\n")).toContain("Tool history: 1 calls, 2 records");
    expect(section.details.join("\n")).not.toContain("recovered as interrupted");
  });

  it.skipIf(process.platform === "win32").each(["dead", "absent"] as const)(
    "allows startup with a dangling invocation and %s owner, then recovers on first acquisition", async (ownerState) => {
    const root = await tempRoot();
    const fixture = fileURLToPath(new URL(
      "../../../conversation/src/__tests__/fixtures/tool-history-child.mjs",
      import.meta.url,
    ));
    const child = spawn(process.execPath, [fixture, "@mono-agent/conversation", root, "2000", "hold"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    try {
      await waitForChildOutput(child, () => output, "READY");
      child.kill("SIGKILL");
      await once(child, "exit");

      if (ownerState === "absent") {
        const owner = new DatabaseSync(join(root, ".locks", TOOL_HISTORY_OWNER_DATABASE));
        try { owner.exec("DELETE FROM writer_owner"); } finally { owner.close(); }
      }
      const before = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
      expect(before.status, before.details.join("\n")).toBe("waiting");
      expect(before.details).toContain("1 dangling invocation(s) await terminal recovery.");
      expect(new ToolHistoryReader(root).stats()).toMatchObject({ dangling: 1, recovered: 0 });

      const configPath = join(root, "..", "mono-agent.config.json");
      await writeFile(join(root, "..", "IDENTITY.md"), "# Example agent\n");
      await writeFile(configPath, JSON.stringify({
        runtime: { model: "openai-codex:gpt-6.1-terra" },
        context: { identityPath: "./IDENTITY.md" },
        artifacts: { dir: join(root, "..", "artifacts") },
      }));
      // start, restart, and the managed foreground worker share this gate.
      const preflight = await ensureStartable({ configPath }, {}, { configPath, cwd: join(root, "..") });
      expect(preflight).toEqual({ ok: true });
      expect(new ToolHistoryReader(root).stats()).toMatchObject({ dangling: 1, recovered: 0 });

      const lease = await acquireToolHistoryWriter({ root, ownerAcquireCeilingMs: 1_000 });
      try {
        await expect(lease.writer.stats()).resolves.toMatchObject({ dangling: 0, recovered: 1 });
        expect(new ToolHistoryReader(root).search({
          logicalConversationId: "slack:C1",
          currentConversationId: "slack:C1#2026-08-14",
          currentRunId: "after-restart",
        }).items).toMatchObject([{ toolCallId: "crash-call", state: "interrupted", recovered: true }]);
      } finally { await lease.release(); }
      const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });

      expect(section.status, section.details.join("\n")).toBe("waiting");
      expect(section.details.join("\n")).toContain("Tool history: 1 calls, 2 records");
      expect(section.details.join("\n")).toContain("1 invocation(s) were recovered as interrupted without rerun.");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit").catch(() => undefined);
      }
    }
  }, 10_000);

  it.skipIf(process.platform === "win32")("reports a secure live DELETE transaction as waiting instead of error", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    const contentPath = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);
    const journalPath = `${contentPath}-journal`;
    const blocker = new DatabaseSync(contentPath);
    blocker.exec("PRAGMA busy_timeout=0; BEGIN");
    blocker.prepare("SELECT count(*) FROM metadata").get();
    const persistence = writer.persist(binding, {
      phase: "invocation",
      toolCallId: "live-transaction",
      toolName: "Read",
      arguments: { path: "README.md" },
    });
    try {
      const journal = await waitForFile(journalPath);
      expect(Number(journal.mode) & 0o777).toBe(0o600);

      const section = await sessionToolHistorySection({
        historyRoot: root,
        requestScopedToolSupported: true,
      });
      expect(section.status).toBe("waiting");
      expect(section.details).toContain(
        "An in-flight DELETE journal is present under the protected 0700 tool-history directory.",
      );
      expect(section.details.join("\n")).not.toMatch(/journal must be.*0600/iu);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
    await persistence;
    await writer.close();
  }, 10_000);

  it("hard-fails newer schema state with the documented purge-only downgrade path", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.close();
    const path = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);
    const database = new DatabaseSync(path);
    // v3 (continuity) is supported; the first unsupported schema is v3 + 1.
    database.exec(`PRAGMA user_version=${String(CONTINUITY_USER_VERSION + 1)}`);
    database.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status).toBe("error");
    expect(section.details.join("\n")).toContain(
      `Tool-history schema is newer (user_version=${String(CONTINUITY_USER_VERSION + 1)}, current=${String(CONTINUITY_USER_VERSION)}).`,
    );
    expect(section.details.join("\n")).toContain("Downgrade hard-fails until persisted conversation state is purged.");
  });

  it("reports an older compatible schema as upgrade-pending rather than a blocked downgrade", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.close();
    const path = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);
    const database = new DatabaseSync(path);
    database.exec(`PRAGMA user_version=${String(TOOL_HISTORY_USER_VERSION - 1)}`);
    database.close();

    const pending = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(pending.status, pending.details.join("\n")).toBe("waiting");
    expect(pending.details.join("\n")).toContain("Tool-history schema upgrade is pending");
    expect(pending.details.join("\n")).not.toMatch(/downgrade/iu);

    const upgraded = await openWriter(root);
    await upgraded.close();
    const healthy = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(healthy.status, healthy.details.join("\n")).toBe("ok");
  });

  it.skipIf(process.platform === "win32")("rejects a content database that is not owner-only", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root);
    await writer.close();
    await chmod(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE), 0o644);

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status).toBe("error");
    expect(section.details).toContain("Tool history database must be a single-link regular current-user file with mode 0600.");
  });
});

describe("sessionToolHistorySection continuity (schema v3)", () => {
  it("accepts a clean v3 store and reports continuity counts, bytes and pins", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true });
    await writer.persist(binding, { phase: "invocation", toolCallId: "call-1", toolName: "Read", arguments: { path: "README.md" } });
    await writer.persist(binding, { phase: "result", toolCallId: "call-1", state: "success", content: "ok" });
    const alpha = continuityPreparation("web:alpha", ["Morgan chose the cobalt design.", "Avery agreed."]);
    await publishContinuity(writer, alpha);
    await pinFirstRecord(writer, alpha);
    await writer.close();
    const schema = new DatabaseSync(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE), { readOnly: true });
    expect(schema.prepare("PRAGMA user_version").get()).toEqual({ user_version: CONTINUITY_USER_VERSION });
    schema.close();
    const retainedText = Buffer.byteLength("Morgan chose the cobalt design.") + Buffer.byteLength("Avery agreed.");

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status, section.details.join("\n")).toBe("ok");
    expect(section.details.join("\n")).toMatch(/Tool history: 1 calls, 2 records, 0 tombstones, \d+ retained payload bytes, \d+ database bytes/iu);
    expect(section.details).toContain(
      `Conversation continuity: 2 records, 0 tombstones, 1 pins, ${String(retainedText)} retained text bytes (counted in the shared retained payload budget).`,
    );
    expect(section.details).toContain("Continuity generations: 1 committed, 0 unresolved, 0 abandoned (coverage gaps).");
    expect(section.details.join("\n")).not.toMatch(/upgrade is pending|newer|downgrade|Morgan|Avery|web:alpha/iu);
  });

  it("reports unresolved generations as waiting and abandoned gaps without exposing content", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true });
    await publishContinuity(writer, continuityPreparation("web:alpha", ["Morgan chose the cobalt design."]));
    await writer.prepareContinuity(continuityPreparation("web:beta", ["Unpublished fictional reply."]));
    const abandoned = continuityPreparation("web:gamma", ["Superseded fictional reply."]);
    await writer.prepareContinuity(abandoned);
    await expect(writer.reconcileContinuity({ conversationId: abandoned.conversationId, canonicalDigest: digest("web:gamma:advanced") }))
      .resolves.toMatchObject({ status: "abandoned" });
    await writer.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status, section.details.join("\n")).toBe("waiting");
    expect(section.details).toContain("Continuity generations: 1 committed, 1 unresolved, 1 abandoned (coverage gaps).");
    expect(section.details.join("\n")).toContain("1 unresolved continuity generation(s) are prepared but not committed");
    expect(section.details.join("\n")).toContain("1 abandoned continuity generation(s) are retained as content-free coverage gaps");
    expect(section.details.join("\n")).not.toMatch(/Unpublished fictional|Superseded fictional|web:beta|web:gamma/u);
  });

  it("keeps coverage gaps informational: abandoned generations alone leave the section ok", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true });
    await publishContinuity(writer, continuityPreparation("web:alpha", ["Morgan chose the cobalt design."]));
    const abandoned = continuityPreparation("web:gamma", ["Superseded fictional reply."]);
    await writer.prepareContinuity(abandoned);
    await expect(writer.reconcileContinuity({ conversationId: abandoned.conversationId, canonicalDigest: digest("web:gamma:advanced") }))
      .resolves.toMatchObject({ status: "abandoned" });
    await writer.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status, section.details.join("\n")).toBe("ok");
    expect(section.details).toContain("Continuity generations: 1 committed, 0 unresolved, 1 abandoned (coverage gaps).");
    expect(section.details.join("\n")).toContain("1 abandoned continuity generation(s) are retained as content-free coverage gaps (informational)");
    expect(section.details.join("\n")).not.toMatch(/Superseded fictional|web:gamma/u);
  });

  it("reports quota-degraded continuity as waiting while pinned evidence stays counted", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true, retention: { maxBytes: 200 } });
    const pinned = continuityPreparation("web:alpha", ["a".repeat(150)]);
    await publishContinuity(writer, pinned);
    await pinFirstRecord(writer, pinned);
    await expect(writer.prepareContinuity(continuityPreparation("web:beta", ["b".repeat(100)])))
      .rejects.toMatchObject({ code: "continuity_quota_exhausted" });
    await writer.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status, section.details.join("\n")).toBe("waiting");
    expect(section.details).toContain(
      "Conversation continuity: 1 records, 0 tombstones, 1 pins, 150 retained text bytes (counted in the shared retained payload budget).",
    );
    expect(section.details).toContain(
      "Conversation continuity is degraded: retained evidence was skipped because storage, capacity or capture bounds were unavailable. Compaction and canonical publication continue; existing references stay readable when the store is accessible.",
    );
  });

  it.skipIf(process.platform === "win32")("applies the v2 ownership and mode checks to a v3 store before reading continuity", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true });
    await publishContinuity(writer, continuityPreparation("web:alpha", ["Morgan chose the cobalt design."]));
    await writer.close();
    const contentPath = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE);

    await chmod(contentPath, 0o644);
    const insecureFile = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(insecureFile.status).toBe("error");
    expect(insecureFile.details).toContain("Tool history database must be a single-link regular current-user file with mode 0600.");
    expect(insecureFile.details.join("\n")).not.toContain("Conversation continuity:");
    await chmod(contentPath, 0o600);

    await chmod(join(root, TOOL_HISTORY_DIRECTORY), 0o755);
    const insecureDirectory = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(insecureDirectory.status).toBe("error");
    expect(insecureDirectory.details).toContain("Tool history directory must be owned by the current user with mode 0700.");
    await chmod(join(root, TOOL_HISTORY_DIRECTORY), 0o700);

    const healthy = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(healthy.status, healthy.details.join("\n")).toBe("ok");
    expect(healthy.details.join("\n")).toContain("Conversation continuity: 1 records");
  });

  it("hard-fails a v3 store whose continuity tables are missing", async () => {
    const root = await tempRoot();
    const writer = await openWriter(root, { continuityEnabled: true });
    await writer.close();
    const database = new DatabaseSync(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE));
    database.exec("DROP TABLE continuity_pins");
    database.close();

    const section = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(section.status).toBe("error");
    expect(section.details.join("\n")).toContain(
      `Tool-history schema v${String(CONTINUITY_USER_VERSION)} is missing continuity table(s): continuity_pins.`,
    );
    expect(section.details.join("\n")).not.toContain("Conversation continuity:");
  });

  it("logical reset through the configured app path clears one conversation's continuity rows and pins", async () => {
    const root = await tempRoot();
    const seed = await openWriter(root, { continuityEnabled: true });
    const alpha = continuityPreparation("web:alpha", ["Morgan chose the cobalt design.", "Avery agreed."]);
    const beta = continuityPreparation("web:beta", ["Riley kept the sibling note."]);
    for (const input of [alpha, beta]) {
      await publishContinuity(seed, input);
      await pinFirstRecord(seed, input);
    }
    await seed.close();
    const before = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(before.details.join("\n")).toContain("Conversation continuity: 3 records, 0 tombstones, 2 pins");

    const history = lazyConfiguredToolHistory({
      root,
      // The writer's default artifact root, so the shared store is reused unchanged.
      artifactRoot: join(root, "..", "artifacts", "tool-output"),
      rollover: undefined,
      continuityEnabled: true,
    });
    try {
      await history.writer.resetConversation!("web:alpha");
    } finally {
      await history.release?.();
    }

    const after = await sessionToolHistorySection({ historyRoot: root, requestScopedToolSupported: true });
    expect(after.status, after.details.join("\n")).toBe("ok");
    expect(after.details).toContain(
      `Conversation continuity: 1 records, 0 tombstones, 1 pins, ${String(Buffer.byteLength("Riley kept the sibling note."))} retained text bytes (counted in the shared retained payload budget).`,
    );
    expect(after.details).toContain("Continuity generations: 1 committed, 0 unresolved, 0 abandoned (coverage gaps).");
    const reader = new ToolHistoryReader(root);
    const scope = (id: string) => ({ logicalConversationId: id, currentConversationId: id, currentRunId: "fiction-later-run" });
    expect(reader.searchContinuity(scope("web:alpha")).items).toEqual([]);
    expect(reader.getContinuity({ ...scope("web:alpha"), recordId: alpha.records[0]!.recordId }).status).toBe("unavailable");
    expect(reader.searchContinuity(scope("web:beta")).items.map((item) => item.preview)).toEqual(["Riley kept the sibling note."]);
    const database = new DatabaseSync(join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE), { readOnly: true });
    try {
      expect(database.prepare("SELECT count(*) count FROM continuity_generations WHERE logical_id='web:alpha'").get()).toEqual({ count: 0 });
      expect(database.prepare(`SELECT count(*) count FROM continuity_records WHERE record_id IN (${alpha.records.map(() => "?").join(",")})`)
        .get(...alpha.records.map((record) => record.recordId))).toEqual({ count: 0 });
      expect(database.prepare("SELECT owner_id FROM continuity_pins").all()).toEqual([{ owner_id: "fictional-web:beta" }]);
    } finally {
      database.close();
    }
  });
});

async function waitForFile(path: string): Promise<Awaited<ReturnType<typeof lstat>>> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      return await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || Date.now() >= deadline) throw error;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
    }
  }
}

async function waitForChildOutput(
  child: ChildProcess,
  output: () => string,
  marker: string,
): Promise<void> {
  if (output().includes(marker)) return;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timeout = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`Timed out waiting for child marker ${marker}: ${output()}`));
    }, 5_000);
    const onData = (): void => {
      if (!output().includes(marker)) return;
      cleanup();
      resolvePromise();
    };
    const onExit = (code: number | null): void => {
      cleanup();
      rejectPromise(new Error(`Child exited ${String(code)} before ${marker}: ${output()}`));
    };
    const cleanup = (): void => {
      clearTimeout(timeout);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}

it("reports a moved sidecar's artifact-root degradation without rebinding or writing", async () => {
  const root = await tempRoot(), oldRoot = join(root, "old-artifacts", "tool-output"), newRoot = join(root, "new-artifacts", "tool-output");
  const writer = await openWriter(root, { artifactRoot: oldRoot, continuityEnabled: true }); await writer.close();
  const path = join(root, TOOL_HISTORY_DIRECTORY, TOOL_HISTORY_DATABASE), before = await readFile(path);
  const section = await sessionToolHistorySection({ historyRoot: root, artifactRoot: newRoot, requestScopedToolSupported: true });
  expect(section.status).toBe("waiting");
  expect(section.details).toContainEqual(expect.stringContaining("history_artifact_root_mismatch"));
  expect(section.details).toContainEqual(expect.stringContaining("Compaction and canonical history continue"));
  expect(await readFile(path)).toEqual(before);
  expect(JSON.stringify(section)).not.toContain(oldRoot); expect(JSON.stringify(section)).not.toContain(newRoot);
});
