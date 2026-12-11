// Offline importer. Only the explicitly allowlisted pure product redactor loads.
import { readFileSync, statSync, realpathSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { dirname, basename, resolve, join } from "node:path";
import { ROOT, MAX_ROW_BYTES, fail, keys, object, within, inputPath, openSnapshot, sourceStamps, assertUnchanged, jsonLines } from "./continuity-observation-input.mjs";
import { SOURCE_SCHEMA, MAX_SOURCE_BYTES, MAX_RECORDS, INVENTORY_FIELDS, bytes, callKey, digest, emptyQuestions, emptyKeys, inventory, validateSource, ambiguousSteps, gapTier, attachmentReferences } from "./continuity-recorded-schema.mjs";

import { previewWebToolPayloadParts, webToolPayloadRefDigests, webToolPayloadTrust } from "./continuity-observation-tool-payload.mjs";
import { effectiveArguments, webProjectionArguments, hasRedactions, compareCopies, resultCopy, selectResult, textResult, webGroups, normalizeSidecar } from "./continuity-recorded-reconcile.mjs";
export async function readRedactor() {
  if (!existsSync(new URL("../../packages/observability/dist/redaction.js", import.meta.url)) || !existsSync(new URL("../../packages/observability/dist/guards.js", import.meta.url))) fail("RECORDED_REDACTION_BUILD_REQUIRED");
  try {
    const { redactJsonValue } = await import("../../packages/observability/dist/redaction.js");
    if (typeof redactJsonValue !== "function") fail("RECORDED_REDACTION_BUILD_REQUIRED");
    return redactJsonValue;
  }
  catch { fail("RECORDED_REDACTION_BUILD_REQUIRED"); }
}
export function readRecordedManifest(path) {
  path = inputPath(process.cwd(), path);
  if (statSync(path).size > MAX_ROW_BYTES) fail("RECORDED_MANIFEST_TOO_LARGE");
  let m;
  try { m = JSON.parse(readFileSync(path, "utf8")); } catch { fail("INVALID_RECORDED_MANIFEST"); }
  if (!keys(m, ["schema", "web"], ["agent", "sidecar", "journal"]) || m.schema !== "continuity-recorded-manifest-v1"
    || (m.agent !== undefined && (typeof m.agent !== "string" || !m.agent))) fail("INVALID_RECORDED_MANIFEST");
  const base = dirname(path);
  if (m.journal !== undefined && (!keys(m.journal, ["path", "conversationId"]) || typeof m.journal.conversationId !== "string" || !m.journal.conversationId)) fail("INVALID_RECORDED_JOURNAL_BINDING");
  return { ...m, manifestPath: path, web: inputPath(base, m.web),
    ...(m.sidecar === undefined ? {} : { sidecar: inputPath(base, m.sidecar) }),
    ...(m.journal === undefined ? {} : { journal: { ...m.journal, path: inputPath(base, m.journal.path) } }) };
}
export function privateOutput(path, protectedPaths = []) {
  if (typeof path !== "string" || !path || path.includes("\0")) fail("RECORDED_OUTPUT_REFUSED");
  const lexical = resolve(path);
  if (within(ROOT, lexical)) fail("RECORDED_OUTPUT_REFUSED");
  const parent = realpathSync(dirname(lexical)), target = join(parent, basename(lexical)), s = statSync(parent);
  if (within(ROOT, target) || protectedPaths.some(p => within(target, realpathSync(p)))
    || typeof process.getuid !== "function" || s.uid !== process.getuid() || (s.mode & 0o7777) !== 0o700) fail("RECORDED_OUTPUT_REFUSED");
  if (existsSync(target)) fail("EEXIST");
  return target;
}
function requireColumns(db, table, columns) {
  const actual = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!Object.entries(columns).every(([name, type]) => actual.some(c => c.name === name && c.type.toUpperCase() === type))) fail("UNSUPPORTED_RECORDED_SCHEMA");
}
// Bound TEXT/BLOB allocations before selecting a row, including optional columns.
function* rows(db, table, where, args, order, retain, select) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().filter(c => !select || select.includes(c.name));
  const quote = name => `"${name.replaceAll('"', '""')}"`;
  const rowBytes = columns.map(c => `coalesce(length(CAST(${quote(c.name)} AS BLOB)),0)`).join("+");
  if (db.prepare(`SELECT 1 FROM ${table} WHERE (${where}) AND (${rowBytes})>${MAX_ROW_BYTES} LIMIT 1`).get(...args)) fail("RECORDED_ROW_TOO_LARGE");
  for (const row of db.prepare(`SELECT ${select ? select.map(quote).join(",") : "*"} FROM ${table} WHERE ${where} ORDER BY ${order}`).iterate(...args)) {
    retain(row); yield row;
  }
}
function parsePayload(record) {
  if (!record) return { present: false };
  try {
    if (digest(record.payload_json) !== record.payload_sha256 || ![0, 1].includes(record.truncated)
      || record.retained_bytes !== Buffer.byteLength(record.payload_json) || !Number.isSafeInteger(record.original_bytes) || record.original_bytes < 0) return { present: false, malformed: true };
    return { present: true, value: JSON.parse(record.payload_json), truncated: record.truncated === 1 };
  }
  catch { return { present: false, malformed: true }; }
}
function compare(aPresent, a, bPresent, b) {
  if (!aPresent || !bPresent) return "missing";
  if (bytes(a) === bytes(b)) return "exact";
  if (textResult(a) !== undefined && textResult(a) === textResult(b)) return "text_equivalent";
  return "different";
}
const failed = state => ["error", "failed", "rejected", "exit_nonzero", "timeout", "signal", "cancelled", "interrupted"].includes(state);

export async function readRecordedSource(manifest, conversationId) {
  if (typeof conversationId !== "string" || !conversationId || conversationId.length > 512 || conversationId.includes("\0")) fail("INVALID_RECORDED_CONVERSATION");
  const m = typeof manifest === "string" ? readRecordedManifest(manifest) : manifest;
  if (m.journal && m.journal.conversationId !== conversationId) fail("RECORDED_JOURNAL_BINDING_MISMATCH");
  const paths = [m.manifestPath, m.web, m.sidecar, m.journal?.path].filter(Boolean), stamps = sourceStamps(paths);
  let size = 0, records = 0;
  const retain = row => {
    size += Buffer.byteLength(JSON.stringify(row)); records++;
    if (size > MAX_SOURCE_BYTES || records > MAX_RECORDS) fail("RECORDED_CAPACITY_EXCEEDED");
  };
  const counts = Object.fromEntries(INVENTORY_FIELDS.map(k => [k, 0]));
  const source = { schema: SOURCE_SCHEMA, dataClass: "private-recorded", conversationId,
    provenance: paths.map((path, index) => ({ index, path, stamp: stamps[index][1] })),
    web: { threads: [], turns: [], messages: [] }, sidecar: null, journal: null, tools: [], steps: [], outcomes: [], coverage: [],
    transport: { attachmentMetadata: "table-and-parts-v1", webMessageOrder: "created_at,rowid", identity: "name-canonical-arguments-fifo", identityReason: "packages/turn/src/tools/mcp/tools.ts:178-179 omits toolCallId from MCP requests", arguments: "unchanged", schemas: "unavailable-unless-explicitly-supplied", resultAdaptation: "native-content-or-text-envelope", byteEquivalence: "not-claimed", clipping: "must-be-measured-by-replay" } };
  const gap = (code, location) => source.coverage.push({ code, location, tier: gapTier(code) });
  const redact = await readRedactor();
  let web, sidecar;
  try {
    web = openSnapshot(m.web, "web");
    const payloadTrustFor = webToolPayloadTrust(web), payloadRefDigests = webToolPayloadRefDigests(web);
    for (const thread of rows(web, "threads", "conversation_id=?", [conversationId], "id", retain)) {
      if (m.agent !== undefined && thread.source_id !== m.agent) continue;
      source.web.threads.push(thread);
      for (const turn of rows(web, "turns", "thread_id=?", [thread.id], "started_at,id", retain)) source.web.turns.push(turn);
      for (const message of rows(web, "messages", "thread_id=?", [thread.id], "created_at,rowid", retain)) source.web.messages.push(message);
    }
    if (!source.web.threads.length) fail("RECORDED_CONVERSATION_NOT_FOUND");
    if (new Set(source.web.threads.map(t => t.source_id)).size !== 1) fail("RECORDED_AGENT_AMBIGUOUS");
    counts.threads = source.web.threads.length; counts.turns = source.web.turns.length; counts.messages = source.web.messages.length;
    for (const turn of source.web.turns) {
      if (!["complete", "completed"].includes(turn.status)) { counts.partialTurns++; gap("partial_turn", { turnId: turn.id }); }
    }
    if (source.web.threads.length > 1) gap("cross_thread_order_unknown", { source: "web" });
    const turnIds = new Set(source.web.turns.map(t => t.id));
    const byId = new Map(), webSteps = [], steerIds = new Set(), subagentIds = new Set(), outcomesAdded = new Set(), journalResultCounts = new Map();
    for (const row of source.web.messages) {
      try { for (const part of JSON.parse(row.parts_json)) if (part?.type === "subagent" || part?.type === "tool-call" && part.toolName === "Agent") subagentIds.add(part.toolCallId); } catch { /* diagnosed below */ }
    }
    const attachmentColumns = { id: "TEXT", thread_id: "TEXT", message_id: "TEXT", name: "TEXT", content_type: "TEXT", size_bytes: "INTEGER", kind: "TEXT", status: "TEXT", uploaded: "INTEGER", storage_name: "TEXT", created_at: "TEXT", updated_at: "TEXT", origin: "TEXT" };
    const hasAttachments = web.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'").get();
    if (hasAttachments) requireColumns(web, "attachments", attachmentColumns);
    for (const row of source.web.messages) {
      row.attachments = hasAttachments ? [...rows(web, "attachments", "message_id=? AND thread_id=?", [row.id, row.thread_id], "created_at,rowid", retain, Object.keys(attachmentColumns))] : [];
      if (row.attachments.some(a => typeof a.id !== "string" || typeof a.content_type !== "string" || typeof a.kind !== "string" || !Number.isSafeInteger(a.size_bytes) || a.size_bytes < 0)) fail("UNSUPPORTED_RECORDED_SCHEMA");
      // Table metadata still counts if parts_json is malformed. No storage file is opened.
      let parsed; try { parsed = JSON.parse(row.parts_json); } catch { /* diagnosed below */ }
      for (const a of attachmentReferences(row, Array.isArray(parsed) ? parsed : [])) {
        counts.attachments++; counts[{ image: "attachmentImages", document: "attachmentDocuments", other: "attachmentOther" }[a.kind]]++;
        gap("attachment_bytes_unavailable", { source: "web", messageId: row.id, turnId: row.turn_id,
          ...(a.partIndex === undefined ? { attachmentIndex: a.attachmentIndex } : { partIndex: a.partIndex }) });
      }
      if (!turnIds.has(row.turn_id)) gap("unassigned_message", { messageId: row.id });
      if (!["complete", "completed"].includes(row.status)) gap("partial_message", { messageId: row.id });
      let parts;
      try { parts = JSON.parse(row.parts_json); } catch { /* retain the original malformed string */ }
      if (!Array.isArray(parts)) { counts.malformedParts++; gap("malformed_parts", { messageId: row.id }); continue; }
      // A schema-47 payload reference is a preview of a body this reader never opens.
      parts = previewWebToolPayloadParts(parts, payloadTrustFor(row.id), payloadRefDigests(row.id));
      const step = { messageId: row.id, turnId: row.turn_id, calls: [] }, toolAt = new Map();
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index], provenance = { source: "web", messageId: row.id, turnId: row.turn_id, partIndex: index };
        if (!object(part) || typeof part.type !== "string") { counts.malformedParts++; gap("malformed_part", provenance); continue; }
        if (part.type === "conversation-marker") counts.markers++;
        if (part.type === "telemetry") counts.telemetry++;
        if (part.type === "steer" || part.type === "live-input") {
          const id = part.inputId ?? `${row.id}:${index}`;
          if (!steerIds.has(id)) { counts.steers++; steerIds.add(id); }
        }
        if (part.type === "subagent" || part.type === "tool-call" && part.toolName === "Agent") {
          if (outcomesAdded.has(part.toolCallId)) continue;
          outcomesAdded.add(part.toolCallId); counts.subagentOutcomes++;
          source.outcomes.push({ role: "assistant", kind: "recorded-subagent-outcome", toolCallId: part.toolCallId ?? null,
            ...(Object.hasOwn(part, "result") ? { result: part.result } : {}), status: part.status ?? "unknown", provenance,
            childrenReplayed: false });
          if (!Object.hasOwn(part, "result")) gap("subagent_outcome_missing", provenance);
          if (part.argsTruncated === true || part.resultTruncated === true || part.history?.truncated === true) { counts.truncated++; gap("subagent_outcome_truncated", provenance); }
          if (!["complete", "completed", "error", "failed"].includes(part.status)) gap("subagent_terminal_state_unknown", provenance);
          // Only the parent invocation enters the inert queue; child calls stay opaque.
        }
        const subagent = part.type === "subagent" || part.type === "tool-call" && part.toolName === "Agent";
        if (part.type !== "tool-call" && !subagent) continue;
        const toolName = part.type === "subagent" ? "Agent" : part.toolName;
        if (typeof part.toolCallId !== "string" || !part.toolCallId || typeof toolName !== "string" || !toolName) { counts.malformedParts++; gap("malformed_tool", provenance); continue; }
        const tool = { id: part.toolCallId, name: toolName, ...(subagent ? { kind: "subagent_outcome", childrenReplayed: false } : {}), ...(Object.hasOwn(part, "args") ? { args: part.args } : {}),
          ...(Object.hasOwn(part, "result") ? { result: part.result } : {}), ...(Object.hasOwn(part, "structuredResult") ? { structuredResult: part.structuredResult } : {}), state: part.status ?? "unknown",
          isError: ["error", "failed"].includes(part.status) || part.result?.isError === true, history: part.history ?? null, provenance: [provenance], gaps: [], reconciliation: "web_only" };
        if (!Object.hasOwn(tool, "args")) tool.gaps.push("arguments_missing");
        else if (!object(tool.args)) tool.gaps.push("arguments_not_object");
        if (!["complete", "completed", "error", "failed"].includes(tool.state)) tool.gaps.push("tool_terminal_state_unknown");
        tool.webArgs = part.args;
        tool.argsTruncated = part.argsTruncated === true;
        tool.resultRepresentations = Object.hasOwn(tool, "result") ? [resultCopy("web", tool.result, { truncated: part.resultTruncated === true, originalBytes: part.resultBytes })] : [];
        if (tool.argsTruncated || part.resultTruncated === true) counts.truncated++;
        // Repeated materializations of a call are references, not a second execution.
        const oldIndex = byId.get(tool.id), old = source.tools[oldIndex];
        if (old) {
          old.provenance.push(provenance);
          if (callKey(old.name, old.args) !== callKey(tool.name, tool.args) || bytes(old.result) !== bytes(tool.result)) old.gaps.push("duplicate_web_conflict");
          continue;
        }
        byId.set(tool.id, source.tools.length); step.calls.push(source.tools.length); toolAt.set(source.tools.length, index); source.tools.push(tool);
      }
      if (step.calls.length) for (const group of webGroups(parts, step.calls, toolAt)) webSteps.push({ ...step, ...group });
    }
    if (m.journal) {
      source.journal = { header: null, records: [], binding: "caller-asserted", conversationId };
      let previous = null, seq = 0;
      const inputTurns = new Set(), recordIds = new Set();
      const kinds = ["turn_start", "turn_end", "operation_start", "operation_end", "message", "tool_call", "tool_result", "compaction", "interruption", "rewind", "model_change", "input_queued", "input_consumed", "owner_binding", "handle_binding", "handle_retired"];
      for await (const r of jsonLines(m.journal.path)) {
        retain(r);
        if (!source.journal.header) {
          if (r.format !== "mono-harness" || r.version !== 2 || r.ownershipSchemaVersion !== 1 || r.ownership?.kind !== "unbound" || typeof r.journalId !== "string" || typeof r.initialHandle?.id !== "string" || r.id !== r.initialHandle.id) fail("UNSUPPORTED_JOURNAL_SCHEMA");
          source.journal.header = r; continue;
        }
        if (r.schemaVersion !== 2 || typeof r.id !== "string" || !r.id || recordIds.has(r.id) || typeof r.turnId !== "string" || !r.turnId
          || (r.operationId !== undefined && (typeof r.operationId !== "string" || !r.operationId))
          || r.parentId !== previous || r.seq !== seq + 1 || !Number.isSafeInteger(r.timestamp) || !object(r.payload) || !kinds.includes(r.kind)) fail("INVALID_JOURNAL_RECORD");
        recordIds.add(r.id); previous = r.id; seq = r.seq; source.journal.records.push(r);
        if (r.kind === "rewind") gap("journal_rewind_requires_branch_selection", { recordId: r.id });
        if (r.kind === "interruption") gap("native_interruption", { recordId: r.id, turnId: r.turnId });
        if (r.kind === "input_consumed") {
          if (inputTurns.has(r.turnId) && !steerIds.has(r.payload.inputId)) { counts.steers++; steerIds.add(r.payload.inputId); }
          inputTurns.add(r.turnId);
        }
      }
      if (!source.journal.header) fail("UNSUPPORTED_JOURNAL_SCHEMA");
      counts.journalRecords = source.journal.records.length;
      const nativeResults = new Map();
      for (const r of source.journal.records) {
        const msg = r.payload.message;
        if ((r.kind === "message" || r.kind === "tool_result" && r.payload.phase === "returned") && msg?.role === "toolResult") {
          const key = `${r.operationId ?? r.turnId}\0${msg.toolCallId}`;
          if (!nativeResults.has(key)) nativeResults.set(key, []);
          // Receipt/placement clocks differ; no other message field is omitted.
          const signature = bytes(Object.fromEntries(Object.entries(msg).filter(([key]) => key !== "timestamp")));
          const candidates = nativeResults.get(key), receipt = candidates.find(c => c.kinds.size === 1 && !c.kinds.has(r.kind) && c.signature === signature);
          if (receipt) { receipt.kinds.add(r.kind); receipt.refs.push(r.id); if (r.kind === "message") { receipt.r = r; receipt.msg = msg; } }
          else candidates.push({ r, msg, signature, refs: [r.id], kinds: new Set([r.kind]) });
        }
      }
      const placed = new Set();
      for (const r of source.journal.records) {
        const msg = r.payload.message;
        if (r.kind !== "message" || msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
        const step = { origin: "journal-assistant-message", messageId: r.id, turnId: r.turnId, operationId: r.operationId ?? null, calls: [], gaps: [] };
        for (const part of msg.content.filter(p => p?.type === "toolCall")) {
          if (typeof part.id !== "string" || typeof part.name !== "string") { gap("malformed_native_call", { recordId: r.id }); continue; }
          const provenance = { source: "journal", recordId: r.id, turnId: r.turnId, operationId: r.operationId ?? null };
          if (subagentIds.has(part.id) || part.name === "Agent") {
            if (!subagentIds.has(part.id)) {
              const results = nativeResults.get(`${r.operationId ?? r.turnId}\0${part.id}`) ?? [];
              source.outcomes.push({ role: "assistant", kind: "recorded-subagent-outcome", toolCallId: part.id,
                ...(results.length === 1 ? { result: results[0].msg.content } : {}), status: "unknown", provenance, childrenReplayed: false });
              counts.subagentOutcomes++;
              if (results.length !== 1) gap("subagent_outcome_missing", provenance);
              subagentIds.add(part.id);
            }
          }
          let index = byId.get(part.id), tool = source.tools[index];
          const results = nativeResults.get(`${r.operationId ?? r.turnId}\0${part.id}`) ?? [];
          if (!tool) {
            counts.journalOnly++;
            tool = { id: part.id, name: part.name, ...(subagentIds.has(part.id) || part.name === "Agent" ? { kind: "subagent_outcome", childrenReplayed: false } : {}), ...(Object.hasOwn(part, "arguments") ? { args: part.arguments } : {}), ...(results.length === 1 && Object.hasOwn(results[0].msg, "content") ? { result: results[0].msg.content } : {}), state: results.length === 1 && typeof results[0]?.msg.isError === "boolean" ? (results[0].msg.isError ? "error" : "complete") : "unknown", isError: results.length === 1 && results[0]?.msg.isError === true, history: null, provenance: [], gaps: [], reconciliation: "journal_only" };
            if (!object(tool.args)) tool.gaps.push("arguments_not_object");
            tool.resultRepresentations = [];
            if (tool.state === "unknown") tool.gaps.push("tool_terminal_state_unknown");
            if (results.length !== 1 || !Object.hasOwn(tool, "result")) tool.gaps.push("native_result_missing_or_ambiguous");
            index = source.tools.length; byId.set(tool.id, index); source.tools.push(tool);
          } else {
            if ((tool.kind !== "subagent_outcome" || object(part.arguments)) && callKey(tool.name, tool.args) !== callKey(part.name, part.arguments)) {
              if (tool.kind === "subagent_outcome" && tool.name === part.name && tool.webArgs === undefined) { /* No display copy to contradict the native authority. */ }
              else if (tool.kind === "subagent_outcome" && tool.name === part.name && webProjectionArguments(tool.webArgs, part.arguments)) tool.gaps.push("web_projection_arguments");
              else if (tool.kind !== "subagent_outcome" && tool.name === part.name && effectiveArguments(tool.args, part.arguments)) { tool.gaps.push("web_effective_arguments"); counts.webEffectiveArguments++; }
              else if (!tool.argsTruncated) tool.gaps.push("journal_arguments_conflict");
            }
            if (results.length === 1) {
              const complete = results.filter(r => Object.hasOwn(r.msg, "content") && !resultCopy("journal", r.msg.content, { truncated: r.msg.truncated === true, originalBytes: r.msg.originalBytes }).truncated);
              const comparisons = complete.map(r => compare(Object.hasOwn(tool, "result"), tool.result, true, r.msg.content));
              if (comparisons.length && comparisons.some(c => c === "different") && !tool.resultRepresentations.some(c => c.truncated)) tool.gaps.push("journal_result_conflict");
              if (results.some(r => typeof r.msg.isError === "boolean" && r.msg.isError !== tool.isError)) tool.gaps.push("journal_state_conflict");
              if (comparisons.includes("text_equivalent")) counts.representationDifferences++;
            } else tool.gaps.push("native_result_missing_or_ambiguous");
          }
          if (tool.kind !== "subagent_outcome" || object(part.arguments)) {
            tool.argumentsOrigin = "journal"; tool.args = part.arguments; tool.argsTruncated = false;
          } else tool.gaps.push("arguments_missing");
          journalResultCounts.set(tool, (journalResultCounts.get(tool) ?? 0) + results.length);
          if (results.length > 1) tool.gaps.push("journal_result_conflict", "native_result_missing_or_ambiguous");
          if (results.length === 1) {
            const msg = results[0].msg;
            if (!Object.hasOwn(msg, "content")) tool.gaps.push("native_result_missing_or_ambiguous");
            else tool.resultRepresentations.push(resultCopy("journal", msg.content, { truncated: msg.truncated === true, originalBytes: msg.originalBytes }));
            const structured = msg.structuredContent !== undefined ? msg.structuredContent : msg.structuredResult;
            if (structured !== undefined) {
              if (Object.hasOwn(tool, "structuredResult") && bytes(tool.structuredResult) !== bytes(structured)) tool.gaps.push("journal_result_conflict");
              else tool.structuredResult = structured;
            }
          }
          tool.provenance.push(provenance, ...results.map(result => ({ source: "journal", phase: "result", recordIds: result.refs })));
          if (placed.has(index)) { tool.gaps.push("duplicate_native_identity"); continue; }
          placed.add(index); step.calls.push(index);
        }
        if (step.calls.length) source.steps.push(step);
      }
      // A compacted/partial journal may retain receipts without the issuing
      // assistant record. Their disagreement must not disappear in web replay.
      for (const candidates of nativeResults.values()) if (candidates.length > 1) {
        const tool = source.tools[byId.get(candidates[0].msg.toolCallId)];
        if (tool) tool.gaps.push("journal_result_conflict", "native_result_missing_or_ambiguous");
        else gap("journal_result_conflict", { recordId: candidates[0].r.id, toolCallId: candidates[0].msg.toolCallId ?? null });
      }
      const native = source.steps;
      const remaining = webSteps.map(step => ({ ...step, calls: step.calls.filter(i => !placed.has(i)) })).filter(step => step.calls.length);
      const messageOrder = new Map(source.web.messages.map((r, i) => [r.id, i]));
      const anchor = step => Math.min(...step.calls.flatMap(i => source.tools[i].provenance.filter(p => p.source === "web").map(p => messageOrder.get(p.messageId) * (MAX_ROW_BYTES + 1) + p.partIndex)));
      for (const step of native) {
        if (!messageOrder.has(step.messageId) && !step.calls.some(i => source.tools[i].provenance.some(p => p.source === "web" && messageOrder.has(p.messageId)))) step.gaps.push("journal_step_unplaceable");
        if (!Number.isFinite(anchor(step)) && remaining.length) step.gaps.push("mixed_step_order_unknown");
      }
      source.steps = [...native, ...remaining].sort((a, b) => anchor(a) - anchor(b));
    } else source.steps = webSteps;
    if (m.sidecar) {
      sidecar = openSnapshot(m.sidecar, "sidecar");
      requireColumns(sidecar, "tool_records", { payload_json: "TEXT", truncated: "INTEGER", seq: "INTEGER", payload_sha256: "TEXT", original_bytes: "INTEGER", retained_bytes: "INTEGER" });
      requireColumns(sidecar, "tool_calls", { start_seq: "INTEGER", end_seq: "INTEGER" });
      source.sidecar = { runs: [], calls: [], records: [] };
      for (const run of rows(sidecar, "runs", "conversation_id=? OR logical_id=?", [conversationId, conversationId], "conversation_id,run_id", retain)) {
        source.sidecar.runs.push(run);
        for (const call of rows(sidecar, "tool_calls", "conversation_id=? AND run_id=?", [run.conversation_id, run.run_id], "start_seq,tool_call_id", retain)) source.sidecar.calls.push(call);
        for (const record of rows(sidecar, "tool_records", "conversation_id=? AND run_id=?", [run.conversation_id, run.run_id], "seq,record_id", retain)) source.sidecar.records.push(record);
      }
      const consumed = new Set(), callsById = new Map(), recordsByCall = new Map(), recordsById = new Map();
      const identity = r => JSON.stringify([r.conversation_id, r.run_id, r.tool_call_id]);
      for (const call of source.sidecar.calls) {
        if (!callsById.has(call.tool_call_id)) callsById.set(call.tool_call_id, []);
        callsById.get(call.tool_call_id).push(call);
      }
      for (const record of source.sidecar.records) {
        const key = identity(record);
        if (!recordsByCall.has(key)) recordsByCall.set(key, []);
        recordsByCall.get(key).push(record); recordsById.set(record.record_id, record);
      }
      for (const tool of source.tools) {
        const binding = tool.history?.recordId ? recordsById.get(tool.history.recordId) : null;
        const candidates = (callsById.get(tool.id) ?? []).filter(c => !tool.history?.recordId || binding && identity(binding) === identity(c));
        if (candidates.length !== 1) {
          if (candidates.length > 1) { tool.reconciliation = "conflict"; tool.gaps.push("ambiguous_sidecar_identity"); }
          continue;
        }
        const c = candidates[0]; consumed.add(c);
        const records = recordsByCall.get(identity(c)) ?? [];
        tool.provenance.push({ source: "sidecar", conversationId: c.conversation_id, runId: c.run_id, recordIds: records.map(r => r.record_id) });
        const invocation = records.filter(r => r.phase === "invocation"), results = records.filter(r => r.phase === "result");
        const a = parsePayload(invocation[0]), b = parsePayload(results[0]);
        const webArgs = Object.hasOwn(tool, "webArgs") ? tool.webArgs : tool.args;
        let argsComparison = a.present && webArgs !== undefined ? compareCopies(webArgs, a.value, redact, true) : "missing";
        if (tool.kind === "subagent_outcome") {
          const projection = a.present && (webProjectionArguments(webArgs, a.value) || object(webArgs) && webProjectionArguments(normalizeSidecar(webArgs, redact), a.value));
          if (projection) tool.gaps.push("web_projection_arguments");
          const webComparison = projection ? "web_projection_arguments" : argsComparison;
          argsComparison = tool.argumentsOrigin === "journal" && a.present ? compareCopies(tool.args, a.value, redact, true) : webComparison;
          // Full journal/sidecar agreement must not hide a differing web shared key.
          if (webComparison === "different") argsComparison = "different";
          if (tool.argumentsOrigin !== "journal" && invocation.length === 1 && a.present && object(a.value) && !a.truncated && !a.malformed) {
            tool.args = a.value; tool.argumentsOrigin = "sidecar"; tool.argsTruncated = false;
            tool.gaps = tool.gaps.filter(c => !["arguments_missing", "arguments_not_object"].includes(c));
            if (hasRedactions(a.value)) tool.gaps.push("sidecar_redacted_unverified");
          }
        } else {
          if (argsComparison === "different" && Object.hasOwn(tool, "webArgs")) {
            const modelComparison = compareCopies(tool.args, a.value, redact, true);
            if (modelComparison !== "different") argsComparison = modelComparison;
          }
          if (argsComparison === "different" && a.present && effectiveArguments(normalizeSidecar(webArgs, redact), a.value)) {
            argsComparison = "web_effective_arguments";
            if (!tool.gaps.includes("web_effective_arguments")) { tool.gaps.push("web_effective_arguments"); counts.webEffectiveArguments++; }
          }
        }
        if (a.truncated) argsComparison = "truncated_copy";
        let resultComparison = b.present && Object.hasOwn(tool, "result") ? compareCopies(tool.result, b.value, redact) : "missing";
        if (b.present && (b.truncated || tool.resultRepresentations.some(c => c.truncated))) resultComparison = "truncated_copy";
        if (b.present) tool.resultRepresentations.push(resultCopy("sidecar", b.value, { truncated: b.truncated, originalBytes: results[0].original_bytes, redacted: ["sidecar_redacted", "sidecar_redacted_unverified"].includes(resultComparison) }));
        tool.comparison = { arguments: argsComparison, result: resultComparison,
          state: c.state === "success" || failed(c.state) ? (failed(c.state) === tool.isError ? "compatible" : "different") : "missing" };
        if (a.truncated || b.truncated) counts.truncated++;
        for (const code of ["sidecar_redacted", "sidecar_redacted_unverified"]) if (Object.values(tool.comparison).includes(code)) {
          tool.gaps.push(code);
        }
        if (a.malformed || b.malformed) tool.gaps.push("malformed_sidecar_payload");
        if (invocation.length > 1 || results.length > 1 || c.tool_name !== tool.name || Object.values(tool.comparison).includes("different")) { tool.reconciliation = "conflict"; tool.gaps.push("sidecar_conflict"); }
        else if (Object.values(tool.comparison).includes("missing")) { tool.reconciliation = "incomplete"; tool.gaps.push("sidecar_phase_missing"); }
        else if (Object.values(tool.comparison).some(v => ["sidecar_redacted", "sidecar_redacted_unverified"].includes(v))) {
          tool.reconciliation = Object.values(tool.comparison).includes("sidecar_redacted_unverified") ? "sidecar_redacted_unverified" : "sidecar_redacted"; counts.representationDifferences++;
        }
        else if (["text_equivalent", "representation_difference"].includes(tool.comparison.result)) { tool.reconciliation = "representation_difference"; counts.representationDifferences++; }
        else tool.reconciliation = "matched";
      }
      for (const call of source.sidecar.calls) if (!consumed.has(call)) { counts.sidecarOnly++; gap("sidecar_only_tool", { conversationId: call.conversation_id, runId: call.run_id, toolCallId: call.tool_call_id }); }
    }
    for (const tool of source.tools) {
      if (tool.kind === "subagent_outcome") {
        if (!["journal", "sidecar"].includes(tool.argumentsOrigin)) { delete tool.args; tool.argumentsOrigin = "unavailable"; tool.gaps.push("arguments_missing"); }
        else if (object(tool.args)) tool.gaps = tool.gaps.filter(c => !["arguments_missing", "arguments_not_object"].includes(c));
      }
      if (!tool.argumentsOrigin) { tool.argumentsOrigin = "web"; tool.gaps.push("arguments_may_include_host_defaults"); }
      const selected = selectResult(tool.resultRepresentations);
      if (selected) {
        tool.result = selected.value; tool.resultOrigin = selected.store;
        if (selected.store !== "web" && tool.resultRepresentations.some(c => c.store === "web" && c.truncated)) counts.recoveredResults++;
        if (tool.resultRepresentations.every(c => c.truncated)) tool.gaps.push(selected.store === "sidecar" ? "sidecar_truncated" : "source_truncated");
        // Zero journal receipts are auxiliary evidence loss when another store
        // supplies a complete result. Never clear multiplicity/conflict gaps.
        if (journalResultCounts.get(tool) === 0 && !selected.truncated && ["web", "sidecar"].includes(selected.store) && !tool.gaps.includes("journal_result_conflict")) {
          tool.gaps = tool.gaps.filter(code => code !== "native_result_missing_or_ambiguous");
          tool.gaps.push("journal_result_missing");
        }
      } else { tool.gaps.push("result_missing"); counts.missingResults++; }
      if (tool.argsTruncated) tool.gaps.push("arguments_truncated");
      tool.gaps = [...new Set(tool.gaps)];
      for (const code of ["sidecar_redacted", "sidecar_redacted_unverified"]) if (tool.gaps.includes(code)) counts[code === "sidecar_redacted" ? "sidecarRedacted" : "sidecarRedactedUnverified"]++;
    }
    for (const step of source.steps) for (const index of step.calls) if (source.tools[index].kind === "subagent_outcome") {
      for (const code of source.tools[index].gaps) if (gapTier(code) === "replay" && !step.gaps.includes(code)) step.gaps.push(code);
    }
    for (const step of ambiguousSteps(source)) { counts.ambiguousParallelGroups++; step.gaps.push("ambiguous_parallel_results"); }
    for (const [stepIndex, step] of source.steps.entries()) for (const code of step.gaps) gap(code, { stepIndex, messageId: step.messageId });
    for (const tool of source.tools) {
      if (tool.reconciliation === "web_only") counts.webOnly++;
      if (tool.reconciliation === "matched") counts.matched++;
      if (tool.reconciliation === "conflict" || tool.gaps.some(code => code.endsWith("_conflict"))) counts.conflicts++;
      if (tool.isError) counts.failedTools++;
      for (const code of tool.gaps) gap(code, { toolCallId: tool.id });
    }
    for (const entry of source.coverage) counts[`${entry.tier}Gaps`]++;
    counts.tools = source.tools.length; counts.steps = source.steps.length; counts.coverageGaps = source.coverage.length;
    assertUnchanged(stamps);
    return { source: validateSource(source), inventory: inventory(source, counts) };
  } finally { sidecar?.close(); web?.close(); }
}

export async function importRecorded({ manifest, conversation, output }) {
  const m = readRecordedManifest(manifest);
  const target = privateOutput(output, [m.manifestPath, m.web, m.sidecar, m.journal?.path].filter(Boolean));
  const result = await readRecordedSource(m, conversation);
  let created = false;
  try {
    mkdirSync(target, { mode: 0o700 }); created = true;
    for (const [name, value] of [["source.json", result.source], ["reader-questions.json", emptyQuestions()], ["evaluator-keys.json", emptyKeys()], ["inventory.json", result.inventory]]) {
      writeFileSync(join(target, name), `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
    }
  } catch (e) { if (created) rmSync(target, { recursive: true, force: true }); throw e; }
  return result.inventory; // The sole exportable artifact; never return text/paths on stdout.
}
