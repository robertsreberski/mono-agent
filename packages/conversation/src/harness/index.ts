import { forkHarnessContext } from "./context-fork.js";
import { isCompactionOperationId, manualCompactionDiagnostic, parseCompactionProgress } from "@mono-agent/contracts";
import { renderToolHistoryProjection } from "../tool-history/projection.js";
import { withUpkeepAccounting } from "@mono-agent/observability";
import { createContinuityPackSupplier } from "../continuity/pack.js";
import { markContinuityTurnBatch } from "../tool-history/continuity-input.js";
import { isAgentCompactionAccounting } from "@mono-agent/contracts";
import { ModelSwitchPendingError, OrdinaryNativeDispatchUnavailableError } from "../history/canonical/store.js";
import { DurableTurnAlreadyCommittedError, assertDetachedTurnDescriptor } from "../history/pending-turn/contract.js";
import { senderLabel as canonicalSenderLabel } from "./speaker-context.js";
import { terminalFailureCanRecover, waitForTerminalSettlement, type TerminalRecoverySkipReason } from "./session-recovery.js";
import type { RunSummary, RuntimeEventLike } from "@mono-agent/observability";
import type {
  AgentContextForkRequest,
  AgentContextForkResult,
  AgentContextImportRequest,
  AgentContextImportResult,
  AgentLiveInputOffer,
  AgentLiveInputRequest,
  AgentManualCompactionOptions,
  AgentManualCompactionResult,
  AgentCompactionProgress,
  AgentCompactionPreview,
} from "@mono-agent/contracts";
import { randomUUID } from "node:crypto";
import { monoRuntimeSupportsSessionResume } from "@mono-agent/turn/host";
import { modelReferenceKey } from "@mono-agent/turn/host/config";
import { type RuntimeResult } from "@mono-agent/turn/host/types";

import type { BuiltAgentContext } from "../context/index.js";
import { NoopRunRecorder } from "@mono-agent/observability";
import { createLiveSessionManager } from "../sessions/queue.js";
import type { LiveSessionManager, LiveSessionRunLifecycle } from "../sessions/queue.js";
import { createLiveInputMailbox } from "../sessions/live-input.js";
import type { LiveInputMailbox } from "../sessions/live-input.js";
import { createSemaphore } from "../semaphore.js";
import type { Semaphore } from "../semaphore.js";
import { createRuntimeSessionStore } from "../sessions/warm-store.js";
import type {
  RuntimeSessionRecord,
  RuntimeSessionSnapshot,
  RuntimeSessionStore,
} from "../sessions/warm-store.js";
import type { ConversationHarness, ConversationHarnessFailure, ConversationHarnessOptions, ConversationHarnessRequest, ConversationHarnessResponse, ConversationHarnessSessionEvent } from "./contracts.js";
import type { ConversationHistoryProviderSessionTurn, ConversationHistoryTurnReconciliation, ConversationHistoryExclusiveTurn, PreparedHistoryAppend } from "../history/contracts.js";
import type { ConversationHarnessContinuationClaimCapability } from "./contracts.js";
import { createSkillsCache } from "../skills/index.js";
import type { SkillsCache } from "../skills/index.js";
import { applyHarnessAttachments } from "./attachments.js";
import {
  UncommittedTurnCollector,
  cancelledTurnReason,
  failedTurnReason,
  runtimeResultCancelledTurnReason,
  type CancelledTurnReason,
  type FailedTurnReason,
  type TurnContinuityOutcome,
} from "./turn-continuity.js";
import { loadHarnessHistory, loadToolHistoryProjection, prepareHarnessContext } from "./context-preparation.js";
import { ConversationHarnessError } from "./error.js";
import {
  activateContinuationOriginContexts,
  buildContinuationOriginContext,
  continuationCapabilitiesRequiringOriginContext,
  finalizeContinuationOriginContexts,
} from "./mcp-context.js";
import { previousMemoryExchange } from "./memory-recall-input.js";
import type { PreviousMemoryExchange } from "../sessions/warm-store.js";
import { buildSuccessfulTurn, persistSuccessfulMemory } from "./memory-persistence.js";
import {
  createDefaultRunId,
  requestSessionModel,
  isCronRequest,
  requestOverridesModel,
  runSourceFromRequest,
} from "./request-routing.js";
import {
  cancellationFailureKind,
  commitRecorderFinish,
  failureFromRuntimeResult,
  failureFromThrownError,
  failureResponse,
  normalizeAssistantText,
  responseMetadata,
  safeRecorderCancel,
  safeRecorderCommitFinish,
  safeRecorderFail,
  shouldRetrySessionResumeError,
  shouldRetryWithoutSession,
} from "./run-results.js";
import { prepareConfiguredModelSwitch, type InternalNativeSwitchPolicy, type ConfiguredPreparedTurn } from "./configured-model-switch.js";
import { coldReplayMessages, runHarnessRuntime } from "./runtime-execution.js";
import { mergeRuntimeOptions } from "./runtime-options.js";
import { reconstructionFacts, sessionEventFromRecord, withSessionBoundaryTimestamp } from "./session-events.js";
import { createSessionRuntimeResolver, ProviderSessionModelChangedError, type ProviderSessionHandle, type SessionRuntimeResolver } from "../sessions/runtime-owner.js";
import { sessionModelKey } from "../sessions/model-key.js";
import { retireRunResultSession } from "./session-retirement.js";
import { validateOptions, validateRequest } from "./validation.js";
import { errorToDetails } from "./value-utils.js";
import { appendVerbatimHistoryTurn } from "./verbatim-history.js";
import { eligibleContextImport, importHarnessContext } from "./context-import.js";
import { assertConversationHistoryVersion } from "../sessions/warm-store.js";

export { ConversationHarnessError };
export { requestOverridesModel, runSourceFromRequest };

const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;
/**
 * Non-empty placeholder required by the runtime adapter for promptless manual
 * compaction. It is never persisted nor sent to a model (see performManualCompaction).
 */
const MANUAL_COMPACTION_SYSTEM_PROMPT = "Manual context compaction; no reply is generated.";
// Warn before failing the waiter closed; the publication itself keeps ownership.
const TURN_CONTINUITY_PUBLICATION_SLOW_WARNING_MS = 5_000;
const TURN_CONTINUITY_PUBLICATION_WARNING_INTERVAL_MS = 15_000;
const TURN_CONTINUITY_PUBLICATION_MAX_WARNINGS = 12;
const TURN_CONTINUITY_PUBLICATION_WAIT_TIMEOUT_MS = 30_000;

// Distinguish an in-flight publication from a rejected one: reset may discard
// the latter, but must never race the former's eventual history mutation.
class TurnContinuityPublicationTimeoutError extends ConversationHarnessError {}
const SHUTDOWN_DRAIN_WARNING =
  "Agent shutdown timed out while draining active runs; provider sessions and tool-history persistence were forcibly released.";

interface ConversationHarnessInternalOptions {
  /** @internal
   * @unstable Staging capability; only the private APP seam passes it. No config opt-in. */
  readonly nativeModelSwitch?: InternalNativeSwitchPolicy;
  /** Deterministic test seam; production callers use the bounded default. */
  readonly shutdownDrainTimeoutMs?: number;
}

interface TurnContinuityPublicationBarrier {
  readonly outcome: TurnContinuityOutcome;
  /** Durable-account publication only; recorder/exporter finalization is outside. */
  readonly publication: Promise<void>;
  /** Conservative re-append of the already-built account; never re-begins a provider turn. */
  readonly republish: () => Promise<void>;
  /** Shared in-flight republish so concurrent waiters trigger exactly one attempt. */
  republishPromise: Promise<void> | undefined;
}

export class ConversationHarnessImpl implements ConversationHarness {
  readonly liveInputOwnership = { version: 1 } as const;
  private readonly options: ConversationHarnessOptions;
  private readonly nativeModelSwitch: InternalNativeSwitchPolicy | undefined;
  private readonly runtimeForSession: SessionRuntimeResolver;
  private readonly sessionStore: RuntimeSessionStore | undefined;
  private readonly liveSessionManager: LiveSessionManager | undefined;
  private readonly activeLiveInputs = new Map<string, LiveInputMailbox>();
  private readonly skillsCache: SkillsCache;
  private readonly runLimiter: Semaphore | undefined;
  // Admission bound (maxPendingRuns): a cheap synchronous counter of runs that
  // are admitted but have NOT yet begun their provider call (still doing — or
  // waiting to do — the expensive pre-provider work: attachment persistence +
  // context prep, then waiting for a provider slot). It gates BEFORE that work
  // so over-capacity requests fail fast. This is deliberately NOT the runLimiter
  // semaphore, whose waiter queue is unbounded — see the concurrency JSDoc on
  // ConversationHarnessOptions.
  private readonly maxPendingRuns: number | undefined;
  private pendingRuns = 0;
  private supportsResumeCache: boolean | undefined;
  private activeRuns = 0;
  private readonly activeCompactions = new Set<string>();
  private readonly summaryControllers = new Set<AbortController>();
  private readonly activeRunWaiters = new Set<() => void>();
  private readonly activeRunWarningSinks = new Set<(event: RuntimeEventLike) => void>();
  private readonly pendingTerminalReseeds = new Map<string, TurnContinuityOutcome>();
  private readonly turnContinuityPublicationBarriers = new Map<string, TurnContinuityPublicationBarrier>();
  private readonly shutdownDrainTimeoutMs: number;
  private disposed = false;
  private disposePromise: Promise<void> | undefined;

  constructor(options: ConversationHarnessOptions, internalOptions: ConversationHarnessInternalOptions = {}) {
    if (Object.hasOwn(options, "piSessionsRoot") || (options.runtimeOptions && Object.hasOwn(options.runtimeOptions, "piSessionsRoot"))) throw new TypeError("piSessionsRoot was renamed to sessionsRoot; use sessionsRoot instead");
    if (Object.hasOwn(options, "defaultCore")) throw new TypeError("defaultCore was removed; History is the only history tool.");
    for (const key of ["sessionHistoryAvailable", "conversationHistoryAvailable", "unifiedHistory"]) {
      if (options.toolHistory && Object.hasOwn(options.toolHistory, key)) throw new TypeError(`toolHistory.${key} was removed; use appOwnedHistory and historyToolAvailabilityForRuntime with said/tools/runs scopes.`);
    }
    validateOptions(options);
    if ((options.memoryWriteMode === "append-host-summary" || options.memoryWriteMode === "capture")
      && typeof options.memory?.persistCompletedTurn !== "function") {
      throw new TypeError("Memory write modes require a store implementing persistCompletedTurn; use memoryWriteMode: \"disabled\" for a read-only store.");
    }
    this.options = options;
    this.nativeModelSwitch = internalOptions.nativeModelSwitch;
    this.runtimeForSession = createSessionRuntimeResolver(options);
    const shutdownDrainTimeoutMs = internalOptions.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
    if (!Number.isSafeInteger(shutdownDrainTimeoutMs) || shutdownDrainTimeoutMs <= 0) {
      throw new TypeError("shutdownDrainTimeoutMs must be a positive safe integer.");
    }
    this.shutdownDrainTimeoutMs = shutdownDrainTimeoutMs;
    // Skills are otherwise re-read from disk every turn. A per-harness cache
    // (or a shared one passed in) skips unchanged reads across turns.
    this.skillsCache = options.skillsCache ?? createSkillsCache();
    this.sessionStore = options.session?.mode === "continuous"
      ? createRuntimeSessionStore({
        idleTimeoutMs: options.session.idleTimeoutMs,
        onEvict: async (record, reason) => {
          this.publishSessionEvent(sessionEventFromRecord("evicted", record, reason, this.sessionStoreSnapshot()));
          await this.runtimeForSession(record.modelKey).disposeSession?.(record.providerSessionId);
        },
      })
      : undefined;
    // Continuous mode serializes same-conversation turns through a queue so a
    // follow-up arriving mid-run is answered on the warm session after the
    // current turn (queue-after-turn), instead of racing fresh.
    this.liveSessionManager = options.session?.mode === "continuous"
      ? createLiveSessionManager({ run: (request, lifecycle) => this.run(request, lifecycle) })
      : undefined;
    const maxConcurrentRuns = options.concurrency?.maxConcurrentRuns;
    this.runLimiter = typeof maxConcurrentRuns === "number" && maxConcurrentRuns > 0
      ? createSemaphore(maxConcurrentRuns)
      : undefined;
    const maxPendingRuns = options.concurrency?.maxPendingRuns;
    this.maxPendingRuns = typeof maxPendingRuns === "number" && maxPendingRuns > 0
      ? Math.floor(maxPendingRuns)
      : undefined;
  }

  async getCompactionPreview(conversationId: string, operationId: string, daily: boolean): Promise<AgentCompactionPreview | undefined> {
    const history = this.options.toolHistory;
    if (!history?.continuityEnabled || !isCompactionOperationId(operationId)
      || history.logicalConversationId(conversationId) !== conversationId) return;
    try { return history.reader.getCompactionPreview(conversationId, operationId, daily); }
    catch { return undefined; } // A stale or damaged sidecar has no preview authority.
  }

  /**
   * Promptless provider-history transaction: compact this conversation's
   * durable session through the runtime's guarded driver without a user
   * prompt. Canonical host history stays full; only the provider revision
   * advances (synced) or the epoch rotates fail-closed (unsynced/failed).
   * Precondition rejections precede the local operation lease. Once accepted,
   * failures/cancellation resolve a typed outcome after ownership cleanup;
   * resolution does not imply provider dispatch or successful compaction.
   */
  async performManualCompaction(
    conversationId: string,
    compactionOptions?: AgentManualCompactionOptions,
    signal?: AbortSignal,
    onProgress?: (progress: AgentCompactionProgress) => void,
  ): Promise<AgentManualCompactionResult> {
    this.assertAcceptingRuns();
    if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
      throw new ConversationHarnessError("invalid_conversation", "Conversation id is required.");
    }
    const historyStore = this.options.historyStore;
    const beginProviderSessionTurn = historyStore?.beginProviderSessionTurn?.bind(historyStore);
    // Kept even though the factory only advertises eligible hosts: a direct
    // caller must still be refused before any lease or provider work.
    if (!this.hasDurableManualCompactionPrerequisites() || historyStore === undefined || beginProviderSessionTurn === undefined) {
      throw new ConversationHarnessError("compaction_unsupported", "Manual compaction needs a durable session.");
    }
    // Resolve the conversation's model exactly as a turn carrying the same
    // selection would (invalid selections fall back to the host default).
    const requestedModel = requestSessionModel({
      conversationId, userMessage: "manual compaction", abortSignal: new AbortController().signal,
      ...(typeof compactionOptions?.model === "string" ? { metadata: { web: { model: compactionOptions.model } } } : {}),
    }, this.options.model);
    const modelKey = modelReferenceKey(requestedModel);
    const bound = typeof historyStore.readProviderSessionBinding === "function";
    if (modelKey !== sessionModelKey(this.options.model) && (!bound
      // A default local endpoint cannot serve an override without the host's
      // model-only resolver (the ordinary turn extension owns this block).
      || (this.options.runtimeOptions as Record<string, unknown> | undefined)?.customProvider !== undefined
        && this.options.runtimeOptionsForManualCompaction === undefined)) {
      throw new ConversationHarnessError("compaction_unsupported", "Manual compaction is unavailable for this conversation's model.");
    }
    const runtime = this.runtimeForSession(modelKey);
    if (runtime.syncSession === undefined || runtime.refreshSession === undefined) {
      throw new ConversationHarnessError("compaction_unsupported", "The runtime cannot compact a durable session.");
    }
    // Synchronous admission: every check and the local lease below happen
    // before the first await, so no turn or second compaction can interleave.
    // The durable provider-turn lock remains the cross-process backstop.
    if (this.activeCompactions.has(conversationId)
      || this.activeLiveInputs.has(conversationId)
      || this.turnContinuityPublicationBarriers.has(conversationId)
      || this.sessionStore?.list?.().some((entry) => entry.conversationId === conversationId && entry.busy) === true) {
      throw new ConversationHarnessError("compaction_busy", "This conversation is already running.");
    }
    this.activeCompactions.add(conversationId);
    // Shutdown-owned: dispose() aborts it so a hung summary cannot hold the
    // durable lease, the local session lease, or a concurrency slot.
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (signal?.aborted) onExternalAbort();
    this.summaryControllers.add(controller);
    let record = this.sessionStore?.acquire(conversationId);
    this.activeRuns += 1;
    let providerTurn: ConversationHistoryProviderSessionTurn | undefined;
    let prepared: PreparedHistoryAppend | undefined;
    let slotHeld = false;
    let committing = false;
    let cleanupMode: "preserve" | "legacy-current" = "legacy-current";
    const retire = async (...handles: readonly ProviderSessionHandle[]): Promise<void> => {
      await retireRunResultSession(this.options, this.runtimeForSession, this.sessionStore,
        true, conversationId, record, cleanupMode, ...handles);
    };
    try {
      if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
      if ((await historyStore.load(conversationId)).length === 0) {
        if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
        return { status: "skipped", trigger: "manual", operationId: randomUUID(), reason: "nothing_to_compact" };
      }
      if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
      if (bound) {
        // A turn under this model would rotate a session bound to another
        // (or a legacy unbound) model. Compaction must not: decline untouched.
        const binding = await historyStore.readProviderSessionBinding!(conversationId);
        if (binding?.native) cleanupMode = "preserve";
        if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
        if (binding !== undefined && (binding.modelKey === undefined ? binding.revision > 0 : binding.modelKey !== modelKey)) {
          return { status: "skipped", trigger: "manual", operationId: randomUUID(), reason: "model_changed" };
        }
      }
      const runId = this.options.createRunId?.() ?? createDefaultRunId();
      // Same durable acquisition as runActive(): binding, warm check, strict
      // refresh of an unconfirmed epoch, and retirement of a stale mapping.
      try {
        providerTurn = await beginProviderSessionTurn(conversationId,
          historyStore?.providerSessionReconciliation === "v1" && runtime.sessionTurnReconciliation === "v1" && runtime.reconcileSessionTurn !== undefined ? `synthetic:manual:${runId}` : runId,
          bound ? { modelKey, skipModelRotation: true,
            ...(historyStore?.providerSessionReconciliation === "v1" && runtime.sessionTurnReconciliation === "v1" && runtime.reconcileSessionTurn !== undefined ? { reconciliation: {
              purpose: "compaction" as const, ownerKey: this.options.toolHistory?.logicalConversationId(conversationId) ?? conversationId } } : {}) } : undefined, controller.signal);
      } catch (error) {
        if (error instanceof ProviderSessionModelChangedError) {
          return { status: "skipped", trigger: "manual", operationId: randomUUID(), reason: "model_changed" };
        }
        throw error;
      }
      if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
      if (bound && providerTurn.modelKey !== modelKey) {
        throw new ConversationHarnessError("provider_session_model_binding_mismatch",
          "Durable history did not acknowledge the requested session model binding.");
      }
      const sessionId = providerTurn.providerSessionId;
      const revision = providerTurn.providerSessionRevision;
      if (record !== undefined && record.modelKey !== modelKey) {
        await retire(record);
        record = undefined;
      }
      const warm = record !== undefined
        && record.providerSessionId === sessionId
        && record.providerSessionRevision === revision;
      if (!warm) {
        try {
          await runtime.refreshSession(sessionId);
        } finally {
          if (record?.providerSessionId === sessionId) this.sessionStore?.forget(conversationId, sessionId);
        }
        if (record !== undefined && record.providerSessionId !== sessionId) await retire(record);
        record = undefined;
      }
      const history = warm ? [] : await loadHarnessHistory(this.options, conversationId);
      if (this.runLimiter !== undefined) {
        await this.runLimiter.acquire(controller.signal);
        slotHeld = true;
      }
      // The host system prompt is deliberately absent: Pi persists no system
      // prompt in the session JSONL, the summary request uses Pi's own
      // summarization instructions, and manual mode never generates a reply.
      // A later turn supplies its real prompt as usual.
      const endpoint = await this.options.runtimeOptionsForManualCompaction?.(modelKey, compactionOptions?.context1M);
      if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
      const manualRuntimeOptions = mergeRuntimeOptions(this.options.runtimeOptions, endpoint);
      delete manualRuntimeOptions.onSessionTurnDetached;
      delete manualRuntimeOptions.onCompactionRecorded;
      delete manualRuntimeOptions.onCompactionPreparing;
      delete manualRuntimeOptions.sessionRecovery;
      const compactionReconciliation = providerTurn.reconciliation;
      const selection = compactionReconciliation?.bindRuntimeSelection === undefined ? undefined
        : this.options.runtimeSelectionForTurn?.({ purpose: "compaction", modelKey, runtimeOptions: manualRuntimeOptions });
      if (selection !== undefined) await compactionReconciliation!.bindRuntimeSelection!(selection);
      const run = runtime.run(MANUAL_COMPACTION_SYSTEM_PROMPT, {
        ...manualRuntimeOptions,
        ...(onProgress === undefined ? {} : { onEvent: (event: RuntimeEventLike) => {
          if (!controller.signal.aborted && event.type === "context_compaction_progress" && event.trigger === "manual") {
            const progress = parseCompactionProgress(event.progress);
            if (progress) {
              try { void Promise.resolve(onProgress(progress)).catch(() => undefined); } catch { /* Observation only. */ }
            }
          }
          if (typeof manualRuntimeOptions.onEvent === "function") manualRuntimeOptions.onEvent(event);
        } }),
        ...(providerTurn.prepareCompaction && providerTurn.recordCompaction ? { onCompactionPreparing: providerTurn.prepareCompaction, onCompactionRecorded: providerTurn.recordCompaction } : {}),
        ...(compactionReconciliation === undefined ? {} : { onSessionTurnDetached: async (attempt) => {
          assertDetachedTurnDescriptor(attempt.descriptor, compactionReconciliation.descriptor);
          await compactionReconciliation.claim("detached");
        } }),
        model: requestedModel,
        abortSignal: controller.signal,
        messages: warm ? [] : coldReplayMessages(history,
          renderToolHistoryProjection(loadToolHistoryProjection(this.options, conversationId, runId, history),
            { said: false, tools: false, runs: false })?.text),
        sessionId,
        providerSessionId: sessionId,
        sessionTurn: providerTurn.reconciliation?.descriptor ?? { kind: "host", ownerKey: this.options.toolHistory?.logicalConversationId(conversationId) ?? conversationId,
          historyBucket: conversationId, turnId: `synthetic:manual:${runId}`, handleId: sessionId, baseRevision: revision },
        sessionKeepAlive: true,
        sessionIdleTimeoutMs: this.options.session?.idleTimeoutMs,
        sessionsRoot: this.options.sessionsRoot,
        allowedTools: [],
        disallowedTools: ["*"],
        mcpServers: {},
        manualCompaction: true,
      } as Parameters<typeof runtime.run>[1]) as Promise<RuntimeResult & { manualCompaction?: AgentManualCompactionResult }>;
      // An aborted run is abandoned (not awaited). P2 persists cancellation
      // before releasing ownership; recovery waits for the native writer.
      void run.catch(() => undefined);
      const manual = await raceAbort(run, controller.signal);
      const outcome = manual.manualCompaction;
      if (manual.cancelled) await providerTurn.reconciliation?.claim("cancelled");
      else if (manual.error || manual.failureKind || outcome?.status === "failed") await providerTurn.reconciliation?.claim("failed");
      const accepted = (manual.error === undefined || manual.error === null)
        && outcome !== undefined && outcome.status !== "failed" && manual.providerSessionId === sessionId;
      let synced = false;
      if (accepted) {
        try { synced = await runtime.syncSession(sessionId) === true; } catch { /* rotate the unsynced epoch */ }
      }
      // An unsynced or failed attempt may already have written a summary into
      // the live handle: retire it before the durable record rotates the epoch.
      if (!synced && providerTurn.reconciliation === undefined) await retire({ providerSessionId: sessionId, modelKey });
      if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
      committing = true;
      prepared = await providerTurn.prepareCommit([], { providerSessionSynced: synced });
      if (providerTurn.reconciliation !== undefined) synced = providerTurn.reconciliation.settlement?.nativeReusable === true;
      if (controller.signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
      await prepared.commit();
      providerTurn = undefined;
      if (!synced) {
        if (outcome?.status === "failed") return {
          status: "failed", trigger: "manual", operationId: outcome.operationId,
          ...manualCompactionDiagnostic(outcome),
          ...(outcome.tokensBefore === undefined ? {} : { tokensBefore: outcome.tokensBefore }),
          ...(outcome.tokensAfter === undefined ? {} : { tokensAfter: outcome.tokensAfter }),
          tokenCountsExact: outcome.tokenCountsExact === true,
          ...(isAgentCompactionAccounting(outcome.accounting) ? { accounting: outcome.accounting } : {}),
        };
        return { status: "failed", trigger: "manual", operationId: outcome?.operationId ?? randomUUID(),
          reason: accepted ? "session_unavailable" : "internal_error" };
      }
      // prepareCommit(synced) publishes exactly revision + 1 (durable-history.ts),
      // matching the turn path's saveSession. Compaction adds no exchange, so
      // the last completed one still describes this conversation.
      this.saveSession(conversationId, sessionId, record, revision + 1, undefined, modelKey, undefined, record?.previousMemoryExchange);
      return {
        status: outcome!.status,
        ...(outcome!.status === "succeeded" && outcome!.previewSupported === true ? { previewSupported: true } : {}),
        trigger: "manual",
        operationId: outcome!.operationId,
        ...(outcome!.reason === undefined ? {} : manualCompactionDiagnostic(outcome)),
        ...(outcome!.tokensBefore === undefined ? {} : { tokensBefore: outcome!.tokensBefore }),
        ...(outcome!.tokensAfter === undefined ? {} : { tokensAfter: outcome!.tokensAfter }),
        tokenCountsExact: outcome!.tokenCountsExact === true,
        ...(isAgentCompactionAccounting(outcome!.accounting) ? { accounting: outcome!.accounting } : {}),
      };
    } catch (error) {
      if (providerTurn !== undefined) {
        // A terminal claim must be durable while ownership is still held,
        // including after preparation. P2 leaves native evidence for recovery;
        // legacy compaction retains its fail-closed retirement behavior.
        try {
          await providerTurn.reconciliation?.claim(controller.signal.aborted ? "cancelled" : "failed");
        } finally {
          await prepared?.abort().catch(() => undefined);
          await providerTurn.abort().catch(() => undefined);
        }
        if (providerTurn.reconciliation === undefined) await retire({ providerSessionId: providerTurn.providerSessionId, modelKey });
      }
      return { status: "failed", trigger: "manual", operationId: randomUUID(),
        reason: controller.signal.aborted ? "cancelled"
          : error instanceof ConversationHarnessError && error.failureKind === "compaction_busy" ? "busy"
            : committing ? "commit_failed" : "internal_error" };
    } finally {
      signal?.removeEventListener("abort", onExternalAbort);
      this.summaryControllers.delete(controller);
      if (slotHeld) this.runLimiter?.release();
      if (record !== undefined) this.sessionStore?.release(conversationId, record);
      this.activeCompactions.delete(conversationId);
      this.activeRuns -= 1;
      if (this.activeRuns === 0) {
        for (const resolve of this.activeRunWaiters) resolve();
        this.activeRunWaiters.clear();
      }
    }
  }

  async submit(request: ConversationHarnessRequest): Promise<ConversationHarnessResponse> {
    this.assertAcceptingRuns();
    if (this.liveSessionManager !== undefined) {
      return this.liveSessionManager.enqueue(request.conversationId, request);
    }
    return this.run(request);
  }

  offerLiveInput(request: AgentLiveInputRequest): AgentLiveInputOffer {
    return this.activeLiveInputs.get(request.conversationId)?.offer(request)
      ?? { status: "unavailable", reason: "inactive" };
  }

  cancel(conversationId: string, reason?: unknown): void {
    this.activeLiveInputs.get(conversationId)?.cancel();
    this.liveSessionManager?.cancel(conversationId, reason);
  }

  async resetConversation(conversationId: string): Promise<void> {
    if (typeof conversationId !== "string" || conversationId.trim().length === 0) {
      throw new TypeError("conversationId must be a non-empty string.");
    }
    const normalized = conversationId.trim();
    try {
      await this.waitForTurnContinuityPublication(normalized);
    } catch (error) {
      if (error instanceof TurnContinuityPublicationTimeoutError) throw error;
      // A rejected publication (including a failed republish attempt) does not
      // block a reset: the reset below discards the unpublished account. The
      // barrier is cleared only after the reset itself succeeds, so a failing
      // reset keeps the barrier and the invariant holds.
    }
    this.pendingTerminalReseeds.delete(normalized);
    const historyStore = this.options.historyStore;
    const logicalConversationId = this.options.toolHistory?.logicalConversationId(normalized) ?? normalized;
    if (
      historyStore !== undefined
      && logicalConversationId === normalized
      && historyStore.reset === undefined
    ) {
      throw new Error("The configured conversation history store does not support session reset.");
    }
    if (
      historyStore !== undefined
      && logicalConversationId !== normalized
      && historyStore.resetLogicalConversation === undefined
    ) {
      throw new Error("The configured conversation history store does not support logical session reset for rollover buckets.");
    }
    // The responder serializes this behind any uncommitted-turn continuity
    // publication. Evict the warm
    // handle first, then clear canonical message history and tool history for
    // the same logical session. The stores are deliberately separate (tool
    // records can exist without messages), so a partial failure is surfaced and
    // a retry is idempotent rather than acknowledged as success.
    await this.sessionStore?.evict(normalized, "stale");
    if (logicalConversationId === normalized) await historyStore?.reset?.(normalized);
    else await historyStore?.resetLogicalConversation?.(logicalConversationId);
    await this.options.toolHistory?.writer.resetConversation(logicalConversationId);
    this.options.memory?.resetRecallContext?.(normalized);
    // The reset discarded every store the unpublished account could resume on
    // top of, so the rejected barrier is cleared. Any earlier throw skips this
    // and the barrier stays installed.
    this.turnContinuityPublicationBarriers.delete(normalized);
    // Identity/soul are already read per turn. Clearing the skill cache forces
    // installed skill metadata and content to be re-read on the next turn too.
    this.skillsCache.clear();
  }

  async appendVerbatimTurn(
    conversationId: string,
    text: string,
    options?: { readonly idempotencyKey?: string },
  ): Promise<void> {
    await appendVerbatimHistoryTurn(this.options, this.sessionStore, conversationId, text, options);
  }

  async performContextFork(parent: string, request: AgentContextForkRequest, signal?: AbortSignal): Promise<AgentContextForkResult> {
    if (this.disposed || signal?.aborted) return { status: "failed", reason: "cancelled" };
    const controller = new AbortController();
    this.summaryControllers.add(controller);
    this.activeRuns += 1;
    try {
      const lifetime = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000), ...(signal ? [signal] : [])]);
      const snapshot = structuredClone(request);
      const result = await forkHarnessContext(this.options, this.runtimeForSession, this.runLimiter, parent, snapshot, lifetime);
      if (result.status === "committed") await this.sessionStore?.evict(snapshot.childConversationId.trim(), "stale");
      return result;
    } finally {
      this.summaryControllers.delete(controller);
      this.activeRuns -= 1;
      if (this.activeRuns === 0) {
        for (const resolve of this.activeRunWaiters) resolve();
        this.activeRunWaiters.clear();
      }
    }
  }

  async performContextImport(
    conversationId: string,
    request: AgentContextImportRequest,
  ): Promise<AgentContextImportResult> {
    this.assertAcceptingRuns();
    this.activeRuns += 1;
    try {
      const result = await importHarnessContext(
        this.options,
        conversationId,
        request,
        this.nowIso(),
      );
      if (result.status === "appended") {
        await this.sessionStore?.evict(conversationId.trim(), "stale");
      }
      return result;
    } finally {
      this.activeRuns -= 1;
      if (this.activeRuns === 0) {
        for (const resolve of this.activeRunWaiters) resolve();
        this.activeRunWaiters.clear();
      }
    }
  }

  async run(request: ConversationHarnessRequest, lifecycle?: LiveSessionRunLifecycle): Promise<ConversationHarnessResponse> {
    this.assertAcceptingRuns();
    this.activeRuns += 1;
    let closed = false;
    const observe: NonNullable<ConversationHarnessRequest["onLiveInputOwnership"]> = (event) => {
      if (closed) return;
      if (event.status === "closed") {
        closed = true;
        try {
          request.onLiveInputOwnership?.(event);
        } catch {
          // Terminal ownership notification cannot replace the run outcome or block draining.
        }
        return;
      }
      request.onLiveInputOwnership?.(event);
    };
    try {
      return await this.runActive({ ...request, onLiveInputOwnership: observe }, lifecycle);
    } finally {
      try {
        observe({ status: "closed", reason: "closed" });
      } finally {
        this.activeRuns -= 1;
        if (this.activeRuns === 0) {
          for (const resolve of this.activeRunWaiters) resolve();
          this.activeRunWaiters.clear();
        }
      }
    }
  }

  private async runActive(
    request: ConversationHarnessRequest,
    lifecycle?: LiveSessionRunLifecycle,
  ): Promise<ConversationHarnessResponse> {
    const streams = this.options.streamedAttachmentsForRequest?.(request);
    validateRequest(request, !!streams);
    const runId = this.options.createRunId?.() ?? createDefaultRunId();
    const continuityPack = createContinuityPackSupplier(this.options, request, runId);
    const runSource = runSourceFromRequest(request);
    // Proactive isolation (opt-in): a cron/proactive run is treated as a one-shot
    // ephemeral turn — it neither resumes nor persists the shared continuous
    // session, so its large tool dumps stay out of the interactive transcript.
    // Computed before recorder construction so even running/early-failed summaries
    // carry the run's session identity.
    //
    // Model changes rotate the bound epoch; only proactive and continuation
    // policy isolates a turn from the conversation's provider session.
    const proactiveIsolated = this.isProactiveIsolated(request);
    const continuationIsolated = request.continuation !== undefined;
    const isolated = proactiveIsolated || continuationIsolated;
    const mailboxEligible = !isolated;
    const turnContinuityCollector = new UncommittedTurnCollector(this.options.toolHistory?.continuityEnabled === true,
      this.options.toolHistory?.appOwnedHistory === true);
    let liveInputMailbox: LiveInputMailbox | undefined;
    let liveInputCloseReason: "closed" | "failed" = "failed";
    let toolHistoryStatus: "succeeded" | "failed" | "cancelled" = "failed";
    const recorder = withUpkeepAccounting(this.options.recorderFactory?.({
      runId,
      conversationId: request.conversationId,
      userInput: request.userMessage,
      isolated,
      ...(runSource.source === undefined ? {} : { source: runSource.source }),
      ...(runSource.sourceDetail === undefined ? {} : { sourceDetail: runSource.sourceDetail }),
    }) ?? new NoopRunRecorder({ runId, conversationId: request.conversationId, isolated }), runId, request.conversationId);
    await recorder.start?.();

    try {
      await this.waitForTurnContinuityPublication(request.conversationId, {
        abortSignal: request.abortSignal,
        recorder,
        ...(request.onEvent === undefined ? {} : { onEvent: request.onEvent }),
      });
    } catch (error) {
      const failure = failureFromThrownError(error, false);
      const summary = await safeRecorderFail(recorder, error);
      return { metadata: responseMetadata(runId, request, undefined, summary), failure };
    }

    if (request.abortSignal.aborted) {
      const failureKind = cancellationFailureKind(request.abortSignal);
      const summary = await recorder.finish({
        cancelled: true,
        failureKind,
        cancellationReason: cancelledTurnReason(request.abortSignal.reason, failureKind),
      });
      return failureResponse({ runId, request, summary, kind: "cancelled", message: "Agent request was cancelled before runtime execution." });
    }

    // Global admission bound (maxPendingRuns): a cheap SYNCHRONOUS check before
    // any expensive pre-provider work (applyAttachments persists bytes to disk;
    // prepareContext loads history/recalls memory/reads skills/builds the
    // prompt). `pendingRuns` counts runs that are admitted but have NOT yet begun
    // their provider call — i.e. the requests simultaneously holding persisted
    // attachments + built context in memory while waiting for a provider slot in
    // the otherwise-unbounded semaphore queue. A request arriving when that
    // counter is already at the bound fails fast here instead of doing the
    // expensive work and parking. (A run executing at the provider does not count
    // — it left "pending" the moment its provider call started.)
    if (this.maxPendingRuns !== undefined && this.pendingRuns >= this.maxPendingRuns) {
      try {
        throw new ConversationHarnessError(
          "capacity_exceeded",
          `Agent is at capacity (max ${this.maxPendingRuns} pending runs).`,
          { maxPendingRuns: this.maxPendingRuns },
        );
      } catch (error) {
        const failure = failureFromThrownError(error, false);
        const summary = await safeRecorderFail(recorder, error);
        return { metadata: responseMetadata(runId, request, undefined, summary), failure };
      }
    }
    liveInputMailbox = !mailboxEligible || this.activeLiveInputs.has(request.conversationId)
      ? undefined
      : createLiveInputMailbox(runId, () => request.onLiveInputOwnership?.({ status: "closed", reason: "closed" }));
    if (liveInputMailbox !== undefined) {
      this.activeLiveInputs.set(request.conversationId, liveInputMailbox);
      try {
        request.onLiveInputOwnership?.({ status: "ready", runId });
      } catch (error) {
        try { liveInputMailbox.close("failed"); } finally {
          this.activeLiveInputs.delete(request.conversationId);
        }
        await safeRecorderFail(recorder, error);
        throw error;
      }
    } else {
      request.onLiveInputOwnership?.({ status: "closed", reason: "unsupported" });
    }
    let sessionRecord = !isolated && this.sessionsEnabled() ? this.sessionStore?.acquire(request.conversationId) : undefined;
    const startedWithoutLocalSession = sessionRecord === undefined;
    let context: BuiltAgentContext | undefined;
    const emit = (event: RuntimeEventLike): void => {
      if (!turnContinuityCollector.observeRuntimeEvent(event)) return;
      recorder.onEvent(event);
      request.onEvent?.(event);
    };
    // Host reconstruction accounting survives a cancellation seal. It carries
    // no provider/tool transcript and must not be dropped as late runtime data.
    const emitReconstructionBoundary = (event: RuntimeEventLike): void => {
      recorder.onEvent(event);
      request.onEvent?.(event);
    };
    const emitShutdownWarning = (event: RuntimeEventLike): void => {
      try { recorder.onEvent(event); } catch { /* shutdown diagnostics are best-effort */ }
      try { request.onEvent?.(event); } catch { /* an event sink cannot block shutdown */ }
    };
    this.activeRunWarningSinks.add(emitShutdownWarning);
    // Capacity-admitted, not yet history-admitted: count this run as pending until
    // it begins its provider call (via
    // leavePending, fired from runRuntime) or exits before getting there. `left`
    // makes the release idempotent so exactly one decrement happens per run, on
    // every exit path including a throw in applyAttachments/prepareContext.
    let admitted = false;
    this.pendingRuns += 1;
    admitted = true;
    let left = false;
    let conversationCommitStarted = false;
    const continuationCapabilities: ConversationHarnessContinuationClaimCapability[] = [];
    let continuationOriginSettled = false;
    let preparedHistoryAppend: PreparedHistoryAppend | undefined;
    let providerHistoryTurn: ConversationHistoryProviderSessionTurn | undefined;
    let p2Turn: ConversationHistoryTurnReconciliation | undefined;
    let preparedNativeTurn: ConfiguredPreparedTurn | undefined;
    let nativePreparationActive = false;
    let deferredNativeContinuity: ContinuityClaim | undefined;
    let exclusiveHistoryTurn: ConversationHistoryExclusiveTurn | undefined;
    let exclusiveCapturedHistory: readonly import("../context/index.js").HistoryMessage[] | undefined;
    let exclusiveHistoryRequired = false;
    let committedHistoryVersion: string | undefined;
    let coordinatedProviderSessionId: string | undefined;
    let coordinatedProviderSessionRevision: number | undefined;
    let providerHistoryOwnershipTransferred = false;
    let providerSessionSynced = false;
    let coordinatedProviderAttemptEligibleForSync = false;
    let providerAttemptStarted = false;
    const providerAttemptSessionIds = new Map<string, ProviderSessionHandle>();
    let turnOptions = this.options;
    let requestedModelKey = sessionModelKey(this.options.model);
    let activeAttemptModelKey = requestedModelKey;
    const retireSessions = async (record: RuntimeSessionRecord | undefined, ...ids: readonly unknown[]): Promise<void> => {
      const handles = ids.flatMap((id): ProviderSessionHandle[] => {
        if (typeof id !== "string" || id.trim().length === 0) return [];
        if (record?.providerSessionId === id) return [record];
        return [providerAttemptSessionIds.get(id) ?? {
          providerSessionId: id,
          modelKey: id === coordinatedProviderSessionId ? requestedModelKey : activeAttemptModelKey,
        }];
      });
      // P2 disposal audit: the canonical owner, not failure cleanup, decides
      // retirement of the exact admitted handle. Mapping eviction remains safe.
      const protectedId = p2Turn?.descriptor.handleId;
      const retained = (id: string) => preparedNativeTurn?.protectedHandles.has(id) === true;
      if (record !== undefined && retained(record.providerSessionId)) await this.sessionStore?.evict(request.conversationId, "stale", record.providerSessionId);
      if (protectedId !== undefined && record?.providerSessionId === protectedId) await this.sessionStore?.evict(request.conversationId, "stale", protectedId);
      await retireRunResultSession(this.options, this.runtimeForSession, this.sessionStore,
        this.sessionsEnabled(), request.conversationId, record !== undefined && (record.providerSessionId === protectedId || retained(record.providerSessionId)) ? undefined : record, isolated ? "isolated" : "legacy-current",
        ...handles.filter((handle) => handle.providerSessionId !== protectedId && !retained(handle.providerSessionId)));
    };
    let runtimeResult: RuntimeResult | undefined;
    const terminalRecoveryWarnings: Array<{ warning_kind: "terminal_recovery_skipped"; source: "harness"; outcome: TurnContinuityOutcome; reason: TerminalRecoverySkipReason }> = [];
    let terminalRecovered = false;
    let epochRecovery: RuntimeSessionRecord["recovery"];
    let recoveryDeadline = 0;
    let providerSettledAt: number | undefined;
    let settleProvider!: () => void;
    const providerSettled = new Promise<void>((resolve) => { settleProvider = resolve; });
    const settleRuntime = async (work: Promise<RuntimeResult>): Promise<RuntimeResult> => {
      try { runtimeResult = await work; return runtimeResult; }
      finally { providerSettledAt = Date.now(); settleProvider(); }
    };
    let persistText = request.userMessage;
    let terminalOwner: "running" | "success" | "cancelled" | "failed" = "running";
    let toolHistoryFinished = false;
    let continuitySummary: RunSummary | undefined;
    let continuityPromise: Promise<void> | undefined;
    // The already-built terminal account, retained so a later waiter can
    // republish it exactly once if the first publication attempt fails.
    let continuityMessages: readonly import("../context/index.js").HistoryMessage[] | undefined;
    // Set immediately after the account commit/append succeeds. A republish
    // with this flag must never append again — only redo retirement/reseed.
    let accountCommitted = false;
    let historyMutation = Promise.resolve();
    let sealedPersistText = persistText;
    let sealedLiveInputs: ReturnType<LiveInputMailbox["applied"]> = [];
    let continuitySettledAt = "";
    type ContinuityClaim = {
      readonly outcome: "cancelled";
      readonly reason: CancelledTurnReason;
      readonly failureKind: "cancelled" | "cancelled_user";
      readonly recorderFinalizer: () => Promise<RunSummary | undefined>;
    } | {
      readonly outcome: "failed";
      readonly reason: FailedTurnReason;
      readonly failureKind: string;
      readonly recorderFinalizer: () => Promise<RunSummary | undefined>;
    };
    let continuityClaim: ContinuityClaim | undefined;
    const leavePending = (): void => {
      if (!left) {
        left = true;
        this.pendingRuns -= 1;
      }
    };
    const noteProviderStart = (providerSessionId: string | undefined): void => {
      providerAttemptStarted = true;
      if (providerSessionId !== undefined) providerAttemptSessionIds.set(providerSessionId, { providerSessionId, modelKey: activeAttemptModelKey });
      leavePending();
    };
    const noteProviderResultSession = (providerSessionId: unknown): void => {
      if (typeof providerSessionId === "string" && providerSessionId.trim().length > 0) {
        providerAttemptSessionIds.set(providerSessionId, { providerSessionId, modelKey: activeAttemptModelKey });
      }
    };
    const throwIfCancellationOwned = (): void => {
      if (terminalOwner === "cancelled") {
        throw request.abortSignal.reason ?? new Error("Agent request was cancelled.");
      }
    };
    const publishTurnContinuity = async (): Promise<void> => {
      const claim = continuityClaim;
      if (claim === undefined) throw new Error("Turn continuity publication has no terminal claim.");
      let mutation;
      do { mutation = historyMutation; await mutation; } while (mutation !== historyMutation);
      // Harness capacity admission is not history admission. Cancellation during
      // preflight or acquisition must not acquire history just to publish input.
      // Uncoordinated/custom stores admit at provider start; keep their accounts too.
      if (claim.outcome === "cancelled" && request.abortSignal.aborted && !providerAttemptStarted && !conversationCommitStarted
        && providerHistoryTurn === undefined && exclusiveHistoryTurn === undefined && p2Turn === undefined
        && preparedNativeTurn === undefined && preparedHistoryAppend === undefined && !providerHistoryOwnershipTransferred) return;
      if (p2Turn !== undefined) {
        await p2Turn.claim(claim.outcome, { outcome: claim.outcome, text: claim.outcome === "cancelled"
          ? "The previous turn was cancelled. No tools were replayed." : "The previous turn failed. No tools were replayed.",
          timestamp: continuitySettledAt || this.nowIso(), error: null, failureKind: claim.failureKind });
      }
      await turnContinuityCollector.settleAcceptedLifecycleWrites();
      let toolHistoryError: unknown;
      if (!toolHistoryFinished) {
        try {
          await this.options.toolHistory?.writer.finishRun({
            conversationId: request.conversationId,
            logicalConversationId: this.options.toolHistory.logicalConversationId(request.conversationId),
            runId,
            isolated,
          }, claim.outcome, claim.failureKind, claim.reason.code);
        } catch (error) {
          toolHistoryError = error;
        } finally {
          toolHistoryFinished = true;
        }
      }

      const messages = claim.outcome === "cancelled"
        ? turnContinuityCollector.buildMessages({
          outcome: "cancelled",
          runId,
          userMessage: sealedPersistText,
          liveInputs: sealedLiveInputs.filter((input) => p2Turn === undefined || input.deliveryKey === undefined),
          ...(request.sender === undefined ? {} : { sender: request.sender }),
          reason: claim.reason,
          settledAt: continuitySettledAt,
        })
        : turnContinuityCollector.buildMessages({
          outcome: "failed",
          runId,
          userMessage: sealedPersistText,
          liveInputs: sealedLiveInputs.filter((input) => p2Turn === undefined || input.deliveryKey === undefined),
          ...(request.sender === undefined ? {} : { sender: request.sender }),
          reason: claim.reason,
          settledAt: continuitySettledAt,
        });
      if (p2Turn !== undefined) {
        await p2Turn.claim(claim.outcome, { outcome: claim.outcome, text: messages.filter((message) => message.role === "assistant").map((message) => message.content).join("\n\n"),
          timestamp: continuitySettledAt || this.nowIso(), error: null, failureKind: claim.failureKind });
      }
      await preparedHistoryAppend?.abort().catch(() => undefined);
      preparedHistoryAppend = undefined;
      if (p2Turn !== undefined) {
        if (providerAttemptStarted && !await waitForTerminalSettlement(providerSettled, recoveryDeadline)) {
          throw new Error("Native turn settlement is pending; cancellation is durable, wait or reset.");
        }
        await providerHistoryTurn?.abort(); providerHistoryTurn = undefined;
        const settled = await this.options.historyStore!.recoverProviderSessionTurn!(request.conversationId);
        accountCommitted = true;
        if (settled.providerSessionId === p2Turn.descriptor.handleId && settled.providerSessionRevision !== undefined) {
          terminalRecovered = true;
          this.saveSession(request.conversationId, settled.providerSessionId, sessionRecord,
            settled.providerSessionRevision, undefined, requestedModelKey,
            { failureUsed: claim.outcome === "failed" || epochRecovery?.failureUsed === true, nextOutcome: claim.outcome });
        } else if (sessionRecord !== undefined) await this.sessionStore?.evict(request.conversationId, "stale", sessionRecord.providerSessionId);
        return;
      }
      let recovered = false;
      const recoveryRuntime = this.runtimeForSession(requestedModelKey);
      let skipReason: TerminalRecoverySkipReason | undefined;
      if (providerHistoryOwnershipTransferred) skipReason = "history_ownership_transferred";
      else if (providerHistoryTurn === undefined) skipReason = "history_not_coordinated";
      else if (this.options.historyStore?.readProviderSessionBinding === undefined) skipReason = "store_capability";
      else if (!coordinatedProviderAttemptEligibleForSync) skipReason = "attempt_not_coordinated";
      else if (typeof recoveryRuntime.recoverSession !== "function") skipReason = "runtime_unsupported";
      else if (toolHistoryError !== undefined) skipReason = "tool_history_finalize_failed";
      else if (claim.outcome !== "cancelled" && epochRecovery?.failureUsed === true) skipReason = "failure_budget_spent";
      else if (!await waitForTerminalSettlement(providerSettled, recoveryDeadline)
        || providerSettledAt === undefined || providerSettledAt > recoveryDeadline) skipReason = "settlement_timeout";
      else if (runtimeResult === undefined || !terminalFailureCanRecover(runtimeResult, claim.outcome)) skipReason = "failure_kind_not_recoverable";
      else if (!turnContinuityCollector.canRecoverNativeTail()) skipReason = "post_seal_contradiction";
      else if (runtimeResult.providerSessionRecovery == null) skipReason = "receipt_missing";
      else {
        // Settlement may have populated runtimeResult during the await above.
        const settledReceipt = runtimeResult.providerSessionRecovery;
        if (settledReceipt.runId !== runId || settledReceipt.revision !== coordinatedProviderSessionRevision
          || settledReceipt.providerSessionId !== coordinatedProviderSessionId
          || runtimeResult.providerSessionId !== coordinatedProviderSessionId
          || settledReceipt.modelKey !== requestedModelKey || typeof settledReceipt.tipId !== "string" || settledReceipt.tipId.length === 0) {
          skipReason = "receipt_mismatch";
        } else {
          try {
            recovered = await recoveryRuntime.recoverSession(settledReceipt, { appliedInputIds: sealedLiveInputs.map((input) => input.id) });
            if (!recovered) skipReason = "recover_returned_false";
          } catch { skipReason = "recover_threw"; }
        }
      }
      if (skipReason !== undefined) {
        const warning = { warning_kind: "terminal_recovery_skipped", source: "harness", outcome: claim.outcome, reason: skipReason } as const;
        terminalRecoveryWarnings.push(warning);
        emitShutdownWarning({ type: "runtime_warning", ...warning });
      }
      let continuityAppend: PreparedHistoryAppend | undefined;
      const providerHistoryOwnsContinuity = providerHistoryTurn !== undefined;
      const exclusiveHistoryOwnsContinuity = exclusiveHistoryTurn !== undefined;
      // The account is built once here; a republish reuses these exact
      // messages and never rebuilds them.
      continuityMessages = messages;
      try {
        if (providerHistoryTurn !== undefined) {
          continuityAppend = await providerHistoryTurn.prepareCommit(messages, { providerSessionSynced: recovered });
          providerHistoryTurn = undefined;
        } else if (exclusiveHistoryTurn !== undefined) {
          const exclusiveCommit = await exclusiveHistoryTurn.prepareCommit(messages);
          continuityAppend = exclusiveCommit.append;
          exclusiveHistoryTurn = undefined;
          assertConversationHistoryVersion(exclusiveCommit.committedHistoryVersion);
          committedHistoryVersion = exclusiveCommit.committedHistoryVersion;
        } else if (exclusiveHistoryRequired) {
          throw new Error("The required exclusive history turn was not acquired; unlocked continuity append is forbidden.");
        } else {
          continuityAppend = await this.options.historyStore?.prepareAppend?.(
            request.conversationId,
            messages,
          );
        }
        if (continuityAppend !== undefined) await continuityAppend.commit();
        else await this.options.historyStore?.append(request.conversationId, messages);
        accountCommitted = true;
      } catch (error) {
        await continuityAppend?.abort().catch(() => undefined);
        if (recovered) await retireSessions(sessionRecord, coordinatedProviderSessionId);
        throw error;
      }
      terminalRecovered = recovered;
      if (!recovered && this.sessionsEnabled()) this.pendingTerminalReseeds.set(request.conversationId, claim.outcome);
      if (recovered) {
        // A certified native recovery retained the exact invocation's user
        // message even though the turn did not produce a successful answer.
        try { this.options.memory?.recordInvocation?.(runId); }
        catch { emitShutdownWarning({ type: "runtime_warning", warning_kind: "memory_degraded",
          error_code: "memory_receipt_unavailable", message: "memory_receipt_unavailable" }); }
        this.saveSession(request.conversationId, coordinatedProviderSessionId, sessionRecord,
          (coordinatedProviderSessionRevision as number) + 1, undefined, requestedModelKey,
          { failureUsed: claim.outcome === "failed" || epochRecovery?.failureUsed === true, nextOutcome: claim.outcome });
      } else if (providerHistoryOwnsContinuity || exclusiveHistoryOwnsContinuity) {
        if (sessionRecord !== undefined) {
          await this.sessionStore?.evict(request.conversationId, "stale", sessionRecord.providerSessionId);
        }
      } else {
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          coordinatedProviderSessionId,
          runtimeResult?.providerSessionId,
        );
      }
      if (toolHistoryError !== undefined) {
        try {
          await recorder.onEvent({
            type: "runtime_warning",
            warning_kind: claim.outcome === "cancelled"
              ? "cancelled_turn_tool_history_finalize_failed"
              : "failed_turn_tool_history_finalize_failed",
            message: `${claim.outcome === "cancelled" ? "Cancelled" : "Failed"}-turn tool history could not be finalized; the continuity account was still published.`,
          });
        } catch {
          // The durable conversation account is the turn continuity
          // boundary. Tool-history observability remains fail-soft.
        }
      }
    };
    // Conservative republish of the previous terminal account, run by the next
    // waiter (turn or reset) when the first publication attempt rejected. It
    // never re-begins a provider turn and never re-attempts recoverSession:
    // the plain append path rotates the epoch and the failed turn's dirty
    // fence forces retirement on the next provider turn, so the outcome is
    // always retire + reseed. When the account was already committed it must
    // not append again — only the lost retirement/reseed is redone.
    const republishTurnContinuity = async (): Promise<void> => {
      const claim = continuityClaim;
      if (claim === undefined) throw new Error("Turn continuity publication has no terminal claim.");
      if (p2Turn !== undefined) {
        await providerHistoryTurn?.abort().catch(() => undefined); providerHistoryTurn = undefined;
        await this.options.historyStore!.recoverProviderSessionTurn!(request.conversationId);
        accountCommitted = true;
        if (sessionRecord !== undefined) await this.sessionStore?.evict(request.conversationId, "stale", sessionRecord.providerSessionId);
        return;
      }
      const retireStaleSessions = async (): Promise<void> => {
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          coordinatedProviderSessionId,
          runtimeResult?.providerSessionId,
        );
        if (this.sessionsEnabled()) this.pendingTerminalReseeds.set(request.conversationId, claim.outcome);
      };
      if (accountCommitted) {
        await retireStaleSessions();
        return;
      }
      // Release any still-held store claim so the fresh append below cannot
      // deadlock on the failed attempt's lease. All three aborts are idempotent.
      await providerHistoryTurn?.abort().catch(() => undefined);
      providerHistoryTurn = undefined;
      await exclusiveHistoryTurn?.abort().catch(() => undefined);
      exclusiveHistoryTurn = undefined;
      await preparedHistoryAppend?.abort().catch(() => undefined);
      preparedHistoryAppend = undefined;
      const republishMessages = continuityMessages;
      if (republishMessages === undefined) throw new Error("Turn continuity account is missing; cannot republish.");
      const contextImportSupport = eligibleContextImport(this.options);
      if (exclusiveHistoryRequired && contextImportSupport === undefined) {
        throw new Error("The required exclusive history turn was not acquired; unlocked continuity append is forbidden.");
      }
      let republishedAppend: PreparedHistoryAppend | undefined;
      try {
        if (contextImportSupport !== undefined) {
          const exclusiveTurn = await contextImportSupport.beginExclusiveTurn(request.conversationId);
          try {
            const exclusiveCommit = await exclusiveTurn.prepareCommit(republishMessages);
            republishedAppend = exclusiveCommit.append;
            assertConversationHistoryVersion(exclusiveCommit.committedHistoryVersion);
            committedHistoryVersion = exclusiveCommit.committedHistoryVersion;
          } catch (error) {
            await exclusiveTurn.abort().catch(() => undefined);
            throw error;
          }
        } else {
          republishedAppend = await this.options.historyStore?.prepareAppend?.(
            request.conversationId,
            republishMessages,
          );
        }
        if (republishedAppend !== undefined) await republishedAppend.commit();
        else await this.options.historyStore?.append(request.conversationId, republishMessages);
      } catch (error) {
        await republishedAppend?.abort().catch(() => undefined);
        throw error;
      }
      accountCommitted = true;
      await retireStaleSessions();
    };
    // Recorder/exporter finalization is deliberately outside the publication
    // barrier: no later turn depends on it. The owning turn still drains it
    // through continuityPromise before settling its own response.
    const finalizeTurnContinuity = async (publication: Promise<void>): Promise<void> => {
      try {
        await publication;
      } finally {
        continuitySummary = await continuityClaim?.recorderFinalizer();
      }
    };
    const claimTurnContinuity = (claim: ContinuityClaim): boolean => {
      if (!admitted || isolated || terminalOwner !== "running" || conversationCommitStarted) return false;
      if (nativePreparationActive && providerHistoryTurn === undefined && p2Turn === undefined) {
        // Pending/pre-admission messages are reported, never appended behind the
        // held claim or queued for automatic later execution.
        deferredNativeContinuity = claim;
        terminalOwner = claim.outcome; toolHistoryStatus = claim.outcome; leavePending(); return false;
      }
      terminalOwner = claim.outcome;
      toolHistoryStatus = claim.outcome;
      continuitySettledAt = this.nowIso();
      recoveryDeadline = Date.now() + (this.options.session?.terminalRecoverySettlementMs ?? 1_000);
      continuityClaim = claim;
      sealedPersistText = persistText;
      sealedLiveInputs = liveInputMailbox?.applied() ?? [];
      if (claim.outcome === "cancelled") liveInputMailbox?.cancel();
      else liveInputMailbox?.close("failed");
      if (liveInputMailbox !== undefined && this.activeLiveInputs.get(request.conversationId) === liveInputMailbox) {
        this.activeLiveInputs.delete(request.conversationId);
      }
      leavePending();
      turnContinuityCollector.seal(claim.outcome);
      const publication = publishTurnContinuity();
      continuityPromise = finalizeTurnContinuity(publication);
      // Cancellation claims from an abort listener while the owning run may
      // still await the provider. Observe the finalizer promise immediately:
      // handling publication alone does not handle this derived rejection.
      // Keep both promises rejected for their existing owners; only successful
      // publication/republish may clear the fail-closed continuity barrier.
      void continuityPromise.catch(() => undefined);
      this.registerTurnContinuityPublication(request.conversationId, claim.outcome, publication, republishTurnContinuity);
      return true;
    };
    const onCancellation = (reason: CancelledTurnReason): void => {
      const failureKind = cancellationFailureKind(request.abortSignal);
      claimTurnContinuity({
        outcome: "cancelled",
        reason,
        failureKind,
        recorderFinalizer: async () => await safeRecorderCancel(
          recorder,
          failureKind,
          reason,
          context?.systemPrompt,
        ),
      });
    };
    const continuityResponse = async (failure: ConversationHarnessFailure): Promise<ConversationHarnessResponse> => {
      try {
        await continuityPromise;
      } catch {
        // A failed publication stays installed so a later turn or reset can
        // republish it. The request that caused it keeps its original settlement.
      }
      return {
        metadata: responseMetadata(runId, request, context, continuitySummary, terminalRecoveryWarnings.length === 0 ? runtimeResult : {
          ...runtimeResult, runtimeWarnings: [...(Array.isArray(runtimeResult?.runtimeWarnings) ? runtimeResult.runtimeWarnings : []), ...terminalRecoveryWarnings],
        }),
        failure,
      };
    };
    const cancellationResponse = async (): Promise<ConversationHarnessResponse> => await continuityResponse({
      kind: "cancelled",
      message: "Agent request was cancelled during the turn.",
      ...(runtimeResult === undefined ? {} : { details: runtimeResult }),
    });
    const onAbort = (): void => {
      onCancellation(cancelledTurnReason(
        request.abortSignal.reason,
        cancellationFailureKind(request.abortSignal),
      ));
    };
    request.abortSignal.addEventListener("abort", onAbort, { once: true });
    if (request.abortSignal.aborted) onAbort();
    try {
      // One cheap binding read selects only already-native no-ID turns. Ordinary
      // conversations retain their original path, without a switch claim or scan.
      requestedModelKey = modelReferenceKey(requestSessionModel(request, turnOptions.model));
      let nativeCurrent = false;
      if (this.nativeModelSwitch && this.nativeModelSwitch.deliveryId(request) === undefined) {
        const binding = await this.options.historyStore?.readProviderSessionBinding?.(request.conversationId);
        nativeCurrent = binding?.native === true;
        if (nativeCurrent && binding?.modelKey !== requestedModelKey && this.nativeModelSwitch.implicitModel) {
          if (!binding?.modelKey) throw new ConversationHarnessError("native_cold_model_change_unavailable", "Native conversation has no current model binding.");
          const implicit = await this.nativeModelSwitch.implicitModel(request, binding.modelKey);
          if (implicit) {
            requestedModelKey = modelReferenceKey(implicit.model);
            // Keep request/metadata identity and host capabilities intact. A
            // keyless native turn cannot override its current model, including
            // late extensions or the sticky model's effort or context-window flags.
            turnOptions = { ...this.options, model: implicit.model,
              runtimeOptions: mergeRuntimeOptions(this.options.runtimeOptions, implicit.runtimeOptions),
              runtimeOptionsForRequest: async (input) => {
                const extension = await this.options.runtimeOptionsForRequest?.(input);
                const { context1MModels: _stickyContext, effort: _stickyEffort, ...runtimeOptions } = extension?.runtimeOptions ?? {};
                return { ...extension, runtimeOptions: { ...mergeRuntimeOptions(runtimeOptions, implicit.runtimeOptions), model: implicit.model } };
              } };
          }
        }
      }
      activeAttemptModelKey = requestedModelKey;
      // Resolve inside the guarded lifecycle, before any history is omitted.
      this.runtimeForSession(requestedModelKey);
      if (request.sessionBoundary !== undefined) {
        emit(withSessionBoundaryTimestamp(request.sessionBoundary, this.nowIso()));
      }
      if (isolated) {
        const reason = continuationIsolated ? "continuation" : "proactive";
        emit({
          type: "session_boundary",
          kind: "isolated",
          context: "reconstructed",
          conversationId: request.conversationId,
          reason,
          timestamp: this.nowIso(),
        });
        this.publishSessionEvent({
          kind: "isolated",
          conversationId: request.conversationId,
          reason,
          snapshot: this.sessionStoreSnapshot(),
        });
      } else if (this.sessionsEnabled()) {
        if (sessionRecord !== undefined) {
          this.publishSessionEvent(sessionEventFromRecord("acquired", sessionRecord, undefined, this.sessionStoreSnapshot()));
        }
      }
      // Persist any inbound attachments to disk and reference them in the
      // prompt so the agent opens them with its own file tools. The expanded
      // request (absolute paths + inlined document text) feeds the provider
      // call; `persistText` (original caption + redacted attachment metadata
      // only) is what we write to durable history/memory so the extracted
      // document body never leaks into future prompts or memory recall.
      const {
        request: activeRequest,
        persistUserMessage,
        attachmentContext,
      } = await applyHarnessAttachments(this.options, request, runId, emit, streams);
      persistText = persistUserMessage;
      throwIfCancellationOwned();
      // Durable session transcripts are safe to resume across a restart only when the
      // canonical history store owns their epoch and dirty/clean transaction.
      // Merely hashing a conversation id is insufficient: a crash can persist Pi
      // JSONL before host history, and the stale transcript would then resurrect.
      // Custom history stores keep process-local warm sessions, but never receive
      // sessionsRoot unless they implement this coordinator contract.
      const localPreviousModelKey = sessionRecord?.modelKey;
      const historyStore = this.options.historyStore;
      const contextImportSupport = eligibleContextImport(this.options);
      const beginProviderSessionTurn = historyStore?.beginProviderSessionTurn?.bind(historyStore);
      const durableProviderSessionsEnabled = !isolated
        && this.sessionsEnabled()
        && this.options.sessionsRoot !== undefined
        && historyStore?.providerSessionRetirement === "fail-closed"
        && beginProviderSessionTurn !== undefined
        && (historyStore?.readProviderSessionBinding !== undefined
          || requestedModelKey === sessionModelKey(this.options.model));
      if (durableProviderSessionsEnabled) {
        const sessionOwner = this.runtimeForSession(requestedModelKey);
        const reconcileTurn = historyStore?.providerSessionReconciliation === "v1"
          && sessionOwner.sessionTurnReconciliation === "v1" && sessionOwner.reconcileSessionTurn !== undefined;
        const beginMutation = (async () => {
          // The read-only native hint selects owned current-journal dispatch for
          // no-ID wakes. It grants no authority; preparation rechecks under claim.
          if (this.nativeModelSwitch && reconcileTurn && (this.nativeModelSwitch.deliveryId(activeRequest) !== undefined || nativeCurrent)) {
            nativePreparationActive = true;
            preparedNativeTurn = await prepareConfiguredModelSwitch({ policy: this.nativeModelSwitch,
              preparation: { options: turnOptions, ...(this.runLimiter ? { runLimiter: this.runLimiter } : {}), sessionsEnabled: this.sessionsEnabled(), request: activeRequest, recorder,
                runId, durableSessionsRoot: this.options.sessionsRoot!, routing: { modelKey: requestedModelKey, runtimeForSession: this.runtimeForSession,
                  onRuntimeSelected: (key) => { activeAttemptModelKey = key; } }, attachmentContext, continuationCapabilities, turnContinuityCollector,
                ...(liveInputMailbox ? { liveInputMailbox } : {}), onProviderStart: () => noteProviderStart(coordinatedProviderSessionId) },
              prepareContext: async (frozenRequest, frozenOptions) => await prepareHarnessContext(frozenOptions, this.skillsCache, frozenRequest, {
                historyMode: "messages", turnId: runId, originalUserMessage: request.userMessage, isolated: false }, emit) });
            if (preparedNativeTurn) return;
            nativePreparationActive = false;
            if (deferredNativeContinuity && continuityClaim === undefined) {
              // The ordinary fallback rejects an aborted acquisition without
              // a history account; restore cancellation response finalization.
              const claim = deferredNativeContinuity; deferredNativeContinuity = undefined;
              terminalOwner = "running"; claimTurnContinuity(claim);
            }
          }
          providerHistoryTurn = await beginProviderSessionTurn(request.conversationId, runId,
            historyStore?.readProviderSessionBinding !== undefined ? { modelKey: requestedModelKey,
              ...(this.nativeModelSwitch ? { unpreparedNativeDispatch: true as const } : {}),
              ...(reconcileTurn ? { reconciliation: { purpose: "execution" as const,
                ownerKey: this.options.toolHistory?.logicalConversationId(request.conversationId) ?? request.conversationId,
                initial: { persistText: persistUserMessage, timestamp: this.nowIso(),
                  ...(canonicalSenderLabel(request.sender) === undefined ? {} : { senderLabel: canonicalSenderLabel(request.sender)! }) } } } : {}) } : undefined, request.abortSignal);
          p2Turn = providerHistoryTurn.reconciliation;
          if (reconcileTurn && p2Turn === undefined) throw new ConversationHarnessError(
            "provider_session_reconciliation_mismatch", "Durable history did not acknowledge protected native turn admission.");
          if (providerHistoryTurn.recovery?.status === "interrupted") emit({ type: "runtime_warning", warning_kind: "interrupted_turn_recovered",
            message: "The previous turn was interrupted and accounted without replay; this explicit new message starts a new turn." });
          if (providerHistoryTurn.historySetAside) emit({ type: "runtime_warning", warning_kind: "conversation_history_set_aside",
            message: "This conversation's history could not be read and was set aside unchanged; the conversation continues from empty history." });
          if (historyStore?.readProviderSessionBinding !== undefined && providerHistoryTurn.modelKey !== requestedModelKey) {
            throw new ConversationHarnessError("provider_session_model_binding_mismatch",
              "Durable history did not acknowledge the requested session model binding.");
          }
        })();
        historyMutation = beginMutation.then(() => undefined, () => undefined);
        await beginMutation;
        throwIfCancellationOwned();
        const begunProviderHistoryTurn = providerHistoryTurn;
        if (begunProviderHistoryTurn === undefined && !preparedNativeTurn) {
          throw new Error("Provider history turn did not initialize.");
        }
        coordinatedProviderSessionId = begunProviderHistoryTurn?.providerSessionId;
        coordinatedProviderSessionRevision = begunProviderHistoryTurn?.providerSessionRevision;
      } else if (
        request.continuation?.originContext === undefined
        && contextImportSupport !== undefined
      ) {
        exclusiveHistoryRequired = true;
        // Like durable provider turns, non-provider turns hold exact-key
        // logical/exact claims, not a shared physical shard transaction, across
        // the model call. Root transactions cover only history maintenance and
        // publication, never provider execution.
        const beginMutation = (async () => {
          const acquired = await contextImportSupport.beginExclusiveTurn(request.conversationId, request.abortSignal);
          try {
            assertConversationHistoryVersion(acquired.historyVersion);
          } catch (error) {
            await acquired.abort().catch(() => undefined);
            throw error;
          }
          exclusiveHistoryTurn = acquired;
          exclusiveCapturedHistory = acquired.history;
        })();
        historyMutation = beginMutation.then(() => undefined, () => undefined);
        await beginMutation;
        throwIfCancellationOwned();
        if (
          sessionRecord !== undefined
          && sessionRecord.historyVersion !== exclusiveHistoryTurn?.historyVersion
        ) {
          const stale = sessionRecord;
          await retireSessions(
            stale,
            stale.providerSessionId,
          );
          sessionRecord = undefined;
        }
      }

      const changedModel = providerHistoryTurn?.previousModelKey
        ?? (providerHistoryTurn === undefined && localPreviousModelKey !== requestedModelKey
          ? localPreviousModelKey : undefined);
      if (sessionRecord !== undefined && sessionRecord.modelKey !== requestedModelKey) {
        await retireSessions(sessionRecord, sessionRecord.providerSessionId);
        sessionRecord = undefined;
      }

      let resumeSessionId = providerHistoryTurn?.providerSessionId ?? sessionRecord?.providerSessionId;
      let providerAttributionSessionId = !isolated && this.sessionsEnabled()
        ? resumeSessionId ?? randomUUID()
        : undefined;
      if (providerHistoryTurn !== undefined && sessionRecord?.providerSessionId === providerHistoryTurn.providerSessionId
        && sessionRecord.modelKey === requestedModelKey) {
        // A cross-process revision refresh changes the handle, not the epoch's
        // process-local failure budget. A true rotation starts without it.
        epochRecovery = sessionRecord.recovery;
      }
      const confirmedWarmSession = preparedNativeTurn === undefined && sessionRecord !== undefined
        && sessionRecord.modelKey === requestedModelKey
        && sessionRecord.providerSessionId === resumeSessionId
        && (exclusiveHistoryTurn === undefined
          || sessionRecord.historyVersion === exclusiveHistoryTurn.historyVersion)
        && (providerHistoryTurn === undefined
          || sessionRecord.providerSessionRevision === providerHistoryTurn.providerSessionRevision);

      if (!confirmedWarmSession && epochRecovery !== undefined) epochRecovery = { failureUsed: epochRecovery.failureUsed };
      if (providerHistoryTurn !== undefined && !confirmedWarmSession) {
        // A durable coordinator can prove which epoch/revision is canonical,
        // but it cannot see module-global provider handles. Every unconfirmed
        // resume therefore needs a strict runtime refresh, including a newly
        // constructed harness whose local RuntimeSessionStore is empty. Without
        // this barrier, that harness could adopt an older live Pi object for the
        // same epoch and silently bypass the now-current JSONL on disk.
        if (this.runtimeForSession(requestedModelKey).refreshSession === undefined) {
          if (sessionRecord?.providerSessionId === providerHistoryTurn.providerSessionId) {
            this.sessionStore?.forget(request.conversationId, sessionRecord.providerSessionId);
          }
          throw new ConversationHarnessError(
            "provider_session_refresh_unavailable",
            "A durable provider session cannot be cold-reopened safely by this runtime.",
          );
        }
        try {
          await this.runtimeForSession(requestedModelKey).refreshSession!(providerHistoryTurn.providerSessionId);
        } catch (error) {
          if (sessionRecord?.providerSessionId === providerHistoryTurn.providerSessionId) {
            this.sessionStore?.forget(request.conversationId, sessionRecord.providerSessionId);
          }
          throw error;
        }
        throwIfCancellationOwned();
        if (sessionRecord?.providerSessionId === providerHistoryTurn.providerSessionId) {
          this.sessionStore?.forget(request.conversationId, sessionRecord.providerSessionId);
        }
      }

      if (sessionRecord !== undefined && !confirmedWarmSession) {
        if (preparedNativeTurn !== undefined) {
          // P2 admission is deferred: the held preparation owner, not this
          // advisory mapping, decides physical retirement of the current epoch.
          this.sessionStore?.forget(request.conversationId, sessionRecord.providerSessionId);
        } else if (
          providerHistoryTurn !== undefined
          && sessionRecord.providerSessionId === providerHistoryTurn.providerSessionId
        ) {
          // The strict durable refresh above already dropped this exact stale
          // mapping while preserving its provider-owned transcript.
        } else {
          // A dirty/migrated/missing host record rotates the provider epoch. Drop a
          // stale process-local mapping immediately; it can never be authoritative
          // for the newly-issued durable provider id.
          await retireSessions(
            sessionRecord,
            sessionRecord.providerSessionId,
          );
        }
      }

      if (!confirmedWarmSession) sessionRecord = undefined;
      const reseedOutcome = !isolated ? this.pendingTerminalReseeds.get(request.conversationId) : undefined;
      if (!isolated) this.pendingTerminalReseeds.delete(request.conversationId);
      const coldReason = changedModel !== undefined
        ? "model_change"
        : providerHistoryTurn?.previousModelWasUnbound === true
          ? "legacy_unbound_model"
          : reseedOutcome === undefined || request.sessionBoundary?.reason !== undefined ? undefined : `${reseedOutcome}_turn_reseed`;
      if (coldReason === undefined && confirmedWarmSession && sessionRecord?.recovery?.nextOutcome !== undefined) {
        const outcome = sessionRecord.recovery.nextOutcome;
        delete sessionRecord.recovery.nextOutcome;
        emit({ type: "session_boundary", kind: "resume_replay", context: "retained", conversationId: request.conversationId,
          providerSessionId: providerAttributionSessionId, reason: `${outcome}_turn_resume`, timestamp: this.nowIso() });
      }
      if (coldReason !== undefined) {
        this.publishSessionEvent({ kind: "cold", conversationId: request.conversationId,
          modelKey: requestedModelKey, reason: coldReason, snapshot: this.sessionStoreSnapshot() });
      } else if (!isolated && startedWithoutLocalSession && this.sessionsEnabled()) {
        this.publishSessionEvent({ kind: "cold", conversationId: request.conversationId,
          modelKey: requestedModelKey, snapshot: this.sessionStoreSnapshot() });
      }

      // Omit history only for a confirmed live mapping to the exact epoch-owned
      // provider id. A cold durable reopen sends canonical history as structured
      // leading runtime messages: Pi seeds it when the JSONL is missing and skips
      // it on a true resume, avoiding both loss and duplicate prompt replay.
      let prepared = preparedNativeTurn?.context ?? await prepareHarnessContext(this.options, this.skillsCache, activeRequest, {
        historyMode: confirmedWarmSession
          ? "omitted"
          : "messages",
        turnId: runId,
        originalUserMessage: request.userMessage,
        isolated,
        ...(exclusiveCapturedHistory === undefined ? {} : { historyOverride: exclusiveCapturedHistory }),
        ...(confirmedWarmSession && sessionRecord?.previousMemoryExchange !== undefined
          ? { previousMemoryExchange: sessionRecord.previousMemoryExchange } : {}),
      }, emit);
      if (coldReason !== undefined && preparedNativeTurn !== undefined) {
        const handoff = preparedNativeTurn !== undefined && coldReason === "model_change";
        emit({ type: "session_boundary", kind: "resume_replay", context: handoff ? "handoff" : "reconstructed",
          conversationId: request.conversationId, providerSessionId: providerAttributionSessionId,
          reason: coldReason, ...(!handoff ? reconstructionFacts(prepared) : {}), timestamp: this.nowIso() });
      }
      context = prepared.context;
      throwIfCancellationOwned();

      let resumeError: unknown;
      try {
        coordinatedProviderAttemptEligibleForSync = providerHistoryTurn !== undefined
          && resumeSessionId === providerHistoryTurn.providerSessionId;
        runtimeResult = await settleRuntime(preparedNativeTurn ? preparedNativeTurn.run({ modelKey: requestedModelKey, reconciliation: { purpose: "execution",
          ownerKey: this.options.toolHistory?.logicalConversationId(request.conversationId) ?? request.conversationId,
          initial: { persistText: persistUserMessage, timestamp: this.nowIso(), ...(canonicalSenderLabel(request.sender) === undefined ? {} : { senderLabel: canonicalSenderLabel(request.sender)! }) } } }, (turn) => {
            providerHistoryTurn = turn; p2Turn = turn.reconciliation; coordinatedProviderSessionId = turn.providerSessionId;
            coordinatedProviderSessionRevision = turn.providerSessionRevision; coordinatedProviderAttemptEligibleForSync = true;
            resumeSessionId = turn.providerSessionId; providerAttributionSessionId = turn.providerSessionId;
          }) : runHarnessRuntime(
          turnOptions,
          this.runLimiter,
          this.sessionsEnabled(),
          activeRequest,
          recorder,
          context,
          prepared.memory,
          runId,
          resumeSessionId,
          providerAttributionSessionId,
          providerHistoryTurn === undefined ? undefined : this.options.sessionsRoot,
          isolated,
          { modelKey: requestedModelKey, runtimeForSession: this.runtimeForSession, reconciliation: p2Turn,
            continuityPack, ...(coldReason === undefined ? {} : { boundaryReason: coldReason }),
            onContextResolved: (resolved) => {
              context = resolved.context;
              if (coldReason !== undefined) emitReconstructionBoundary({ type: "session_boundary", kind: "resume_replay", context: "reconstructed",
                conversationId: request.conversationId, providerSessionId: providerAttributionSessionId,
                reason: coldReason, ...reconstructionFacts(resolved), timestamp: this.nowIso() });
            },
            withContinuityOwner: providerHistoryTurn?.withContinuityOwner ?? exclusiveHistoryTurn?.withContinuityOwner,
            providerSessionEpoch: providerHistoryTurn?.providerSessionEpoch,
            prepareCompaction: providerHistoryTurn?.prepareCompaction ?? exclusiveHistoryTurn?.prepareCompaction,
            recordCompaction: providerHistoryTurn?.recordCompaction ?? exclusiveHistoryTurn?.recordCompaction,
            ...(exclusiveCapturedHistory === undefined ? {} : { detachedHistoryOverride: exclusiveCapturedHistory }),
            ...(coordinatedProviderAttemptEligibleForSync ? { turnRevision: coordinatedProviderSessionRevision } : {}),
            ...(this.options.historyStore?.readProviderSessionBinding !== undefined && coordinatedProviderAttemptEligibleForSync
              ? { recoveryRevision: coordinatedProviderSessionRevision } : {}),
            onRuntimeSelected: (key) => { activeAttemptModelKey = key; } },
          prepared.skillDisclosureEntries,
          prepared.history,
          prepared.historyOmitted,
          prepared.historyAsMessages,
          prepared.toolProjection,
          attachmentContext,
          continuationCapabilities,
          turnContinuityCollector,
          liveInputMailbox,
          () => noteProviderStart(resumeSessionId),
        ));
        noteProviderResultSession(runtimeResult.providerSessionId);
      } catch (error) {
        if (preparedNativeTurn || resumeSessionId === undefined || request.abortSignal.aborted) {
          throw error;
        }
        resumeError = error;
      }

      if (!preparedNativeTurn && resumeSessionId !== undefined && (shouldRetrySessionResumeError(resumeError) || shouldRetryWithoutSession(runtimeResult, request.abortSignal.aborted))) {
        const warning: RuntimeEventLike = {
          type: "runtime_warning",
          warning_kind: "session_resume_retry",
          message: `Provider session ${resumeSessionId} could not be resumed; retrying with conversation history.`,
          provider_session_id: resumeSessionId,
        };
        emit(warning);
        const staleResumeSessionId = resumeSessionId;
        await p2Turn?.claim("detached");
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          resumeSessionId,
        );
        resumeSessionId = undefined;
        providerAttributionSessionId = randomUUID();
        coordinatedProviderAttemptEligibleForSync = false;
        prepared = await prepareHarnessContext(this.options, this.skillsCache, activeRequest, {
          historyMode: "messages",
          turnId: runId,
          originalUserMessage: request.userMessage,
          isolated,
          ...(exclusiveCapturedHistory === undefined ? {} : { historyOverride: exclusiveCapturedHistory }),
        }, emit);
        context = prepared.context;
        throwIfCancellationOwned();
        runtimeResult = await settleRuntime(runHarnessRuntime(
          this.options,
          this.runLimiter,
          this.sessionsEnabled(),
          activeRequest,
          recorder,
          context,
          prepared.memory,
          runId,
          undefined,
          providerAttributionSessionId,
          undefined,
          isolated,
          { modelKey: requestedModelKey, runtimeForSession: this.runtimeForSession, reconciliation: p2Turn,
            continuityPack, boundaryReason: shouldRetrySessionResumeError(resumeError) ? "resume_error" : "runtime_result",
            onContextResolved: (resolved) => {
              context = resolved.context;
              emitReconstructionBoundary({ type: "session_boundary", kind: "resume_replay", context: "reconstructed",
                ...reconstructionFacts(resolved), conversationId: request.conversationId,
                providerSessionId: staleResumeSessionId,
                reason: shouldRetrySessionResumeError(resumeError) ? "resume_error" : "runtime_result", timestamp: this.nowIso() });
            },
            withContinuityOwner: providerHistoryTurn?.withContinuityOwner ?? exclusiveHistoryTurn?.withContinuityOwner,
            providerSessionEpoch: providerHistoryTurn?.providerSessionEpoch,
            prepareCompaction: providerHistoryTurn?.prepareCompaction ?? exclusiveHistoryTurn?.prepareCompaction,
            recordCompaction: providerHistoryTurn?.recordCompaction ?? exclusiveHistoryTurn?.recordCompaction,
            ...(exclusiveCapturedHistory === undefined ? {} : { detachedHistoryOverride: exclusiveCapturedHistory }),
            onRuntimeSelected: (key) => { activeAttemptModelKey = key; } },
          prepared.skillDisclosureEntries,
          prepared.history,
          prepared.historyOmitted,
          prepared.historyAsMessages,
          prepared.toolProjection,
          attachmentContext,
          continuationCapabilities,
          turnContinuityCollector,
          liveInputMailbox,
          () => noteProviderStart(undefined),
        ));
        noteProviderResultSession(runtimeResult.providerSessionId);
      }
      if (runtimeResult === undefined) {
        throw resumeError ?? new Error("Runtime did not produce a result.");
      }

      // Post-runtime cancellation guard (TOCTOU race): the live-session cancel
      // signal can land AFTER runRuntime() returns a success-shaped result but
      // BEFORE we commit it. Committing a cancelled turn would bake it into the
      // warm session + history + memory, diverging from what the caller (whose
      // promise the LiveSessionManager rejects) believes happened. So when the
      // signal is aborted here, use the one terminal recovery/retirement
      // decision. A late result cleans only an epoch that decision retired.
      if (request.abortSignal.aborted) {
        onAbort();
        if (!isolated) {
          await continuityPromise?.catch(() => undefined);
          if (!terminalRecovered) await retireSessions(sessionRecord, runtimeResult.providerSessionId);
          return await cancellationResponse();
        }
        await retireSessions(sessionRecord, runtimeResult.providerSessionId);
        toolHistoryStatus = "cancelled";
        const failureKind = cancellationFailureKind(request.abortSignal);
        const cancellationReason = cancelledTurnReason(request.abortSignal.reason, failureKind);
        const summary = await commitRecorderFinish(recorder, {
          ...runtimeResult,
          systemPrompt: context.systemPrompt,
          isolated,
          cancelled: true,
          failureKind,
          cancellationReason,
        });
        return {
          metadata: responseMetadata(runId, request, context, summary, runtimeResult),
          failure: { kind: "cancelled", message: "Agent request was cancelled during the turn.", details: runtimeResult },
        };
      }

      const failure = failureFromRuntimeResult(runtimeResult);
      if (failure !== undefined) {
        if (failure.kind === "cancelled" && !isolated) {
          onCancellation(runtimeResultCancelledTurnReason(
            runtimeResult.errorDetails ?? runtimeResult.error ?? runtimeResult.failureKind,
            cancellationFailureKind(request.abortSignal),
          ));
          return await cancellationResponse();
        }
        if (!isolated) {
          const systemPrompt = context.systemPrompt;
          const reason = failedTurnReason(
            "runtime_result",
            failure.kind,
            { message: failure.message, details: failure.details },
          );
          const claimed = claimTurnContinuity({
            outcome: "failed",
            reason,
            failureKind: failure.kind,
            recorderFinalizer: async () => {
              try {
                return await recorder.finish({
                  ...runtimeResult,
                  systemPrompt,
                  isolated,
                  failureKind: failure.kind,
                  error: failure.message,
                });
              } catch {
                return undefined;
              }
            },
          });
          if (claimed) return await continuityResponse(failure);
        }
        // Failure-shaped results may still have appended provider transcript
        // state. Isolated turns do not publish shared continuity, so retire every
        // attempted identity directly.
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          runtimeResult.providerSessionId,
        );
        const summary = await recorder.finish({
          ...runtimeResult,
          systemPrompt: context.systemPrompt,
          isolated,
          failureKind: failure.kind,
          error: failure.message,
        });
        return { metadata: responseMetadata(runId, request, context, summary, runtimeResult), failure };
      }

      const silentTurn = runtimeResult.turnDisposition === "silent"
        && !request.abortSignal.aborted
        && !streams && (request.attachments?.length ?? 0) === 0
        && runtimeResult.subagentQuestion === undefined
        && !normalizeAssistantText(runtimeResult.text);
      if (runtimeResult.turnDisposition === "silent" && !silentTurn) {
        runtimeResult = { ...runtimeResult, turnDisposition: "visible" };
      }
      const text = silentTurn ? "" : normalizeAssistantText(runtimeResult.text);
      if (text === undefined) {
        const failure: ConversationHarnessFailure = {
          kind: "empty_response",
          message: "Runtime completed without assistant text.",
          details: runtimeResult,
        };
        const failedResult = {
          ...runtimeResult,
          systemPrompt: context.systemPrompt,
          isolated,
          failureKind: failure.kind,
          error: failure.message,
        };
        if (!isolated) {
          const reason = failedTurnReason("empty_response");
          const claimed = claimTurnContinuity({
            outcome: "failed",
            reason,
            failureKind: failure.kind,
            recorderFinalizer: async () => {
              try { return await recorder.finish(failedResult); }
              catch { return undefined; }
            },
          });
          if (claimed) return await continuityResponse(failure);
        }
        const summary = await recorder.finish(failedResult);
        // Isolated empty turns do not append shared history, so retire any
        // retained provider session directly.
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          runtimeResult.providerSessionId,
        );
        return {
          metadata: responseMetadata(runId, request, context, summary, runtimeResult),
          failure,
        };
      }

      const successResult = { ...runtimeResult, systemPrompt: context.systemPrompt, isolated };
      // Two-phase terminal lifecycle: preparation may yield, but is explicitly
      // non-terminal. It gives cancellation one final window before any durable
      // conversation state is committed and before `run_finished` is visible.
      await recorder.prepareFinish?.(successResult);
      throwIfCancellationOwned();

      if (isolated) {
        // An isolated proactive turn must not warm the shared conversation's
        // session. Retire its one-shot provider session before the final commit
        // check so an abort during disposal still persists no history/memory.
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          runtimeResult.providerSessionId,
        );
      }

      // Final pre-commit cancellation check (R9). After this synchronous check,
      // markCommitted() is the atomic boundary: cancellation is too late once
      // history/memory persistence starts, because those durable writes cannot be
      // rolled back safely.
      if (request.abortSignal.aborted) {
        onAbort();
        if (!isolated) return await cancellationResponse();
        toolHistoryStatus = "cancelled";
        const summary = await commitRecorderFinish(recorder, {
          ...successResult,
          cancelled: true,
          failureKind: cancellationFailureKind(request.abortSignal),
          cancellationReason: cancelledTurnReason(
            request.abortSignal.reason,
            cancellationFailureKind(request.abortSignal),
          ),
        });
        return {
          metadata: responseMetadata(runId, request, context, summary, runtimeResult),
          failure: { kind: "cancelled", message: "Agent request was cancelled during the turn.", details: runtimeResult },
        };
      }

      // Build and durably prepare the bounded continuation snapshot before the
      // conversation commit boundary. A size/quota/storage failure must not
      // leave a warm provider session or history entry behind a failed reply.
      let completedTurn: Awaited<ReturnType<typeof buildSuccessfulTurn>> | undefined;
      const claimedContinuationCapabilities = request.continuation?.deferHistoryCommit === true
        ? []
        : await continuationCapabilitiesRequiringOriginContext(continuationCapabilities);
      if (request.continuation?.deferHistoryCommit !== true) {
        const appliedLiveInputs = liveInputMailbox?.applied() ?? [];
        completedTurn = await buildSuccessfulTurn(this.options,
          request.conversationId,
          persistText,
          appliedLiveInputs,
          text,
          runId,
          request.sender,
          request,
          silentTurn,
        );
        throwIfCancellationOwned();
        try {
          const completedMessages = completedTurn.messages;
          const historyPreparation = (async () => {
            if (providerHistoryTurn !== undefined) {
            const providerSessionId = typeof runtimeResult.providerSessionId === "string"
              ? runtimeResult.providerSessionId.trim()
              : "";
            if (
              providerSessionId.length > 0
              && providerSessionId === providerHistoryTurn.providerSessionId
              && coordinatedProviderAttemptEligibleForSync
              && this.runtimeForSession(requestedModelKey).syncSession !== undefined
            ) {
              try {
                providerSessionSynced = await this.runtimeForSession(requestedModelKey).syncSession!(providerSessionId) === true;
              } catch {
                providerSessionSynced = false;
              }
            }
            if (!providerSessionSynced) {
              // The answer can still commit through canonical host history, but
              // this provider epoch must never resume. prepareCommit(false)
              // rotates the next epoch; destructive cleanup is only reclamation.
              await retireSessions(
                sessionRecord,
                ...providerAttemptSessionIds.keys(),
                providerHistoryTurn.providerSessionId,
                runtimeResult.providerSessionId,
              );
            }
            const commitMessages = p2Turn === undefined ? completedMessages : completedMessages.filter((_message, index) =>
              index === 0 || index === completedMessages.length - 1 || appliedLiveInputs[index - 1]?.deliveryKey === undefined);
            markContinuityTurnBatch(commitMessages);
            preparedHistoryAppend = await providerHistoryTurn.prepareCommit(commitMessages, { providerSessionSynced });
            if (p2Turn !== undefined) providerSessionSynced = p2Turn.settlement?.nativeReusable === true;
            providerHistoryOwnershipTransferred = true;
            if (p2Turn === undefined) providerHistoryTurn = undefined;
            } else if (exclusiveHistoryTurn !== undefined) {
              const exclusiveCommit = await exclusiveHistoryTurn.prepareCommit(completedTurn.messages);
              preparedHistoryAppend = exclusiveCommit.append;
              exclusiveHistoryTurn = undefined;
              assertConversationHistoryVersion(exclusiveCommit.committedHistoryVersion);
              committedHistoryVersion = exclusiveCommit.committedHistoryVersion;
            } else {
              preparedHistoryAppend = await this.options.historyStore?.prepareAppend?.(
                request.conversationId,
                completedTurn.messages,
              );
            }
            if (claimedContinuationCapabilities.length > 0) {
              const priorHistory = prepared.historyOmitted
                ? exclusiveCapturedHistory
                  ?? await loadHarnessHistory(this.options, request.conversationId)
                : prepared.history;
              await finalizeContinuationOriginContexts(
                claimedContinuationCapabilities,
                buildContinuationOriginContext({
                  conversationId: request.conversationId,
                  runId,
                  capturedAt: completedTurn.capturedAt,
                  priorHistory,
                  completedTurn: completedTurn.messages,
                }),
              );
            }
          })();
          historyMutation = historyPreparation.then(() => undefined, () => undefined);
          await historyPreparation;
        } catch (error) {
          await preparedHistoryAppend?.abort().catch(() => undefined);
          preparedHistoryAppend = undefined;
          if (!isolated) {
            await retireSessions(
              sessionRecord,
              ...providerAttemptSessionIds.keys(),
              runtimeResult.providerSessionId,
            );
          }
          throw error;
        }
      }

      // Preparation above can perform bounded durable I/O. Cancellation still
      // wins until the synchronous commit marker below.
      if (request.abortSignal.aborted) {
        onAbort();
        if (!isolated) return await cancellationResponse();
        toolHistoryStatus = "cancelled";
        const summary = await commitRecorderFinish(recorder, {
          ...successResult,
          cancelled: true,
          failureKind: cancellationFailureKind(request.abortSignal),
          cancellationReason: cancelledTurnReason(
            request.abortSignal.reason,
            cancellationFailureKind(request.abortSignal),
          ),
        });
        return {
          metadata: responseMetadata(runId, request, context, summary, runtimeResult),
          failure: { kind: "cancelled", message: "Agent request was cancelled during the turn.", details: runtimeResult },
        };
      }

      terminalOwner = "success";
      conversationCommitStarted = true;
      lifecycle?.markCommitted();
      if (completedTurn !== undefined) {
        try {
          if (preparedHistoryAppend !== undefined) {
            await preparedHistoryAppend.commit();
            preparedHistoryAppend = undefined;
          } else {
            await this.options.historyStore?.append(request.conversationId, completedTurn.messages);
          }
        } catch (error) {
          // A failed history publication must never leave a provider session
          // that contains an answer the durable conversation does not. Retire
          // both newly-created and already-warm session identities before the
          // failed turn is exposed.
          if (!isolated) {
            await retireSessions(
              sessionRecord,
              ...providerAttemptSessionIds.keys(),
              runtimeResult.providerSessionId,
            );
          }
          throw error;
        }
      }
      if (!isolated && (!providerHistoryOwnershipTransferred || providerSessionSynced)) {
        this.saveSession(
          request.conversationId,
          providerHistoryOwnershipTransferred ? coordinatedProviderSessionId : runtimeResult.providerSessionId,
          sessionRecord,
          providerHistoryOwnershipTransferred && providerSessionSynced
            ? (coordinatedProviderSessionRevision as number) + 1
            : undefined,
          providerHistoryOwnershipTransferred ? undefined : committedHistoryVersion,
          requestedModelKey,
          epochRecovery,
          this.options.memoryRecallFilter === true && completedTurn !== undefined
            ? previousMemoryExchange(completedTurn.messages) : undefined,
        );
      }

      // Persist memory from the ORIGINAL caption + redacted attachment
      // metadata (persistText), never the expanded provider prompt.
      if (completedTurn !== undefined && !silentTurn) {
        await persistSuccessfulMemory(this.options,
          request.conversationId,
          completedTurn.userMemoryText,
          text,
          {
            runId,
            cronRequest: isCronRequest(request),
            webhookRequest: request.metadata?.webhook !== undefined,
            ...(runSource.source === undefined ? {} : { source: runSource.source }),
            captureSpeakerKind: request.captureSpeakerKind ?? "unknown",
            ...(request.captureSpeakerKind === "human-turn" && (request.metadata?.source === "web"
              || request.metadata?.source === "tui" || request.metadata?.source === "acp")
              ? { ownerTurn: true as const } : {}),
            trustedUserText: completedTurn.userMemoryText,
            toolOutcomes: turnContinuityCollector.captureToolOutcomes(),
            ...(request.sender === undefined ? {} : { sender: request.sender }),
            emit,
          },
        );
      }
      // Memory persistence degradation is emitted above, while the recorder is
      // still open. Commit exactly one terminal summary only after every
      // run-scoped event has been recorded/exported/broadcast.
      // Durable history/session state is already authoritative here. Recorder
      // export failure must not retroactively turn the provider answer into a
      // failed response or abandon a continuation whose origin was committed.
      const summary = await safeRecorderCommitFinish(recorder, successResult);
      try {
        await activateContinuationOriginContexts(claimedContinuationCapabilities);
      } catch {
        // Recorder success is authoritative once committed. A failed activation
        // degrades only the callback: close still-pending claims so they take
        // the deterministic zero-model fallback instead of contradicting the
        // already-succeeded origin response.
        await Promise.allSettled(claimedContinuationCapabilities.map(async (capability) => {
          await capability.abandonOriginContext();
        }));
      }
      continuationOriginSettled = true;
      toolHistoryStatus = "succeeded";
      liveInputCloseReason = "closed";
      return {
        text,
        metadata: responseMetadata(runId, request, context, summary, runtimeResult),
      };
    } catch (error) {
      if (error instanceof OrdinaryNativeDispatchUnavailableError) error = new ConversationHarnessError("native_cold_model_change_unavailable", error.message);
      if (error instanceof ModelSwitchPendingError) error = new ConversationHarnessError("handoff_pending", "Model handoff is pending. This message was not admitted or queued; send another explicit Web message to authorize further summary work.");
      if ((nativePreparationActive || error instanceof ConversationHarnessError && (error.failureKind === "native_cold_model_change_unavailable" || error.failureKind === "handoff_pending"))
        && providerHistoryTurn === undefined && p2Turn === undefined && !providerHistoryOwnershipTransferred) {
        if (sessionRecord) this.sessionStore?.forget(request.conversationId, sessionRecord.providerSessionId);
        const summary = request.abortSignal.aborted ? await safeRecorderCancel(recorder, cancellationFailureKind(request.abortSignal), cancelledTurnReason(request.abortSignal.reason, cancellationFailureKind(request.abortSignal)), context?.systemPrompt)
          : await safeRecorderFail(recorder, error, context?.systemPrompt);
        return { metadata: responseMetadata(runId, request, context, summary), failure: failureFromThrownError(error, request.abortSignal.aborted) };
      }
      if (error instanceof DurableTurnAlreadyCommittedError) {
        const summary = await safeRecorderFail(recorder, error, context?.systemPrompt);
        return { metadata: responseMetadata(runId, request, context, summary), failure: { kind: "duplicate_turn", message: error.message } };
      }
      if (continuityClaim?.outcome === "cancelled") {
        await continuityPromise?.catch(() => undefined);
        if (!terminalRecovered && providerAttemptStarted) await retireSessions(sessionRecord, ...providerAttemptSessionIds.keys(), coordinatedProviderSessionId, runtimeResult?.providerSessionId);
        return await cancellationResponse();
      }
      toolHistoryStatus = request.abortSignal.aborted ? "cancelled" : "failed";
      const cancelledBeforeCommit = request.abortSignal.aborted && !conversationCommitStarted;
      const failure = failureFromThrownError(error, cancelledBeforeCommit);
      if (cancelledBeforeCommit && !isolated) {
        onCancellation(cancelledTurnReason(
          request.abortSignal.reason,
          cancellationFailureKind(request.abortSignal),
        ));
        return await cancellationResponse();
      }
      if (!cancelledBeforeCommit && !conversationCommitStarted && !isolated) {
        const reason = failedTurnReason(
          "thrown_error",
          failure.kind,
          { message: failure.message, details: failure.details },
        );
        const claimed = claimTurnContinuity({
          outcome: "failed",
          reason,
          failureKind: failure.kind,
          recorderFinalizer: async () => await safeRecorderFail(recorder, error, context?.systemPrompt),
        });
        if (claimed) return await continuityResponse(failure);
      }
      // Isolated pre-commit failures have no shared continuity account. Retire
      // any provider transcript they may have changed before returning.
      if (!conversationCommitStarted && providerAttemptStarted) {
        await retireSessions(
          sessionRecord,
          ...providerAttemptSessionIds.keys(),
          providerHistoryTurn?.providerSessionId,
          runtimeResult?.providerSessionId,
        );
      }
      const summary = cancelledBeforeCommit
        ? await safeRecorderCancel(
          recorder,
          cancellationFailureKind(request.abortSignal),
          cancelledTurnReason(request.abortSignal.reason, cancellationFailureKind(request.abortSignal)),
          context?.systemPrompt,
        )
        : await safeRecorderFail(recorder, error, context?.systemPrompt);
      return {
        metadata: responseMetadata(runId, request, context, summary),
        failure,
      };
    } finally {
      try {
        if (!toolHistoryFinished) {
          await this.options.toolHistory?.writer.finishRun({
            conversationId: request.conversationId,
            logicalConversationId: this.options.toolHistory.logicalConversationId(request.conversationId),
            runId,
            isolated,
          },
          toolHistoryStatus,
          toolHistoryStatus === "cancelled" ? cancellationFailureKind(request.abortSignal) : undefined,
          toolHistoryStatus === "cancelled"
            ? cancelledTurnReason(request.abortSignal.reason, cancellationFailureKind(request.abortSignal)).code
            : undefined,
          );
          toolHistoryFinished = true;
        }
      } finally {
        // A custom injected lifecycle writer may throw. It can retain its
        // failure semantics, but must never strand mailbox/session cleanup.
        await preparedNativeTurn?.close().catch(() => undefined);
        await preparedHistoryAppend?.abort().catch(() => undefined);
        await providerHistoryTurn?.abort().catch(() => undefined);
        await exclusiveHistoryTurn?.abort().catch(() => undefined);
        if (!continuationOriginSettled && continuationCapabilities.length > 0) {
          await Promise.allSettled(continuationCapabilities.map(async (capability) => {
            await capability.abandonOriginContext();
          }));
        }
        // App-owned retrieval services use this to discard the normalized query
        // cache after the whole logical turn (including any resume retry), not
        // after one provider attempt.
        try {
          await this.options.memory?.releaseTurn?.(runId);
        } catch {
          // Cache cleanup is best-effort and must not change the turn outcome.
        }
        try {
          await this.options.turnHistoryEnricher?.releaseRun({
            runId,
            conversationId: request.conversationId,
          });
        } catch {
          // Interaction-journal cleanup is best-effort and must not change the turn outcome.
        }
        if (liveInputMailbox !== undefined) {
          liveInputMailbox.close(liveInputCloseReason);
          if (this.activeLiveInputs.get(request.conversationId) === liveInputMailbox) {
            this.activeLiveInputs.delete(request.conversationId);
          }
        }
        // Release the admission-pending slot if the run never reached its provider
        // call (e.g. a throw in applyAttachments/prepareContext, or an aborted
        // admission). No-op when onProviderStart already released it.
        leavePending();
        if (sessionRecord !== undefined) {
          const releasedRecord = sessionRecord;
          const released = this.sessionStore?.release(request.conversationId, releasedRecord);
          if (released !== false) {
            const snapshot = this.sessionStoreSnapshot();
            const live = snapshot.find((entry) =>
              entry.conversationId === releasedRecord.conversationId &&
              entry.providerSessionId === releasedRecord.providerSessionId
            );
            if (live !== undefined || released === undefined) {
              this.publishSessionEvent(sessionEventFromRecord("released", live ?? releasedRecord, undefined, snapshot));
            }
          }
        }
        this.activeRunWarningSinks.delete(emitShutdownWarning);
        request.abortSignal.removeEventListener("abort", onAbort);
      }
    }
  }

  private registerTurnContinuityPublication(
    conversationId: string,
    outcome: TurnContinuityOutcome,
    publication: Promise<void>,
    republish: () => Promise<void>,
  ): void {
    const barrier: TurnContinuityPublicationBarrier = { outcome, publication, republish, republishPromise: undefined };
    this.turnContinuityPublicationBarriers.set(conversationId, barrier);
    void publication.then(() => {
      if (this.turnContinuityPublicationBarriers.get(conversationId) === barrier) {
        this.turnContinuityPublicationBarriers.delete(conversationId);
      }
    }, () => {
      // Retain the rejected barrier. The next waiter republishes the account
      // once through the shared republish; until that succeeds, later waiters
      // fail closed with a retryable continuity error instead of resuming or
      // appending on top of an unwritten account.
    });
  }

  private republishTurnContinuityPublication(conversationId: string): Promise<void> {
    const entry = this.turnContinuityPublicationBarriers.get(conversationId);
    if (entry === undefined) return Promise.resolve();
    if (entry.republishPromise !== undefined) return entry.republishPromise;
    const attempt = (async (): Promise<void> => {
      await entry.republish();
    })();
    entry.republishPromise = attempt;
    void attempt.then(
      () => {
        if (this.turnContinuityPublicationBarriers.get(conversationId) === entry) {
          this.turnContinuityPublicationBarriers.delete(conversationId);
        }
      },
      () => {
        // Keep the rejected barrier so the following waiter retries with a
        // fresh attempt; release the shared promise for that retry.
        if (this.turnContinuityPublicationBarriers.get(conversationId) === entry) {
          entry.republishPromise = undefined;
        }
      },
    );
    return attempt;
  }

  private turnContinuityUnavailableError(outcome: TurnContinuityOutcome, cause: unknown, timedOut = false): ConversationHarnessError {
    // Redaction-safe cause: only the error name/message cross into the
    // response, never raw credentials or full store payloads.
    const details = { cause: errorToDetails(cause) };
    const ContinuityError = timedOut ? TurnContinuityPublicationTimeoutError : ConversationHarnessError;
    if (outcome === "cancelled") {
      return new ContinuityError(
        "cancellation_continuity_unavailable",
        "The previous cancelled turn still could not be published. Send the next message to retry, or start a new session to recover the conversation.",
        details,
      );
    }
    return new ContinuityError(
      "failure_continuity_unavailable",
      "The previous failed turn still could not be published. Send the next message to retry, or start a new session to recover the conversation.",
      details,
    );
  }

  private async awaitAbortablePublication(
    publication: Promise<void>,
    deadline: number,
    timeoutError: ConversationHarnessError,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    if (abortSignal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<void>((resolve, reject) => {
        // Resolve on abort so the caller takes its standard cancelled path.
        // Neither abort nor timeout settles/removes the publication barrier.
        onAbort = resolve;
        timer = setTimeout(() => reject(timeoutError), Math.max(0, deadline - Date.now()));
        publication.then(resolve, reject);
        abortSignal?.addEventListener("abort", onAbort, { once: true });
        if (abortSignal?.aborted) onAbort();
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async waitForTurnContinuityPublication(
    conversationId: string,
    options?: {
      readonly abortSignal?: AbortSignal;
      readonly recorder?: { onEvent(event: RuntimeEventLike): void };
      readonly onEvent?: (event: RuntimeEventLike) => void;
    },
  ): Promise<void> {
    const entry = this.turnContinuityPublicationBarriers.get(conversationId);
    if (entry === undefined) return;
    const abortSignal = options?.abortSignal;
    // An already-aborted waiter returns immediately so the caller produces its
    // standard cancelled response without waiting.
    if (abortSignal?.aborted) return;
    const outcome = entry.outcome;
    // Rate- and count-bounded diagnostics keep a long configured wait visible
    // without creating an unbounded stream or changing publication ownership.
    const startedAt = Date.now();
    const waitMs = this.options.session?.turnContinuityPublicationWaitMs ?? TURN_CONTINUITY_PUBLICATION_WAIT_TIMEOUT_MS;
    const deadline = startedAt + waitMs;
    const timeoutError = this.turnContinuityUnavailableError(outcome,
      new Error(`Turn continuity publication is still pending after ${waitMs} ms.`), true);
    let warningCount = 0;
    let slowTimer: ReturnType<typeof setTimeout>;
    const emitSlowWarning = (): void => {
      warningCount += 1;
      const elapsedMs = Date.now() - startedAt;
      const warning: RuntimeEventLike = {
        type: "runtime_warning",
        warning_kind: "turn_continuity_publication_slow",
        source: "harness",
        conversationId,
        outcome,
        elapsedMs,
        message: `Turn continuity publication is still pending after ${elapsedMs} ms for conversation "${conversationId}" (${outcome} account); the next turn is waiting for the previous account to publish.`,
      };
      const sinks: Array<(event: RuntimeEventLike) => void> = [];
      if (options?.recorder !== undefined) sinks.push((event) => options.recorder?.onEvent(event));
      if (options?.onEvent !== undefined) sinks.push(options.onEvent);
      if (sinks.length === 0) {
        for (const sink of this.activeRunWarningSinks) sinks.push(sink);
      }
      for (const sink of sinks) {
        try {
          sink(warning);
        } catch {
          // Slow-wait diagnostics are best-effort and must never change the wait.
        }
      }
      if (warningCount < TURN_CONTINUITY_PUBLICATION_MAX_WARNINGS) {
        slowTimer = setTimeout(emitSlowWarning, TURN_CONTINUITY_PUBLICATION_WARNING_INTERVAL_MS);
      }
    };
    slowTimer = setTimeout(emitSlowWarning, TURN_CONTINUITY_PUBLICATION_SLOW_WARNING_MS);
    try {
      try {
        await this.awaitAbortablePublication(entry.publication, deadline, timeoutError, abortSignal);
      } catch (error) {
        if (abortSignal?.aborted) return;
        // A timed-out publication is still live. Republishing it could append
        // twice or race its provider retirement; leave its barrier installed.
        if (error === timeoutError) throw error;
        // The first publication attempt failed. Retry once through the shared
        // republish before failing closed; concurrent waiters share one attempt
        // and a still-failing store is retried again by the following waiter.
        try {
          await this.awaitAbortablePublication(this.republishTurnContinuityPublication(conversationId), deadline, timeoutError, abortSignal);
        } catch (error) {
          if (abortSignal?.aborted) return;
          if (error === timeoutError) throw error;
          throw this.turnContinuityUnavailableError(outcome, error);
        }
      }
    } finally {
      clearTimeout(slowTimer);
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    // Latch synchronously so a run cannot enter between shutdown admission and
    // the first asynchronous cleanup boundary. Disposal is terminal and
    // idempotent for this harness instance.
    this.disposed = true;
    this.disposePromise = this.disposeActiveResources();
    return this.disposePromise;
  }

  private async disposeActiveResources(): Promise<void> {
    // Reject queued work and cancel live input before draining every admitted
    // run through its complete finishRun() boundary. Only then may provider
    // sessions and the shared lifecycle writer be released.
    for (const mailbox of this.activeLiveInputs.values()) mailbox.cancel();
    this.activeLiveInputs.clear();
    for (const controller of this.summaryControllers) controller.abort(new Error("Agent harness is shutting down."));
    const liveSessionDisposal = this.liveSessionManager?.dispose();
    void liveSessionDisposal?.catch(() => undefined);
    const drained = await this.waitForActiveRuns();
    this.pendingTerminalReseeds.clear();
    const cleanupErrors: unknown[] = [];
    try { this.options.memory?.resetRecallContext?.(); }
    catch {
      // Optional memory cleanup cannot prevent unrelated resources being freed.
      // Retain only a stable diagnostic, never the custom hook's exception.
      cleanupErrors.push(new ConversationHarnessError("memory_context_reset_unavailable", "memory_context_reset_unavailable"));
    }
    if (drained) {
      try {
        await liveSessionDisposal;
      } catch (error) {
        cleanupErrors.push(error);
      }
    } else {
      const warning: RuntimeEventLike = {
        type: "runtime_warning",
        warning_kind: "harness_shutdown_degraded",
        message: SHUTDOWN_DRAIN_WARNING,
      };
      for (const sink of this.activeRunWarningSinks) {
        try { sink(warning); } catch { /* shutdown diagnostics are best-effort */ }
      }
    }

    // On timeout this is a forced, harness-scoped provider cleanup. The runtime's
    // process-global disposeAllSessions remains intentionally out of bounds.
    try {
      await this.sessionStore?.disposeAll();
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await this.options.toolHistory?.release?.();
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, "Agent harness shutdown cleanup failed.");
  }

  private async waitForActiveRuns(): Promise<boolean> {
    if (this.activeRuns === 0) return true;
    let resolveDrain!: () => void;
    const drained = new Promise<void>((resolve) => { resolveDrain = resolve; });
    this.activeRunWaiters.add(resolveDrain);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      drained.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), this.shutdownDrainTimeoutMs);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    this.activeRunWaiters.delete(resolveDrain);
    return outcome;
  }

  private assertAcceptingRuns(): void {
    if (this.disposed) {
      throw new ConversationHarnessError("harness_disposed", "Agent harness has been disposed and cannot accept new runs.");
    }
  }

  /**
   * Whether THIS run should be handled as an isolated proactive turn: the
   * `session.isolateProactive` opt-in is on AND the request is a cron/proactive
   * request (it carries `metadata.cron`, set by the cron scheduler). When false,
   * the run uses the shared continuous-session machinery exactly as before.
   */
  private isProactiveIsolated(request: ConversationHarnessRequest): boolean {
    return this.options.session?.isolateProactive === true && isCronRequest(request);
  }

  /**
   * Static host prerequisites for manual compaction. Per-model checks (model
   * override support, runtime sync/refresh) stay at invocation time.
   */
  hasDurableManualCompactionPrerequisites(): boolean {
    const historyStore = this.options.historyStore;
    return this.sessionsEnabled() && this.options.sessionsRoot !== undefined
      && historyStore?.providerSessionRetirement === "fail-closed"
      && typeof historyStore.beginProviderSessionTurn === "function";
  }

  private sessionsEnabled(): boolean {
    if (this.sessionStore === undefined) {
      return false;
    }
    if (this.supportsResumeCache === undefined) {
      const override = this.options.session?.supportsResume;
      if (override !== undefined) {
        this.supportsResumeCache = override;
      } else {
        try {
          this.supportsResumeCache = monoRuntimeSupportsSessionResume();
        } catch {
          this.supportsResumeCache = false;
        }
      }
    }
    return this.supportsResumeCache;
  }

  private saveSession(
    conversationId: string,
    providerSessionId: unknown,
    owner: RuntimeSessionRecord | undefined,
    providerSessionRevision?: number,
    historyVersion?: string,
    modelKey?: string,
    recovery?: RuntimeSessionRecord["recovery"],
    previousExchange?: PreviousMemoryExchange,
  ): void {
    if (!this.sessionsEnabled()) {
      return;
    }
    if (typeof providerSessionId !== "string" || providerSessionId.trim().length === 0) {
      return;
    }
    this.sessionStore?.save(conversationId, providerSessionId, owner, providerSessionRevision, historyVersion, modelKey, recovery, previousExchange);
    const snapshot = this.sessionStoreSnapshot();
    const saved = snapshot.find((entry) => entry.conversationId === conversationId && entry.providerSessionId === providerSessionId);
    if (saved !== undefined) {
      this.publishSessionEvent({ kind: "saved", ...saved, snapshot });
    }
  }

  private nowIso(): string {
    return this.options.now?.().toISOString() ?? new Date().toISOString();
  }

  private publishSessionEvent(event: ConversationHarnessSessionEvent): void {
    try {
      const result = this.options.session?.onSessionEvent?.(event);
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Session status is diagnostic; runtime cleanup and turn outcome must win.
    }
  }

  private sessionStoreSnapshot(): readonly RuntimeSessionSnapshot[] {
    return this.sessionStore?.list?.() ?? [];
  }
}

/** Settle with `work`, or reject as soon as `signal` aborts. */
async function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new ConversationHarnessError("compaction_failed", "Context compaction was cancelled.");
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new ConversationHarnessError("compaction_failed", "Context compaction was cancelled."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** @param internalOptions @internal Unstable APP composition seam; no public config opt-in. */
export function createConversationHarness(options: ConversationHarnessOptions, internalOptions: ConversationHarnessInternalOptions = {}): ConversationHarness {
  const harness = new ConversationHarnessImpl(options, internalOptions);
  // Optional capabilities are advertised by presence, so attach them only when
  // the host can actually perform them (operators and consoles key off this).
  if (harness.hasDurableManualCompactionPrerequisites()) {
    Object.assign(harness, {
      compactConversation: async (
        conversationId: string,
        compactionOptions?: AgentManualCompactionOptions,
        signal?: AbortSignal,
        onProgress?: (progress: AgentCompactionProgress) => void,
      ): Promise<AgentManualCompactionResult> => await harness.performManualCompaction(conversationId, compactionOptions, signal, onProgress),
    });
  }
  const support = eligibleContextImport(options);
  if (support === undefined) return harness;
  if (typeof support.fork?.read === "function" && typeof support.fork.prepare === "function"
    && typeof options.runtime.summarizeContextFork === "function") {
    Object.assign(harness, { forkContext: harness.performContextFork.bind(harness) });
  }
  return Object.assign(harness, {
    importContext: async (
      conversationId: string,
      request: AgentContextImportRequest,
    ): Promise<AgentContextImportResult> => await harness.performContextImport(conversationId, request),
  });
}
