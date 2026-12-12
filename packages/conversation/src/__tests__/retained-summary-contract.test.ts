import { readCompactionPreview } from "../tool-history/continuity-reader.js";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createContinuityPackSupplier, renderContinuityPack } from "../continuity/pack.js";
import type { LedgerGeneration } from "../continuity/ledger.js";
import type { ConversationHarnessOptions } from "../harness/contracts.js";
import type { ContinuityPreparation, RetainedSummaryBinding } from "../tool-history/continuity-contracts.js";
import { persistContinuityPurge } from "../tool-history/continuity-purge.js";
import { retainContinuityText } from "../tool-history/continuity-payload.js";
import { continuityGenerationId, continuityRecordId } from "../tool-history/continuity-storage.js";
import { ToolHistoryReader } from "../tool-history/reader.js";
import { ToolHistoryWriter } from "../tool-history/writer.js";

const scope = { logicalConversationId: "fictional", currentConversationId: "fictional:bucket", currentRunId: "current" };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const resources: { root: string; writer: ToolHistoryWriter }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of resources.splice(0)) { await f.writer.close(); await rm(f.root, { recursive: true, force: true }); }
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "retained-summary-contract-"));
  const writer = await ToolHistoryWriter.open({ root, continuityEnabled: true });
  resources.push({ root, writer });
  return { root, writer, reader: new ToolHistoryReader(root) };
}
function preparation(operationId = "cut-one", text = "Morgan chose the cobalt rectangle. 🦊"): ContinuityPreparation {
  const recordId = continuityRecordId(scope.currentConversationId, `summary:fiction-journal:${operationId}`);
  return { generationId: continuityGenerationId(), conversationId: scope.currentConversationId, logicalConversationId: scope.logicalConversationId,
    beforeDigest: hash("canonical"), afterDigest: hash("canonical"), action: "checkpoint", latestSummaryRecordId: recordId,
    records: [{ recordId, runId: "source-run", kind: "summary", sequence: 0, text, provenance: "generated",
      source: { epoch: "source-epoch", revision: 3, journalId: "fiction-journal", operationId },
      summary: { model: "faux:summary", operationId, trigger: "manual", coverage: { sourceDigest: hash("coverage") } } }] };
}
async function publish(f: Awaited<ReturnType<typeof fixture>>, input = preparation()) {
  await f.writer.prepareContinuity(input);
  const record = input.records[0]!;
  await f.writer.commitContinuity({ conversationId: input.conversationId, generationId: input.generationId, canonicalDigest: input.afterDigest,
    checkpoint: { status: "published", journalId: record.source!.journalId!, operationId: record.source!.operationId!,
      sourceDigest: record.summary!.coverage.sourceDigest, summaryDigest: retainContinuityText(record.text).sha256,
      ...(record.source?.previewOperationId === undefined ? {} : { previewOperationId: record.source.previewOperationId }) } });
  return input;
}
function alter(f: Awaited<ReturnType<typeof fixture>>, sql: string) {
  const db = new DatabaseSync(f.reader.databasePath);
  try { db.exec(sql); } finally { db.close(); }
}

const previewOne = "abcdef01-2345-4678-89ab-cdef01234567", previewTwo = "abcdef02-2345-4678-89ab-cdef01234567";
function previewPreparation(native: string, operationId: string | undefined, text: string, physical = "fictional#2030-01-02"): ContinuityPreparation {
  const base = preparation(native, text), record = base.records[0]!;
  const recordId = continuityRecordId(physical, `summary:fiction-journal:${native}`);
  return { ...base, conversationId: physical, latestSummaryRecordId: recordId, records: [{ ...record, recordId,
    source: { ...record.source, ...(operationId === undefined ? {} : { previewOperationId: operationId }) } }] };
}

it("reads the exact retained cut, not the current pin, only for the owning logical and physical bucket", async () => {
  const f = await fixture();
  const first = previewPreparation("native-first", previewOne, "The fictional color is cobalt.");
  await f.writer.prepareContinuity(first);
  const preview = (id: string, logical = "fictional", daily = true) => f.reader.getCompactionPreview(logical, id, daily);
  expect(preview(previewOne)).toBeUndefined();
  await expect(f.writer.commitContinuity({ conversationId: first.conversationId, generationId: first.generationId, canonicalDigest: first.afterDigest,
    checkpoint: { status: "published", journalId: "fiction-journal", operationId: "native-first", sourceDigest: hash("coverage"),
      summaryDigest: hash(first.records[0]!.text), previewOperationId: previewTwo } })).rejects.toMatchObject({ code: "continuity_publication_mismatch" });
  await publish(f, first);
  const redacted = "Fictional file: /Users/fictional/private-design.txt";
  await publish(f, previewPreparation("native-second", previewTwo, redacted));
  expect(preview(previewOne)).toEqual({ text: first.records[0]!.text, redacted: false });
  expect(retainContinuityText(redacted).redacted).toBe(true);
  expect(preview(previewTwo)).toEqual({ text: retainContinuityText(redacted).text, redacted: true });
  expect(preview(previewOne, "other")).toBeUndefined();
  expect(preview(previewOne, "fictional", false)).toBeUndefined();
  expect(preview(first.records[0]!.recordId)).toBeUndefined();
  await publish(f, previewPreparation("native-legacy", undefined, "Legacy fictional cut."));
  expect(preview("native-legacy")).toBeUndefined();
  await f.writer.resetConversation("fictional");
  expect(preview(previewOne)).toBeUndefined();
  expect(preview(previewTwo)).toBeUndefined();
});

it.each([
  "UPDATE continuity_records SET truncated=1",
  "UPDATE continuity_records SET retained_text=NULL",
  "UPDATE continuity_records SET retained_text='Changed fictional text'",
  "UPDATE continuity_records SET source_json=json_set(source_json,'$.journalId','other-journal')",
  "UPDATE continuity_generations SET action='publish'",
])("refuses unverifiable preview evidence after %s", async sql => {
  const f = await fixture();
  await publish(f, previewPreparation("native-first", previewOne, "Fictional retained summary."));
  alter(f, sql);
  expect(f.reader.getCompactionPreview("fictional", previewOne, true)).toBeUndefined();
});

it("rechecks the selected record alias even when a caller does not hold a read transaction", async () => {
  const f = await fixture();
  await publish(f, previewPreparation("native-first", previewOne, "Fictional checkpoint."));
  const database = new DatabaseSync(f.reader.databasePath);
  try {
    const interposed = new Proxy(database, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("LIMIT 2")) return statement;
          return { all: (...args: Parameters<typeof statement.all>) => {
            const candidates = statement.all(...args);
            target.prepare("UPDATE continuity_records SET source_json=json_set(source_json,'$.previewOperationId',?)").run(previewTwo);
            return candidates;
          } };
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(readCompactionPreview(interposed, "fictional", previewOne, true)).toBeUndefined();
    expect(readCompactionPreview(database, "fictional", previewTwo, true)?.text).toBe("Fictional checkpoint.");
  } finally { database.close(); }
});

it("rejects a mis-scoped bucket and duplicate committed aliases rather than choosing a row", async () => {
  const f = await fixture();
  await publish(f, previewPreparation("native-first", previewOne, "Fictional summary.", "unrelated#2030-01-02"));
  expect(f.reader.getCompactionPreview("fictional", previewOne, true)).toBeUndefined();
  await publish(f, previewPreparation("native-second", previewTwo, "Second fictional summary."));
  await publish(f, previewPreparation("native-third", previewTwo, "Third fictional summary."));
  expect(f.reader.getCompactionPreview("fictional", previewTwo, true)).toBeUndefined();
});

it("requires committed checkpoint publication, then resolves exact retained bytes after reader restart without writing", async () => {
  const f = await fixture(), input = preparation();
  await f.writer.prepareContinuity(input);
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
  await expect(f.writer.commitContinuity({ conversationId: input.conversationId, generationId: input.generationId, canonicalDigest: input.afterDigest }))
    .rejects.toMatchObject({ code: "continuity_publication_mismatch" });
  await publish(f, input);
  const before = await f.writer.stats();
  const proof = f.reader.eligibleRetainedSummary(scope)!;
  expect(proof).toEqual({ text: input.records[0]!.text, binding: { version: 1, logicalConversationId: scope.logicalConversationId,
    conversationId: scope.currentConversationId, generationId: input.generationId, recordId: input.records[0]!.recordId,
    sha256: hash(input.records[0]!.text), retainedBytes: Buffer.byteLength(input.records[0]!.text), sourceEpoch: "source-epoch", sourceRevision: 3,
    publication: { journalId: "fiction-journal", operationId: "cut-one", sourceDigest: hash("coverage"), summaryDigest: hash(input.records[0]!.text) } } });
  expect(new ToolHistoryReader(f.root).resolveRetainedSummary(scope, proof.binding)).toEqual(proof);
  expect(await f.writer.stats()).toEqual(before);
});

it("separates pinned eligibility from exact historical binding resolution without extending retention", async () => {
  const f = await fixture(); await publish(f);
  const first = f.reader.eligibleRetainedSummary(scope)!;
  await publish(f, preparation("cut-two", "A newer fictional summary."));
  expect(f.reader.eligibleRetainedSummary(scope)!.binding.recordId).not.toBe(first.binding.recordId);
  expect(f.reader.snapshotContinuity(scope).records.map(r => r.recordId)).not.toContain(first.binding.recordId);
  expect(f.reader.resolveRetainedSummary(scope, first.binding)).toEqual(first);
  alter(f, `UPDATE continuity_records SET retained_text=NULL WHERE record_id='${first.binding.recordId}'`);
  expect(f.reader.resolveRetainedSummary(scope, first.binding)).toBeUndefined();
});

it("does not promote forged generated-summary labels and pins from ordinary committed publication", async () => {
  const f = await fixture(), cut = preparation();
  const ordinary = { ...cut, action: "publish" as const, beforeDigest: null };
  await f.writer.prepareContinuity(ordinary);
  await f.writer.commitContinuity({ conversationId: ordinary.conversationId, generationId: ordinary.generationId, canonicalDigest: ordinary.afterDigest });
  expect(f.reader.latestContinuitySummary(scope)).toBeDefined();
  expect(renderContinuityPack(f.reader.snapshotContinuity(scope), []).counts.summary).toBe(1);
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
});

it("rejects an otherwise genuine published checkpoint changed only to ordinary publish action", async () => {
  const f = await fixture(); await publish(f);
  const binding = f.reader.eligibleRetainedSummary(scope)!.binding;
  alter(f, "UPDATE continuity_generations SET action='publish'");
  expect(f.reader.latestContinuitySummary(scope)).toBeDefined();
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
  expect(f.reader.resolveRetainedSummary(scope, binding)).toBeUndefined();
});

it.each([
  "UPDATE continuity_generations SET action='publish'",
  "UPDATE continuity_generations SET before_digest='different'",
  "UPDATE continuity_generations SET state='prepared'",
  "UPDATE continuity_generations SET committed_at_ms=NULL",
  "UPDATE continuity_records SET finalized=0",
  "UPDATE continuity_records SET provenance='unknown'",
  "UPDATE continuity_records SET retained_text='Altered fictional bytes'",
  "UPDATE continuity_records SET text_sha256='altered'",
  "UPDATE continuity_records SET retained_bytes=1",
  "UPDATE continuity_records SET truncated=1",
  "UPDATE continuity_records SET source_json='{}'",
  "UPDATE continuity_records SET source_json='null'",
  "UPDATE continuity_records SET summary_json=NULL",
  "UPDATE continuity_records SET summary_json='{}'",
  "UPDATE continuity_records SET retained_text=NULL",
  "UPDATE continuity_generations SET latest_summary_record_id=NULL",
])("returns no proof for damaged or missing publication provenance: %s", async sql => {
  const f = await fixture(); await publish(f);
  const binding = f.reader.eligibleRetainedSummary(scope)!.binding;
  alter(f, sql);
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
  expect(f.reader.resolveRetainedSummary(scope, binding)).toBeUndefined();
});

it("binds every identity, digest and source field, not just a caller's digest-shaped value", async () => {
  const f = await fixture(); await publish(f);
  const binding = f.reader.eligibleRetainedSummary(scope)!.binding;
  for (const key of ["logicalConversationId", "conversationId", "generationId", "recordId", "sha256", "sourceEpoch"] as const) {
    expect(f.reader.resolveRetainedSummary(scope, { ...binding, [key]: "different" }), key).toBeUndefined();
  }
  for (const key of ["sourceRevision", "retainedBytes"] as const) expect(f.reader.resolveRetainedSummary(scope, { ...binding, [key]: 99 }), key).toBeUndefined();
  for (const key of ["journalId", "operationId", "sourceDigest", "summaryDigest"] as const) {
    expect(f.reader.resolveRetainedSummary(scope, { ...binding, publication: { ...binding.publication, [key]: "different" } }), key).toBeUndefined();
  }
  expect(f.reader.resolveRetainedSummary(scope, { ...binding, version: 2 } as unknown as RetainedSummaryBinding)).toBeUndefined();
  expect(f.reader.resolveRetainedSummary(scope, undefined as unknown as RetainedSummaryBinding)).toBeUndefined();
});

it("requires physical/logical/run and continuation scope without comparing source and destination epochs", async () => {
  const f = await fixture(); await publish(f);
  const binding = f.reader.eligibleRetainedSummary(scope)!.binding;
  for (const wrong of [{ logicalConversationId: "foreign" }, { currentConversationId: "fictional:other-bucket" }, { currentRunId: "source-run" }, { historyBoundary: "missing" }]) {
    expect(f.reader.eligibleRetainedSummary({ ...scope, ...wrong })).toBeUndefined();
    expect(f.reader.resolveRetainedSummary({ ...scope, ...wrong }, binding)).toBeUndefined();
  }
  // An earlier canonical boundary cannot admit a later summary.
  alter(f, "UPDATE continuity_records SET kind='user',summary_json=NULL,provenance='unknown',run_id='boundary'");
  await publish(f, preparation("cut-later"));
  const later = f.reader.eligibleRetainedSummary(scope);
  expect(later?.binding.publication.operationId).toBe("cut-later");
  expect(f.reader.resolveRetainedSummary(scope, later!.binding)).toEqual(later);
  expect(f.reader.eligibleRetainedSummary({ ...scope, historyBoundary: "boundary" })).toBeUndefined();
});

it.each(["epoch", "revision", "journalId", "operationId"] as const)("legacy source missing %s gains no new authority but renders unchanged", async key => {
  const f = await fixture(), cut = preparation(), record = cut.records[0]!, source = { ...record.source };
  delete source[key];
  // Missing journal/operation provenance cannot even pass checkpoint publication;
  // simulate a legacy row only after the host has committed a valid checkpoint.
  await publish(f, cut);
  const before = renderContinuityPack(f.reader.snapshotContinuity(scope), []).text;
  const db = new DatabaseSync(f.reader.databasePath);
  try { db.prepare("UPDATE continuity_records SET source_json=?").run(JSON.stringify(source)); } finally { db.close(); }
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
  expect(renderContinuityPack(f.reader.snapshotContinuity(scope), []).text).toBe(before);
});

it.each(["logical", "physical"] as const)("suppresses pending and completed %s purge without cached proof reuse", async purgeScope => {
  const f = await fixture(); await publish(f);
  const binding = f.reader.eligibleRetainedSummary(scope)!.binding;
  persistContinuityPurge(f.root, { scope: purgeScope, conversationId: purgeScope === "logical" ? scope.logicalConversationId : scope.currentConversationId });
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
  expect(f.reader.resolveRetainedSummary(scope, binding)).toBeUndefined();
  await f.writer.resetConversation(scope.logicalConversationId);
  expect(new ToolHistoryReader(f.root).resolveRetainedSummary(scope, binding)).toBeUndefined();
});

it.each(["reset", "delete"] as const)("suppresses a prepared %s and permits only the retained redacted representation", async action => {
  const f = await fixture(); await publish(f, preparation("redacted", "Keep cobalt. token=sk-abcdefghijklmnopqrstuvwxyz1234567890"));
  const proof = f.reader.eligibleRetainedSummary(scope)!;
  expect(proof.text).not.toContain("sk-abcdefghijklmnopqrstuvwxyz1234567890");
  expect(proof.binding.sha256).toBe(hash(proof.text));
  await f.writer.prepareContinuity({ generationId: continuityGenerationId(), conversationId: scope.currentConversationId,
    logicalConversationId: scope.logicalConversationId, action, beforeDigest: hash("canonical"), afterDigest: action === "delete" ? null : hash("reset"), records: [] });
  expect(f.reader.resolveRetainedSummary(scope, proof.binding)).toBeUndefined();
});

it("exposes only the final successful renderer entry with exact UTF-8 location and whole-pack commitment", async () => {
  const f = await fixture(); await publish(f);
  const snapshot = f.reader.snapshotContinuity(scope), record = snapshot.records[0]!;
  const pack = renderContinuityPack(snapshot, [], 8000, undefined, false, { said: true, tools: false, runs: false }), selection = pack.summarySelection!;
  const entry = Buffer.from(pack.text!).subarray(selection.entry.startByte, selection.entry.endByte).toString();
  expect(entry).toBe(`Generated summary evidence id=${JSON.stringify(record.recordId)} sha256=${JSON.stringify(record.sha256)}: ${JSON.stringify(record.text)}\n`);
  expect(selection).toMatchObject({ recordId: record.recordId, generationId: record.generationId, sha256: record.sha256,
    retainedBytes: record.retainedBytes, packSha256: hash(pack.text!), entry: { sha256: hash(entry) } });
  expect(renderContinuityPack({ records: [], omitted: 0, gaps: 0 }, []).summarySelection).toBeUndefined();
  expect(renderContinuityPack(snapshot, [], 0).summarySelection).toBeUndefined();
  const large = { ...record, text: "Whole summary. ".repeat(1000) };
  const omitted = renderContinuityPack({ ...snapshot, records: [large] }, [], 700);
  expect(omitted.text).toContain("Generated summary omitted");
  expect(omitted.summarySelection).toBeUndefined();
  // The small summary is chosen, but later whole-summary omission disclosures
  // exhaust final headroom. Tentative selection must not survive that failure.
  const rejected = renderContinuityPack({ ...snapshot, records: [record,
    ...Array.from({ length: 15 }, (_, i) => ({ ...large, recordId: `oversized-${i}` }))] }, [], 700);
  expect(rejected.degradedReason).toBe("headroom"); expect(rejected.summarySelection).toBeUndefined();
});

it("does not open SQLite when the owned summary proof wait exhausts the original render deadline", async () => {
  const f = await fixture(); await publish(f);
  const supplier = createContinuityPackSupplier({ toolHistory: { ...f, logicalConversationId: () => scope.logicalConversationId, continuityEnabled: true } } as unknown as ConversationHarnessOptions,
    { conversationId: scope.currentConversationId, userMessage: "Current fictional request.", abortSignal: new AbortController().signal }, scope.currentRunId)!;
  let now = performance.now(), expired = false, lateOpens = 0;
  const originalDeadline = now + 5_000;
  const snapshot = f.reader.snapshotContinuity.bind(f.reader);
  vi.spyOn(f.reader, "snapshotContinuity").mockImplementationOnce(scope => {
    const source = snapshot(scope); now += 750; return source;
  });
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const exec = DatabaseSync.prototype.exec;
  const opens = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (expired && sql.startsWith("PRAGMA busy_timeout=")) lateOpens += 1;
    return exec.call(this, sql);
  });
  const emit = vi.fn(), commit = vi.fn(({ messages }) => messages);
  const proof = vi.fn(async (deadline: number) => { now = deadline + 1; expired = true; });
  try {
    const messages = await supplier.render([], 8000, "cold_rebuild", emit, commit, undefined, proof);
    expect(proof).toHaveBeenCalledExactlyOnceWith(originalDeadline);
    expect(commit).toHaveBeenCalledOnce();
    expect(lateOpens).toBe(0);
    expect(messages[0]?.content).toContain("coverage gap");
    expect(emit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "continuity_pack_injected" }));
    const healthy = await supplier([], 8000, "detached_context", emit);
    expect(healthy[0]?.content).toContain("Generated summary evidence");
    expect(lateOpens).toBeGreaterThan(0); // A later proof-free render uses its own fresh window.
  } finally { opens.mockRestore(); clock.mockRestore(); }
});

it("hands off the checked pack synchronously before its committing notification", async () => {
  const f = await fixture(); await publish(f);
  const supplier = createContinuityPackSupplier({ toolHistory: { ...f, logicalConversationId: () => scope.logicalConversationId, continuityEnabled: true } } as unknown as ConversationHarnessOptions,
    { conversationId: scope.currentConversationId, userMessage: "Current fictional request.", abortSignal: new AbortController().signal }, scope.currentRunId)!;
  const order: string[] = [];
  const messages = await supplier.render([], 8000, "cold_rebuild", event => {
    if (event.type === "continuity_pack_injected") order.push("injection");
  }, ({ messages }) => { order.push("consumer"); return messages; });
  expect(order).toEqual(["consumer", "injection"]);
  expect(messages[0]?.content).toContain("Generated summary evidence");
});

it.each(["omission", "trigger_headroom", "purge", "source_changed", "unavailable"])("clears supplier selection after %s, outside all projected messages", async reason => {
  const f = await fixture(); await publish(f, preparation("supplier", "Whole fictional summary. ".repeat(120)));
  const options = { toolHistory: { ...f, logicalConversationId: () => scope.logicalConversationId, continuityEnabled: true } } as unknown as ConversationHarnessOptions;
  const request = { conversationId: scope.currentConversationId, userMessage: "Current fictional request.", abortSignal: new AbortController().signal };
  const supplier = createContinuityPackSupplier(options, request, scope.currentRunId)!;
  const first = await supplier([], 8000, "cold", () => {});
  expect(supplier.lastRenderedSummary()).toBeDefined();
  expect(Object.keys(first[0]!)).toEqual(["role", "content", "timestamp"]);
  let maxTokens = 8000;
  if (reason === "omission") maxTokens = 500;
  if (reason === "trigger_headroom") maxTokens = 0;
  if (reason === "purge") persistContinuityPurge(f.root, { scope: "logical", conversationId: scope.logicalConversationId });
  if (reason === "source_changed") vi.spyOn(f.reader, "continuitySnapshotVisible").mockReturnValue(false);
  if (reason === "unavailable") {
    vi.spyOn(f.reader, "continuitySnapshotVisible").mockImplementation(() => { throw new Error("Fictional source unavailable"); });
  }
  await supplier([], maxTokens, "retry", () => {});
  expect(supplier.lastRenderedSummary()).toBeUndefined();
});

it("clears the supplier's last renderer selection after final renderer headroom failure", async () => {
  const f = await fixture(); await publish(f);
  const snapshot = f.reader.snapshotContinuity(scope), record = snapshot.records[0]!;
  // Keep the same immutable source across calls. At 700 tokens the whole-summary
  // omission disclosures exhaust final headroom after tentative selection.
  vi.spyOn(f.reader, "snapshotContinuity").mockReturnValue({ ...snapshot, records: [record,
    ...Array.from({ length: 15 }, (_, i) => ({ ...record, recordId: `oversized-${i}`, text: "Whole summary. ".repeat(1000) }))] });
  vi.spyOn(f.reader, "continuitySnapshotVisible").mockReturnValue(true);
  const supplier = createContinuityPackSupplier({ toolHistory: { ...f, logicalConversationId: () => scope.logicalConversationId, continuityEnabled: true } } as unknown as ConversationHarnessOptions,
    { conversationId: scope.currentConversationId, userMessage: "Current fictional request.", abortSignal: new AbortController().signal }, scope.currentRunId)!;
  await supplier([], 8000, "cold", () => {});
  expect(supplier.lastRenderedSummary()).toBeDefined();
  const emit = vi.fn();
  await supplier([], 700, "retry", emit);
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "runtime_warning", error_code: "headroom" }));
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: "continuity_pack_skipped", degradedReason: "headroom", summaryEntries: 0 }));
  expect(supplier.lastRenderedSummary()).toBeUndefined();
});

it("does not leak a fallback layout's summary selection when the final ledger layout omits it", async () => {
  const f = await fixture(); await publish(f, preparation("ledger", "Whole fictional summary. ".repeat(90)));
  const snapshot = f.reader.snapshotContinuity(scope);
  const generation: LedgerGeneration = { id: "fiction-ledger", parent: null, conversationId: scope.currentConversationId,
    logicalId: scope.logicalConversationId, manifest: "fixture", inputs: [], spans: [], coveredOwners: [], uncovered: 0,
    entries: [{ kind: "artifact", value: "Derived fictional detail. ".repeat(8), status: "unknown", sources: [] }] };
  // Find the existing whole-entry admission boundary; no budget or ranking changes.
  const budget = Array.from({ length: 1500 }, (_, i) => 500 + i).find(limit => {
    const fallback = renderContinuityPack(snapshot, [], limit);
    const final = renderContinuityPack(snapshot, [], limit, { generation, records: snapshot.records });
    return fallback.counts.summary === 1 && final.ledgerEntries === 1 && final.counts.summary === 0;
  });
  expect(budget).toBeDefined();
  const final = renderContinuityPack(snapshot, [], budget!, { generation, records: snapshot.records });
  expect(final.text).toContain("Generated summary omitted");
  expect(final.summarySelection).toBeUndefined();
});

it.each(["unavailable", "boundary_unavailable"] as const)("supplies no selection for an initially %s snapshot", async degradedReason => {
  const f = await fixture();
  expect(f.reader.eligibleRetainedSummary(scope)).toBeUndefined();
  vi.spyOn(f.reader, "snapshotContinuity").mockReturnValue({ records: [], omitted: 0, gaps: 1, degradedReason });
  const supplier = createContinuityPackSupplier({ toolHistory: { ...f, logicalConversationId: () => scope.logicalConversationId, continuityEnabled: true } } as unknown as ConversationHarnessOptions,
    { conversationId: scope.currentConversationId, userMessage: "Current.", abortSignal: new AbortController().signal }, scope.currentRunId)!;
  expect((await supplier([], 8000, "cold", () => {}))[0]!.content).toContain("coverage gap");
  expect(supplier.lastRenderedSummary()).toBeUndefined();
});
