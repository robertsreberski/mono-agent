// @ts-check
// Arm the engine driver to evaluate compaction between completed model/tool
// rounds. Runtime owns trigger policy, billing headroom and savings guards;
// the engine owns checkpoint preparation and durable placement.

import { randomUUID } from "node:crypto";
import { estimateTokens, shouldCompact } from "../../../engine/compaction-kit/compaction.js";
import { CompactionError } from "../../../engine/compaction-kit/result.js";
import { projectContext } from "../../../engine/request-projection.js";
import {
  createCompactionAccounting,
  createCompactionEmitter,
  createCompactionProgressReporter,
  createGuardedCompactionHook,
  piCompactionSettings,
  piSummaryReserveTokens,
  reportGuardedCompactionOutcome,
} from "./compaction-driver.js";
import { addBilling, billingFromMessages } from "../billing.js";
import type { BillingPricing, RunBilling } from "../billing.js";

// Mid-run compactions are reported under the existing proactive trigger: they
// are the same non-overflow, policy-driven compaction, and every host contract
// (`context_compaction.trigger`, the persisted compaction row) keeps its current
// vocabulary. The mid-run distinction is carried in the accounting block and in
// the run's compaction diagnostics instead.
const MID_RUN_TRIGGER = "proactive";

// After an attempt, require at least this much additional transcript growth
// before paying for another summary. Scales with the policy minimum savings so a
// large window does not re-attempt after a trivial amount of new context.
const FLOOR_GROWTH_TOKENS = 1_000;

function transcriptTokensOf(messages: any) {
  return messages.reduce((total: any, message: any) => total + (Number(estimateTokens(message)) || 0), 0);
}

function assistantCountOf(messages: any) {
  return messages.reduce((total: any, message: any) => total + (message?.role === "assistant" ? 1 : 0), 0);
}

/**
 * The reserve that makes Pi's own checkpoint `shouldCompact()` fire at exactly
 * this bridge's trigger.
 *
 * Pi compares its usage-aware transcript estimate against
 * `contextWindow - reserveTokens` with a STRICT `>` (harness/compaction/
 * compaction.js:143-148), using the window of the model in its own collection.
 * The bridge's trigger is `estimate + fixedOverhead >= triggerTokens`, where the
 * fixed overhead (system prompt + tool schemas) is metered by the provider but
 * excluded from the transcript estimate. Both sides are non-negative integers,
 * so `x >= t` iff `x > t - 1` and the exact mapping is
 * `reserveTokens = piWindow - (triggerTokens - fixedOverhead) + 1`.
 * @returns null when the trigger is not expressible in this window
 */
export function midRunReserveTokens(piWindow: number, triggerTokens: number, fixedOverheadTokens: number): number | null {
  const window = Number(piWindow) || 0;
  const transcriptTrigger = Math.max(1, Math.floor((Number(triggerTokens) || 0) - (Number(fixedOverheadTokens) || 0)));
  if (window <= 0 || transcriptTrigger > window) return null;
  return window - transcriptTrigger + 1;
}

/**
 * The context window Pi itself will compare against at a checkpoint: the model
 * resolved from the harness's own `Models` collection when available (that is
 * what `prepareCompactionThreshold` uses via `lane.models.getModel`), falling
 * back to the bridge's live model.
 */
function piThresholdWindow(harness: any) {
  const live = typeof harness?.getModel === "function" ? harness.getModel() : null;
  let fromCollection;
  try {
    fromCollection = typeof harness?.models?.getModel === "function"
      ? harness.models.getModel(live?.provider, live?.id)
      : undefined;
  } catch { /* the collection is advisory here */ }
  return Number(fromCollection?.contextWindow) || Number(live?.contextWindow) || 0;
}

/**
 * Re-anchor the run's transcript slice across an applied compaction.
 *
 * `captureState` bills `transcript.slice(runState.sessionBaselineCount)`. A
 * compaction replaces the whole prefix with one summary message plus the
 * retained tail, so both the baseline and the usage of the run-owned messages
 * that just left the context have to move with it.
 *
 * The retained tail is a contiguous SUFFIX of the pre-compaction context (Pi
 * builds it from the same branch path — harness/compaction/compaction.js:
 * 457-462), and the rebuilt context is exactly `[summary, ...retainedTail]`
 * (execution/pi/driver-adapter.js projectContext), so the run-owned messages that
 * survive are the last `min(retained, runOwned)` of them.
 */
export function midRunBaselineAdjustment(contextBefore: Array<any>, baseline: number, retainedTailLength: number, pricing: BillingPricing): {
    baselineAfter: number;
    lostMessages: any[];
    carriedUsage: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        cost: number;
    };
    carriedBilling: RunBilling;
} {
  const before = contextBefore.length;
  const anchor = Math.min(Math.max(0, Number(baseline) || 0), before);
  const runOwned = before - anchor;
  const retained = Math.min(Math.max(0, Number(retainedTailLength) || 0), before);
  const survived = Math.min(retained, runOwned);
  const lost = contextBefore.slice(anchor, before - survived);
  return {
    baselineAfter: 1 + retained - survived,
    lostMessages: lost,
    carriedUsage: carriedTokenUsage(lost),
    // Priced request by request now, while each request's own tokens are
    // still known; the summary that replaces them carries no usage.
    carriedBilling: billingFromMessages(lost, pricing),
  };
}

/**
 * The compaction state's token carry, kept in its released shape (the frozen
 * runtime projection goldens pin it). Billing does not read it: the carried
 * per-request billing lives in `carriedBillingFor`.
 */
function carriedTokenUsage(messages: Array<any>) {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  for (const message of messages) {
    if (message?.role !== "assistant") continue;
    const next = message.usage || {};
    usage.input += Number(next.input) || 0;
    usage.output += Number(next.output) || 0;
    usage.cacheRead += Number(next.cacheRead) || 0;
    usage.cacheWrite += Number(next.cacheWrite) || 0;
    usage.cost += Number(next.cost?.total) || 0;
  }
  return usage;
}

function addCarriedUsage(target: any, addition: any) {
  const base = target || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  return {
    input: base.input + addition.input,
    output: base.output + addition.output,
    cacheRead: base.cacheRead + addition.cacheRead,
    cacheWrite: base.cacheWrite + addition.cacheWrite,
    cost: base.cost + addition.cost,
  };
}

// Per-run billing of requests a mid-run compaction summarized away, held
// beside (not inside) the run's compaction state so that state keeps its
// released shape.
const carriedBillingByRun = new WeakMap<object, RunBilling>();

/** The carried per-request billing of this run's summarized requests, or null. */
export function carriedBillingFor(runState: object): RunBilling | null {
  return carriedBillingByRun.get(runState) ?? null;
}

/**
 * Arm Pi's checkpoint compaction for the lifetime of one prompt with this
 * bridge's guarded decision installed, and return the disarm handle. Must be
 * called BEFORE `harness.prompt()`; `disarm()` is idempotent and never throws.
 */
export async function armMidRunCompaction(runState: any, { harness, options, reference, onEvent, runtimeWarnings }: {
    harness: any;
    options: any;
    reference: string;
    onEvent: (event: any) => void;
    runtimeWarnings: Array<any>;
}): Promise<{
    readonly armed: boolean;
    stats: {
        evaluations: number;
        attempts: number;
        applied: number;
        skipped: number;
        failed: number;
        ineffective: number;
    };
    arm(): Promise<boolean>;
    disarm(): Promise<void>;
}> {
  const controller = createMidRunCompaction(runState, { harness, options, reference, onEvent, runtimeWarnings });
  await controller.arm();
  return controller;
}

export function createMidRunCompaction(runState: any, { harness, options, reference, onEvent, runtimeWarnings }: {
    harness: any;
    options: any;
    reference: string;
    onEvent: (event: any) => void;
    runtimeWarnings: Array<any>;
}): {
    readonly armed: boolean;
    stats: {
        evaluations: number;
        attempts: number;
        applied: number;
        skipped: number;
        failed: number;
        ineffective: number;
    };
    arm(): Promise<boolean>;
    disarm(): Promise<void>;
} {
  const policy = runState.compaction?.policy || null;
  const diagnostics = runState.compaction?.diagnostics || {};
  // The transcript estimate already contains this run's user turn, so only the
  // stable system-prompt + tool-schema overhead may be added on top of it. The
  // proactive check adds the not-yet-appended user turn separately; adding it
  // again here would count it twice.
  const fixedOverheadTokens = Math.max(
    0,
    (Number(diagnostics.context_fixed_overhead_tokens) || 0) - (Number(diagnostics.context_user_message_tokens) || 0),
  );
  const growthRequirement = Math.max(
    FLOOR_GROWTH_TOKENS,
    Math.floor(Number(policy?.compactionMinSavingsTokens) || 0),
  );

  let armed = false;
  let disposed = false;
  let removeHook: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  let inFlight = false;
  let lastAttempt: { transcriptTokens: number; assistantCount: number; } | null = null;
  let pending: any = null;
  let warnedIneffective = false;
  const stats = { evaluations: 0, attempts: 0, applied: 0, skipped: 0, failed: 0, ineffective: 0 };

  /**
   * Report ONCE per run that the transcript is over the trigger but its shape
   * cannot be reduced. Repeating it every round would be noise, and staying
   * completely silent would hide a run that is knowingly above the price step.
   */
  function warnIneffectiveOnce(projectedSavings: number, summarizableTokens: number) {
    stats.ineffective += 1;
    diagnostics.context_compaction_midrun_ineffective = stats.ineffective;
    if (warnedIneffective) return;
    warnedIneffective = true;
    runtimeWarnings?.push({
      warning_kind: "context_compaction_midrun_ineffective",
      source: "pi",
      trigger: MID_RUN_TRIGGER,
      message: "The context is above the compaction trigger, but the retained recent messages hold almost all of it, so a mid-run summary could not save enough to be worth its own request.",
      projected_savings_tokens: projectedSavings,
      summarizable_tokens: summarizableTokens,
      minimum_savings_tokens: Number(policy.compactionMinSavingsTokens) || 0,
    });
  }

  const compactionSettings = policy
    ? {
      enabled: true,
      reserveTokens: piSummaryReserveTokens(policy.summaryMaxTokens, false),
      keepRecentTokens: policy.keepRecentTokens,
    }
    : null;

  function recordDiagnostics() {
    Object.assign(diagnostics, {
      context_compaction_midrun_attempts: stats.attempts,
      context_compaction_midrun_applied: stats.applied,
      ...(stats.applied > 0 ? { context_compaction_midrun: true } : {}),
    });
  }

  /**
   * Cheap vetoes evaluated before any paid summary request.
   */
  function veto(event: any, measured: { contextBefore: Array<any>; transcriptTokens: number; assistantCount: number; }) {
    if (options.abortSignal?.aborted || event?.signal?.aborted) return { reason: "aborted" };
    if (inFlight || pending) return { reason: "attempt_in_flight" };
    // Re-check the real trigger in this bridge's own terms. Pi's checkpoint may
    // fire earlier than the bridge's policy (different window metadata, a
    // learned ceiling, usage-based counting); a summary is a paid request, so it
    // is only worth issuing once the bridge's own trigger is actually crossed.
    if (!shouldCompact(
      (measured as { transcriptTokens: number }).transcriptTokens + fixedOverheadTokens,
      policy.contextWindow,
      piCompactionSettings(policy),
    )) return { reason: "below_trigger" };
    if (lastAttempt) {
      if ((measured as { assistantCount: number }).assistantCount <= lastAttempt.assistantCount) return { reason: "no_new_assistant" };
      if ((measured as { transcriptTokens: number }).transcriptTokens - lastAttempt.transcriptTokens < growthRequirement) {
        return { reason: "insufficient_growth" };
      }
    }
    return undefined;
  }

  async function handler(event: any) {
    if (!armed || disposed) return { cancel: true };
    // Only Pi's in-run threshold task belongs to this controller. Anything else
    // (a manual `harness.compact()` driven by tryCompact) is deferred to the
    // hook registered by that path.
    if (event?.reason !== "threshold") return undefined;
    stats.evaluations += 1;

    const operationId = randomUUID();
    const started = performance.now();
    const accounting: ReturnType<typeof createCompactionAccounting> & { midRun?: boolean } = createCompactionAccounting();
    accounting.midRun = true;
    accounting.policy = Object.fromEntries(
      ["contextWindow", "triggerTokens", "keepRecentTokens", "summaryMaxTokens", "compactionMinSavingsTokens"]
        .map((key: string) => [key, Number.isFinite(Number(policy[key])) ? Number(policy[key]) : null]),
    );
    const emit = createCompactionEmitter(accounting, started);

    let measured: { contextBefore: Array<any>; transcriptTokens: number; assistantCount: number; } | null = null;
    const guarded = createGuardedCompactionHook({
      harness,
      trigger: MID_RUN_TRIGGER,
      operationId,
      effectivePolicy: policy,
      compactionSettings,
      accounting,
      runtimeWarnings,
      fixedOverheadTokens,
      abortSignal: options.abortSignal,
      allowWarmDegradation: !options.continuityRecording,
      continuityRecording: options.continuityRecording,
      progress: createCompactionProgressReporter(onEvent, operationId, MID_RUN_TRIGGER),
      beforeAttempt: (hookEvent: any) => {
        const contextBefore = projectContext(hookEvent.branchEntries || [], { includeFailed: true }).messages!;
        measured = {
          contextBefore,
          transcriptTokens: transcriptTokensOf(contextBefore),
          assistantCount: assistantCountOf(contextBefore),
        };
        const skip = veto(hookEvent, measured);
        if (skip) return skip;
        inFlight = true;
        return undefined;
      },
      // Pi's cut keeps whole recent messages, so a transcript whose bulk is all
      // in the retained tail cannot be reduced no matter what the summary says.
      // Catching that from the preparation alone avoids paying for a summary
      // that the savings guard would then reject.
      beforeSummary: ({ prepared }: { prepared: any; }) => {
        const summarizable = transcriptTokensOf([
          ...(prepared.messagesToSummarize || []),
          ...(prepared.turnPrefixMessages || []),
        ]);
        const projectedSavings = summarizable - (Number(policy.summaryMaxTokens) || 0);
        if (projectedSavings < (Number(policy.compactionMinSavingsTokens) || 0)) {
          warnIneffectiveOnce(projectedSavings, summarizable);
          return { reason: "projected_savings" };
        }
        emit(onEvent, { operationId, status: "running", trigger: MID_RUN_TRIGGER, model: reference });
        return undefined;
      },
    });

    let result;
    try {
      result = await guarded.handler(event);
    } catch (error: any) {
      // createGuardedCompactionHook never throws; this is belt-and-braces so a
      // hook fault can never reach Pi as "undefined" (which would hand the
      // compaction to Pi's own summariser).
      inFlight = false;
      reportGuardedCompactionOutcome({
        decision: { kind: "failed", error },
        error,
        trigger: MID_RUN_TRIGGER,
        model: reference,
        operationId,
        emit,
        onEvent,
        runtimeWarnings,
        effectivePolicy: policy,
      });
      stats.failed += 1;
      recordDiagnostics();
      return { cancel: true };
    }

    const decision = guarded.getDecision();
    if (decision?.kind === "guard_skipped" && !accounting.requests.some(row => row.providerInvoked)) {
      // Silent by design: no lifecycle event and no provider request. Pi resumes
      // the run on a declined threshold task.
      inFlight = false;
      if (decision.reason === "projected_savings" && measured) {
        // Real (unpaid) work happened, and the shape will not change until the
        // transcript grows, so hold off until it does.
        lastAttempt = { transcriptTokens: (measured as { transcriptTokens: number }).transcriptTokens, assistantCount: (measured as { assistantCount: number }).assistantCount };
      }
      return { cancel: true };
    }

    stats.attempts += 1;
    if (decision?.kind === "accepted") {
      pending = { operationId, emit, decision, accounting, measured };
      recordDiagnostics();
      return result;
    }

    inFlight = false;
    const outcome = reportGuardedCompactionOutcome({
      decision,
      error: decision?.error,
      trigger: MID_RUN_TRIGGER,
      model: reference,
      operationId,
      emit,
      onEvent,
      runtimeWarnings,
      effectivePolicy: policy,
    });
    if (decision?.kind === "not_reducible" || decision?.kind === "insufficient_savings" || outcome.nothingToCompact) {
      stats.skipped += 1;
    } else {
      stats.failed += 1;
    }
    Object.assign(diagnostics, {
      context_compaction_tokens_before: outcome.tokensBefore,
      context_compaction_tokens_after: outcome.tokensAfter,
      context_compaction_reduced: outcome.reduced,
    });
    // A skipped or failed attempt still consumed real work, so require fresh
    // assistant progress AND meaningful growth before paying again.
    if (measured) lastAttempt = { transcriptTokens: (measured as { transcriptTokens: number }).transcriptTokens, assistantCount: (measured as { assistantCount: number }).assistantCount };
    recordDiagnostics();
    return { cancel: true };
  }

  /**
   * Pi commits a hook-supplied compaction in one durable transaction and only
   * then emits `compaction_end`, so the applied state is published here rather
   * than optimistically inside the hook. An aborted or declined task therefore
   * leaves nothing half-applied.
   */
  let recordingTail = Promise.resolve();
  async function onCompactionEnd(event: any) {
    if (!event || event.type !== "compaction_end" || event.reason !== "threshold") return;
    if (event.lane !== undefined && event.lane !== "main") return;
    const attempt = pending;
    pending = null;
    inFlight = false;
    if (!attempt) return;
    const { operationId, emit, decision, measured } = attempt;
    if (event.status !== "completed") {
      // The compaction we handed Pi was not committed (cancelled run or a
      // durable failure). Report it and leave the run's accounting untouched.
      reportGuardedCompactionOutcome({
        decision,
        error: event.status === "declined" ? new CompactionError("aborted", "Mid-run compaction was declined before commit.") : event.error,
        trigger: MID_RUN_TRIGGER,
        model: reference,
        operationId,
        emit,
        onEvent,
        runtimeWarnings,
        effectivePolicy: policy,
      });
      stats.failed += 1;
      recordDiagnostics();
      return;
    }

    const adjustment = midRunBaselineAdjustment(
      measured?.contextBefore || [],
      runState.sessionBaselineCount,
      decision.retainedTailLength,
      { reference, resolveCustomPricing: options?.resolveCustomPricing },
    );
    runState.sessionBaselineCount = adjustment.baselineAfter;
    runState.compaction.carriedUsage = addCarriedUsage(runState.compaction.carriedUsage, adjustment.carriedUsage);
    if (!runState.compaction.carriedUsageMeasured) {
      runState.compaction.carriedUsageMeasured = adjustment.carriedBilling.requests > 0;
    }
    carriedBillingByRun.set(runState, addBilling(carriedBillingByRun.get(runState), adjustment.carriedBilling));
    runState.compaction.applied = true;
    runState.compaction.compactedThisRun = true;
    // Reactive recovery must distinguish an immediate overflow from one after
    // many more rounds. Use the same raw transcript estimate and growth budget
    // as the checkpoint guards, not provider usage that may predate this cut.
    runState.compaction.lastMidRunCompaction = {
      transcriptTokens: decision.tokensAfter,
      growthRequirement,
    };
    stats.applied += 1;
    // Deliberately NOT `context_compaction_proactive`: that diagnostic means the
    // pre-request pass fired. A mid-run compaction reports itself under the
    // midrun keys, and the run still reports `context_compaction_applied`.
    Object.assign(diagnostics, {
      context_compaction_tokens_before: decision.tokensBefore,
      context_compaction_tokens_after: decision.tokensAfter,
      context_compaction_reduced: decision.tokensBefore !== null && decision.tokensAfter !== null
        ? decision.tokensAfter < decision.tokensBefore
        : null,
    });
    recordDiagnostics();
    emit(onEvent, {
      operationId,
      status: "succeeded",
      trigger: MID_RUN_TRIGGER,
      model: reference,
      tokensBefore: decision.tokensBefore,
      tokensAfter: decision.tokensAfter,
      reason: decision.reason,
      previewSupported: event.entry?.continuityCheckpoint?.previewOperationId === operationId,
    });
    // The next attempt measures growth from the compacted transcript.
    lastAttempt = {
      transcriptTokens: Number(decision.tokensAfter) || 0,
      assistantCount: assistantCountOf(decision.compaction?.retainedTail || []),
    };
    if (typeof options.onCompactionRecorded === "function") {
      try {
        await options.onCompactionRecorded({
          ...(event.entry?.continuityCheckpoint === undefined ? {} : { checkpoint: event.entry.continuityCheckpoint }),
          task_run_id: options.runId || null,
          trigger: MID_RUN_TRIGGER,
          provider_kind: "pi",
          model: reference || null,
          tokens_before: decision.tokensBefore,
          summary: decision.compaction?.summary || "",
          first_kept_entry_id: decision.firstKeptEntryId || null,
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

  }

  return {
    get armed() { return armed; },
    stats,
    async arm() {
      if (armed || disposed) return armed;
      if (!policy?.enabled || !(policy.contextWindow > 0)) return false;
      if (typeof harness?.on !== "function"
        || typeof harness?.setCompactionSettings !== "function"
        || typeof harness?.setMidRunCompactionArmed !== "function"
        || typeof harness?.subscribe !== "function") {
        return false;
      }
      const reserveTokens = midRunReserveTokens(piThresholdWindow(harness), policy.triggerTokens, fixedOverheadTokens);
      if (reserveTokens === null) {
        runtimeWarnings?.push({
          warning_kind: "context_compaction_midrun_unavailable",
          source: "pi",
          message: "The compaction trigger is not expressible inside the provider-reported context window, so mid-run compaction stayed off.",
          trigger_tokens: policy.triggerTokens,
          context_window: piThresholdWindow(harness),
        });
        return false;
      }
      try {
        // Lane settings drive Pi's threshold decision only; the summary itself
        // is prepared by the guarded hook with the bridge's own settings.
        await harness.setCompactionSettings({
          enabled: true,
          reserveTokens,
          keepRecentTokens: policy.keepRecentTokens,
        });
        removeHook = harness.on("session_before_compact", handler);
        unsubscribe = harness.subscribe((event: any) => {
          const recording = onCompactionEnd(event);
          recordingTail = Promise.all([recordingTail, recording]).then(() => {}, () => { runtimeWarnings?.push({ warning_kind: "context_compaction_record_failed", source: "pi", message: "Compaction completion handler failed." }); });
          return recording;
        });
        harness.setMidRunCompactionArmed(true);
        armed = true;
        diagnostics.context_compaction_midrun_armed = true;
        return true;
      } catch (err: any) {
        armed = false;
        try { removeHook?.(); } catch { /* best-effort */ }
        try { unsubscribe?.(); } catch { /* best-effort */ }
        removeHook = null;
        unsubscribe = null;
        runtimeWarnings?.push({
          warning_kind: "context_compaction_midrun_unavailable",
          source: "pi",
          message: err?.message || String(err),
        });
        return false;
      }
    },
    async disarm() {
      if (disposed) return;
      disposed = true;
      pending = null;
      inFlight = false;
      await recordingTail;
      if (!armed) return;
      armed = false;
      try { harness.setMidRunCompactionArmed(false); } catch { /* best-effort */ }
      try { removeHook?.(); } catch { /* best-effort */ }
      try { unsubscribe?.(); } catch { /* best-effort */ }
      removeHook = null;
      unsubscribe = null;
      try {
        await harness.setCompactionSettings({ enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 });
      } catch { /* best-effort */ }
    },
  };
}
