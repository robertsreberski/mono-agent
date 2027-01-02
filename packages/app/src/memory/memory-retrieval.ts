import { createHash, randomUUID } from "node:crypto";
import type { Server } from "node:http";

import type {
  MemoryBlock,
  MemoryCompletedTurn,
  MemoryCompletedTurnResult,
  MemoryLoadOptions,
  MemoryStore,
} from "@mono-agent/contracts";
import { createLoopbackMcpEndpoint } from "../mcp/loopback-transport.js";
import {
  automaticIntentEligible,
  AUTO_RECALL_BACKEND_HITS,
  excludeSameConversationRecallHits,
  AUTO_RECALL_MAX_BYTES,
  formatPossiblyRelevantBlock, POSSIBLY_RELEVANT_MAX_BYTES,
  recallLineStatus,
  selectPossiblyRelevantRecallHits,
  type JournalBrowseInput,
  type JournalBrowseSnapshot
} from "@mono-agent/memory/bujo";

import { formatMemoryBackground, formatMemoryProfile, safeLine } from "./memory-guidance.js";
import { MemoryRecallFilter, RECALL_FILTER_CANDIDATE_LIMIT, type MemoryRecallFilterOptions } from "./memory-recall-filter.js";
import { type LabelRecallStore } from "./recall-contract.js";
import { isHostProcessJobWakeRecall } from "../process-jobs/process-jobs-context.js";
import { readLabelSections } from "./memory-label-sections.js";
import { type LabelContext, type LabelSectionRequest } from "./recall-contract.js";
import { createMemoryRecallHandler, createMemoryRecallServer, MEMORY_RECALL_MCP_SERVER_NAME } from "./memory-recall.js";
import { type MemoryRecallOutcome, type MemoryRecallRuntimeExtension, type RecallCapableStore } from "./recall-contract.js";

export interface SharedRecallStore extends MemoryStore, RecallCapableStore, LabelRecallStore {
  /** Local-tier chronology. External recall backends intentionally omit it. */
  tier?(): "lite" | "journal" | "bujo";
  browseJournal?(input: JournalBrowseInput): Promise<JournalBrowseSnapshot>;
  /** Affirmative capability signal; a method alone is insufficient. */
  supportsJournalBrowse?(): boolean;
  /** Optional local-store telemetry hook; it must not alter relevance. */
  recordAccess?(ids: readonly string[]): void;
  /**
   * Deterministic durable write for an explicitly remembered fact. Present only
   * on the bujo backend; external backends implement the shared MemoryStore
   * contract without one, so they never advertise the capability below.
   */
  remember?(
    conversationId: string,
    text: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<{
    readonly id: string;
    readonly source: string;
    readonly text: string;
    readonly duplicate: boolean;
  }>;
  /** Affirmative capability signal; false on a read-only store. */
  supportsRemember?(): boolean;
  supportsRememberDetails?(): boolean;
  rememberDetails?(conversationId: string, text: string,
    details: { readonly about?: string; readonly supersedes?: string; readonly abortSignal?: AbortSignal }): Promise<{
      readonly id: string; readonly source: string; readonly text: string;
      readonly duplicate: boolean; readonly supersededId?: string;
    }>;
}

// Short context-free replies cannot reliably select unsolicited cross-conversation lines.
const SHORT_OWNER_QUERY_MAX_CODEPOINTS = 16;

interface MemoryRetrievalServiceOptions {
  readonly maxBytes?: number;
  readonly source?: string;
  readonly profileEnabled?: boolean;
  readonly intentExpiry?: boolean;
  readonly filter?: MemoryRecallFilterOptions;
}

interface SharedMemoryRecallRuntimeExtensionOptions {
  /** Best-effort diagnostic when the loopback tool endpoint cannot start. */
  readonly onUnavailable?: (error: unknown) => void;
  /** Test seam for simulating endpoint startup failures. */
  readonly listen?: (server: Server) => Promise<void>;
}

type OriginalRecallUnavailableReason =
  | "empty"
  | "lookup_failed";

type OriginalRecallSelection =
  | {
      readonly available: true;
      readonly query: string;
    }
  | {
      readonly available: false;
      readonly reason: OriginalRecallUnavailableReason;
    };

interface SearchCache {
  readonly queries: Map<string, Promise<MemoryRecallOutcome>>;
  readonly expansions: Map<string, Promise<MemoryRecallOutcome>>;
}

interface TurnCache {
  search: SearchCache;
  readonly accessedIds: Set<string>;
  receipt?: { readonly conversationId: string; readonly state: ConversationRecallState;
    readonly profileFingerprint?: string; readonly lines: readonly string[] };
  original?: OriginalRecallSelection;
  context?: MemoryLoadOptions & { readonly conversationId: string };
}

const MAX_CONVERSATIONS = 256;
const MAX_SERVED_LINES = 256;
interface ConversationRecallState {
  profileFingerprint?: string;
  readonly served: Set<string>;
  receiptsKnown: boolean;
  saturated: boolean;
}
const fingerprint = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Remove empty section headers as well as unchanged visible bullet lines. */
function freshMemoryLines(content: string, exclude: (line: string) => boolean): string {
  return content.split(/(?=^## )/mu).flatMap((block) => {
    const lines = block.split("\n");
    const fresh = new Set(lines.filter((line) => line.startsWith("- ") && !exclude(line)));
    if (fresh.size === 0) return [];
    return [lines.filter((line, index) => {
      if (line.startsWith("- ")) return fresh.has(line);
      if (line.startsWith("## ")) return true;
      if (!line.trim()) return false;
      // A subsection label survives only when its own following bullets survive.
      for (const next of lines.slice(index + 1)) {
        if (next.startsWith("- ")) { if (fresh.has(next)) return true; }
        else if (next.trim()) break;
      }
      return false;
    }).join("\n")];
  }).join("\n\n");
}

interface RecallPresentation {
  readonly suppressed: boolean;
  readonly profileContent: () => string | undefined;
  readonly profileLines: ReadonlySet<string>;
  readonly excludeLine: (line: string) => boolean;
}

interface SharedRecallHit {
  readonly score: number;
  readonly record: {
    readonly source?: { readonly session?: string };
    readonly id: string;
    readonly text: string;
    readonly type?: "task" | "event" | "note";
    readonly status?: "open" | "done" | "scheduled" | "migrated" | "dropped" | "invalidated";
    readonly isInsight?: boolean;
    readonly createdAt?: string;
    readonly validFrom?: string;
    readonly validTo?: string;
    readonly dueAt?: string;
    readonly supersededBy?: string;
  };
}

/**
 * One configured-harness read path for automatic context and MemoryRecall.
 *
 * Each normalized query in a turn asks the configured backend for a bounded
 * superset once. Automatic recall and the MCP tool then slice that same promise,
 * so an identical query performs at most one embedding/search operation. The
 * cache is explicitly released by the harness after the whole logical turn.
 */
export class MemoryRetrievalService implements MemoryStore {
  private readonly maxBytes: number;
  private readonly source: string;
  private readonly turns = new Map<string, TurnCache>();
  private readonly conversations = new Map<string, ConversationRecallState>();
  private readonly profileEnabled: boolean;
  private readonly intentExpiry: boolean;
  private readonly filter: MemoryRecallFilter | undefined;
  readonly persistCompletedTurn?: (turn: MemoryCompletedTurn) => Promise<MemoryCompletedTurnResult>;

  constructor(
    private readonly store: SharedRecallStore,
    options: MemoryRetrievalServiceOptions = {},
  ) {
    this.maxBytes = Math.max(1, Math.min(options.maxBytes ?? AUTO_RECALL_MAX_BYTES, AUTO_RECALL_MAX_BYTES));
    this.source = options.source ?? "memory";
    this.profileEnabled = options.profileEnabled === true && store.tier?.() === "bujo";
    this.intentExpiry = options.intentExpiry === true && store.tier?.() === "bujo";
    this.filter = options.filter === undefined ? undefined : new MemoryRecallFilter(options.filter);
    const persistCompletedTurn = store.persistCompletedTurn;
    if (persistCompletedTurn !== undefined) {
      // Preserve capability detection: stores without the strong method leave
      // this property absent so the harness takes its legacy fallback.
      this.persistCompletedTurn = (turn) => persistCompletedTurn.call(store, turn);
    }
  }

  recallFilterEnabled(): boolean { return this.filter !== undefined; }

  async load(conversationId: string, query?: string, options: MemoryLoadOptions = {}): Promise<MemoryBlock | undefined> {
    if (!this.profileEnabled && !this.intentExpiry) return await this.loadLegacy(conversationId, query, options);
    const ephemeral = options.turnId === undefined;
    const turnId = options.turnId ?? `uncached:${randomUUID()}`;
    const turn = this.turnCache(turnId);
    const conversationKey = fingerprint(conversationId);
    const isolated = options.isolated === true;
    let state = isolated ? undefined : this.conversations.get(conversationKey);
    if (state === undefined) {
      state = { served: new Set(), receiptsKnown: false, saturated: false };
    }
    if (!isolated) {
      this.conversations.delete(conversationKey);
      this.conversations.set(conversationKey, state);
      while (this.conversations.size > MAX_CONVERSATIONS) this.conversations.delete(this.conversations.keys().next().value!);
    }
    const owner = options.ownerTurn === true && !isHostProcessJobWakeRecall();
    if (options.retainedContext !== true && !isolated) {
      // A distinct epoch object fences late receipts from an abandoned reseed.
      state = { served: new Set(), receiptsKnown: false, saturated: false };
      this.conversations.set(conversationKey, state);
    }
    // Empty/non-owner cold invocations still establish that the cache observed
    // this provider epoch, without claiming any lines were delivered.
    if (options.retainedContext !== true && !isolated) turn.receipt = { conversationId, state, lines: [] };
    const suppress = options.retainedContext === true && (!state.receiptsKnown || state.saturated);
    try {
      let profile: ReturnType<typeof formatMemoryProfile> | undefined;
      if (owner && this.profileEnabled) {
        try {
          profile = formatMemoryProfile(this.store, options.hostLocalDate ?? options.hostDate ?? new Date().toISOString().slice(0, 10), this.maxBytes, options.hostInstant);
        } catch { options.onWarning?.("memory_profile_unavailable"); }
      }
      const profileChanged = (): boolean => profile !== undefined && profile.fingerprint !== state.profileFingerprint;
      const profileContent = (): string | undefined => {
        if (!profileChanged()) return undefined;
        if (profile!.content) return profile!.content;
        const empty = state.profileFingerprint === undefined ? ""
          : "## Owner profile (current owner-stated background)\n- No active supported profile entries.";
        return Buffer.byteLength(empty, "utf8") <= this.maxBytes ? empty : "";
      };
      // Even a changed profile excludes identical lines from the similarity/background block.
      const profileLines = new Set(profile?.entries.map((entry) => `- ${entry.text}`));
      const excludeLine = (line: string): boolean => profileLines.has(line)
        || (options.retainedContext === true && state.served.has(fingerprint(line)));
      let recall: MemoryBlock | undefined;
      try {
        recall = await this.loadLegacy(conversationId, query ?? "", { ...options, turnId },
          new Set(profile?.entries.map((entry) => entry.id)), this.filter === undefined ? undefined
            : { suppressed: suppress, profileContent, profileLines, excludeLine });
      } catch (error) {
        options.recallFilter?.abortSignal.throwIfAborted();
        if (!this.profileEnabled || !owner) throw error;
        options.onWarning?.("memory_recall_unavailable");
      }
      if (!owner || suppress) return undefined;
      const recallContent = recall === undefined ? "" : freshMemoryLines(recall.content, excludeLine);
      const profileText = profileContent();
      let content = [profileText, recallContent].filter(Boolean).join("\n\n");
      // Whole-entry byte budget; the Unicode profile budget is enforced separately.
      const omittedRecall = Buffer.byteLength(content, "utf8") > this.maxBytes;
      if (omittedRecall) content = profileText || recallContent;
      if (!isolated) turn.receipt = { conversationId, state, ...(profileChanged() ? { profileFingerprint: profile!.fingerprint } : {}),
        lines: content.split("\n").filter((line) => line.startsWith("- ")).map(fingerprint) };
      return content ? { kind: "markdown", source: this.source, content, traceContent: false,
        truncated: omittedRecall || (profile?.truncated ?? false) || (recall?.truncated ?? false) } : undefined;
    } finally { if (ephemeral) this.releaseTurn(turnId); }
  }

  recordInvocation(turnId: string): void {
    const receipt = this.turns.get(turnId)?.receipt;
    if (receipt === undefined || this.conversations.get(fingerprint(receipt.conversationId)) !== receipt.state) return;
    const state = receipt.state;
    state.receiptsKnown = true;
    if (receipt.profileFingerprint !== undefined) state.profileFingerprint = receipt.profileFingerprint;
    for (const line of receipt.lines) {
      if (state.served.size >= MAX_SERVED_LINES && !state.served.has(line)) { state.saturated = true; break; }
      state.served.add(line);
    }
  }

  resetRecallContext(conversationId?: string): void {
    if (conversationId === undefined) { this.conversations.clear(); this.releaseAllTurns(); }
    else {
      this.filter?.reset(conversationId);
      this.conversations.delete(fingerprint(conversationId));
      for (const [id, turn] of this.turns) if (turn.context?.conversationId === conversationId) this.turns.delete(id);
    }
  }

  private async loadLegacy(
    conversationId: string,
    query?: string,
    options: MemoryLoadOptions = {},
    profileIds: ReadonlySet<string> = new Set(),
    presentation?: RecallPresentation,
  ): Promise<MemoryBlock | undefined> {
    // Host-issued wake identity is bound to the exact responder invocation,
    // not inferred from the query or an untrusted client-supplied JSON field.
    const hostWake = isHostProcessJobWakeRecall();
    const evidenceQuery = normalizeEvidenceQuery(query ?? conversationId);
    const originalQuestion = query === undefined ? "" : normalizeEvidenceQuery(query);
    const ephemeral = options.turnId === undefined;
    const turnId = options.turnId ?? `uncached:${randomUUID()}`;
    if (evidenceQuery.length === 0) {
      if (!ephemeral) this.setOriginalUnavailable(turnId, "empty");
      return undefined;
    }
    try {
      // An uncached non-owner load could only feed automatic context, which
      // non-owner turns never receive; skip the lookup entirely.
      if (ephemeral && options.ownerTurn !== true) return undefined;
      const { recallFilter: _recallFilter, ...recallContext } = options;
      this.turnCache(turnId).context = { ...recallContext, conversationId };
      let outcome: MemoryRecallOutcome;
      if (ephemeral || originalQuestion.length === 0) {
        if (!ephemeral) this.setOriginalUnavailable(turnId, "empty");
        outcome = await this.recallOutcomeForTurn(turnId, evidenceQuery, {
          topK: AUTO_RECALL_BACKEND_HITS,
          trackAccess: false,
        });
      } else {
        const turn = this.turnCache(turnId);
        const selection: OriginalRecallSelection = {
          available: true,
          query: originalQuestion,
        };
        // The latest load owns the selection. Explicit tool calls never replace it.
        turn.original = selection;
        try {
          outcome = await this.recallOutcomeInTurn(turn, evidenceQuery, { topK: AUTO_RECALL_BACKEND_HITS });
        } catch (error) {
          if (evidenceQuery === originalQuestion && this.turns.get(turnId) === turn && turn.original === selection) {
            turn.original = { available: false, reason: "lookup_failed" };
          }
          throw error;
        }
      }
      // Lexical-only results are never injected; keep the degraded warning.
      if (outcome.degradation?.code === "embedding_unavailable") {
        throw new Error("Semantic memory retrieval is unavailable; lexical-only recall found no eligible automatic evidence.");
      }
      // Privacy default: automatic memory reaches only host-verified owner
      // turns. Group chats, other senders and triggers get no block; the
      // lookup above still backs the explicit tool's original-query mode.
      if (options.ownerTurn !== true || hostWake) return undefined;
      // Language-neutral selection relies on embedding scores; a lexical-only
      // store (e.g. Lite) never feeds the automatic block.
      if (outcome.retrievalMode !== "hybrid") return undefined;
      const asOf = [options.hostLocalDate, options.hostDate]
        .find((value) => value !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(value));
      const now = options.hostInstant !== undefined && Number.isFinite(Date.parse(options.hostInstant))
        ? options.hostInstant : undefined;
      // Preserve exact-name cards and labelled background on short owner turns;
      // suppress only unsolicited similarity-selected lines.
      const shortOwnerQuery = query !== undefined
        && Array.from(query.normalize("NFC").trim()).length <= SHORT_OWNER_QUERY_MAX_CODEPOINTS;
      const automaticHits = excludeSameConversationRecallHits(outcome.hits, conversationId);
      const hits = shortOwnerQuery ? [] : selectPossiblyRelevantRecallHits(automaticHits, {
        intentExpiry: this.intentExpiry,
        ...(asOf === undefined ? {} : { asOf }), ...(now === undefined ? {} : { now }),
      }).filter((hit) => !profileIds.has(hit.record.id));
      const budget = Math.min(this.maxBytes, POSSIBLY_RELEVANT_MAX_BYTES);
      let block = hits.length > 0
        ? formatPossiblyRelevantBlock(hits, recallAttributions(this.store, hits), budget, asOf, now) : undefined;
      let background: ReturnType<typeof formatMemoryBackground>;
      try {
        const available = this.maxBytes - (block === undefined ? 0 : Buffer.byteLength(block.content, "utf8") + 2);
        background = formatMemoryBackground(this.store, evidenceQuery, conversationId, options, automaticHits, available,
          new Set([...profileIds, ...block?.shown.map((hit) => hit.record.id) ?? []]), this.intentExpiry);
      } catch {
        // Corrupt or temporarily unavailable labels must not erase ordinary recall.
        background = undefined;
      }
      if (this.filter !== undefined && outcome.degradation === undefined && !shortOwnerQuery && query !== undefined
        && presentation?.suppressed !== true) {
        const profile = presentation?.profileContent();
        const backgroundContent = background?.content ?? "";
        const visible = (text: string): string => presentation === undefined ? text : freshMemoryLines(text, presentation.excludeLine);
        const legacyRecall = visible([block?.content, backgroundContent].filter(Boolean).join("\n\n"));
        if (!profile || joinedRecallBytes(profile, legacyRecall) <= this.maxBytes) {
          // Keep the labelled projection exactly as it was, including its legacy
          // ID exclusions. Filter picks can only spend the remaining space.
          const visibleBackground = visible(backgroundContent);
          const reserved = Buffer.byteLength(visibleBackground, "utf8") + (visibleBackground ? 2 : 0)
            + (profile ? Buffer.byteLength(profile, "utf8") + 2 : 0);
          const filteredBudget = Math.min(budget, this.maxBytes - reserved);
          const backgroundLines = new Set(backgroundContent.split("\n"));
          const candidates = automaticHits.slice(0, RECALL_FILTER_CANDIDATE_LIMIT).filter(({ record }) =>
            !profileIds.has(record.id) && (!this.intentExpiry || automaticIntentEligible(record))
            && !presentation?.profileLines.has(`- ${safeLine(record.text)}`) && !backgroundLines.has(`- ${safeLine(record.text)}`));
          const attributions = recallAttributions(this.store, candidates);
          // Resolve identical texts first, as the score-based selection does: a
          // served current line must not let its superseded copy through.
          const unique = uniqueFilterCandidates(candidates, asOf, now).filter((hit) => {
            const entry = formatPossiblyRelevantBlock([hit], attributions, filteredBudget, asOf, now);
            return entry !== undefined && visible(entry.content).length > 0;
          });
          if (unique.length > 0) {
            const selected = await this.filter.select(conversationId, turnId, query,
              asOf ?? new Date().toISOString().slice(0, 10), unique.map(({ record }) => record), options);
            if (selected !== undefined) {
              const picks = unique.filter(({ record }) => selected.has(record.id))
                .sort((a, b) => (a.record.createdAt ?? "").localeCompare(b.record.createdAt ?? ""));
              block = formatPossiblyRelevantBlock(picks, attributions, filteredBudget, asOf, now);
            }
          }
        }
      }
      if (block === undefined && !background?.content) return undefined;
      if (block !== undefined) this.recordServed(turnId, block.shown);
      return { kind: "markdown", source: this.source,
        ...(this.intentExpiry ? { traceContent: false } : {}),
        content: [block?.content, background?.content].filter((text) => text !== undefined && text.length > 0).join("\n\n"),
        truncated: (block?.truncated ?? false) || (background?.truncated ?? false) };
    } finally {
      if (ephemeral) this.releaseTurn(turnId);
    }
  }

  async recallForTurn(
    turnId: string,
    query: string,
    options: { readonly topK?: number; readonly trackAccess?: boolean; readonly expandHops?: 0 | 1 } = {},
  ): Promise<readonly SharedRecallHit[]> {
    const outcome = await this.recallOutcomeForTurn(turnId, query, {
      ...options,
      // The statusless compatibility surface must decide whether it can serve
      // before recording telemetry. Degraded hits are available only through
      // recallOutcomeForTurn(), whose caller can preserve their status.
      trackAccess: false,
    });
    if (outcome.degradation !== undefined) {
      throw new Error("Memory recall is degraded; use status-bearing recall to inspect lexical-only results.");
    }
    if (options.trackAccess !== false) this.recordServed(turnId, outcome.hits);
    return outcome.hits;
  }

  async recallOutcomeForTurn(
    turnId: string,
    query: string,
    options: { readonly topK?: number; readonly trackAccess?: boolean; readonly expandHops?: 0 | 1 } = {},
  ): Promise<MemoryRecallOutcome> {
    const turn = this.turnCache(turnId);
    const outcome = await this.recallOutcomeInTurn(turn, query, options);
    if (options.trackAccess !== false) this.recordServed(turnId, outcome.hits);
    return outcome;
  }

  async recallOriginalOutcomeForTurn(
    turnId: string,
    options: { readonly topK?: number; readonly expandHops?: 0 | 1 } = {},
  ): Promise<
    | { readonly available: true; readonly query: string; readonly outcome: MemoryRecallOutcome }
    | { readonly available: false; readonly reason: "not_loaded" | OriginalRecallUnavailableReason | "replaced" }
  > {
    const turn = this.turns.get(turnId);
    const selection = turn?.original;
    if (turn === undefined || selection === undefined) {
      return { available: false, reason: "not_loaded" };
    }
    if (!selection.available) return selection;
    try {
      // Re-enter the same turn cache so graph-capable explicit recall can apply
      // its existing one-hop policy without repeating the backend lookup.
      const outcome = await this.recallOutcomeInTurn(turn, selection.query, options);
      if (this.turns.get(turnId) !== turn) {
        return { available: false, reason: "not_loaded" };
      }
      if (turn.original !== selection) {
        return { available: false, reason: "replaced" };
      }
      return { available: true, query: selection.query, outcome };
    } catch (error) {
      if (this.turns.get(turnId) === turn && turn.original === selection) {
        turn.original = { available: false, reason: "lookup_failed" };
      }
      throw error;
    }
  }

  /** A bridge request has no conversation, no original lookup, and no writes. */
  async recallForOperator(input: { readonly query: string; readonly limit?: number }): Promise<string> {
    const turnId = `operator:${randomUUID()}`;
    try {
      const recall = createMemoryRecallHandler(this.bindRecallStore(turnId, true), { throwOnSearchError: true });
      const result = await recall(input);
      return result.content[0]!.text;
    } finally {
      this.releaseTurn(turnId);
    }
  }

  /** A bounded current BuJo profile, independent of automatic turn injection. */
  profileForOperator(): string {
    if (this.store.tier?.() !== "bujo") return "";
    const now = new Date();
    const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    return formatMemoryProfile(this.store, date, this.maxBytes, now.toISOString()).content;
  }

  bindRecallStore(runId: string, readOnly = false): RecallCapableStore {
    const graphEnabled = this.supportsGraphExpansion();
    return {
      intentExpiryEnabled: () => this.intentExpiryEnabled(),
      recencyEnabled: () => this.recencyEnabled(),
      rankDeliberateRecall: (hits) => this.rankDeliberateRecall(hits),
      recall: (query, options) => this.recallForTurn(runId, query, readOnly ? { ...options, trackAccess: false } : options),
      ...(this.supportsLabelSections() ? {
        labelSections: (request: LabelSectionRequest, candidates: readonly SharedRecallHit[], observation?: LabelContext) => this.labelSectionsForTurn(runId, request, candidates, observation),
      } : {}),
      recallWithOutcome: (query, options) => this.recallOutcomeForTurn(runId, query, readOnly ? { ...options, trackAccess: false } : options),
      ...(readOnly ? {} : {
        recallOriginalWithOutcome: (originalOptions) => this.recallOriginalOutcomeForTurn(runId, {
          ...(originalOptions?.topK === undefined ? {} : { topK: originalOptions.topK }),
          expandHops: graphEnabled ? 1 : 0,
        }),
        // Within an agent turn, count each served hit at most once. Outside
        // it, the bridge must not change access telemetry or future ranking.
        recordAccess: (ids: readonly string[]) => this.recordAccessIdsForTurn(runId, ids),
      }),
      ...(graphEnabled ? {
        supportsGraphExpansion: () => true,
        expandGraph: async (query: string, _directHits: readonly SharedRecallHit[], graphOptions?: { readonly topK?: number }) => (
          await this.recallOutcomeForTurn(runId, query, {
            ...(graphOptions?.topK === undefined ? {} : { topK: graphOptions.topK }),
            trackAccess: false,
            expandHops: 1,
          })
        ).hits,
      } : {}),
      close: async () => {},
    };
  }

  releaseTurn(turnId: string): void {
    this.releaseRecallSearch(turnId);
    this.filter?.release(turnId);
  }

  /** A provider attempt can close the explicit tool before the harness retries the logical turn. */
  releaseRecallSearch(turnId: string): void {
    this.turns.delete(turnId);
  }

  releaseAllTurns(): void {
    this.turns.clear();
    this.filter?.reset();
  }

  private invalidateRecallQueries(): void {
    if (!this.profileEnabled && !this.intentExpiry) { this.turns.clear(); return; }
    // Writes invalidate search results, not pending or already-prepared delivery
    // receipts. Keep the turn object, but replace its search generation so work
    // already in flight cannot populate the current expansion cache.
    for (const turn of this.turns.values()) {
      turn.search = { queries: new Map(), expansions: new Map() };
      turn.accessedIds.clear();
      delete turn.original;
    }
  }

  intentExpiryEnabled(): boolean { return this.intentExpiry; }
  recencyEnabled(): boolean { return this.store.recencyEnabled?.() === true; }
  rankDeliberateRecall(hits: readonly SharedRecallHit[]): readonly SharedRecallHit[] {
    return this.store.rankDeliberateRecall?.(hits) ?? hits;
  }

  supportsGraphExpansion(): boolean {
    return this.store.expandGraph !== undefined && this.store.supportsGraphExpansion?.() !== false;
  }

  supportsLabelSections(): boolean {
    return this.store.labelsForEntity !== undefined && this.store.guidanceForScope !== undefined;
  }

  labelSectionsForTurn(turnId: string, request: LabelSectionRequest, candidates: readonly SharedRecallHit[] = [], observation?: LabelContext) {
    const context = { ...this.turns.get(turnId)?.context, ...observation };
    return readLabelSections(this.store, request, context, candidates, this.intentExpiry);
  }

  supportsJournalBrowse(): boolean {
    if (
      typeof this.store.tier !== "function"
      || typeof this.store.browseJournal !== "function"
      || this.store.supportsJournalBrowse?.() !== true
    ) return false;
    const tier = this.store.tier();
    return tier === "lite" || tier === "journal" || tier === "bujo";
  }

  tier(): "lite" | "journal" | "bujo" {
    if (!this.supportsJournalBrowse() || this.store.tier === undefined) {
      throw new Error("memory: the configured store has no chronological journal surface.");
    }
    return this.store.tier();
  }

  async browseJournal(input: JournalBrowseInput): Promise<JournalBrowseSnapshot> {
    if (!this.supportsJournalBrowse() || this.store.browseJournal === undefined) {
      throw new Error("memory: the configured store has no chronological journal surface.");
    }
    return await this.store.browseJournal(input);
  }

  recordAccessIdsForTurn(turnId: string, ids: readonly string[]): void {
    if (this.store.recordAccess === undefined) return;
    // A late tool request must not recreate a cache after endpoint/turn cleanup.
    const turn = this.turns.get(turnId);
    if (turn === undefined) return;
    const fresh = ids.filter((id) => {
      if (turn.accessedIds.has(id)) return false;
      turn.accessedIds.add(id);
      return true;
    });
    if (fresh.length > 0) this.store.recordAccess(fresh);
  }

  supportsRemember(): boolean {
    // Both halves, not just the signal: advertising a write surface whose
    // method is absent would fail every call instead of never appearing.
    return typeof this.store.remember === "function" && this.store.supportsRemember?.() === true;
  }

  supportsRememberDetails(): boolean {
    return this.supportsRemember() && typeof this.store.rememberDetails === "function"
      && this.store.supportsRememberDetails?.() === true;
  }

  async rememberDetails(conversationId: string, text: string,
    details: { readonly about?: string; readonly supersedes?: string; readonly abortSignal?: AbortSignal }) {
    if (!this.supportsRememberDetails()) throw new Error("memory: Remember details require writable BuJo memory.");
    try {
      const result = await this.store.rememberDetails!(conversationId, text, details);
      if (!result.duplicate || result.supersededId !== undefined) this.invalidateRecallQueries();
      return result;
    } catch (error) {
      // A published outbox intent can already have invalidated the old note
      // before replay reports a partial projection failure.
      if (typeof error === "object" && error !== null
        && ((error as { rememberIntentWritten?: unknown }).rememberIntentWritten === true
          || (error as { canonicalWritten?: unknown }).canonicalWritten === true)) this.invalidateRecallQueries();
      throw error;
    }
  }

  async remember(
    conversationId: string,
    text: string,
    options: { readonly abortSignal?: AbortSignal } = {},
  ): Promise<{
    readonly id: string;
    readonly source: string;
    readonly text: string;
    readonly duplicate: boolean;
  }> {
    const remember = this.store.remember;
    if (remember === undefined) {
      throw new Error("memory: the configured store has no durable remember surface.");
    }
    const result = await remember.call(this.store, conversationId, text, options);
    // Recall memoizes per turn, so a query answered BEFORE this write would keep
    // returning its stale empty result for the rest of the run — contradicting
    // the immediate-recall guarantee the tool reports. Drop the caches rather
    // than try to predict which queries this fact should now match.
    //
    // An already-stored fact changed nothing durable, so leave the caches
    // alone: clearing them there would make concurrent turns repeat identical
    // backend searches and re-record access telemetry.
    if (!result.duplicate) this.invalidateRecallQueries();
    return result;
  }

  async flush(): Promise<void> {
    await this.store.flush?.();
  }

  private async recallOutcomeInTurn(
    turn: TurnCache,
    query: string,
    options: { readonly topK?: number; readonly expandHops?: 0 | 1 } = {},
  ): Promise<MemoryRecallOutcome> {
    const evidenceQuery = normalizeEvidenceQuery(query);
    const backendQuery = normalizeQuery(evidenceQuery);
    if (backendQuery.length === 0) return { hits: [], retrievalMode: "lexical_only" };
    // Raw backend lookup remains normalized/shared, while graph expansion has
    // its own evidence-preserving key below. Capitalization is a precision
    // signal for query-local entity references and must reach graph policy.
    // Capture this generation before awaiting the lookup. A write can replace
    // turn.search while this call is pending; its late expansion stays here.
    const search = turn.search;
    let lookup = search.queries.get(backendQuery);
    if (lookup === undefined) {
      lookup = this.store.recallWithOutcome === undefined
        ? Promise.resolve(
            this.store.recall(backendQuery, { topK: AUTO_RECALL_BACKEND_HITS, trackAccess: false }),
          ).then((hits) => ({ hits, retrievalMode: "hybrid" as const }))
        : Promise.resolve(
            this.store.recallWithOutcome(backendQuery, {
              topK: AUTO_RECALL_BACKEND_HITS,
              trackAccess: false,
            }),
          );
      search.queries.set(backendQuery, lookup);
    }
    const limit = clampLimit(options.topK, 8);
    const direct = await lookup;
    if (options.expandHops === 1 && this.supportsGraphExpansion() && this.store.expandGraph !== undefined) {
      const expansionKey = `${evidenceQuery}\0${limit}`;
      let expanded = search.expansions.get(expansionKey);
      if (expanded === undefined) {
        expanded = Promise.resolve(this.store.expandGraph(evidenceQuery, direct.hits, { topK: limit }))
          .then((hits) => ({
            hits,
            retrievalMode: direct.retrievalMode,
            ...(direct.degradation === undefined ? {} : { degradation: direct.degradation }),
          }));
        search.expansions.set(expansionKey, expanded);
      }
      return await expanded;
    }
    return {
      hits: direct.hits.slice(0, limit),
      retrievalMode: direct.retrievalMode,
      ...(direct.degradation === undefined ? {} : { degradation: direct.degradation }),
    };
  }

  private setOriginalUnavailable(turnId: string, reason: OriginalRecallUnavailableReason): void {
    this.turnCache(turnId).original = { available: false, reason };
  }

  private turnCache(turnId: string): TurnCache {
    let cache = this.turns.get(turnId);
    if (cache !== undefined) return cache;
    cache = { search: { queries: new Map(), expansions: new Map() }, accessedIds: new Set() };
    this.turns.set(turnId, cache);
    return cache;
  }

  private recordServed(turnId: string, hits: readonly SharedRecallHit[]): void {
    this.recordAccessIdsForTurn(turnId, hits.map((hit) => hit.record.id));
  }
}

/** Create a per-turn loopback MCP endpoint over the shared in-process service. */
export function createSharedMemoryRecallRuntimeExtension(
  service: MemoryRetrievalService,
  options: SharedMemoryRecallRuntimeExtensionOptions = {},
): (input: { readonly runId: string }) => Promise<MemoryRecallRuntimeExtension> {
  return async ({ runId }) => {
    const boundStore = service.bindRecallStore(runId);
    const release = service.recallFilterEnabled() ? () => service.releaseRecallSearch(runId) : () => service.releaseTurn(runId);
    let startupCleanupSucceeded = false;
    try {
      const endpoint = await createLoopbackMcpEndpoint({
        createServer: () => createMemoryRecallServer(boundStore),
        onStartupFailure: () => { startupCleanupSucceeded = true; },
        startingResponse: { status: 503, message: "Memory recall is starting" },
        bodyLimitMessage: "MemoryRecall MCP request exceeds 1 MB.",
        unavailableTransportMessage: "MemoryRecall MCP transport is unavailable.",
        ...(options.listen === undefined ? {} : { listen: options.listen }),
        // An abort-ignoring provider may outlive its concurrency permit. Once
        // the endpoint closes, no tool can use this turn's cache again.
        onRelease: release,
      });
      return {
        runtimeOptions: { mcpServers: { [MEMORY_RECALL_MCP_SERVER_NAME]: { type: "http", url: endpoint.url } } },
        cleanup: endpoint.close,
      };
    } catch (error) {
      if (!startupCleanupSucceeded) throw error;
      release();
      try { options.onUnavailable?.(error); } catch { /* diagnostics are best-effort */ }
      // Automatic recall already ran. Omit only the explicit tool on startup failure.
      return { runtimeOptions: { mcpServers: {} }, cleanup: async () => { release(); } };
    }
  };
}

export function isSharedRecallStore(store: MemoryStore | undefined): store is SharedRecallStore {
  const value = store as Partial<SharedRecallStore> | undefined;
  return value !== undefined && typeof value.recall === "function" && typeof value.close === "function";
}

function normalizeQuery(query: string): string {
  return normalizeEvidenceQuery(query).toLocaleLowerCase("en-US");
}

function normalizeEvidenceQuery(query: string): string {
  return query.normalize("NFKC").trim().replace(/\s+/gu, " ").slice(0, 4_000);
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(AUTO_RECALL_BACKEND_HITS, Math.max(1, Math.trunc(limit)));
}



function joinedRecallBytes(profile: string, recall: string): number {
  return Buffer.byteLength(profile, "utf8") + (recall ? 2 + Buffer.byteLength(recall, "utf8") : 0);
}

/** A current copy wins for identical texts; surviving candidates keep backend rank. */
function uniqueFilterCandidates(hits: readonly SharedRecallHit[], asOf?: string, now?: string): readonly SharedRecallHit[] {
  const best = new Map<string, number>();
  hits.forEach((hit, index) => {
    const key = hit.record.text.trim();
    const prior = best.get(key);
    if (prior === undefined || (recallLineStatus(hits[prior]!.record, asOf, now) !== "current"
      && recallLineStatus(hit.record, asOf, now) === "current")) best.set(key, index);
  });
  return hits.filter((hit, index) => best.get(hit.record.text.trim()) === index);
}

/** Reader-facing attribution when every label on the line agrees. */
function recallAttributions(store: SharedRecallStore, hits: readonly SharedRecallHit[]): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (store.labelsForMemories === undefined) return out;
  let labels: ReturnType<NonNullable<SharedRecallStore["labelsForMemories"]>>;
  try {
    labels = store.labelsForMemories(hits.map((hit) => hit.record.id));
  } catch {
    // Attribution is decoration; label trouble must not erase recall.
    return out;
  }
  const byMemory = new Map<string, Set<string>>();
  for (const hit of labels) {
    if (hit.label.kind === "lesson") continue;
    const set = byMemory.get(hit.memoryId) ?? new Set<string>();
    set.add(hit.label.attribution);
    byMemory.set(hit.memoryId, set);
  }
  const words: Record<string, string> = { "user-stated": "you said", "assistant-inferred": "assistant noted", document: "from a document" };
  for (const [id, set] of byMemory) {
    const only = set.size === 1 ? words[[...set][0]!] : undefined;
    if (only !== undefined) out.set(id, only);
  }
  return out;
}
