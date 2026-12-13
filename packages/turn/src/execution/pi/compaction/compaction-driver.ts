import { MAX_COMPACTION_PROGRESS_SEQUENCE, type AgentCompactionProgress, type AgentManualCompactionDiagnostic } from "@mono-agent/contracts";
import { classifyCompactionFailure } from "./manual-failure.js";
// @ts-check
// Runtime compaction policy and guards for the engine turn adapter.
// The engine owns preparation, cut rules, summary projection and persistence;
// runtime owns triggers, fixed overhead, savings and one overflow-recovery attempt.
// Mid-run compaction reuses these guards at completed model/tool boundaries.

import { createHistorySummaryContext, createPrefixSummaryContext, calculateContextTokens, compact as compactPreparedContext, estimateProjectedContextTokens, estimateTokens, getLastAssistantUsage, prepareCompaction, shouldCompact, type RecoverHistorySummary } from "../../../engine/compaction-kit/compaction.js";
import { CompactionError } from "../../../engine/compaction-kit/result.js";
import { ENGINE_CONTEXT as BACKGROUND_CONTEXT } from "../../../engine/context.js";
import { planSummaryBudget, planSummaryProtection } from "../../../engine/compaction-kit/historical-preservation.js";
import { assembleSummaryContext, prepareSummaryInput, prepareSummaryRequest, summaryModels } from "./compaction-summary.js";
import { summarySampler, type SummaryTarget } from "./summary-progress.js";
import { compactionFailureGuard } from "./compaction-failures.js";
import { summaryThinkingLevel } from "./summary-policy.js";
import { clearProactivePreservationRefusal, proactivePreservationGuard } from "./preservation-refusals.js";
import { randomUUID, createHash } from "node:crypto";
import { MIN_ANSWER_TOKENS } from "@earendil-works/pi-ai/api/simple-options";
import {
  estimateFixedOverheadTokens,
  isLikelyContextTermination,
  liftCompactionCeilingFloor,
  resolveAgentCompactionPolicy,
} from "../../../agent/compaction.js";
import {
  isContextLimitError,
  normalizePiErrorMessage,
  parseContextLimitFromError,
} from "../../../providers/pi/errors.js";
import { isRequestBodyByteLimitFailureText } from "../../../telemetry/failure.js";
import { appendStructuredOutputInstruction } from "../structured-output.js";
import { projectContext } from "../../../engine/request-projection.js";
import { runHarnessPrompt } from "../prompt-operation.js";

// Per-process cache of real context-window ceilings discovered from overflow
// errors, keyed by model reference/id. The long-running host re-learns quickly
// after a restart; this just spares repeated first-overflow round-trips.
const discoveredContextWindows = new Map<string, number>();

function modelWindowKey(harness: any, runtime: any, resolved: any) {
  const live = typeof harness?.getModel === "function" ? harness.getModel() : null;
  return resolved?.reference || runtime?.model?.id || live?.id || "unknown";
}

// The window of the model that ACTUALLY serves this request: prefer the harness's
// live model (authoritative for native pi models), fall back to the resolved
// runtime model. Returns 0 when unknown so callers can skip the proactive trigger.
function liveModelContextWindow(harness: any, runtime: any) {
  const live = typeof harness?.getModel === "function" ? harness.getModel() : null;
  const win = Number(live?.contextWindow) || Number(runtime?.model?.contextWindow) || 0;
  return win > 0 ? win : 0;
}

export function effectiveContextWindow(harness: any, runtime: any, resolved: any, contextWindowOverride?: number): any {
  const override = Number(contextWindowOverride);
  const declared = Number.isFinite(override) && override > 0
    ? override
    : liveModelContextWindow(harness, runtime);
  const discovered = discoveredContextWindows.get(modelWindowKey(harness, runtime, resolved));
  if (Number.isFinite(discovered) && discovered! > 0) {
    return declared > 0 ? Math.min(declared, discovered!) : discovered;
  }
  return declared;
}

function recordDiscoveredContextWindow(harness: any, runtime: any, resolved: any, limit: any) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return;
  const key = modelWindowKey(harness, runtime, resolved);
  const existing = discoveredContextWindows.get(key);
  discoveredContextWindows.set(key, Number.isFinite(existing) && existing! > 0 ? Math.min(existing!, n) : n);
}

// Use the larger of fresh provider usage plus trailing messages, and the raw
// projected transcript estimate. Retained assistants are still useful context,
// but their usage describes a request from before the latest compaction.
// The raw branch adds all fixed overhead; provider usage already includes the
// system prompt and tools, so its branch adds only the pending user turn.
export async function estimateCurrentContextTokens(session: any, fixedOverheadTokens: number = 0, usageIncrementTokens: number = 0): Promise<{
    tokens: number;
    source: string;
}> {
  let usageTokens = 0;
  let rawTokens = 0;
  let entries: any[] | undefined;
  try {
    entries = await session.getEntries();
    const usage = entries && getLastAssistantUsage(entries);
    if (usage) usageTokens = Number(calculateContextTokens(usage)) || 0;
  } catch { /* ignore — fall back to the transcript estimate */ }
  try {
    const context = await session.buildContext();
    const messages = context?.messages || [];
    const piEstimate = entries && estimateProjectedContextTokens(messages, entries);
    // When a valid provider usage record exists, Pi adds estimates for messages
    // trailing that record. Prefer that request-shaped count over the bare entry
    // usage gathered above.
    if (piEstimate && Number(piEstimate.usageTokens) > 0) {
      usageTokens = Number(piEstimate.tokens) || usageTokens;
    }
    // Keep the independent transcript branch genuinely usage-free. Calling
    // Folding provider usage in here would double-count prior system/tool tokens.
    rawTokens = messages.reduce((total: any, message: any) => total + (Number(estimateTokens(message)) || 0), 0);
  } catch { /* ignore — usage-based estimate stands */ }
  // Apply the fixed overhead to the transcript estimate only (see note above).
  rawTokens += Number(fixedOverheadTokens) || 0;
  const currentUsageTokens = usageTokens > 0 ? usageTokens + (Number(usageIncrementTokens) || 0) : 0;
  if (currentUsageTokens === 0 && rawTokens === 0) return { tokens: 0, source: "unavailable" };
  return currentUsageTokens >= rawTokens
    ? { tokens: currentUsageTokens, source: "usage" }
    : { tokens: rawTokens, source: "estimate" };
}

// Compaction effectiveness must be measured independently of the provider's
// last-assistant usage. That usage can describe the pre-compaction request and
// remain attached to a retained message, so do not use it here. Summing
// pi's per-message estimator gives a stable before/after comparison over the
// actual context the session will build next.
export async function estimateSessionMessageTokens(session: any): Promise<any> {
  if (!session || typeof session.buildContext !== "function") return null;
  try {
    const context = await session.buildContext();
    return (context?.messages || []).reduce((total: any, message: any) => total + (Number(estimateTokens(message)) || 0), 0);
  } catch {
    return null;
  }
}

async function estimateBuiltContextTokens(branchEntries: any) {
  try {
    const messages = projectContext(branchEntries).messages;
    return messages!.reduce(
      (total: any, message: any) => total + (Number(estimateTokens(message)) || 0),
      0,
    );
  } catch {
    return null;
  }
}

function piSummaryGenerationLimit(reserveTokens: any, isSplitTurn: any) {
  return Math.floor(0.8 * reserveTokens) + (isSplitTurn ? Math.floor(0.5 * reserveTokens) : 0);
}

/**
 * Pi derives its summary output limit from reserveTokens. A normal compaction
 * uses floor(0.8 * reserve); a split-turn compaction may generate both that
 * history summary and floor(0.5 * reserve) for the turn prefix. Return the
 * largest reserve whose derived generation budget does not exceed the public
 * summaryMaxTokens setting.
 */
export function piSummaryReserveTokens(summaryMaxTokens: number, isSplitTurn: boolean): number {
  const budget = Math.max(1, Math.floor(Number(summaryMaxTokens) || 1));
  const factor = isSplitTurn ? 1.3 : 0.8;
  let reserve = Math.max(1, Math.floor(budget / factor));
  while (piSummaryGenerationLimit(reserve + 1, isSplitTurn) <= budget) reserve += 1;
  while (reserve > 1 && piSummaryGenerationLimit(reserve, isSplitTurn) > budget) reserve -= 1;
  return reserve;
}

async function previewCompactedContext(branchEntries: any, result: any) {
  const timestamp = Date.now();
  const previewEntry = {
    type: "compaction",
    id: "mono-agent-compaction-preview",
    parentId: branchEntries.at(-1)?.id || null,
    timestamp,
    // This is a projection-only preview, not a persisted journal cut.
    checkpoint: { summaryMessage: { role: "compactionSummary", summary: result.summary, tokensBefore: result.tokensBefore, timestamp } },
    summary: result.summary,
    retainedTail: result.retainedTail,
    tokensBefore: result.tokensBefore,
    details: result.details,
    usage: result.usage,
    fromHook: true,
  };
  return estimateBuiltContextTokens([...branchEntries, previewEntry]);
}

function canonicalCompactionTrigger(trigger: any) {
  return trigger === "reactive_overflow" ? "overflow" : trigger;
}

function finiteTokenCount(value: any) {
  if (value === null || value === undefined) return undefined;
  const count = Number(value);
  return Number.isFinite(count) && count >= 0 ? count : undefined;
}

function emitCompactionEvent(onEvent: (event: any) => void, {
  operationId,
  status,
  trigger,
  model,
  tokensBefore,
  tokensAfter,
  reason,
  httpStatus,
  message,
  previewSupported,
}: { previewSupported?: boolean; operationId: string; status: string; trigger: string; model?: string; tokensBefore?: number | null; tokensAfter?: number | null; reason?: string | undefined; httpStatus?: number; message?: string; }) {
  const before = finiteTokenCount(tokensBefore);
  const after = finiteTokenCount(tokensAfter);
  try {
    onEvent?.({
      type: "context_compaction",
      operationId,
      status,
      sdk: "pi",
      trigger: canonicalCompactionTrigger(trigger),
      timestamp: Date.now(),
      ...(model ? { model } : {}),
      ...(before === undefined ? {} : { tokensBefore: before }),
      ...(after === undefined ? {} : { tokensAfter: after }),
      ...(before === undefined && after === undefined ? {} : { tokenCountsExact: false }),
      ...(reason ? { reason } : {}),
      ...(httpStatus === undefined ? {} : { httpStatus }),
      ...(message ? { message } : {}),
      ...(status === "succeeded" && previewSupported ? { previewSupported: true } : {}),
    });
  } catch {
    // Observability must never change whether compaction itself succeeds.
  }
}

/**
 * Fresh per-attempt accounting block carried on every `context_compaction`
 * event. One object per compaction attempt; `requests` is appended to by the
 * summary-model facade.
 */
export function createCompactionAccounting(): {
    version: number;
    usageIncluded: boolean;
    requests: any[];
    splitTurn: any;
    generatedSummaryTokens: any;
    appendedMetadataBytes: any;
    tailEstimateTokens: any;
    transcriptBefore: any;
    transcriptAfter: any;
    fullRequestBefore: any;
    fullRequestAfter: any;
    afterSource: any;
    policy: any;
    preparation: any;
    preservation?: any;
} {
  return { version: 2, usageIncluded: true, requests: [], splitTurn: null, generatedSummaryTokens: null,
    appendedMetadataBytes: null, tailEstimateTokens: null, transcriptBefore: null, transcriptAfter: null,
    fullRequestBefore: null, fullRequestAfter: null, afterSource: null, policy: null, preparation: null };
}

/**
 * Build the `(observer, event)` emitter that stamps the live accounting
 * snapshot (and elapsed time) onto each lifecycle event.
 */
export function createCompactionEmitter(accounting: any, started: number): (observer: any, event: any) => void {
  return (observer: any, event: any) => emitCompactionEvent((value: any) => observer?.({ ...value,
    tokenCountsExact: false, accounting: { ...accounting, requests: accounting.requests.map((row: any) => ({ ...row })),
      durationMs: Math.round(performance.now() - started),
      generatedSummaryTokens: accounting.requests.length && accounting.requests.every((row: any) => row.generatedSummaryTokens !== null) ? accounting.requests.reduce((sum: any, row: any) => sum + row.generatedSummaryTokens, 0) : null } }), event);
}

/** Samples and stages share one operation sequence. Leave at least ten
 * slots for preparation, real dispatches, validations and native save. */
export function createCompactionProgressReporter(onEvent: (event: unknown) => unknown, operationId: string, trigger: string) {
  let sequence = 0, summaryIndex = 0, samples = 0;
  let previous: AgentCompactionProgress["stage"] | undefined;
  const attempts = { history: 0, prefix: 0 };
  const publish = (progress: AgentCompactionProgress) => {
    try { void Promise.resolve(onEvent?.({ type: "context_compaction_progress", trigger: canonicalCompactionTrigger(trigger), progress })).catch(() => undefined); }
    catch { /* Never await or let an observer change the outcome. */ }
  };
  return (stage: AgentCompactionProgress["stage"], part?: "history" | "prefix", target?: SummaryTarget) => {
    if (sequence >= MAX_COMPACTION_PROGRESS_SEQUENCE || (stage !== "summarize" && stage === previous)) return;
    previous = stage;
    const identity = { operationId, sequence: ++sequence, stageStartedAt: Date.now() };
    if (stage !== "summarize") {
      publish({ ...identity, stage, ...(summaryIndex ? { summaryIndex } : {}) });
      return;
    }
    const dispatch = { ...identity, stage, part: part!, attempt: ++attempts[part!], summaryIndex: ++summaryIndex } as const;
    publish({ ...dispatch });
    if (!target) return;
    // Keep room for a split prefix and an independent revision/retry.
    const reserved = summaryIndex === 1 ? 18 : summaryIndex === 2 ? 6 : 0;
    const budget = MAX_COMPACTION_PROGRESS_SEQUENCE - 10 - samples - reserved;
    return summarySampler(target, budget, sample => {
      if (previous !== "summarize" || summaryIndex !== dispatch.summaryIndex || sequence >= MAX_COMPACTION_PROGRESS_SEQUENCE) return;
      samples++;
      publish({ ...dispatch, sequence: ++sequence, sample });
    });
  };
}

/**
 * The bridge's guarded `session_before_compact` decision, shared by the
 * idle-harness path (`tryCompact` → `harness.compact()`) and the mid-run
 * checkpoint path (Pi's own threshold task, decided inside an active prompt).
 *
 * Pi's hook contract (node_modules/@earendil-works/pi-agent-core/dist/harness/
 * hooks.js:235-254 `firstStructural`) AWAITS each handler and takes the first
 * `{decline}` / `{compaction}` result, so the whole preparation + summary +
 * savings guard can run inside it. Returning `undefined` would hand the
 * compaction back to Pi's own summariser, so every path here returns one or the
 * other.
 *
 * Both caller vetoes run BEFORE the paid summary request: `beforeAttempt` sees
 * only the raw event (trigger/re-entrancy guards), `beforeSummary` additionally
 * sees Pi's preparation, so a caller can decline a cut that cannot save enough
 * without paying a model call for the proof. The idle path does not use either.
 */

export function createGuardedCompactionHook({
  harness,
  trigger,
  operationId,
  effectivePolicy,
  compactionSettings,
  accounting,
  fixedOverheadTokens = null,
  runtimeWarnings = null,
  beforeAttempt = null,
  beforeSummary = null,
  abortSignal = undefined,
  allowWarmDegradation = false,
  continuityRecording = false,
  progress,
}: any) {
  let decision: { kind: string; reason?: string; tokensBefore?: number | null; tokensAfter?: number | null; savings?: number | null; firstKeptEntryId?: string | null; retainedTailLength?: number; compaction?: any; error?: any; diagnostic?: AgentManualCompactionDiagnostic; warn?: boolean; retryAfterMs?: number; growthRequiredTokens?: number; } | null = null;
  const handler = async (event: any): Promise<{ cancel?: boolean; compaction?: any; retainedAuthorityUsed?: boolean; observation?: { operationId: string; saving: () => void } }> => {
    decision = null;
    let summaryDiagnostic: AgentManualCompactionDiagnostic | undefined;
    let failureGuard = null;
    let warm = false;
    let preservationGuard: ReturnType<typeof proactivePreservationGuard> | null = null;
    try {
      if (typeof beforeAttempt === "function") {
        const veto = await beforeAttempt(event);
        if (veto) {
          decision = { kind: "guard_skipped", reason: veto.reason || "guarded" };
          return { cancel: true };
        }
      }
      let settings = compactionSettings;
      let prepared = prepareCompaction(event.branchEntries, settings, { nonRetainablePrefixLength: event.nonRetainablePrefixLength ?? 0, retainedPredecessor: event.retainedPredecessor });
      if (prepared.ok === false) {
        decision = { kind: "failed", error: prepared.error };
        return { cancel: true };
      }
      if (!prepared.value) {
        decision = { kind: "nothing_to_compact" };
        return { cancel: true };
      }
      if (prepared.value.isSplitTurn) {
        settings = {
          ...settings,
          reserveTokens: piSummaryReserveTokens(effectivePolicy.summaryMaxTokens, true),
        };
        prepared = prepareCompaction(event.branchEntries, settings, { nonRetainablePrefixLength: event.nonRetainablePrefixLength ?? 0, retainedPredecessor: event.retainedPredecessor });
        if (prepared.ok === false) {
          decision = { kind: "failed", error: prepared.error };
          return { cancel: true };
        }
        if (!prepared.value) {
          decision = { kind: "nothing_to_compact" };
          return { cancel: true };
        }
      }
      if (event.nonRetainablePrefixLength > 0) {
        const prefix = new Set(event.branchEntries.slice(0, event.nonRetainablePrefixLength)
          .filter((entry: any) => entry.type === "message").map((entry: any) => JSON.stringify(entry.message)));
        if (prepared.value.retainedTail.some((message: any) => prefix.has(JSON.stringify(message)))) {
          decision = { kind: "guard_skipped", reason: "inherited_prefix_not_reducible" };
          return { cancel: true };
        }
      }
      if (typeof beforeSummary === "function") {
        const veto = await beforeSummary({ prepared: prepared.value, event });
        if (veto) {
          decision = { kind: "guard_skipped", reason: veto.reason || "guarded" };
          return { cancel: true };
        }
      }
      progress?.("prepare");
      accounting.splitTurn = prepared.value.isSplitTurn;
      accounting.transcriptBefore = await estimateBuiltContextTokens(event.branchEntries);
      accounting.fullRequestBefore = fixedOverheadTokens === null || accounting.transcriptBefore === null ? null : accounting.transcriptBefore + fixedOverheadTokens;
      failureGuard = compactionFailureGuard({ scope: harness.compactionFailureKey, model: harness.getModel(),
        policy: effectivePolicy, tokens: accounting.fullRequestBefore ?? accounting.transcriptBefore ?? prepared.value.tokensBefore, trigger });
      if (failureGuard?.suppressed) {
        decision = { kind: "suppressed", reason: "recent_identical_failure", warn: failureGuard.warn, retryAfterMs: failureGuard.retryAfterMs, growthRequiredTokens: failureGuard.growthRequiredTokens };
        failureGuard.suppress();
        return { cancel: true };
      }
      accounting.tailEstimateTokens = prepared.value.retainedTail.reduce((sum: any, message: any) => sum + estimateTokens(message), 0);
      let input = prepareSummaryInput(prepared.value);
      accounting.preparation = input.metadata;
      input.preparation.settings = { ...input.preparation.settings, summaryMaxTokens: effectivePolicy.summaryMaxTokens };
      const preservationFallback = trigger === "manual" || trigger === "reactive_overflow" || event.nonRetainablePrefixLength > 0;
      let summaryBudget = planSummaryBudget(input.preparation, estimateTokens);
      let retainedAuthorityUsed = !!event.retainedPredecessor;
      if (retainedAuthorityUsed && input.preparation.previousSummary === event.retainedPredecessor.text) {
        const model = harness.getModel();
        const protection = planSummaryProtection(summaryBudget, model, preservationFallback);
        const preservation = { bypassReason: protection.bypassReason, protectionActive: protection.protecting,
          protectedTupleCount: summaryBudget.tuples.length };
        // Preflight shares dispatch's frame-only fallback and restored legacy
        // targets/minimum, before considering removal of the whole predecessor.
        const fits = (context: any, target: number, legacyTarget: number) => prepareSummaryRequest(model,
          assembleSummaryContext(context, input.focus, input.evidence),
          { maxTokens: Math.min(target, model.maxTokens > 0 ? model.maxTokens : Infinity) }, effectivePolicy.effort,
          summaryBudget.minimumAnswerTokens,
          { preservation, textTargetTokens: legacyTarget,
            minimumAnswerTokens: Math.min(MIN_ANSWER_TOKENS, summaryBudget.split ? summaryBudget.originalPrefix : summaryBudget.originalHistory) }).policy.canDispatch;
        const historyFits = !summaryBudget.generateHistory || fits(createHistorySummaryContext(input.preparation.messagesToSummarize,
          { previousSummary: input.preparation.previousSummary, customInstructions: event.customInstructions, protectHistory: protection.protecting }),
          protection.targets.history, summaryBudget.originalHistory);
        // A history input fallback also bypasses protection before a split prefix.
        const prefixFits = !summaryBudget.split || fits(createPrefixSummaryContext(input.preparation.turnPrefixMessages),
          preservation.bypassReason ? summaryBudget.originalPrefix : protection.targets.prefix, summaryBudget.originalPrefix);
        // Split reuse can commit the predecessor without a history request. Its
        // entire reused envelope must fit even if there are zero parsed tuples.
        const reusedFits = summaryBudget.generateHistory || summaryBudget.budget.fits(
          `${summaryBudget.historyText}${summaryBudget.separator}${summaryBudget.metadata}`, summaryBudget.budget.minimum);
        if (!historyFits || !prefixFits || !reusedFits) {
          retainedAuthorityUsed = false;
          const legacy = prepareCompaction(event.branchEntries, settings, { nonRetainablePrefixLength: event.nonRetainablePrefixLength ?? 0 });
          if (!legacy.ok || !legacy.value) {
            decision = { kind: "failed", error: legacy.error };
            return { cancel: true };
          }
          prepared = legacy;
          input = prepareSummaryInput(legacy.value);
          input.preparation.settings = { ...input.preparation.settings, summaryMaxTokens: effectivePolicy.summaryMaxTokens };
          summaryBudget = planSummaryBudget(input.preparation, estimateTokens);
          accounting.preparation = input.metadata;
          runtimeWarnings?.push({ warning_kind: "retained_summary_legacy_fallback", reason: "destination_headroom",
            message: "Retained summary protection unavailable; continuing with legacy context." });
        }
      }
      // The default remains strict for callers such as the E2 plan oracle.
      warm = allowWarmDegradation && !continuityRecording && !event.retainedPredecessor && !(event.nonRetainablePrefixLength > 0)
        && (trigger === "proactive" || trigger === "manual");
      input.preparation.preservation = {};
      if (summaryBudget.tuples.length || summaryBudget.parsed.protectionUnavailable) accounting.preservation = input.preparation.preservation;
      // Inherited-prefix cuts are first reached through idle proactive or the
      // threshold hook (also labelled proactive), not just manual/overflow.
      // A ready managed-switch admission must not acquire a preservation veto.
      input.preparation.preservationFallback = preservationFallback;
      // Idle and threshold hooks share one paid-refusal baseline, including
      // across controllers/turns. Stable transcript counts avoid counting the
      // idle-only pending user turn as growth when mid-run is armed. A moving
      // split cut is not new protected evidence and cannot reset this baseline.
      if (trigger === "proactive" && !input.preparation.preservationFallback && summaryBudget.tuples.length) {
        const model = harness.getModel();
        const identity = createHash("sha256").update(JSON.stringify([summaryBudget.tuples,
          model.provider, model.id, model.api, model.maxTokens, model.contextWindow, effectivePolicy.summaryMaxTokens, effectivePolicy.keepRecentTokens, effectivePolicy.effort, effectivePolicy.compactionMinSavingsTokens])).digest("hex");
        preservationGuard = proactivePreservationGuard(harness.compactionFailureKey, harness, identity,
          accounting.transcriptBefore ?? prepared.value.tokensBefore);
        if (preservationGuard.suppressed) {
          decision = { kind: "preservation_waiting", reason: "preservation_growth_required", growthRequiredTokens: preservationGuard.growthRequiredTokens };
          return { cancel: true };
        }
      }
      // The authenticated cold-admission protocol binds the original request
      // and split receipts. Keep revisions and truncation retries off that path.
      const canReviseProactiveHistory = trigger === "proactive" && !preservationFallback && !event.retainedPredecessor
        && summaryBudget.protecting;
      const model = harness.getModel();
      const window = Math.min(model.contextWindow || Infinity, effectivePolicy.contextWindow || Infinity);
      if (warm) {
        const minimumSavings = trigger === "proactive" ? Math.max(1, effectivePolicy.compactionMinSavingsTokens || 0) : 1;
        const savingsLimit = (accounting.transcriptBefore ?? Infinity) - minimumSavings;
        input.preparation.warmSummaryLimit = Math.min(window - (fixedOverheadTokens ?? 0), savingsLimit) - accounting.tailEstimateTokens;
      }
      const { abortSignal: engineSignal, ...summaryContext } = event.context || BACKGROUND_CONTEXT;
      const signals: AbortSignal[] = [...new Set<AbortSignal>([engineSignal, event.signal, abortSignal].filter(Boolean))];
      const requestContext = { ...summaryContext, abortSignal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] };
      const recoverHistory: RecoverHistorySummary | undefined = (canReviseProactiveHistory || (warm && summaryBudget.tuples.length > 0)) ? async (reason, context, options) => {
        if (accounting.requests.some((row: { recoveryReason?: string }) => row.recoveryReason === "output_truncated")) {
          throw new CompactionError("summary_revision_ineligible", "Summary recovery already used for this cut");
        }
        return summaryModels(harness.models, { operationId, focus: "", requests: accounting.requests, recoveryReason: reason, effort: "none",
          nativeStream: harness.nativeSummaryStream,
          onDispatch: (part, target) => progress?.("summarize", part, target) })
          .completeSimple(model, context, options);
      } : undefined;
      const retryTruncated = continuityRecording && trigger === "proactive" && !preservationFallback && !event.retainedPredecessor;
      const compacted = await compactPreparedContext(
        input.preparation,
        summaryModels(harness.models, { operationId, focus: input.focus, evidence: input.evidence, requests: accounting.requests, effort: effectivePolicy.effort,
          // A retained predecessor's request prompt is also derived by the
          // lineage verifier. Keep that cold lane and inherited cuts unchanged.
          guideVisibleSize: !event.retainedPredecessor && !(event.nonRetainablePrefixLength > 0),
          protectedHistoryFloor: summaryBudget.generateHistory ? Math.ceil(summaryBudget.protectedText.length / 4) + summaryBudget.budget.minimum : 0,
          // Ordinary continuity cuts can regenerate a single stopped part.
          // Cold/inherited, manual, reactive and warm paths keep their existing bounds.
          retryTruncated,
          ...(retryTruncated && summaryBudget.split && summaryBudget.generateHistory && summaryBudget.protecting ? {
            protectedSplit: { prefixTarget: summaryBudget.targets.prefix, proseMinimum: summaryBudget.budget.minimum },
          } : {}),
          allowWarmDegradation: warm,
          onDiagnostic: (diagnostic) => { summaryDiagnostic = diagnostic; },
          nativeStream: harness.nativeSummaryStream,
          onDispatch: (part, target) => progress?.("summarize", part, target),
          // Manual work shares the host response budget, not an SDK's shorter default.
          ...(trigger === "manual" ? { timeoutMs: 15 * 60_000 } : {}),
          // Derive the useful minimum before the kit clamps requests to model.maxTokens.
          // Small explicit split budgets may be shorter than Pi's normal answer minimum.
          minimumAnswerTokens: summaryBudget.minimumAnswerTokens,
          unprotected: { preservation: input.preparation.preservation, targets: [summaryBudget.generateHistory ? summaryBudget.originalHistory : summaryBudget.originalPrefix, summaryBudget.originalPrefix],
            minimumAnswerTokens: Math.min(MIN_ANSWER_TOKENS, prepared.value.isSplitTurn ? summaryBudget.originalPrefix : summaryBudget.originalHistory) } }),
        model,
        event.customInstructions,
        summaryThinkingLevel(model, effectivePolicy.effort),
        undefined,
        undefined,
        requestContext,
        recoverHistory,
        () => progress?.("validate"),
      );
      if (requestContext.abortSignal?.aborted) throw new CompactionError("aborted", "Compaction aborted");
      if (warm && accounting.preservation === undefined && input.preparation.preservation.bypassReason) {
        accounting.preservation = input.preparation.preservation;
      }
      if (compacted.ok === false) {
        if (warm && compacted.error.code === "context_too_large") {
          decision = { kind: "guard_skipped", reason: compacted.error.code };
          return { cancel: true };
        }
        decision = { kind: compacted.error.code === "summary_refused" ? "summary_refused" : accounting.requests.at(-1)?.reason === "insufficient_summary_headroom" ? "headroom_unavailable" : "failed", reason: accounting.preservation?.refusalReason, error: compacted.error, ...(summaryDiagnostic ? { diagnostic: summaryDiagnostic } : {}) };
        return { cancel: true };
      }
      progress?.("validate");
      const tokensBefore = await estimateBuiltContextTokens(event.branchEntries);
      const tokensAfter = await previewCompactedContext(event.branchEntries, compacted.value);
      accounting.transcriptAfter = tokensAfter;
      accounting.afterSource = "preview";
      accounting.fullRequestAfter = fixedOverheadTokens === null || tokensAfter === null ? null : tokensAfter + fixedOverheadTokens;
      accounting.generatedSummaryTokens = accounting.requests.reduce((sum: any, request: any) => sum + (request.generatedSummaryTokens || 0), 0);
      const lists = ((compacted.value.details) as { readFiles: string[]; modifiedFiles: string[]; });
      accounting.appendedMetadataBytes = Buffer.byteLength([
        lists.readFiles.length ? `\n\n<read-files>\n${lists.readFiles.join("\n")}\n</read-files>` : "",
        lists.modifiedFiles.length ? `\n\n<modified-files>\n${lists.modifiedFiles.join("\n")}\n</modified-files>` : "",
      ].join(""));
      const savings = tokensBefore === null || tokensAfter === null ? null : tokensBefore - tokensAfter;
      const firstRetainedMessage = prepared.value.retainedTail[0];
      const firstKeptEntryId = firstRetainedMessage
        ? event.branchEntries.find((entry: any) => entry?.type === "message" && entry.message === firstRetainedMessage)?.id || null
        : null;
      if (savings === null || savings <= 0) {
        decision = { kind: "not_reducible", tokensBefore, tokensAfter, savings };
        return { cancel: true };
      }
      if (trigger === "proactive" && savings < effectivePolicy.compactionMinSavingsTokens) {
        decision = { kind: "insufficient_savings", tokensBefore, tokensAfter, savings };
        return { cancel: true };
      }
      if (warm && tokensAfter !== null && tokensAfter + (fixedOverheadTokens ?? 0) > window) {
        decision = { kind: "guard_skipped", reason: "context_too_large" };
        return { cancel: true };
      }
      decision = {
        kind: "accepted",
        ...(warm && (accounting.preservation?.bypassReason === "protected_tuples_missing" || accounting.preservation?.bypassReason === "summary_budget_exceeded" || accounting.preservation?.bypassReason === "output_truncated")
          ? { reason: accounting.preservation.bypassReason } : {}),
        tokensBefore,
        tokensAfter,
        savings,
        firstKeptEntryId,
        retainedTailLength: compacted.value.retainedTail.length,
        compaction: compacted.value,
      };
      return { compaction: compacted.value, observation: { operationId, saving: () => progress?.("save") },
        ...(event.retainedPredecessor ? { retainedAuthorityUsed } : {}) };
    } catch (error) {
      decision = { kind: accounting.requests.at(-1)?.reason === "insufficient_summary_headroom" ? "headroom_unavailable" : "failed", error, ...(summaryDiagnostic ? { diagnostic: summaryDiagnostic } : {}) };
      return { cancel: true };
    } finally {
      const preservation = accounting.preservation;
      if (preservation?.bypassReason && (!warm || decision?.kind === "accepted")) runtimeWarnings?.push({ warning_kind: "historical_preservation_bypassed", source: "pi", trigger, reason: preservation.bypassReason,
        message: "Historical preservation bypassed to keep compaction available. Raise summaryMaxTokens or start a new session to restore protection." });
      if (preservation?.protectionUnavailable) runtimeWarnings?.push({ warning_kind: "historical_preservation_unavailable", source: "pi", trigger, reason: preservation.protectionUnavailableReason,
        message: "Historical protection unavailable for this summary format. Compact manually or start a new session; review the summary format before relying on preservation." });
      if (decision?.kind === "accepted") clearProactivePreservationRefusal(harness.compactionFailureKey, harness);
      else if (decision?.kind === "summary_refused") preservationGuard?.refused(accounting.requests.some((row: any) => row.providerInvoked));
      failureGuard?.settle(decision?.kind, accounting.requests.length > 0,
        decision?.error?.code === "aborted" || decision?.diagnostic?.reason === "cancelled" ? "aborted" : accounting.requests.at(-1)?.reason);
    }
  };
  return { handler, getDecision: () => decision };
}

/**
 * Turn a non-accepted guarded decision (or a thrown compaction error) into the
 * runtime warning, the terminal `context_compaction` event and the bridge's
 * compaction result. Shared by the idle and mid-run paths so both report
 * skips/failures identically.
 */
export function reportGuardedCompactionOutcome({
  decision,
  error,
  trigger,
  model,
  operationId,
  emit,
  onEvent,
  runtimeWarnings,
  effectivePolicy,
}: any): {
    applied: false;
    tokensBefore: number | null;
    tokensAfter: number | null;
    reduced: boolean | null;
    nothingToCompact: boolean;
} {
  if (decision?.kind === "guard_skipped") {
    emit(onEvent, { operationId, status: "skipped", trigger, model, reason: decision.reason });
    return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact: false };
  }
  if (decision?.kind === "preservation_waiting") {
    emit(onEvent, { operationId, status: "skipped", trigger, model, reason: "preservation_growth_required" });
    return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact: false };
  }
  if (decision?.kind === "summary_refused") {
    runtimeWarnings?.push({ warning_kind: "context_compaction_refused", source: "pi", trigger, reason: decision.reason,
      message: `${decision.reason === "output_truncated" ? "Summary was cut off" : decision.reason === "summary_budget_exceeded" ? "Summary exceeded its text budget" : "Compaction refused"}; history unchanged. Raise summaryMaxTokens, compact manually, or start a new session.` });
    emit(onEvent, { operationId, status: "skipped", trigger, model, reason: decision.reason });
    return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact: false };
  }
  if (decision?.kind === "headroom_unavailable") {
    runtimeWarnings?.push({ warning_kind: "context_compaction_insufficient_headroom", source: "pi", trigger,
      message: "A summary request cannot fit a useful answer within the model/context ceiling; that request was not dispatched." });
    emit(onEvent, { operationId, status: "skipped", trigger, model, reason: "insufficient_summary_headroom" });
    return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact: false };
  }
  if (decision?.kind === "suppressed") {
    if (decision.warn) runtimeWarnings?.push({ warning_kind: "context_compaction_suppressed", source: "pi", trigger,
      message: "An unchanged failed compaction was suppressed; retry after cooldown, meaningful context growth or a summary-policy change.",
      retry_after_ms: decision.retryAfterMs, growth_required_tokens: decision.growthRequiredTokens });
    emit(onEvent, { operationId, status: "skipped", trigger, model, reason: "recent_identical_failure" });
    return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact: false };
  }
  if (decision?.kind === "not_reducible" || decision?.kind === "insufficient_savings") {
    const warningKind = decision.kind === "not_reducible"
      ? "context_compaction_not_reducible"
      : "context_compaction_insufficient_savings";
    runtimeWarnings?.push({
      warning_kind: warningKind,
      source: "pi",
      trigger,
      tokens_before: decision.tokensBefore ?? null,
      tokens_after: decision.tokensAfter ?? null,
      savings_tokens: decision.savings ?? null,
      ...(decision.kind === "insufficient_savings"
        ? { minimum_savings_tokens: effectivePolicy.compactionMinSavingsTokens }
        : {}),
    });
    emit(onEvent, {
      operationId,
      status: "skipped",
      trigger,
      model,
      tokensBefore: decision.tokensBefore,
      tokensAfter: decision.tokensAfter,
      reason: decision.kind,
    });
    return {
      applied: false,
      tokensBefore: decision.tokensBefore ?? null,
      tokensAfter: decision.tokensAfter ?? null,
      reduced: false,
      nothingToCompact: false,
    };
  }
  if (decision?.kind === "nothing_to_compact") {
    runtimeWarnings?.push({
      warning_kind: "context_compaction_nothing_to_compact",
      source: "pi",
      trigger,
      message: "Nothing to compact",
    });
    emit(onEvent, {
      operationId,
      status: "skipped",
      trigger,
      model,
      reason: "nothing_to_compact",
    });
    return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact: true };
  }
  const effectiveError = decision?.kind === "failed" && decision.error
    ? decision.error
    : error;
  const accepted = decision?.kind === "accepted";
  const code = effectiveError?.code;
  const tag = effectiveError?._tag;
  const nothingToCompact = !accepted && (tag === "NothingToCompact"
    || (code === "compaction" && /nothing to compact/i.test(effectiveError?.message || "")));
  const busy = !accepted && (tag === "LaneBusy" || code === "busy");
  const authentication = !accepted && code === "auth";
  const warningKind = nothingToCompact
    ? "context_compaction_nothing_to_compact"
    : authentication
      ? "context_compaction_auth_failed"
      : busy
        ? "context_compaction_busy"
        : "context_compaction_failed";
  // An accepted candidate has finished summary dispatch. A failure during
  // native commit is not a provider failure, and only the native abort type
  // can identify cancellation at this boundary.
  const diagnostic = decision?.diagnostic ?? (accepted
    ? { reason: effectiveError instanceof CompactionError && effectiveError.code === "aborted" ? "cancelled" : "commit_failed" }
    : classifyCompactionFailure(effectiveError));
  const safeMessage = nothingToCompact ? "Nothing to compact."
    : diagnostic.reason === "output_truncated" ? "Summary was cut off; history unchanged."
    : diagnostic.reason === "summary_budget_exceeded" ? "Summary exceeded its text budget; history unchanged."
    : `Compaction failed: ${diagnostic.reason}.`;
  runtimeWarnings?.push({ warning_kind: warningKind, source: "pi", trigger, ...diagnostic, message: safeMessage });
  emit(onEvent, {
    operationId,
    status: nothingToCompact ? "skipped" : "failed",
    trigger,
    model,
    ...(nothingToCompact ? { reason: "nothing_to_compact" } : diagnostic),
    ...(nothingToCompact
      ? {}
      : {
        message: authentication
          ? "Compaction authentication failed."
          : busy
            ? "Context was busy and could not be compacted."
            : diagnostic.reason === "cancelled"
              ? "Compaction was cancelled."
              : safeMessage,
      }),
  });
  return { applied: false, tokensBefore: null, tokensAfter: null, reduced: null, nothingToCompact };
}

// Run a single guarded compaction. Requires the harness idle (callers
// waitForIdle first). Never throws — classifies engine compaction errors into a warning
// and reports back whether anything was compacted. Fires onCompactionRecorded on
// success so a host can persist the compaction row.

export async function tryCompact(harness: any, {
  trigger,
  onEvent,
  runtimeWarnings,
  onCompactionRecorded,
  continuityRecording,
  runId,
  model,
  session,
  policy,
  fixedOverheadTokens = null,
  abortSignal,
}: {
    trigger: any;
    onEvent: any;
    runtimeWarnings: any;
    onCompactionRecorded?: any;
    continuityRecording?: true | undefined;
    runId?: any;
    model?: any;
    session?: any;
    policy?: any;
    fixedOverheadTokens?: any;
    abortSignal?: AbortSignal | undefined;
}) {
  const operationId = randomUUID();
  const started = performance.now();
  const accounting = createCompactionAccounting();
  accounting.usageIncluded = trigger !== "manual";
  const emit = createCompactionEmitter(accounting, started);
  emit(onEvent, {
    operationId,
    status: "running",
    trigger,
    model,
  });
  const progress = createCompactionProgressReporter(onEvent, operationId, trigger);
  progress("prepare");
  let effectivePolicy = policy || {};
  let hookDecision: { kind: string; reason?: string; tokensBefore?: number | null; tokensAfter?: number | null; savings?: number | null; firstKeptEntryId?: string | null; error?: any; } | null = null;
  let removeHook = null;
  let readDecision = () => hookDecision;
  try {
    const adaptivePolicy = resolveAgentCompactionPolicy({}, {
      contextWindow: typeof harness?.getModel === "function" ? harness.getModel()?.contextWindow : undefined,
    });
    effectivePolicy = { ...adaptivePolicy, ...(policy || {}) };
    accounting.policy = Object.fromEntries(["contextWindow", "triggerTokens", "keepRecentTokens", "summaryMaxTokens", "compactionMinSavingsTokens"].map((key: string) => [key, finiteTokenCount(effectivePolicy[key]) ?? null]));
    const compactionSettings = {
      enabled: true,
      reserveTokens: piSummaryReserveTokens(effectivePolicy.summaryMaxTokens, false),
      keepRecentTokens: effectivePolicy.keepRecentTokens,
    };
    if (typeof harness?.setCompactionSettings === "function") {
      await harness.setCompactionSettings(compactionSettings);
    }
    if (typeof harness?.on !== "function") {
      throw new Error("Pi AgentHarness does not expose session_before_compact hooks");
    }
    const guarded = createGuardedCompactionHook({
      harness,
      trigger,
      operationId,
      effectivePolicy,
      compactionSettings,
      accounting,
      runtimeWarnings,
      fixedOverheadTokens,
      abortSignal,
      allowWarmDegradation: !continuityRecording,
      continuityRecording,
      progress,
    });
    readDecision = guarded.getDecision;
    removeHook = harness.on("session_before_compact", guarded.handler);
    const result = await (continuityRecording ? harness.compact({ continuityTrigger: trigger === "manual" ? "manual" : trigger === "reactive_overflow" ? "reactive" : "pre-turn" }) : harness.compact());
    hookDecision = readDecision();
    const measuredTokensBefore = hookDecision?.tokensBefore ?? null;
    const tokensBefore = Number(result?.tokensBefore) || null;
    const measuredTokensAfter = await estimateSessionMessageTokens(session);
    const tokensAfter = measuredTokensAfter ?? hookDecision?.tokensAfter ?? null;
    if (measuredTokensAfter !== null) {
      accounting.transcriptAfter = measuredTokensAfter;
      accounting.fullRequestAfter = fixedOverheadTokens === null ? null : measuredTokensAfter + fixedOverheadTokens;
      accounting.afterSource = "persisted";
    }
    const reduced = measuredTokensBefore === null || tokensAfter === null
      ? null
      : tokensAfter < measuredTokensBefore;
    // Native completion and billing do not wait on a host recorder. The
    // preview reader separately proves retained publication when requested.
    emit(onEvent, {
      operationId,
      status: "succeeded",
      trigger,
      model,
      tokensBefore,
      tokensAfter,
      reason: hookDecision?.reason,
      previewSupported: result?.continuityCheckpoint?.previewOperationId === operationId,
    });
    if (reduced === false) {
      runtimeWarnings?.push({
        warning_kind: "context_compaction_not_reducible",
        source: "pi",
        trigger,
        tokens_before: measuredTokensBefore,
        tokens_after: tokensAfter,
      });
    }
    if (typeof onCompactionRecorded === "function") {
      try {
        await onCompactionRecorded({
          ...(result?.continuityCheckpoint === undefined ? {} : { checkpoint: result.continuityCheckpoint }),
          task_run_id: runId || null,
          trigger,
          provider_kind: "pi",
          model: model || null,
          tokens_before: tokensBefore,
          summary: result?.summary || "",
          // Retained message identity preserves the first-kept-entry diagnostic.
          first_kept_entry_id: hookDecision?.firstKeptEntryId || null,
          status: "succeeded",
          created_at: Date.now(),
        });
      } catch {
        runtimeWarnings?.push({
          warning_kind: "context_compaction_record_failed",
          source: "pi",
          message: "Compaction was committed, but its recording callback failed.",
        });
      }
    }
    return { applied: true, tokensBefore, tokensAfter, reduced, nothingToCompact: false };
  } catch (err) {
    hookDecision = readDecision() || hookDecision;
    return reportGuardedCompactionOutcome({
      decision: hookDecision,
      error: err,
      trigger,
      model,
      operationId,
      emit,
      onEvent,
      runtimeWarnings,
      effectivePolicy,
    });
  } finally {
    removeHook?.();
    if (typeof harness?.setCompactionSettings === "function") {
      try {
        await harness.setCompactionSettings({
          enabled: false,
          reserveTokens: 16_384,
          keepRecentTokens: 20_000,
        });
      } catch { /* best-effort */ }
    }
  }
}

function isReactiveCompactionCandidate(errorMessage: any, diagnostics: any) {
  if (!errorMessage) return false;
  return isContextLimitError(errorMessage) || isLikelyContextTermination(errorMessage, diagnostics);
}

/**
 * Express the kernel's compaction policy as a pi `CompactionSettings` so the
 * proactive trigger runs through pi's own `shouldCompact()`.
 *
 * EQUIVALENCE (exact, proven by engine-turn-compaction-parity.test.js): pi fires
 * when `contextTokens > contextWindow - reserveTokens` (STRICT `>`), while the
 * kernel policy fires when `estimate >= triggerTokens` (`>=`). Both `estimate`
 * and `triggerTokens` are non-negative INTEGERS — pi's `estimateTokens` /
 * `calculateContextTokens` return `Math.ceil(...)`/summed provider counts, and
 * `resolveAgentCompactionPolicy` builds `triggerTokens` with `Math.floor` — so
 * for integers `x >= t` iff `x > t - 1`. Setting
 *   `reserveTokens = contextWindow - triggerTokens + 1`
 * gives `contextWindow - reserveTokens = triggerTokens - 1`, hence
 *   `shouldCompact(x, window, s)` == `x > triggerTokens - 1` == `x >= triggerTokens`.
 * `triggerTokens < contextWindow` always (it is `min(floor(window*ratio),
 * window - reserve)` with `ratio <= 0.95`, optionally lowered by the absolute
 * `maxInputTokens` ceiling and lifted back no higher than that window trigger),
 * so `reserveTokens >= 2` — never degenerate. `keepRecentTokens` is carried
 * through for a faithful settings object even though `shouldCompact` ignores it.
 */
export function piCompactionSettings(policy: {
    enabled: boolean;
    contextWindow: number;
    triggerTokens: number;
    keepRecentTokens: number;
}): {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
} {
  return {
    enabled: !!policy.enabled,
    reserveTokens: policy.contextWindow - policy.triggerTokens + 1,
    keepRecentTokens: policy.keepRecentTokens,
  };
}

/**
 * Resolve the compaction policy against the LIVE model's context window
 * (auto-recognized from the model actually serving the request, lowered by any
 * ceiling learned from a prior overflow). A positive `contextWindowOverride`
 * (from the typed `compaction` policy object) replaces provider metadata, but
 * process-local overflow evidence can still lower it. It drives the proactive trigger and reactive recovery.
 */
export function resolveLiveCompactionPolicy({ harness, runtime, resolved, toolLimits, compaction, contextWindowOverride }: {
    harness: any;
    runtime: any;
    resolved: any;
    toolLimits?: any;
    compaction?: any;
    contextWindowOverride?: number | undefined;
}): import("../../../agent/compaction.js").AgentCompactionPolicy {
  const contextWindow = effectiveContextWindow(harness, runtime, resolved, contextWindowOverride);
  return resolveAgentCompactionPolicy({ toolLimits, compaction }, { contextWindow });
}

/**
 * Proactive compaction: if the session is already near the window (or past the
 * absolute maxInputTokens ceiling), compact BEFORE issuing the request so a
 * long-lived session never overflows or grows without bound. Mutates
 * runState.compaction (applied / compactedThisRun / diagnostics) and re-anchors
 * runState.sessionBaselineCount when it fires.
 */
export async function runProactiveCompaction(runState: any, {
  harness,
  systemPrompt,
  options,
  tools,
  promptText,
  promptImages,
  reference,
  onEvent,
  runtimeWarnings,
}: any): Promise<void> {
  let policy = runState.compaction.policy;
  if (!(policy.enabled && policy.contextWindow > 0 && !options.abortSignal?.aborted)) return;
  // Fixed per-request overhead the provider meters but the raw transcript
  // estimate excludes (system prompt + tool/MCP schemas + per-turn user
  // message + memory). Computed ONCE here from the same inputs the harness
  // sends to the provider, then folded into the raw estimate so the trigger
  // reflects the real request size. ON by default (this corrects a real
  // undercount that lets seeded sessions overflow); set
  // compaction.fixedOverheadEnabled:false to restore the prior transcript-only
  // trigger (overhead = 0). The flag is already resolved onto
  // policy.fixedOverheadEnabled, so read it there rather than re-sniffing the
  // raw settings bag. See estimateFixedOverheadTokens.
  //
  // Only the TRAILING per-turn user message is passed here, NOT
  // options.messages. The prior transcript is already summed by the raw
  // branch via session.buildContext().messages (priorMessages were seeded
  // into the session above), so passing the whole history would double-count
  // it. promptText/promptImages (from splitPromptMessages at the run head)
  // ARE the per-turn turn, so reconstruct that single message for the
  // estimate — matching estimateFixedOverheadTokens' "per-turn user
  // message(s)" contract.
  const perTurnContent = Array.isArray(promptImages) && promptImages.length > 0
    ? [{ type: "text", text: promptText }, ...promptImages]
    : promptText;
  const requestOverhead = estimateFixedOverheadTokens({
    systemPrompt: appendStructuredOutputInstruction(systemPrompt, options.outputSchema, options.prompts),
    tools,
    messages: [{ role: "user", content: perTurnContent }],
  });
  const fixedOverhead = policy.fixedOverheadEnabled !== false
    ? requestOverhead
    : { systemPromptTokens: 0, toolSchemaTokens: 0, userMessageTokens: 0, fixedOverheadTokens: 0 };
  // A binding absolute ceiling must leave room for the request's own fixed
  // overhead plus a summary, the retained tail and the minimum savings;
  // otherwise every turn would re-arm and pay for a summary that cannot save
  // enough. The real request carries this overhead whether or not the estimate
  // folds it in, so the floor always uses it. The lifted policy is stored on the
  // run so mid-run checkpoints share the same trigger.
  const lifted = liftCompactionCeilingFloor(policy, requestOverhead.fixedOverheadTokens);
  if (lifted.floorTokens !== null) {
    policy = lifted.policy;
    runState.compaction.policy = policy;
    runState.compaction.diagnostics.context_compaction_trigger_floor_tokens = lifted.floorTokens;
  }
  const est = await estimateCurrentContextTokens(
    runState.session,
    fixedOverhead.fixedOverheadTokens,
    fixedOverhead.userMessageTokens,
  );
  // Record the complete request estimate on every proactive check, including
  // below-threshold runs. This is also the failed-request baseline used when a
  // provider reports a generic overflow without a numeric ceiling.
  Object.assign(runState.compaction.diagnostics, {
    context_compaction_estimate_source: est.source,
    context_window: policy.contextWindow,
    context_fixed_overhead_tokens: fixedOverhead.fixedOverheadTokens,
    context_system_prompt_tokens: fixedOverhead.systemPromptTokens,
    context_tool_schema_tokens: fixedOverhead.toolSchemaTokens,
    context_user_message_tokens: fixedOverhead.userMessageTokens,
    context_compaction_trigger_tokens: policy.triggerTokens,
    // Which arm binds the trigger (ratio / reserve / max_input_tokens /
    // max_input_tokens_floor) and the resolved absolute ceiling (0 = disabled).
    ...(policy.triggerSource === undefined ? {} : { context_compaction_trigger_source: policy.triggerSource }),
    ...(policy.maxInputTokens === undefined ? {} : { context_compaction_max_input_tokens: policy.maxInputTokens }),
    context_request_estimate_tokens: est.tokens,
    // Retained for compatibility with the diagnostics introduced in PR #489.
    context_transcript_estimate: est.tokens,
  });
  // DELEGATED trigger decision: pi's shouldCompact() with the policy mapped to
  // pi CompactionSettings (see piCompactionSettings — exact `>=`-preserving
  // mapping). Equivalent to the prior `est.tokens >= policy.triggerTokens`.
  if (shouldCompact(est.tokens, policy.contextWindow, piCompactionSettings(policy))) {
    await harness.waitForIdle();
    if (!options.abortSignal?.aborted) {
      const res = await tryCompact(harness, {
        trigger: "proactive",
        onEvent,
        runtimeWarnings,
        onCompactionRecorded: options.onCompactionRecorded,
        continuityRecording: options.continuityRecording,
        runId: options.runId,
        model: reference,
        session: runState.session,
        policy,
        abortSignal: options.abortSignal,
        fixedOverheadTokens: fixedOverhead.fixedOverheadTokens,
      });
      Object.assign(runState.compaction.diagnostics, {
        context_compaction_tokens_before: res.tokensBefore,
        context_compaction_tokens_after: res.tokensAfter,
        context_compaction_reduced: res.reduced,
      });
      if (res.applied) {
        runState.compaction.applied = true;
        runState.compaction.compactedThisRun = true;
        Object.assign(runState.compaction.diagnostics, {
          context_compaction_proactive: true,
        });
        // Compaction collapses the transcript prefix, so the pre-run baseline
        // no longer aligns. Re-anchor it to the compacted length so the run's
        // own turns (issued next) slice out correctly in captureState.
        runState.sessionBaselineCount = (await runState.session.buildContext()).messages.length;
      }
    }
  }
}

/**
 * Reactive recovery: if the turn ended in a context overflow and we have not
 * already compacted-and-retried this run, compact once and re-prompt once.
 * Learns the real ceiling from the overflow error. Returns the (possibly
 * re-captured) state + runError.
 */
export async function runReactiveCompaction(runState: any, {
  harness,
  runtime,
  resolved,
  options,
  promptText,
  promptImages,
  reference,
  onEvent,
  runtimeWarnings,
  state,
  runError,
  captureState,
}: any): Promise<{
    state: any;
    runError: any;
}> {
  const c = runState.compaction;
  if (!(
    c.policy?.enabled
    && !c.reactiveAttempted
    && !runState.externalAbort
    && !runState.maxTurnsHit
    && !options.abortSignal?.aborted
  )) {
    return { state, runError };
  }
  const provisionalRaw = state.stopReason === "error" || state.stopReason === "aborted"
    ? state.lastAssistant?.errorMessage || runError?.message || null
    : (runError ? runError.message || String(runError) : null);
  const provisionalError = normalizePiErrorMessage(provisionalRaw);
  if (provisionalError && isReactiveCompactionCandidate(provisionalError, c.diagnostics)) {
    c.reactiveAttempted = true;
    c.diagnostics.context_compaction_reactive_attempted = true;
    // A byte-limited request can still benefit from one compaction, but its
    // token estimate says nothing about the window for future requests.
    const byteLimit = isRequestBodyByteLimitFailureText(provisionalError);
    const statedLimit = byteLimit ? null : parseContextLimitFromError(provisionalError);
    const failedEstimate = await estimateCurrentContextTokens(
      runState.session,
      Number(c.diagnostics.context_fixed_overhead_tokens) || 0,
    );
    const learnedLimit = byteLimit ? null : (statedLimit
      || (failedEstimate.tokens > 0 ? Math.floor(failedEstimate.tokens * 0.90) : null));
    if (learnedLimit !== null) recordDiscoveredContextWindow(harness, runtime, resolved, learnedLimit);
    Object.assign(c.diagnostics, {
      context_failed_request_estimate_tokens: failedEstimate.tokens,
      context_learned_window: learnedLimit,
      context_learned_window_source: byteLimit ? "byte_limit" : statedLimit ? "provider" : learnedLimit ? "generic_overflow" : "unavailable",
    });
    // A fresh compaction is almost always "nothing to compact". But a mid-run
    // cut can be many rounds old: meaningful growth since that cut restores
    // eligibility for the single guarded overflow recovery. Compare raw
    // transcript estimates on both sides; provider usage may predate the cut.
    let staleMidRunCompaction = false;
    if (c.lastMidRunCompaction) {
      const messages = (await runState.session.buildContext()).messages;
      const transcriptTokens = messages.reduce((total: any, message: any) => total + (Number(estimateTokens(message)) || 0), 0);
      staleMidRunCompaction = transcriptTokens - c.lastMidRunCompaction.transcriptTokens
        >= c.lastMidRunCompaction.growthRequirement;
    }
    if (!c.compactedThisRun || staleMidRunCompaction) {
      await harness.waitForIdle();
      const res = await tryCompact(harness, {
        trigger: "reactive_overflow",
        onEvent,
        runtimeWarnings,
        onCompactionRecorded: options.onCompactionRecorded,
        continuityRecording: options.continuityRecording,
        runId: options.runId,
        model: reference,
        session: runState.session,
        policy: c.policy,
        fixedOverheadTokens: c.diagnostics?.context_fixed_overhead_tokens == null ? null
          : Math.max(0, c.diagnostics.context_fixed_overhead_tokens - (c.diagnostics.context_user_message_tokens || 0)),
      });
      Object.assign(c.diagnostics, {
        context_compaction_tokens_before: res.tokensBefore,
        context_compaction_tokens_after: res.tokensAfter,
        context_compaction_reduced: res.reduced,
      });
      if (res.applied) {
        c.applied = true;
        c.compactedThisRun = true;
        Object.assign(c.diagnostics, {
          context_compaction_reactive: true,
        });
        // Re-anchor the transcript baseline to the compacted length so the
        // re-prompt's turn (and its stopReason/usage) slices out correctly.
        runState.sessionBaselineCount = (await runState.session.buildContext()).messages.length;
        // Re-prompt ONCE only after a verified positive reduction. Re-sending
        // an unchanged or unmeasurable oversized request only repeats the same
        // provider error.
        if (res.reduced === true) {
          const rerun = await runHarnessPrompt(harness, promptText, promptImages);
          runError = rerun.runError;
          state = await captureState();
        }
      }
    }
  }
  return { state, runError };
}
