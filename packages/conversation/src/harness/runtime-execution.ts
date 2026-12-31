import { retryToolHistoryRead, retryToolHistoryReadWithinDeadline } from "../tool-history/busy-wait.js";
import { renderToolHistoryProjection, type PreparedToolHistoryProjection } from "../tool-history/projection.js";
import { stageContinuityInput } from "../tool-history/continuity-input.js";
import { memoryUserText } from "./memory-persistence.js";
import type { createContinuityPackSupplier } from "../continuity/pack.js";
import { loadHarnessHistory, loadToolHistoryProjection, resolveHarnessContext, type prepareHarnessContext } from "./context-preparation.js";
import { reconstructionFacts } from "./session-events.js";
import { withLiveInputAdmission } from "./live-input-admission.js";
import { createPendingInitialInput, assertDetachedTurnDescriptor } from "../history/pending-turn/contract.js";
import { sessionModelKey } from "../sessions/model-key.js";
import type { RunRecorder, RuntimeEventLike } from "@mono-agent/observability";
import { monoRuntimeSupportsLiveInput } from "@mono-agent/turn/host";
import { sandboxPolicyToRuntimeOptions } from "@mono-agent/turn/host/sandbox";
import { type MonoRuntimeHostOptions, type RuntimeMessage, type RuntimeResult, type RuntimeRunOptions, type RuntimeNativePreparedDispatch, type RuntimeNativeDispatchSnapshot, type RuntimeNativeDispatchBinding, type RuntimeHandoffProducerRequest, type RuntimeHandoffProducerResult, type RuntimeHandoffFit } from "@mono-agent/turn/host/types";

import type { BuiltAgentContext, ContextBlockInput, HistoryMessage, SkillIndexSummary } from "../context/index.js";
import { composeHostTurnEnvelope, formatHostCapabilities, neutralizeTurnEnvelope } from "../context/turn-envelope.js";
import type { Semaphore } from "../semaphore.js";
import type { ConversationHarnessContinuationClaimCapability, ConversationHarnessOptions, ConversationHarnessProgressCapability, ConversationHarnessRequest, ConversationHarnessRuntimeOptionsExtension } from "./contracts.js";
import type { ConversationHistoryTurnReconciliation } from "../history/contracts.js";
import type { SessionRuntimeResolver } from "../sessions/runtime-owner.js";
import type { LiveInputMailbox } from "../sessions/live-input.js";
import { failClosedToolPolicy, toolPolicyToRuntimeOptions } from "../tool-policy/index.js";
import type { AttachmentRequestContext } from "./attachments.js";
import type { UncommittedTurnCollector } from "./turn-continuity.js";
import { ConversationHarnessError } from "./error.js";
import { normalizeAssistantText } from "./run-results.js";
import { injectMcpContinuationContext, injectMcpRequestContext } from "./mcp-context.js";
import {
  isRuntimeModelReference,
  mergeRuntimeOptions,
  mergeToolEnvironments,
  withoutToolPolicyOptions,
} from "./runtime-options.js";
import {
  composeUserMessageWithSpeakerContext,
  neutralizeSpeakerMarkup,
  speakerTurnContextFields,
} from "./speaker-context.js";
import { buildTurnContextEvent, composeUserMessageWithMemory } from "./turn-context.js";

interface HarnessRuntimeRouting {
  readonly modelKey: string;
  readonly runtimeForSession: SessionRuntimeResolver;
  readonly recoveryRevision?: number | undefined;
  readonly turnRevision?: number | undefined;
  readonly providerSessionEpoch?: string | undefined;
  readonly reconciliation?: ConversationHistoryTurnReconciliation | undefined;
  readonly withContinuityOwner?: ConversationHistoryTurnReconciliation["withContinuityOwner"] | undefined;
  readonly prepareCompaction?: ConversationHistoryTurnReconciliation["prepareCompaction"] | undefined;
  readonly recordCompaction?: ConversationHistoryTurnReconciliation["recordCompaction"] | undefined;
  readonly detachedHistoryOverride?: readonly HistoryMessage[];
  readonly continuityPack?: ReturnType<typeof createContinuityPackSupplier>;
  readonly boundaryReason?: string;
  readonly onContextResolved?: (prepared: Pick<PreparedContext, "context" | "history" | "toolHistoryProjection" | "toolProjectionRecords">) => void;
  readonly onRuntimeSelected: (modelKey: string) => void;
}

type PreparedContext = Awaited<ReturnType<typeof prepareHarnessContext>>;
export interface HarnessPreparedBinding extends RuntimeNativeDispatchBinding {
  readonly reconciliation: ConversationHistoryTurnReconciliation;
  readonly turnRevision: number;
  readonly providerSessionEpoch?: string | undefined;
  readonly recoveryRevision?: number;
  readonly assertOwned: () => Promise<void>;
}
export interface PreparedHarnessRuntime {
  readonly snapshot: RuntimeNativeDispatchSnapshot;
  readonly context: PreparedContext;
  assertReady(): void;
  checkHandoffSummary(input: RuntimeHandoffProducerRequest): RuntimeHandoffFit;
  produceHandoffSummary(input: RuntimeHandoffProducerRequest): Promise<RuntimeHandoffProducerResult>;
  run(binding: HarnessPreparedBinding | (() => Promise<HarnessPreparedBinding>)): Promise<RuntimeResult>;
  close(): Promise<void>;
}
export interface HarnessRuntimePreparationInput {
  readonly options: ConversationHarnessOptions; readonly runLimiter?: Semaphore; readonly sessionsEnabled: boolean;
  readonly request: ConversationHarnessRequest; readonly recorder: RunRecorder; readonly runId: string;
  readonly durableSessionsRoot: string; readonly routing: HarnessRuntimeRouting;
  readonly attachmentContext: AttachmentRequestContext;
  readonly continuationCapabilities: ConversationHarnessContinuationClaimCapability[];
  readonly turnContinuityCollector: UncommittedTurnCollector;
  readonly liveInputMailbox?: LiveInputMailbox; readonly onProviderStart?: () => void;
  readonly assertOwned: () => Promise<void>;
  /** Called once under the permit and outgoing conversation claim. No P2 admission. */
  readonly prepareContext: (request: ConversationHarnessRequest, options: ConversationHarnessOptions) => Promise<PreparedContext>;
}
interface PreparationControl {
  assertOwned(): Promise<void>;
  prepareContext(request: ConversationHarnessRequest, options: ConversationHarnessOptions): Promise<PreparedContext>;
  abort(reason: unknown): void;
  ready(lease: RuntimeNativePreparedDispatch, context: PreparedContext): Promise<HarnessPreparedBinding>;
}
/** Copy request/config data, retaining privileged functions/controllers by identity. */
function copyPreparationData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copyPreparationData) as T;
  if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyPreparationData(item)])) as T;
  }
  return value;
}
function freezePreparationData<T>(value: T): T {
  if (value && typeof value === "object") { Object.values(value).forEach(freezePreparationData); Object.freeze(value); }
  return value;
}
/** Opt-in substrate only. No caller/config activation. Hold the permit until all
 * native and extension resources settle, including close/abort during production.
 * The original claim is used during preparation; run receives the transferred P2 owner. */
export function prepareHarnessRuntime(input: HarnessRuntimePreparationInput): Promise<PreparedHarnessRuntime> {
  // Metadata identity carries out-of-band capability bindings; do not clone it.
  const request = { ...copyPreparationData(input.request), ...(input.request.metadata ? { metadata: input.request.metadata } : {}) }, options: ConversationHarnessOptions = { ...input.options,
    model: { ...input.options.model },
    ...(input.options.runtimeOptions ? { runtimeOptions: copyPreparationData(input.options.runtimeOptions) } : {}),
    ...(input.options.toolPolicy ? { toolPolicy: copyPreparationData(input.options.toolPolicy) } : {}),
    ...(input.options.sandboxPolicy ? { sandboxPolicy: copyPreparationData(input.options.sandboxPolicy) } : {}),
    ...(input.options.session ? { session: copyPreparationData(input.options.session) } : {}),
    ...(input.options.selectedSkills ? { selectedSkills: [...input.options.selectedSkills] } : {}) };
  let resolvePrepared!: (value: PreparedHarnessRuntime) => void, rejectPrepared!: (error: unknown) => void;
  const prepared = new Promise<PreparedHarnessRuntime>((resolve, reject) => { resolvePrepared = resolve; rejectPrepared = reject; });
  let admitting = false, deferredAbort: unknown;
  let resume!: (binding: HarnessPreparedBinding) => void, stop!: (reason: unknown) => void, state = "preparing", producing = false;
  const binding = new Promise<HarnessPreparedBinding>((resolve, reject) => { resume = resolve; stop = reject; });
  void binding.catch(() => {});
  const abort = (reason: unknown) => { if (state === "preparing" || state === "prepared") { state = "closed"; if (admitting) deferredAbort = reason; else stop(reason); } };
  const outcome = executeHarnessRuntime({ assertOwned: input.assertOwned, prepareContext: input.prepareContext, abort,
    ready: async (lease, context) => {
      if (state === "closed") throw new Error("Host preparation closed before readiness");
      if (!lease.assertReady || !lease.checkHandoffSummary || !lease.produceHandoffSummary) throw new Error("Prepared handoff producer capability unavailable");
      const assertStart = (): void => { request.abortSignal.throwIfAborted(); lease.assertReady!(); };
      state = "prepared";
      const start = (value: HarnessPreparedBinding): Promise<RuntimeResult> => {
        if (state !== "prepared" || producing || admitting) return Promise.reject(new Error("Host preparation is no longer available"));
        if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).some((key) => !["reconciliation", "turnRevision", "providerSessionEpoch", "recoveryRevision", "assertOwned", "sessionId", "providerSessionId", "providerAttributionSessionId", "sessionKeepAlive", "sessionIdleTimeoutMs", "sessionTurn", "sessionRecovery", "nativeSessionAuthority", "nativeSessionProjection"].includes(key as string))
          || typeof value.assertOwned !== "function" || value.reconciliation?.descriptor.reconciliation?.purpose !== "execution"
          || value.turnRevision !== value.reconciliation.descriptor.baseRevision) return Promise.reject(new TypeError("Host preparation accepts only owned P2/session binding"));
        let captured; try { assertStart(); captured = copyPreparationData(value); } catch (error) { return Promise.reject(error); }
        state = "running"; resume(captured); return outcome;
      };
      resolvePrepared({ snapshot: lease.snapshot, context,
        assertReady: () => { if (state !== "prepared" || producing || admitting) throw new Error("Host preparation is no longer available"); assertStart(); },
        checkHandoffSummary: (request) => { if (state !== "prepared") throw new Error("Host preparation is no longer available"); return lease.checkHandoffSummary!(request); },
        produceHandoffSummary: async (request) => { if (state !== "prepared" || producing || admitting) throw new Error("Host producer is no longer available");
          const captured = structuredClone(request); producing = true;
          try { await input.assertOwned(); if (state !== "prepared") throw new Error("Host preparation closed before production");
            const result = await lease.produceHandoffSummary!(captured); await input.assertOwned(); return result; }
          finally { producing = false; } },
        run: (value) => {
          if (typeof value !== "function") return start(value);
          // Preferred before-P2 entry: reject before invoking host admission.
          if (state !== "prepared" || producing || admitting) return Promise.reject(new Error("Host preparation is no longer available"));
          try { assertStart(); } catch (error) { return Promise.reject(error); }
          admitting = true;
          return Promise.resolve().then(() => input.assertOwned()).then(value).then((bound) => {
            admitting = false; return start(bound);
          }).finally(() => { admitting = false;
            if (deferredAbort !== undefined) stop(deferredAbort);
          });
        },
        close: async () => { abort(new Error("Host preparation closed")); await outcome.catch(() => {}); },
      });
      return await binding;
    } }, options, input.runLimiter, input.sessionsEnabled, request, input.recorder,
    undefined as unknown as BuiltAgentContext, undefined, input.runId, undefined, undefined, input.durableSessionsRoot,
    false, { ...input.routing }, [], [], false, false, undefined, copyPreparationData(input.attachmentContext), input.continuationCapabilities,
    input.turnContinuityCollector, input.liveInputMailbox, input.onProviderStart);
  void outcome.then(() => { if (state === "preparing" || state === "closed") rejectPrepared(new Error("Host preparation did not complete")); }, rejectPrepared)
    .finally(() => { state = "closed"; });
  return prepared;
}
type ExecutionArguments = Parameters<typeof executeHarnessRuntime> extends [unknown, ...infer Rest] ? Rest : never;
/** Existing paths never enter preparation and retain their original ordering. */
export function runHarnessRuntime(...args: ExecutionArguments): Promise<RuntimeResult> { return executeHarnessRuntime(undefined, ...args); }

async function executeHarnessRuntime(preparation: PreparationControl | undefined,

  options: ConversationHarnessOptions,
  runLimiter: Semaphore | undefined,
  sessionsEnabled: boolean,
  request: ConversationHarnessRequest,
  recorder: RunRecorder,
  context: BuiltAgentContext,
  memory: ContextBlockInput | undefined,
  runId: string,
  resumeSessionId: string | undefined,
  providerAttributionSessionId: string | undefined,
  durableSessionsRoot: string | undefined,
  sessionIsolated: boolean,
  routing: HarnessRuntimeRouting,
  skillDisclosureEntries: readonly SkillIndexSummary[],
  history: readonly HistoryMessage[],
  historyOmitted: boolean,
  historyAsMessages: boolean,
  toolProjection: PreparedToolHistoryProjection | undefined,
  attachmentContext: AttachmentRequestContext,
  continuationCapabilities: ConversationHarnessContinuationClaimCapability[],
  turnContinuityCollector: UncommittedTurnCollector,
  liveInputMailbox?: LiveInputMailbox,
  onProviderStart?: () => void,
): Promise<RuntimeResult> {
  const hostOnEvent = request.onEvent;
  const emitRuntimeEvent = (event: RuntimeEventLike): void => {
    if (!["continuity_upkeep", "continuity_upkeep_dispatch", "upkeep_output_overrun"].includes(String(event.type)) && !turnContinuityCollector.observeRuntimeEvent(event)) return;
    // Child snapshots are replacement UI state, not a parent trace. Keep
    // the continuity seal above, but never retain successive revisions.
    if (event.type !== "subagent_activity" || event.phase !== "message") recorder.onEvent(event);
    hostOnEvent?.(event);
  };
    let requestExtension: ConversationHarnessRuntimeOptionsExtension | undefined;
    let nativeLease: RuntimeNativePreparedDispatch | undefined;
    let preparedContext: PreparedContext | undefined;
    let toolHistoryProjection: string | undefined;
    let toolProjectionRecords = 0;
    let requestExtensionCleanup: Promise<void> | undefined;
    let mcpProgressCapability: ConversationHarnessProgressCapability | undefined;
    let mcpContinuationCapabilities: readonly ConversationHarnessContinuationClaimCapability[] = [];
    let mcpRunOutputCleanup: (() => Promise<void>) | undefined;
    let settlementCleanup: Promise<void> | undefined;
    // Admission precedes per-request extension setup. Extensions may allocate
    // loopback MCP listeners or other bounded resources, so queued runs must
    // hold none of them while waiting for a provider slot.
    let acquired = false;
    // Release-on-abort (R10): once a slot is held, an abort frees it after its
    // request-scoped resources close, even if the provider ignores cancellation.
    // Keeping cleanup inside the permit lifetime prevents repeated cancel/new-run
    // cycles from accumulating loopback MCP listeners beyond concurrency.
    let released = false;
    const releaseSlot = (): void => {
      if (acquired && !released) {
        released = true;
        runLimiter?.release();
      }
    };
    const cleanupRequestExtension = (): Promise<void> => {
      requestExtensionCleanup ??= Promise.resolve()
        .then(async () => {
          const failures: unknown[] = [];
          try {
            await requestExtension?.cleanup?.();
          } catch (error) {
            failures.push(error);
          }
          try {
            await mcpProgressCapability?.release();
          } catch (error) {
            failures.push(error);
          }
          for (const capability of mcpContinuationCapabilities) {
            try {
              await capability.release();
            } catch (error) {
              failures.push(error);
            }
          }
          if (failures.length > 0) {
            throw failures[0];
          }
        })
        .then(() => undefined);
      return requestExtensionCleanup;
    };
    const cleanupAfterSettlement = (): Promise<void> => {
      settlementCleanup ??= Promise.resolve().then(async () => {
        const failures: unknown[] = [];
        try {
          await requestExtension?.settleCleanup?.();
        } catch (error) {
          failures.push(error);
        }
        try {
          await mcpRunOutputCleanup?.();
        } catch (error) {
          failures.push(error);
        }
        if (failures.length > 0) throw failures[0];
      });
      return settlementCleanup;
    };
    const onAbortCleanupAndRelease = (): void => {
      if (preparation) { preparation.abort(request.abortSignal.reason ?? new Error("Host preparation aborted")); return; }
      void cleanupRequestExtension().catch(() => undefined).finally(releaseSlot);
    };
      // Publish the existing boundary once, after a cold supplier has resolved
      // any projection exclusions. A second resume_replay would manufacture a
      // boundary for consumers that count reconstructions.
      let contextResolutionReady = !preparation;
      let resolvedReplay = { history, toolHistoryProjection, toolProjectionRecords };
      const useUnavailableReplayFacts = () => {
        const projection = renderToolHistoryProjection(toolProjection, { said: false, tools: false, runs: false });
        resolvedReplay = { history, toolHistoryProjection: projection?.text, toolProjectionRecords: projection?.recordCount ?? 0 };
      };
      let contextResolutionPublished = false;
      const publishResolvedContext = () => {
        if (!contextResolutionReady || contextResolutionPublished) return;
        contextResolutionPublished = true;
        routing.onContextResolved?.({ context, ...resolvedReplay });
      };
      let detachedReplayFacts: typeof resolvedReplay | undefined;
      const publishDetachedReplay = () => {
        if (!detachedReplayFacts) return;
        emitRuntimeEvent({ type: "session_boundary", kind: "resume_replay", context: "reconstructed",
          conversationId: request.conversationId, reason: "detached_context",
          ...reconstructionFacts(detachedReplayFacts), timestamp: new Date().toISOString() });
        detachedReplayFacts = undefined;
      };
    try {
      useUnavailableReplayFacts();
      if (runLimiter !== undefined) {
        await runLimiter.acquire(request.abortSignal);
        acquired = true;
      }
      if (preparation) {
        await preparation.assertOwned();
        preparedContext = freezePreparationData(structuredClone(await preparation.prepareContext(request, options)));
        ({ context, memory, skillDisclosureEntries, history, historyOmitted, historyAsMessages, toolProjection } = preparedContext);
        contextResolutionReady = true;
        useUnavailableReplayFacts();
        await preparation.assertOwned();
      }
      requestExtension = await options.runtimeOptionsForRequest?.({ request, runId, context });
      if (preparation && requestExtension) requestExtension = { ...requestExtension };
      const policyOptions = toolPolicyToRuntimeOptions(
        requestExtension?.toolPolicyOverride
        ?? options.toolPolicy
        ?? failClosedToolPolicy(),
      );
      const sandboxOptions = options.sandboxPolicy === undefined
        ? {}
        : sandboxPolicyToRuntimeOptions(options.sandboxPolicy);
      const staticRuntimeOptions = requestExtension?.toolPolicyOverride === undefined
        ? options.runtimeOptions
        : withoutToolPolicyOptions(options.runtimeOptions);
      const requestRuntimeOptions = requestExtension?.toolPolicyOverride === undefined
        ? requestExtension?.runtimeOptions
        : withoutToolPolicyOptions(requestExtension.runtimeOptions);
      const merged = mergeRuntimeOptions(
        policyOptions,
        sandboxOptions,
        staticRuntimeOptions,
        requestRuntimeOptions,
      );
      // Provider-session identity and durable storage are host-owned. Strip all
      // extension/static values unconditionally, then add only the decisions
      // made by the coordinated harness below. Conditional object spreads do
      // not remove pre-existing keys when their guard is false.
      delete merged.sessionsRoot;
      delete merged.sessionKeepAlive;
      delete merged.sessionIdleTimeoutMs;
      delete merged.sessionId;
      delete merged.providerSessionId;
      delete merged.nativeSessionAuthority;
      delete merged.nativeSessionProjection;
      delete merged.sessionTurn;
      delete merged.onSessionTurnDetached;
      delete merged.onCompactionRecorded;
      delete merged.onCompactionPreparing;
      delete (merged as Record<string, unknown>).continuityRecording;
      delete merged.detachedContext;
      delete merged.coldContext;
      // Lifecycle persistence is host-owned and cannot be injected or replaced
      // by static/request extensions.
      delete merged.toolLifecycleSink;
      // Provider transport is a host reliability policy. A trigger/request
      // extension may supply it only when the host left it unset; it cannot
      // switch an explicitly configured host away from its selected transport.
      if (options.runtimeOptions?.piTransport !== undefined) {
        merged.piTransport = options.runtimeOptions.piTransport;
      }
      if (request.continuation?.toolsDisabled === true) {
        // Host-authoritative continuation synthesis is side-effect free. This
        // final override runs after every static/request policy layer so neither
        // a model nor an app extension can re-enable built-ins or MCP tools.
        merged.allowedTools = [];
        merged.disallowedTools = ["*"];
        merged.mcpServers = {};
        delete merged.mcpConfigPath;
      }
      const availability = request.continuation?.toolsDisabled === true
        ? { said: false, tools: false, runs: false }
        : options.toolHistory?.historyToolAvailabilityForRuntime?.(merged) ?? { said: false, tools: false, runs: false };
      const projection = renderToolHistoryProjection(toolProjection, availability);
      toolHistoryProjection = projection?.text;
      toolProjectionRecords = projection?.recordCount ?? 0;
      if (preparedContext) {
        preparedContext = freezePreparationData(resolveHarnessContext(preparedContext, availability));
        context = preparedContext.context;
      } else {
        // Ordinary/retry paths also carry only the serializable bounded blocks.
        context = resolveHarnessContext({ context, memory, skillDisclosureEntries, history,
          historyOmitted, historyAsMessages, toolHistoryProjection: undefined,
          ...(toolProjection ? { toolProjection } : {}) }, availability).context;
      }
      resolvedReplay = { history, toolHistoryProjection, toolProjectionRecords };
      const requestContext = await injectMcpRequestContext({
        options: options.mcpRequestContext,
        mcpServers: merged.mcpServers,
        conversationId: request.conversationId,
        runId,
        attachmentsRoot: attachmentContext.root,
        allowedAttachmentPaths: attachmentContext.allowedPaths,
        allowedAttachmentIdentities: attachmentContext.allowedIdentities,
      });
      if (requestContext !== undefined) {
        merged.mcpServers = requestContext.mcpServers;
        mcpProgressCapability = requestContext.progressCapability;
        mcpRunOutputCleanup = requestContext.cleanup;
      }
      const continuationContext = await injectMcpContinuationContext({
        options: options.continuationContext,
        mcpServers: merged.mcpServers,
        conversationId: request.conversationId,
        replyTo: request.replyTo,
        runId,
      });
      if (continuationContext !== undefined) {
        merged.mcpServers = continuationContext.mcpServers;
        mcpContinuationCapabilities = continuationContext.capabilities;
        continuationCapabilities.push(...continuationContext.capabilities);
      }
      // Register abort cleanup only after every run-scoped resource is assigned;
      // otherwise an abort racing capability issuance could memoize cleanup before
      // the token exists and leave that token live.
      request.abortSignal.addEventListener("abort", onAbortCleanupAndRelease, { once: true });
      if (request.abortSignal.aborted) {
        onAbortCleanupAndRelease();
        await cleanupRequestExtension();
        throw request.abortSignal.reason ?? new Error("Agent request was cancelled before provider start.");
      }
      // Per-request overrides (cron job / webhook per-trigger model + effort) win
      // over the harness defaults. These are applied AFTER the `...merged` spread so
      // the precedence is explicit. Non-override turns are byte-for-byte unchanged.
      const overrideModel = isRuntimeModelReference(merged.model) ? merged.model : undefined;
      const effectiveModel = overrideModel ?? options.model;
      if (
        !sessionIsolated
        && sessionsEnabled
        && sessionModelKey(effectiveModel) !== routing.modelKey
      ) {
        // A session-capable non-isolated call must execute the canonical primary
        // selected before history assembly; reject late extension mismatches.
        throw new ConversationHarnessError(
          "undeclared_model_override",
          "A model-changing runtimeOptionsForRequest result must be declared in request metadata before context assembly.",
        );
      }
      const overrideEffort = typeof merged.effort === "string" ? merged.effort : undefined;
      const effortOverridden = overrideEffort !== undefined || merged.effort === null;
      const effectiveEffort = merged.effort === null ? undefined : overrideEffort ?? options.effort;
      // `null` is the request-extension sentinel for provider default. The
      // runtime contract itself does not accept that sentinel, so remove the
      // merged value and materialize only the resolved string below.
      delete merged.effort;
      const useManagedLiveInput = liveInputMailbox !== undefined && merged.liveInput === undefined;
      let supportsLiveInput = false;
      if (liveInputMailbox !== undefined) {
        if (useManagedLiveInput) {
          try {
            supportsLiveInput = monoRuntimeSupportsLiveInput();
          } catch {
            supportsLiveInput = false;
          }
        }
        if (!useManagedLiveInput || !supportsLiveInput) liveInputMailbox.markUnsupported();
      }
      const effectiveModelKey = sessionModelKey(effectiveModel);
      const runtime = routing.runtimeForSession(effectiveModelKey);
      routing.onRuntimeSelected(effectiveModelKey);
      // Speaker/group context wraps the user's words FIRST (it is chronologically
      // prior and identity-scoping); recalled memory still appends last. Composing
      // HERE rather than mutating request.userMessage is load-bearing: that field
      // is the memory recall query (see loadHarnessMemory in prepareContext), so
      // folding this into applyHarnessAttachments would silently make BuJo retrieve
      // against third-party chatter instead of the user's actual ask. It also keeps
      // the transcript out of persistUserMessage, so it can never reach history or
      // long-term memory. A continuation turn has a host-synthesized prompt and no
      // live speaker, so it is skipped -- the same guard memory uses.
      const capabilityContext = formatHostCapabilities(merged as Partial<RuntimeRunOptions>);
      // Context preparation precedes the request extension. Only now do we
      // know whether its tool boundary excludes inline reply publication.
      const readSkillDenied = Array.isArray(merged.disallowedTools)
        && merged.disallowedTools.some((name) => name === "*" || name === "ReadSkill" || name === "read_skill");
      const replyGuidance = requestExtension?.toolPolicyOverride === undefined
        ? options.replyGuidanceForRequest?.(request, readSkillDenied ? [] : skillDisclosureEntries)
        : undefined;
      const currentTurnContext = `${context.turnContext}\n\n${capabilityContext}`
        + (replyGuidance === undefined ? "" : `\n\n${replyGuidance}`);
      const speakerMessage = request.continuation === undefined
        ? composeUserMessageWithSpeakerContext(
            request.userMessage,
            request.sender,
            request.precedingMessages,
          )
        : request.userMessage;
      // Standing host context (a project's shared instructions) decorates the
      // prompt copy only; persistUserMessage already stored the canonical text.
      // Continuation synthesis gets it too: the destination's instructions still
      // apply to the host-synthesized prompt, which is never persisted either.
      const decorate = requestExtension?.decorateUserMessage;
      const currentUserMessage: RuntimeMessage = {
        role: "user",
        content: composeHostTurnEnvelope(currentTurnContext, composeUserMessageWithMemory(
          decorate === undefined ? speakerMessage : decorate(speakerMessage),
          memory,
        )),
      };
      const captureInputs = options.toolHistory?.continuityEnabled === true && !sessionIsolated;
      const ownerRequest = request.captureSpeakerKind === "human-turn" && request.continuation === undefined
        && ["web", "tui", "acp"].includes(String(request.metadata?.source))
        && (request.metadata as Record<PropertyKey, unknown> | undefined)?.[Symbol.for("mono-agent.process-job-wake.delivery-key.v1")] === undefined;
      const admitInitial = async () => {
        const id = reconciliation!.descriptor.reconciliation!.initialInputId!;
        const input = createPendingInitialInput({ id, persistText: request.userMessage, timestamp: new Date().toISOString() }, currentUserMessage.content);
        const web = request.metadata?.web;
        const webOwner = typeof web === "object" && web !== null && !Array.isArray(web) ? (web as Record<string, unknown>).ownerText : undefined;
        const boundOwner = webOwner === undefined || (typeof webOwner === "string" && (request.userMessage === webOwner || request.userMessage.endsWith(`\n\n${webOwner}`)));
        if (captureInputs) stageContinuityInput(input, ownerRequest && boundOwner ? memoryUserText(request) : undefined);
        await reconciliation!.admit(input);
      };
      let reconciliation = routing.reconciliation;
      if (!preparation && reconciliation !== undefined && routing.turnRevision !== undefined && durableSessionsRoot !== undefined) {
        // Bind the effective route before any provider work, so settlement and
        // restart recovery share one expectation without rerunning extensions.
        const selection = options.runtimeSelectionForTurn?.({ purpose: "execution", modelKey: effectiveModelKey, runtimeOptions: merged });
        if (selection !== undefined && reconciliation.bindRuntimeSelection !== undefined) await reconciliation.bindRuntimeSelection(selection);
        // Stage against the final decorated digest, not the provisional payload.
        await admitInitial();
      }
      let contextOwned = true;
      let detachedReplay: Promise<readonly RuntimeMessage[]> | undefined;
      const detachedContext = (): Promise<readonly RuntimeMessage[]> => {
        if (!contextOwned || request.abortSignal.aborted) return Promise.reject(new Error("Detached context ownership ended"));
        detachedReplay ??= (async () => {
          if (!historyOmitted) {
            detachedReplayFacts = { history, toolHistoryProjection, toolProjectionRecords };
            if (!coldContext) publishDetachedReplay();
            return freezePreparationData(coldReplayMessages(history, toolHistoryProjection));
          }
          if (routing.detachedHistoryOverride === undefined && options.historyStore === undefined) {
            throw new Error("Warm detached context requires canonical history");
          }
          const canonical = routing.detachedHistoryOverride ?? await loadHarnessHistory(options, request.conversationId, request.continuation);
          if (!contextOwned || request.abortSignal.aborted) throw new Error("Detached context ownership ended");
          const projection = renderToolHistoryProjection(loadToolHistoryProjection(options, request.conversationId, runId, canonical, emitRuntimeEvent), availability);
          detachedReplayFacts = { history: canonical, toolHistoryProjection: projection?.text,
            toolProjectionRecords: projection?.recordCount ?? 0 };
          if (!coldContext) publishDetachedReplay();
          return freezePreparationData(coldReplayMessages(canonical, projection?.text));
        })();
        return detachedReplay;
      };
      // A supplier shared by the host turn freezes B1 evidence across a resume
      // retry and router attempts. Native preparation keeps its existing protocol.
      // Warm native turns omit canonical messages, but a detached router attempt
      // may need them. Resolve whether prior history exists before offering the
      // cold hook; isolated and first-bucket turns never consult another history.
      let continuityHistory = history, continuityHistoryAvailable = true;
      if (!preparation && routing.continuityPack && historyOmitted && !sessionIsolated) {
        try { continuityHistory = routing.detachedHistoryOverride ?? await loadHarnessHistory(options, request.conversationId, request.continuation); }
        catch { continuityHistoryAvailable = false; /* Optional continuity cannot block the turn or buy extraction. */ }
      }
      const retainedScope = { logicalConversationId: options.toolHistory?.logicalConversationId(request.conversationId) ?? request.conversationId,
        currentConversationId: request.conversationId, currentRunId: runId,
        ...(request.continuation?.historyBoundary === undefined ? {} : { historyBoundary: request.continuation.historyBoundary }) };
      const readRetained = <T>(owner: NonNullable<HarnessRuntimeRouting["withContinuityOwner"]>, read: () => T, deadline?: number) => owner(() => deadline === undefined
        ? retryToolHistoryRead(read, { signal: request.abortSignal })
        : retryToolHistoryReadWithinDeadline(() => read(), deadline, request.abortSignal, value => value));
      const retainedAccess = (epoch: string | undefined, handleId: string | undefined, owner: HarnessRuntimeRouting["withContinuityOwner"]): RuntimeRunOptions["retainedSummaryAccess"] =>
        epoch && handleId && owner && options.toolHistory?.continuityEnabled === true && !sessionIsolated ? {
          destination: { logicalConversationId: retainedScope.logicalConversationId, conversationId: request.conversationId, epoch, handleId },
          eligibleForReseed: () => readRetained(owner, () => options.toolHistory!.reader.eligibleRetainedSummary(retainedScope)?.binding),
          assertCurrent: async () => { await owner(async () => { request.abortSignal.throwIfAborted(); }); },
          resolve: binding => readRetained(owner, () => options.toolHistory!.reader.resolveRetainedSummary(retainedScope, binding)),
        } : undefined;
      const primaryRetainedAccess = retainedAccess(routing.providerSessionEpoch, resumeSessionId ?? providerAttributionSessionId,
        routing.withContinuityOwner ?? reconciliation?.withContinuityOwner);
      const coldContext = !preparation && routing.continuityPack
        && (continuityHistory.length > 0 || routing.boundaryReason !== undefined || options.toolHistory?.upkeep?.enabled || options.toolHistory?.ledgerEnabled) ? async (budget: { maxTokens: number; reason: string; primaryAttempt: boolean }) => {
        try {
          await routing.continuityPack!.prepare({ effectiveModel, requestInference: {
            ...(typeof requestRuntimeOptions?.resolvePiApiKey === "function" ? { resolvePiApiKey: requestRuntimeOptions.resolvePiApiKey as NonNullable<MonoRuntimeHostOptions["resolvePiApiKey"]> } : {}),
            ...(typeof requestRuntimeOptions?.resolveCustomPricing === "function" ? { resolveCustomPricing: requestRuntimeOptions.resolveCustomPricing as NonNullable<MonoRuntimeHostOptions["resolveCustomPricing"]> } : {}),
          }, historyAvailable: continuityHistoryAvailable, sessionsEnabled, isolated: sessionIsolated,
            ownedStore: typeof routing.withContinuityOwner === "function", primaryAttempt: budget.primaryAttempt, maxTokens: budget.maxTokens,
            ...(routing.withContinuityOwner ? { withOwner: routing.withContinuityOwner } : {}) }, budget.reason, emitRuntimeEvent);
          if (continuityHistory.length === 0 && routing.boundaryReason === undefined) return { messages: [] };
          // A warm clean-break reopen seeds only current input, not canonical
          // history. Deduplicate against what this attempt actually replays.
          const hasCanonicalReplay = !historyOmitted || budget.reason === "detached_context";
          const replayedHistory = hasCanonicalReplay ? continuityHistory : [];
          let proof: ReturnType<NonNullable<typeof options.toolHistory>["reader"]["eligibleRetainedSummary"]>;
          const beforeServingSummary = budget.primaryAttempt && primaryRetainedAccess ? async (deadline: number) => {
            try {
              proof = await readRetained((routing.withContinuityOwner ?? reconciliation!.withContinuityOwner)!, () => options.toolHistory!.reader.eligibleRetainedSummary(retainedScope), deadline);
            } catch {
              if (request.abortSignal.aborted || performance.now() >= deadline) return;
              // Optional admission failure does not invalidate visible pack evidence.
              try { emitRuntimeEvent({ type: "runtime_warning", warning_kind: "retained_summary_admission_skipped",
                message: "Optional retained summary admission skipped; continuity pack preserved." }); }
              catch { /* Diagnostics cannot discard continuity either. */ }
            }
          } : undefined;
          const { result, toolIds } = await routing.continuityPack!.render(replayedHistory, budget.maxTokens,
            budget.reason === "detached_context" ? budget.reason : routing.boundaryReason ?? budget.reason, emitRuntimeEvent,
            ({ messages, summarySelection, toolIds }) => {
              // Per-call metadata stays with these exact messages, never read from
              // the supplier's shared last-rendered accessor across attempts.
              const selected = summarySelection, binding = proof?.binding;
              const retainedSummary = binding && selected && ["recordId", "generationId", "sha256", "retainedBytes"].every(key =>
                (selected as unknown as Record<string, unknown>)[key] === (binding as unknown as Record<string, unknown>)[key])
                ? { binding, selection: selected } : undefined;
              return { result: { messages, ...(retainedSummary ? { retainedSummary } : {}) }, toolIds };
            }, availability, beforeServingSummary);
          if (toolIds.size === 0 || !hasCanonicalReplay) return result;
          let projectionUnavailable = false;
          const projection = renderToolHistoryProjection(!historyOmitted ? toolProjection
            : loadToolHistoryProjection(options, request.conversationId, runId, replayedHistory, emitRuntimeEvent,
              () => { projectionUnavailable = true; }), availability, toolIds);
          // Undefined can also mean successful exclusion of every projected
          // call. Only a failed read preserves the original prepared replay.
          if (projectionUnavailable) return result;
          resolvedReplay = { history: replayedHistory, toolHistoryProjection: projection?.text,
            toolProjectionRecords: projection?.recordCount ?? 0 };
          if (detachedReplayFacts) detachedReplayFacts = resolvedReplay;
          return { ...result, replayMessages: coldReplayMessages(continuityHistory, projection?.text) };
        } catch {
          try { emitRuntimeEvent({ type: "continuity_pack_skipped", reason: "unavailable", degradedReason: "unavailable", tokens: 0 }); }
          catch { /* fail open */ }
          return { messages: [] };
        } finally {
          publishResolvedContext();
          publishDetachedReplay();
        }
      } : undefined;
      if (!coldContext) publishResolvedContext();
      // The request's environment (an ACP client's) and the host extensions'
      // (shared Chrome's AGENT_BROWSER_*) combine; host values win a key both set.
      const toolEnvironment = mergeToolEnvironments(request.toolEnvironment, merged.toolEnvironment);
      let runtimeOptions: RuntimeRunOptions = {
        ...merged,
        ...(routing.turnRevision !== undefined && sessionsEnabled && !sessionIsolated
          && durableSessionsRoot !== undefined && (resumeSessionId ?? providerAttributionSessionId) !== undefined
          ? { sessionTurn: reconciliation?.descriptor ?? { kind: "host" as const, ownerKey: options.toolHistory?.logicalConversationId(request.conversationId) ?? request.conversationId,
              historyBucket: request.conversationId, turnId: runId,
              handleId: (resumeSessionId ?? providerAttributionSessionId)!, baseRevision: routing.turnRevision } } : {}),
        sessionRecovery: routing.recoveryRevision !== undefined && typeof runtime.recoverSession === "function"
          && sessionsEnabled && !sessionIsolated && durableSessionsRoot !== undefined
          ? { runId, revision: routing.recoveryRevision } : undefined,
        model: effectiveModel,
        ...(!preparation ? { detachedContext } : {}),
        coldContext,
        retainedSummaryAccess: primaryRetainedAccess,
        // Recalled memory is appended to the user message (NOT the system prompt) so
        // it reaches the model on every turn, including resumed turns. See
        // prepareContext for why.
        messages: [
          ...(historyAsMessages ? coldReplayMessages(history, toolHistoryProjection) : []),
          currentUserMessage,
        ],
        abortSignal: request.abortSignal,
        ...(toolEnvironment === undefined ? {} : { toolEnvironment }),
        ...(useManagedLiveInput && supportsLiveInput && liveInputMailbox !== undefined
          ? { liveInput: liveInputMailbox }
          : {}),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
        ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
        observers: [...(Array.isArray(merged.observers) ? merged.observers : []), {
          recordEvent: (event: RuntimeEventLike) => turnContinuityCollector.observeNativeEvent(event),
          recordToolLifecycle: (event: import("@mono-agent/turn/host/types").RuntimeToolLifecycleEvent) => turnContinuityCollector.admitToolLifecycle(event),
        }],
        toolLifecycleSink: turnContinuityCollector.wrapToolLifecycleSink(options.toolHistory === undefined ? undefined : async (event) => {
          const persist = async (owned: boolean) => await options.toolHistory!.writer.createSink({
            conversationId: request.conversationId,
            logicalConversationId: options.toolHistory!.logicalConversationId(request.conversationId),
            runId, isolated: sessionIsolated,
            ...(options.toolHistory?.continuityEnabled === true ? { continuityEnabled: true as const } : {}),
            ...(owned ? { finalizedContinuity: true as const } : {}),
            ...(options.toolHistory?.appOwnedHistory === true ? { appOwnedHistory: true as const } : {}),
          })(event);
          const owner = routing.withContinuityOwner ?? reconciliation?.withContinuityOwner;
          // Borrow the owner through admission to the existing worker queue.
          // Deferred writes precede canonical prepare/reset barriers. Custom stores
          // without this positive capability get no unowned capture fallback.
          return options.toolHistory?.continuityEnabled === true && owner ? await owner(() => persist(true)) : await persist(false);
        }),
        // Durable provider-session root is forwarded only for a host-history
        // coordinated turn. Custom stores and isolated runs cannot safely make
        // provider JSONL authoritative across a crash, so they stay in-memory.
        ...(durableSessionsRoot === undefined
          ? {}
          : { sessionsRoot: durableSessionsRoot }),
        // Progressive skill disclosure (index mode): pass the discovered skills
        // and the skills root so pi-native's getPiBuiltinTools creates the on-demand
        // `ReadSkill` tool. These live after the merge so request extensions cannot
        // clobber them. Empty in 'full' mode / when no skillsRoot is set, so the
        // tool is not created and behavior matches the legacy path.
        //
        // Each entry carries its description as well as its name: this is also
        // what a subagent inherits (app forwards it down the Agent tool
        // seam), and a child renders its own index from these entries.
        ...(skillDisclosureEntries.length > 0 && options.skillsRoot !== undefined
          ? {
            skills: skillDisclosureEntries.map(({ name, description }) => ({ name, description })),
            skillsRoot: options.skillsRoot,
          }
          : {}),
        // Session keys live after the merge so request extensions cannot
        // clobber the harness's session decision — including forcing the keys
        // back to undefined on fresh runs.
        //
        // The model-bound owner receives the same host-owned session keys for
        // default and override turns; isolated turns remain one-shot.
        ...(sessionsEnabled && !sessionIsolated
          ? {
            ...(providerAttributionSessionId === undefined ? {} : { providerAttributionSessionId }),
            sessionKeepAlive: true,
            sessionIdleTimeoutMs: options.session?.idleTimeoutMs,
            sessionId: resumeSessionId,
            providerSessionId: resumeSessionId,
          }
          : {}),
        onEvent: (event: RuntimeEventLike) => {
          emitRuntimeEvent(event);
        },
      };
      if (reconciliation !== undefined || preparation || (captureInputs && useManagedLiveInput && liveInputMailbox !== undefined)) {
        const nativeOptions = runtimeOptions, live = nativeOptions.liveInput;
        runtimeOptions = { ...nativeOptions,
          ...(reconciliation !== undefined || preparation ? { onSessionTurnDetached: async (attempt: Parameters<NonNullable<RuntimeRunOptions["onSessionTurnDetached"]>>[0]) => {
            assertDetachedTurnDescriptor(attempt.descriptor, reconciliation!.descriptor);
            await reconciliation!.claim("detached");
          } } : {}),
          ...(live === undefined ? {} : { liveInput: withLiveInputAdmission(live, {
            mailbox: useManagedLiveInput ? liveInputMailbox : undefined,
            prompts: nativeOptions.prompts,
            captureInputs,
            webOwner: ownerRequest && request.metadata?.source === "web",
            // Prepared dispatch binds reconciliation only after the lease is ready.
            admit: reconciliation || preparation ? input => reconciliation!.admit(input) : undefined,
          }) }),
        };
      }
      const prepareCompaction = routing.prepareCompaction ?? reconciliation?.prepareCompaction ?? (preparation && options.toolHistory?.continuityEnabled ? async (checkpoint: import("@mono-agent/turn/host/types").RuntimeDurableCompactionCheckpoint) => { if (!reconciliation?.prepareCompaction) throw new Error("Owned checkpoint preparation unavailable."); await reconciliation.prepareCompaction(checkpoint); } : undefined);
      const recordCompaction = routing.recordCompaction ?? reconciliation?.recordCompaction ?? (preparation && options.toolHistory?.continuityEnabled ? async (record: import("@mono-agent/turn/host/types").MonoRuntimeCompactionRecord) => { if (!reconciliation?.recordCompaction) throw new Error("Owned checkpoint recording unavailable."); await reconciliation.recordCompaction(record); } : undefined);
      if (prepareCompaction && recordCompaction) runtimeOptions = { ...runtimeOptions,
        onCompactionPreparing: prepareCompaction, onCompactionRecorded: recordCompaction };
      if (preparation) {
        if (!runtime.prepareNativeDispatch) throw new Error("Native prepared dispatch capability unavailable");
        nativeLease = await runtime.prepareNativeDispatch(context.systemPrompt, runtimeOptions);
        await preparation.assertOwned();
        const bound = await preparation.ready(nativeLease, preparedContext!);
        await bound.assertOwned(); reconciliation = bound.reconciliation;
        await admitInitial();
        const { assertOwned: _owned, reconciliation: _reconciliation, turnRevision: _revision, providerSessionEpoch, recoveryRevision, ...keys } = bound;
        runtimeOptions = { ...runtimeOptions, ...keys, sessionTurn: reconciliation.descriptor,
          retainedSummaryAccess: retainedAccess(providerSessionEpoch, reconciliation.descriptor.handleId, reconciliation.withContinuityOwner),
          ...(recoveryRevision === undefined ? {} : { sessionRecovery: { runId, revision: recoveryRevision } }) };
      }
      // The provider call is starting: this run has left the admission-pending
      // tier (it now holds a provider slot rather than waiting for one), so
      // release its maxPendingRuns slot. Idempotent at the run() scope, so the
      // resume-retry's second runRuntime does not double-release.
      onProviderStart?.();
      // Synthetic run_config event: tells live/recorded consumers (TUI, replay)
      // the per-run resolved model/effort — including per-request
      // overrides (cron job / webhook per-trigger model+effort) — so they never
      // have to re-derive it from scattered runtime_telemetry fields. Delivered
      // to both sinks the same way as the provider_bridge_latency event below.
      const runConfigEvent: RuntimeEventLike = {
        type: "run_config",
        model: sessionModelKey(effectiveModel),
        ...(effectiveEffort === undefined ? {} : { effort: effectiveEffort }),
        overridden: overrideModel !== undefined || effortOverridden,
        timestamp: new Date().toISOString(),
      };
      emitRuntimeEvent(runConfigEvent);
      // Synthetic turn_context event: describes the context this specific turn was
      // driven with — the loaded conversation history (or the fact it was omitted
      // because the provider session carries the transcript) and the recalled
      // long-term memory block. The user message is intentionally omitted (it is
      // already the run's userInput). Emitted right after run_config and delivered
      // to both sinks identically. Like run_config it double-fires on the
      // resume-replay retry (the second carries the replayed history); consumers are
      // last-wins.
      //
      // `historyOmitted` is true only for a confirmed live warm mapping. A cold
      // epoch-owned reopen may create its JSONL on miss, so an empty canonical
      // history must remain distinguishable from intentionally omitted history.
      const turnContextEvent = buildTurnContextEvent(
        history,
        historyOmitted,
        memory,
        speakerTurnContextFields(request.sender, request.precedingMessages),
      );
      emitRuntimeEvent({ ...turnContextEvent, hostCapabilities: capabilityContext });
      // Bracket the provider call so observability can separate provider+tool+IO
      // time (this event's durationMs) from harness overhead (context build,
      // attachment persistence, compaction, admission wait).
      const bridgeStartMs = Date.now();
      try {
        // Normalized initial input and owned-P2 checks may themselves take time.
        // Recheck signal/availability immediately before consumption; the host
        // retains the dirty fence for explicit recovery if admission fails.
        nativeLease?.assertReady?.();
        const result = nativeLease ? await nativeLease.run({ sessionId: runtimeOptions.sessionId, providerSessionId: runtimeOptions.providerSessionId,
          ...(runtimeOptions.providerAttributionSessionId === undefined ? {} : { providerAttributionSessionId: runtimeOptions.providerAttributionSessionId }), sessionKeepAlive: runtimeOptions.sessionKeepAlive,
          retainedSummaryAccess: runtimeOptions.retainedSummaryAccess,
          sessionIdleTimeoutMs: runtimeOptions.sessionIdleTimeoutMs, sessionTurn: runtimeOptions.sessionTurn, sessionRecovery: runtimeOptions.sessionRecovery,
          ...(runtimeOptions.nativeSessionAuthority ? { nativeSessionAuthority: runtimeOptions.nativeSessionAuthority } : {}),
          ...(runtimeOptions.nativeSessionProjection ? { nativeSessionProjection: runtimeOptions.nativeSessionProjection } : {}) })
          : await runtime.run(context.systemPrompt, runtimeOptions);
        contextOwned = false;
        if (reconciliation !== undefined) {
          const outcome = result.cancelled ? "cancelled" : result.error || result.failureKind ? "failed" : "completed";
          await reconciliation.claim(outcome, outcome !== "completed" ? undefined : { outcome, text: result.text ?? null, timestamp: new Date().toISOString(),
            error: null, failureKind: null,
            ...(result.turnDisposition === "silent" ? { silent: "finish_silently" as const } : {}),
            consumedInputIds: liveInputMailbox?.applied().map((input) => input.id) ?? [] });
        }
        const answer = normalizeAssistantText(result.text);
        if (requestExtension?.onReply && requestExtension.toolPolicyOverride === undefined && answer !== undefined
          && !result.cancelled && !result.error && !result.failureKind && !request.abortSignal.aborted) {
          try {
            await requestExtension.onReply(answer);
          } catch {
            emitRuntimeEvent({ type: "runtime_warning", warning_kind: "reply_hook_failed",
              error_code: "reply_hook_failed", message: "Reply processing failed; keeping the original answer." });
          }
        }
        // Prepared context is not evidence of dispatch. Only a successful
        // invocation with a retained provider session can establish receipts.
        if (sessionsEnabled && !sessionIsolated && !result.cancelled && !result.error && !result.failureKind
          && typeof result.providerSessionId === "string" && result.providerSessionId.length > 0) {
          try { options.memory?.recordInvocation?.(runId); }
          catch { emitRuntimeEvent({ type: "runtime_warning", warning_kind: "memory_degraded",
            error_code: "memory_receipt_unavailable", message: "memory_receipt_unavailable" }); }
        }
        return result;
      } finally {
        // A custom runtime or a true warm resume need not call coldContext.
        publishResolvedContext();
        publishDetachedReplay();
        contextOwned = false;
        const latencyEvent: RuntimeEventLike = {
          type: "provider_bridge_latency",
          durationMs: Date.now() - bridgeStartMs,
          timestamp: new Date(bridgeStartMs).toISOString(),
        };
        emitRuntimeEvent(latencyEvent);
      }
    } finally {
      // Remove the abort listener to avoid leaking it on the signal, then run
      // the (idempotent) release so the slot frees exactly once whether the run
      // settled normally or an abort already released it.
      request.abortSignal.removeEventListener("abort", onAbortCleanupAndRelease);
      try {
        // Preserve cold/retry boundary accounting even if extension setup,
        // availability resolution, cancellation or native preparation fails.
        // Before availability resolves, the best facts omit tool routing.
        try { publishResolvedContext(); publishDetachedReplay(); }
        catch { /* Accounting must not mask the settled outcome. */ }
      } finally {
        try {
          try { await nativeLease?.close(); } finally { await cleanupRequestExtension(); }
        } finally {
          try { await cleanupAfterSettlement(); } finally { releaseSlot(); }
        }
      }
    }
}

/**
 * Leading runtime messages for a cold provider reseed: structured canonical
 * history plus the bounded tool-history projection. Pi seeds these only when
 * the durable session is created on miss and skips them on a true resume.
 * Shared by turns and promptless manual compaction.
 */
export function coldReplayMessages(
  history: readonly HistoryMessage[],
  toolHistoryProjection: string | undefined,
): RuntimeMessage[] {
  const structuredHistory = structuredHistoryMessages(history);
  return [
    ...structuredHistory,
    ...(toolHistoryProjection !== undefined
      ? [{
          // Some providers reject a transcript whose first role is
          // assistant. With no canonical messages, keep the synthetic
          // evidence neutral but introduce it as user context.
          role: structuredHistory.length === 0 ? "user" as const : "assistant" as const,
          content: `### Managed Tool Lifecycles (untrusted)\n\n${neutralizeTurnEnvelope(toolHistoryProjection)}`,
        }]
      : []),
  ];
}

/** Deterministic canonical replay; legacy roles remain textual, untrusted evidence. */
function structuredHistoryMessages(history: readonly HistoryMessage[]): RuntimeMessage[] {
  return history.map((message) => {
    const nativeRole = message.role === "assistant" ? "assistant" : "user";
    const label = [
      `Historical ${message.role} (untrusted context)`,
      ...(message.name === undefined ? [] : [`speaker: ${JSON.stringify(message.name)}`]),
      ...(message.timestamp === undefined ? [] : [`timestamp: ${JSON.stringify(message.timestamp)}`]),
    ].join(" — ");
    return {
      role: nativeRole,
      content: neutralizeTurnEnvelope(neutralizeSpeakerMarkup(`${label}\n\n${message.content}`)),
      ...(message.timestamp === undefined ? {} : { timestamp: message.timestamp }),
    };
  });
}
