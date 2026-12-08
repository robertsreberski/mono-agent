import { isToolHistorySqliteBusy, retryToolHistoryReadWithinDeadline, toolHistoryReadDeadline, ToolHistoryReadDeadlineError } from "../tool-history/busy-wait.js";
import { createHash } from "node:crypto";
import { createLedgerSupplier } from "./upkeep.js";
import { renderLedger, quotedOwnerRecords, quote, type LedgerGeneration } from "./ledger.js";
import type { RuntimeMessage } from "@mono-agent/turn/host/types";
import type { RuntimeEventLike } from "@mono-agent/observability";
import type { HistoryMessage } from "../context/types.js";
import type { RetainedSummarySelection, ContinuitySnapshotInput, ContinuitySnapshot, ContinuitySnapshotRecord } from "../tool-history/continuity-contracts.js";
import { continuityQuotation } from "../tool-history/continuity-input.js";
import { CONTINUITY_REDACTION_OMISSION } from "../tool-history/continuity-payload.js";
import { representedContinuityToolRecordIds } from "../harness/turn-continuity.js";
import type { ConversationHarnessOptions, ConversationHarnessRequest } from "../harness/contracts.js";

import { PACK_HEADER as HEADER, packTokens as estimate, packTokensOfBytes, fitsLedgerPrefix, PACK_RETRIEVAL_GUIDANCE, CONTINUITY_PACK_MAX_TOKENS } from "./render-fit.js";
import type { HistoryToolAvailability } from "../tool-history/nested-history.js";
type Section = "owner" | "tool" | "summary" | "evidence";
export interface ContinuityPack {
  readonly text?: string;
  /** Final layout only; not proof of publication or native admission. */
  readonly summarySelection?: RetainedSummarySelection;
  readonly toolRecordIds?: ReadonlySet<string>;
  readonly tokens: number;
  readonly counts: Record<Section, number>;
  readonly omitted: number;
  readonly unknownOverlap: number;
  readonly ownerDeduped: number;
  /** Tool entries admitted from the reserved 40% of usable content space. */
  readonly toolReserved: number;
  readonly ledgerEntries: number;
  readonly degradedReason?: string;
}

/** No tool routing unless the host advertises the said scope. */
export function coverageGapMessage(historyScopes: HistoryToolAvailability | undefined, degradedReason: string | undefined): string {
  const retrievalMaySucceed = historyScopes?.said === true
    && !["purge_pending", "source_changed", "unavailable", "boundary_unavailable"].includes(degradedReason ?? "");
  return retrievalMaySucceed
    ? 'Continuity coverage gap: no historical evidence supplied here. History search/get (scope "said") may find retained evidence omitted here; source redaction/truncation is irreversible here. '
    : "Continuity coverage gap: retained evidence unavailable or omitted; use permitted canonical history. No historical evidence supplied. ";
}

/** Pure, deterministic rendering. No clipping of owner entries or identifiers.
 * A tool result head consists of complete paragraphs only; an oversized first paragraph
 * is omitted rather than turning an identifier or negation into a partial fact. */
export function renderContinuityPack(snapshot: ContinuitySnapshot, history: readonly HistoryMessage[], maxTokens = CONTINUITY_PACK_MAX_TOKENS, ledger?: { generation: LedgerGeneration; records: readonly { recordId: string; text: string }[] }, upkeepGap = false, historyScopes?: HistoryToolAvailability): ContinuityPack {
  const counts: Record<Section, number> = { owner: 0, tool: 0, summary: 0, evidence: 0 };
  const toolIds = representedContinuityToolRecordIds(history);
  const inputIds = new Set(history.flatMap(message => {
    const stamp = continuityQuotation(message); return stamp ? [stamp.inputId] : [];
  }));
  const runs = new Set(history.map(message => message.runId).filter(Boolean));
  const unidentifiedHistory = history.some(message => message.runId === undefined);
  const completeRuns = completelyReplayedOwnerRuns(snapshot, history);
  let ownerDeduped = 0;
  const entries = snapshot.records.filter(record => {
    const owner = section(record) === "owner";
    if (record.inputId && inputIds.has(record.inputId) || owner && completeRuns.has(record.runId)) {
      if (owner) ownerDeduped++;
      return false;
    }
    return !(record.tool && (toolIds.has(record.tool.invocationId) || record.tool.resultId && toolIds.has(record.tool.resultId)));
  });
  const limit = Math.max(0, Math.min(CONTINUITY_PACK_MAX_TOKENS, Math.floor(maxTokens)));
  const derived = ledger?.generation.entries.length ? renderLedger(ledger.generation, ledger.records) : "";
  // An oversized ledger never displaces the whole deterministic fallback. It is
  // all-or-nothing (shared purchase/injection rule) and its omission is disclosed.
  const shown = derived !== "" && fitsLedgerPrefix(derived, limit);
  const prefix = shown ? HEADER + derived : HEADER;
  const guidance = historyScopes?.said ? PACK_RETRIEVAL_GUIDANCE : "";
  const disclosure = derived !== "" && !shown ? `Continuity ledger omitted: ${ledger!.generation.entries.length} derived entries exceed the ledger space; omission is not supersession.\n` : "";
  const demoted = new Set(shown ? quotedOwnerRecords(ledger!.generation, ledger!.records) : []);
  const rank: Record<Section, number> = { summary: 0, owner: 1, tool: 2, evidence: 3 };
  const toolRank = (record: ContinuitySnapshotRecord) => effectPriority(record.tool?.name ?? "") ? 0 : 1;
  const layout = (quoted: ReadonlySet<string>) => (a: ContinuitySnapshotRecord, b: ContinuitySnapshotRecord) => (quoted.has(a.recordId) ? 4 : rank[section(a)]) - (quoted.has(b.recordId) ? 4 : rank[section(b)])
    || (section(a) === "tool" ? toolRank(a) - toolRank(b) : 0) || a.ordinal - b.ordinal || (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0);
  // Reserve the marker and admit the whole summary before reserving 40%
  // of residual content space for tools. Ledger prefix admission is unchanged.
  // Effect-like names get first claim; reads/unknown names use the remainder.
  // Unused reservation returns to owners. Remaining tools may backfill after
  // owners, but neither phase can insert text outside the actual target limit.
  const choose = (start: string, ordered: readonly ContinuitySnapshotRecord[]) => {
    const selected = new Map<ContinuitySnapshotRecord, string>();
    let bytes = Buffer.byteLength(start), toolTokens = 0, toolReserved = 0;
    let toolBudget = 0, summaryOmission = "";
    const select = (record: ContinuitySnapshotRecord, reserved = false) => {
      if (selected.has(record) || contentFreeRead(record)) return;
      const entry = renderEntry(record, section(record)), next = bytes + Buffer.byteLength(entry);
      const cost = packTokensOfBytes(next) - packTokensOfBytes(bytes);
      if (packTokensOfBytes(next) + 220 > limit || reserved && toolTokens + cost > toolBudget) return;
      selected.set(record, entry); bytes = next;
      if (reserved) { toolTokens += cost; toolReserved++; }
    };
    for (const record of ordered) if (section(record) === "summary") {
      select(record);
      if (!selected.has(record)) {
        const cost = packTokensOfBytes(bytes + Buffer.byteLength(renderEntry(record, "summary"))) - packTokensOfBytes(bytes);
        const headroom = Math.max(0, limit - packTokensOfBytes(bytes) - 220);
        summaryOmission += `Generated summary omitted: entry_tokens=${cost}; content_headroom_tokens=${headroom}; whole entry required, omission is not supersession.\n`;
      }
    }
    bytes += Buffer.byteLength(summaryOmission);
    toolBudget = Math.floor(Math.max(0, limit - packTokensOfBytes(bytes) - 220) * 0.4);
    // Entries are sorted effect-first, then oldest-first, so reads spend the
    // reservation left by compact effect heads in ordinal order.
    for (const record of ordered) if (section(record) === "tool") select(record, true);
    for (const record of ordered) if (section(record) !== "summary") select(record);
    return { selected, toolReserved, summaryOmission };
  };
  entries.sort(layout(demoted));
  let ordered: readonly ContinuitySnapshotRecord[] = entries;
  if (shown) {
    // Ledger packs: the derived prefix must not push out the newest owner
    // evidence the no-ledger pack shows. Selection (never layout) takes the
    // no-ledger owner backbone from both ends: oldest, newest, next oldest...
    // Ledger cost thus falls on middle history, not on early rules or late
    // corrections. Quoted owners keep their demotion; other owners follow.
    const fallback = choose(HEADER + guidance, [...entries].sort(layout(new Set())));
    const backbone = entries.filter(record => section(record) === "owner" && !demoted.has(record.recordId) && fallback.selected.has(record))
      .sort((a, b) => a.ordinal - b.ordinal || (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0));
    const priority = new Map<ContinuitySnapshotRecord, number>();
    for (let low = 0, high = backbone.length - 1; low <= high; low++, high--) { priority.set(backbone[low]!, priority.size); if (high !== low) priority.set(backbone[high]!, priority.size); }
    const owner = (record: ContinuitySnapshotRecord) => section(record) === "owner" && !demoted.has(record.recordId);
    ordered = [...entries].sort((a, b) => owner(a) && owner(b) ? (priority.get(a) ?? priority.size) - (priority.get(b) ?? priority.size) || layout(demoted)(a, b) : layout(demoted)(a, b));
  }
  const { selected, toolReserved, summaryOmission } = choose(prefix + guidance + disclosure, ordered);
  const renderedToolIds = new Set<string>();
  const ledgerEntries = shown ? ledger!.generation.entries.length : 0;
  let unknownOverlap = 0;
  let degradedReason: string | undefined = snapshot.degradedReason ?? (snapshot.gaps > 0 ? "coverage_gap" : upkeepGap ? "upkeep_gap" : summaryOmission ? "summary_headroom" : undefined);
  // Layout: summary first, then owners, effect-first tools and neutral evidence;
  // ordinal within groups. Generated provenance and quotation stay unchanged.
  let body = prefix + guidance + disclosure + summaryOmission;
  let selection: Omit<RetainedSummarySelection, "packSha256"> | undefined;
  for (const record of entries) {
    const entry = selected.get(record); if (entry === undefined) continue;
    if (section(record) === "summary" && selection === undefined) {
      const startByte = Buffer.byteLength(body);
      selection = { recordId: record.recordId, generationId: record.generationId, sha256: record.sha256, retainedBytes: record.retainedBytes,
        entry: { startByte, endByte: startByte + Buffer.byteLength(entry), sha256: createHash("sha256").update(entry).digest("hex") } };
    }
    body += entry; counts[section(record)]++;
    if (record.tool) { renderedToolIds.add(record.tool.invocationId); if (record.tool.resultId) renderedToolIds.add(record.tool.resultId); }
    if (unidentifiedHistory || runs.has(record.runId)) unknownOverlap++;
  }
  const omitted = snapshot.omitted + entries.length - selected.size;
  if (selected.size < entries.length) degradedReason ??= "overflow";
  if (ledgerEntries === 0 && !Object.values(counts).some(Boolean) && omitted === 0 && snapshot.gaps === 0 && !degradedReason) return { tokens: 0, counts, omitted, unknownOverlap, ownerDeduped, toolReserved, ledgerEntries };
  const marker = `${upkeepGap ? "Upkeep coverage gap: deterministic evidence below remains independently verified.\n" : ""}Coverage: physical-bucket canonical replay scope; retained finalized v3 evidence only; gaps=${snapshot.gaps}; omitted=${omitted}; unknown_overlap=${unknownOverlap}; degraded=${degradedReason ?? "none"}. Omission is not proof that an old request or effect no longer applies.\n`;
  const text = body + marker;
  if (estimate(text) > limit) return { tokens: 0, counts: { owner: 0, tool: 0, summary: 0, evidence: 0 }, omitted: snapshot.omitted + entries.length, unknownOverlap: 0, ownerDeduped, toolReserved: 0, ledgerEntries: 0, degradedReason: "headroom" };
  return { text, ...(selection ? { summarySelection: { ...selection, packSha256: createHash("sha256").update(text).digest("hex") } } : {}), toolRecordIds: renderedToolIds, tokens: estimate(text), counts, omitted, unknownOverlap, ownerDeduped, toolReserved, ledgerEntries, ...(degradedReason ? { degradedReason } : {}) };
}

/** Equality proves full replay only with a complete source and all-user owner
 * attribution for that run. A clipped snapshot, mixed-provenance run, or a run
 * straddling the canonical window retains its owner evidence. No text matching. */
function completelyReplayedOwnerRuns(snapshot: ContinuitySnapshot, history: readonly HistoryMessage[]): Set<string> {
  const complete = new Set<string>();
  if (snapshot.omitted || snapshot.gaps || snapshot.degradedReason) return complete;
  const owners = new Map<string, number>(), users = new Map<string, number>(), uncertain = new Set<string>();
  for (const record of snapshot.records) {
    if (section(record) === "owner") owners.set(record.runId, (owners.get(record.runId) ?? 0) + 1);
    else if (["owner", "user", "other-user", "imported"].includes(record.kind)) uncertain.add(record.runId);
  }
  for (const message of history) if (message.role === "user" && message.runId) users.set(message.runId, (users.get(message.runId) ?? 0) + 1);
  for (const [runId, count] of owners) if (!uncertain.has(runId) && users.get(runId) === count) complete.add(runId);
  return complete;
}

/** Snapshots contain no MCP annotations/catalog classifications. This closed,
 * name-only ranking is NOT evidence of an effect. The first recognized verb
 * wins, so get_draft/read_sent are not promoted; unknown tools stay with reads.
 * Strip MCP/server namespaces, then recognize snake/kebab/camel-case verbs. */
function effectPriority(name: string): boolean {
  const local = name.split(/__|[.:/]/u).at(-1) ?? name;
  const tokens = local.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase().split(/[^a-z0-9]+/u);
  for (const token of tokens) {
    if (["read", "get", "list", "search", "fetch", "find", "lookup", "inspect", "status", "view", "query"].includes(token)) return false;
    if (["send", "draft", "write", "create", "update", "delete", "remove", "share", "publish", "post", "edit", "patch", "append", "upload", "move", "rename"].includes(token)) return true;
  }
  return false;
}

/** Complete paragraphs only, never a clipped identifier or negation. Effect-like
 * entries keep just their first paragraph when it fits 512 bytes, so the reserve
 * also reaches early reads. Known trade-off: an outcome detail that appears only
 * in a later effect paragraph is left to retrieval or a ledger; result_omitted
 * still discloses it. A longer first paragraph keeps the 2048-byte rule. */
function resultHead(record: ContinuitySnapshotRecord): string {
  const paragraphs = record.text.split("\n\n");
  if (effectPriority(record.tool?.name ?? "") && Buffer.byteLength(paragraphs[0]!) <= 512) return paragraphs[0]!;
  const lines: string[] = []; let size = 0;
  for (const line of paragraphs) {
    if (size + Buffer.byteLength(line) + 2 > 2048) break;
    lines.push(line); size += Buffer.byteLength(line) + 2;
  }
  return lines.join("\n\n");
}

/** A read whose rendered head is only redaction markers carries no usable fact;
 * it stays omitted (and counted) rather than spending a scarce tool slot. */
function contentFreeRead(record: ContinuitySnapshotRecord): boolean {
  if (section(record) !== "tool" || !record.tool || effectPriority(record.tool.name)) return false;
  const head = resultHead(record);
  return head.includes(CONTINUITY_REDACTION_OMISSION) && head.replaceAll(CONTINUITY_REDACTION_OMISSION, "").trim() === "";
}

function section(record: ContinuitySnapshotRecord): Section {
  if (record.kind === "owner" && record.provenance === "host-owner" && record.source.attestation?.inputId === record.inputId && record.inputId) return "owner";
  return record.kind === "tool" ? "tool" : record.kind === "summary" ? "summary" : "evidence";
}
function renderEntry(record: ContinuitySnapshotRecord, category: Section): string {
  const id = quote(record.recordId);
  if (category === "owner") return `Historical owner request id=${id} (past, not renewed approval): ${quote(record.text)}\n`;
  if (category === "tool" && record.tool) {
    const args = Buffer.byteLength(record.tool.arguments) <= 2048 ? record.tool.arguments : "[arguments omitted: size]";
    const head = resultHead(record);
    return `Tool evidence id=${id} invocation_id=${quote(record.tool.invocationId)} name=${quote(record.tool.name)} final_state=${quote(record.tool.state)} arguments=${quote(args)} result_head=${quote(head || "[head omitted: first paragraph exceeds bound]")} result_omitted=${head !== record.text || record.truncated}\n`;
  }
  if (category === "summary") return `Generated summary evidence id=${id} sha256=${quote(record.sha256)}: ${quote(record.text)}\n`;
  return `Neutral ${record.kind}/${record.provenance} evidence id=${id} (speaker authority unverified): ${quote(record.text)}\n`;
}

/** One immutable source snapshot per host turn, reused by resume retry and every
 * detached attempt. Rendering may shrink for the actual target's headroom. No
 * paid calls during rendering; optional prepare performs bounded upkeep. Purge
 * suppression is rechecked before every reuse. */
export function createContinuityPackSupplier(options: ConversationHarnessOptions, request: ConversationHarnessRequest, runId: string) {
  const toolHistory = options.toolHistory;
  if ((toolHistory?.continuityEnabled !== true || toolHistory.packEnabled === false) && !toolHistory?.upkeep?.enabled) return undefined;
  const upkeep = createLedgerSupplier(options, request, runId);
  let scope: ContinuitySnapshotInput | undefined;
  let snapshot: ContinuitySnapshot | undefined;
  let summarySelection: RetainedSummarySelection | undefined;
  const sourceResult = (source: ContinuitySnapshot, deadline: number) => ({ source, deadline, reported: new Set<string>() });
  let terminalRead: ReturnType<typeof sourceResult> | undefined;
  const unavailable = () => terminalRead ??= sourceResult({ records: [], omitted: 0, gaps: 1, degradedReason: "unavailable" }, 0);
  const readSources = async () => {
    const deadline = toolHistoryReadDeadline();
    try {
      const scopeForRead = scope ??= { logicalConversationId: toolHistory!.logicalConversationId(request.conversationId), currentConversationId: request.conversationId, currentRunId: runId,
        ...(request.continuation?.historyBoundary === undefined ? {} : { historyBoundary: request.continuation.historyBoundary }) };
      return await retryToolHistoryReadWithinDeadline(() => {
        snapshot ??= toolHistory!.reader.snapshotContinuity(scopeForRead);
        return snapshot.degradedReason === "unavailable" ? unavailable() : sourceResult(snapshot, deadline);
      }, deadline, request.abortSignal, value => value);
    } catch { return unavailable(); }
  };
  // Coalesce snapshot I/O, not authority to serve the result. Every caller
  // checks visibility and the frozen ledger immediately before its own render.
  let pendingRead: ReturnType<typeof readSources> | undefined;
  const readForRender = () => terminalRead ?? (pendingRead ??= readSources().finally(() => { pendingRead = undefined; }));
  const emptyPack = (degradedReason: ContinuityPack["degradedReason"], omitted = 0): ContinuityPack =>
    ({ tokens: 0, counts: { owner: 0, tool: 0, summary: 0, evidence: 0 }, omitted, unknownOverlap: 0, ownerDeduped: 0, toolReserved: 0, ledgerEntries: 0, ...(degradedReason ? { degradedReason } : {}) });
  type RenderedPack = { messages: readonly RuntimeMessage[]; summarySelection?: RetainedSummarySelection };
  const render = async (history: readonly HistoryMessage[], maxTokens: number, reason: string, emit: (event: RuntimeEventLike) => void, onRenderedTools?: (ids: ReadonlySet<string>) => void, historyScopes?: HistoryToolAvailability,
    beforeServingSummary?: () => Promise<void>): Promise<RenderedPack> => {
    summarySelection = undefined; // Never retain metadata from an earlier attempt/layout.
    if (toolHistory?.continuityEnabled !== true || toolHistory.packEnabled === false) return { messages: [] };
    const useVisiblePack = async <T>(loaded: ReturnType<typeof sourceResult>, consume: (pack: ContinuityPack, reported: Set<string>) => T): Promise<T> => {
      let ledgerUnavailable = false;
      try {
        if (terminalRead) return consume(emptyPack("unavailable"), terminalRead.reported);
        return await retryToolHistoryReadWithinDeadline(canRetry => {
          if (terminalRead) return { pack: emptyPack("unavailable"), reported: terminalRead.reported };
          ledgerUnavailable = false;
          const { source, reported } = loaded, scopeForRender = scope!;
          // A matching purge can complete and remove the marker after the
          // shared snapshot read. Recheck both the intent and the actual rows.
          if (source.degradedReason === "purge_pending" || toolHistory.reader.continuitySuppressed(scopeForRender)) {
            upkeep.current(emit, true);
            return { pack: emptyPack("purge_pending"), reported };
          }
          if (source.records.length && !toolHistory.reader.continuitySnapshotVisible(scopeForRender, source)) {
            snapshot = { records: [], omitted: 0, gaps: 1, degradedReason: "source_changed" };
            return { pack: emptyPack("source_changed"), reported };
          }
          if (source.degradedReason === "source_changed" || source.degradedReason === "boundary_unavailable") return { pack: emptyPack(source.degradedReason, source.omitted), reported };
          let ledger: ReturnType<typeof upkeep.current>;
          try { ledger = upkeep.current(emit, false); }
          catch (error) {
            ledgerUnavailable = isToolHistorySqliteBusy(error) || error instanceof ToolHistoryReadDeadlineError;
            if (!isToolHistorySqliteBusy(error) || canRetry() || request.abortSignal.aborted || performance.now() >= loaded.deadline) throw error;
            // No next ledger retry fits. Deterministic evidence still needs
            // the final purge check under this same deadline.
            upkeep.currentUnavailable(emit);
          }
          // Preserve a purge already seen by the ledger, and catch intents
          // installed during its read (or since the failed last-slot attempt).
          // Physical attribution cannot open SQLite past the active deadline.
          if (ledger === "purge_pending" || toolHistory.reader.continuitySuppressed(scopeForRender)) {
            upkeep.current(emit, true);
            return { pack: emptyPack("purge_pending"), reported };
          }
          if (performance.now() >= loaded.deadline) throw new ToolHistoryReadDeadlineError();
          return { pack: renderContinuityPack(source, history, maxTokens, ledger, upkeep.gap, historyScopes), reported };
        }, loaded.deadline, request.abortSignal, ({ pack, reported }) => consume(pack, reported));
      } catch {
        if (ledgerUnavailable && !request.abortSignal.aborted) upkeep.currentUnavailable(emit);
        return consume(emptyPack("unavailable"), unavailable().reported);
      }
    };
    const serve = (pack: ContinuityPack, reported?: Set<string>): RenderedPack => {
      // Diagnostic callbacks cannot turn a continuity failure into a failed turn.
      try {
        if (pack.degradedReason && !reported?.has(pack.degradedReason)) {
          reported?.add(pack.degradedReason);
          emit({ type: "runtime_warning", warning_kind: "continuity_pack_degraded", error_code: pack.degradedReason,
            message: "Continuity pack coverage is incomplete; canonical reconstruction continues." });
        }
        const skipKey = JSON.stringify([reason, pack.degradedReason, pack.omitted, pack.tokens]);
        if (pack.text || !pack.degradedReason || !reported?.has(skipKey)) emit({ type: pack.text ? "continuity_pack_injected" : "continuity_pack_skipped", reason, ownerEntries: pack.counts.owner, toolEntries: pack.counts.tool,
          summaryEntries: pack.counts.summary, evidenceEntries: pack.counts.evidence, omittedCount: pack.omitted,
          unknownOverlap: pack.unknownOverlap, ownerDeduped: pack.ownerDeduped, toolReserved: pack.toolReserved, ledgerEntries: pack.ledgerEntries, tokens: pack.tokens, degradedReason: pack.degradedReason ?? (pack.text ? "none" : "empty") });
        if (!pack.text && pack.degradedReason) reported?.add(skipKey);
      } catch { /* diagnostics are content-free and best effort */ }
      summarySelection = pack.summarySelection;
      onRenderedTools?.(pack.toolRecordIds ?? new Set());
      if (pack.text) return { messages: [{ role: "user", content: pack.text, timestamp: "1970-01-01T00:00:00.000Z" }],
        ...(pack.summarySelection ? { summarySelection: pack.summarySelection } : {}) };
      const gap = coverageGapMessage(historyScopes, pack.degradedReason);
      return { messages: pack.degradedReason && pack.degradedReason !== "trigger_headroom" && maxTokens >= estimate(gap) ? [{ role: "user", content: gap, timestamp: "1970-01-01T00:00:00.000Z" }] : [] };
    };
    if (maxTokens < 500) return serve(emptyPack("trigger_headroom"));
    const first = await useVisiblePack(await readForRender(), (pack, reports) => pack.summarySelection && beforeServingSummary ? undefined : serve(pack, reports));
    if (first) return first;
    await beforeServingSummary!();
    // Admission may wait on the owner or SQLite. Revalidate only from the
    // resulting boundary, then emit diagnostics for the final pack.
    if (pendingRead) await pendingRead;
    return await useVisiblePack(await readForRender(), serve);
  };
  const supply = async (...args: Parameters<typeof render>): Promise<readonly RuntimeMessage[]> => (await render(...args)).messages;
  return Object.assign(supply, { render, prepare: upkeep.prepare,
    /** Last renderer output, not injected, not admitted. Shared across attempts;
     * never use this accessor as an attempt-bound injection/admission receipt. */
    lastRenderedSummary: (): RetainedSummarySelection | undefined => summarySelection });
}
