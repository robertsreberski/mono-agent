import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimePromptOverrides } from "../contracts/policy.js";
import type { RuntimeSubagentRunRequest, NativePreparedDispatch } from "../contracts/runtime.js";
import { assertNoRetiredRunOptions } from "./retired-options.js";
// Top-level runtime factory.
//
// `createRuntime(host)` is the ergonomic entry point for hosts. It binds the
// host integration callbacks (pricing, persistence, credentials), builds a
// per-instance `ToolContext` (tools/shared/tool-context.js) that this
// runtime instance threads to every bridge call via `options.toolContext`
// instead of a process-global, and returns a `.run(systemPrompt, options)`
// method that resolves the Pi provider bridge based on `options.model`.
//
// The runtime registry lazily imports the Pi implementation only when a run
// selects it. Hosts that need finer control can keep using the named exports
// directly.
//
// Return shape from `.run()`:
//   { text, structuredResult, structuredResultSource, events, usage,
//     durationMs, numTurns, model, effort, sdk, cancelled, error,
//     errorDetails, failureKind, providerSessionId, runtimeWarnings,
//     diagnostics }
//
// `text` is the raw assistant text. `structuredResult` is whatever JSON the
// agent returned via the configured outputSchema (undefined when no schema
// was supplied). Hosts that want a domain-specific contract (for example,
// a product-specific result object,
// task envelopes, etc.) parse it themselves.

// @ts-check

import { assertEngineTurnModelRef } from "../execution/pi/model-ref.js";
import { createObserverHub } from "../telemetry/observer.js";
import {
  disposeAllProviderSessions,
  disposeProviderSession,
  invalidateProviderSession,
  refreshProviderSession,
  syncProviderSession,
} from "./session-fanout.js";
import { createToolContext, updateToolContext } from "../tools/shared/tool-context.js";
import { resolveRuntimeBrand } from "../runtime-brand.js";
import { recoverDurableNativeSession, reconcileNativeSessionTurn, retireDurableNativeSession } from "../engine/session-lifecycle.js";
import { salvageDurableNativeSession } from "../engine/session-salvage.js";
import { instrumentLiveInputAppliedEvents } from "./live-input-events.js";
import { createToolLifecycleEventGate } from "./tool-lifecycle.js";
import { formatBudgetSnapshot } from "./turn-budget.js";
import { snapshotNativeDispatchOptions } from "../execution/pi/prepared-dispatch.js";
import { createWebSearchRunState } from "../tools/web/web-search-state.js";

// Host-integration callbacks bound onto every request. This list is the runtime
// host-default half of `RuntimeRequest` in contracts/runtime.js. Every entry must be
// admitted either by RuntimeRunOptions itself or by its host-option Pick.
const HOST_KEYS = [
  "resolveCustomPricing",
  "resolvePiApiKey",
  "persistArtifact",
  "onCompactionRecorded",
  "onToolApprovalRequest",
  "toolRiskTiers",
  "approvalDefaultRiskTier",
  "approvalTimeoutMs",
  "approvalAlwaysAllowTools",
];

const TOOL_RUNTIME_KEYS = [
  "workspace",
  "repoRoot",
  "additionalReadRoots",
  "additionalWriteRoots",
  "ripgrepPath",
  "qaOutputDir",
  "sandboxPolicy",
  "sandboxEngine",
  "sandbox",
];

function pickDefined(source: { [x: string]: any; }, keys: string[]): { [x: string]: any; } {
  const out: Record<string, any> = {};
  for (const key of keys) {
    if (source && source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

/**
 * Select recognized keys that are present even when their value is undefined.
 * `configureTools` uses this variant so callers can explicitly clear state
 * held by the long-lived per-instance ToolContext.
 */
function pickPresent(source: { [x: string]: any; }, keys: string[]): { [x: string]: any; } {
  const out: Record<string, any> = {};
  for (const key of keys) {
    if (source && key in source) out[key] = source[key];
  }
  return out;
}

const PROMPT_OVERRIDE_KEYS = ["structuredOutputInstruction", "structuredOutputFinalization", "emptyReplyFinalization", "liveInputGuidance"];

/**
 * Per-field merge of the prompt overrides: a run-level override wins over the
 * host-level default wins over the bridge's built-in default (an absent field
 * leaves the bridge on its built-in string). Kept out of the `...hostDefaults,
 * ...options` spread so a run that overrides ONE prompt does not drop the host's
 * other prompt defaults (an object-replacing spread would).
 */
function resolvePrompts(hostPrompts?: RuntimePromptOverrides, runPrompts?: RuntimePromptOverrides): RuntimePromptOverrides | undefined {
  if (!hostPrompts && !runPrompts) return undefined;
  const merged: Record<string, any> = {};
  for (const key of PROMPT_OVERRIDE_KEYS) {
    const value = ((runPrompts) as any)?.[key] ?? ((hostPrompts) as any)?.[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

const toolRosterScope = new AsyncLocalStorage<(names: readonly string[]) => void>();

/** Host-only, request-scoped observation. It also works when the native runtime
 * is shared by channels; the ordinary parent-turn gate still owns emission. */
export function observeMonoToolRosterDuring<T>(observe: (names: readonly string[]) => void, run: () => T): T {
  return toolRosterScope.run(observe, run);
}

export function createRuntime(host: TurnHostOptions = {}): AgentRuntimeInstance {
  const hostDefaults = pickDefined(host, HOST_KEYS);
  const toolRuntime = pickDefined(host, TOOL_RUNTIME_KEYS);
  const runtimeBrand = resolveRuntimeBrand(host.runtimeBrand);
  const hostObservers = Array.isArray(host.observers) ? host.observers.slice() : [];
  // Per-instance tool context, built once and threaded to every bridge via
  // `options.toolContext` (below). It replaces the former global side effect:
  // two runtimes in one process now keep independent workspace/brand/sandbox
  // config instead of clobbering a shared singleton. `configureTools` mutates
  // THIS object so later runs of this instance observe the update.
  const toolContext = createToolContext({ ...toolRuntime, runtimeBrand, localPermissionHelp: host.localPermissionHelp });

  let self: any;

  /** The child's prompt behind one concise as-of budget snapshot, when it has a budget. */
  const withBudgetSnapshot = (request: any): string => {
    const snapshot = formatBudgetSnapshot(request.turnBudget, { maxTurns: request.maxTurns, now: Date.now() });
    return snapshot === undefined ? request.prompt : `${snapshot}\n\n${request.prompt}`;
  };
  /**
   * Kernel fallback for `subagents.run`, so the `Agent` built-in works from a
   * bare `createRuntime` with no host wiring. Hosts replace it to route child
   * turns through their own runtime (fallback chain, retries, recording).
   *
   * Scope of the guarantee, precisely: this fallback rebuilds the child bag with
   * stripped session/steering state, but a HOST-SUPPLIED `run` is installed
   * verbatim and is a privileged seam — it is responsible for its own session
   * isolation. Recursion is blocked independently of the callback: the `Agent`
   * tool stamps `depth + 1` into every descriptor it hands out, and
   * `getPiBuiltinTools` refuses to register the tool at depth >= 1, so a custom
   * callback cannot produce a grandchild even if it ignores the rest.
   */
  const defaultSubagentRun = async (request: any) => {
    // Only the app host can launch the Antigravity CLI; never run such a profile here instead.
    if (request.definition?.choicePolicy) throw new Error("Explicit subagent choices require the mono-agent app host.");
    if (request.definition?.antigravity) throw new Error(`Subagent "${String(request.definition.name)}" runs in Antigravity CLI, which needs the mono-agent app host.`);
    return defaultNativeSubagentRun(request);
  };
  const defaultNativeSubagentRun = async (request: any) => self.run(request.systemPrompt, {
    // The tool merges call-time overrides into the definition; otherwise inherit.
    model: request.definition?.model ?? request.model,
    // A child must never be less confined than its parent. The policy is a
    // per-run option, not a host key, so without forwarding it the child would
    // run with no sandbox at all — and its default tools include WebFetch and
    // WebSearch, so even a read-only profile could bypass network policy.
    ...(request.sandboxPolicy === undefined ? {} : { sandboxPolicy: request.sandboxPolicy }),
    ...(request.sandboxEngine === undefined ? {} : { sandboxEngine: request.sandboxEngine }),
    // The parent's disclosed skills, for the same reason: they are a per-run
    // option, so a child that does not receive them has no ReadSkill tool and no
    // index, and must rediscover by trial and error what its parent could look
    // up. A host-supplied `run` may gate this; the default has no route or deny
    // list of its own to consult, so it forwards what it was given.
    ...(request.skills === undefined ? {} : { skills: request.skills }),
    ...(request.skillsRoot === undefined ? {} : { skillsRoot: request.skillsRoot }),
    ...(request.toolEnvironment === undefined ? {} : { toolEnvironment: request.toolEnvironment }),
    ...(request.webSearchConfig === undefined ? {} : { webSearchConfig: request.webSearchConfig }),
    ...(request.webRequestCoordinator === undefined ? {} : { webRequestCoordinator: request.webRequestCoordinator }),
    ...(request.webFetchConfig === undefined ? {} : { webFetchConfig: request.webFetchConfig }),
    ...(request.webBrowserCommandResolver === undefined ? {} : { webBrowserCommandResolver: request.webBrowserCommandResolver }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    // A profile that pins effort — declared or authored at call time — means it
    // on this path too; dropping it would silently run the child at the
    // parent's level while reporting the profile's.
    effort: request.definition?.effort ?? request.effort,
    messages: [{ role: "user", content: withBudgetSnapshot(request) }],
    maxTurns: request.maxTurns,
    // Informational limits only: the snapshot above plus sparse request-only
    // refresh notes. A host-supplied run renders its own envelope instead.
    ...(request.turnBudget === undefined ? {} : { turnBudget: request.turnBudget }),
    allowedTools: request.definition?.allowedTools,
    disallowedTools: request.definition?.disallowedTools,
    mcpServers: request.definition?.mcpServers ?? {},
    abortSignal: request.abortSignal,
    onEvent: request.onEvent,
    subagents: { depth: (request.depth ?? 1) },
  });

  const executeRequest = async (systemPrompt: string, options: Partial<RuntimeRunOptions> = {}, prepare: boolean = false) => {
    if (Object.hasOwn(options, "settings")) {
      throw new Error("runOptions.settings was removed; pass typed toolLimits and compaction instead.");
    }
    assertNoRetiredRunOptions(options);
    if (!options.model) throw new Error("createRuntime.run requires options.model");
    const capturedToolContext = prepare ? snapshotNativeDispatchOptions({ toolContext }).toolContext : toolContext;
    const webSearchState = createWebSearchRunState(options.webSearchConfig, options.webSearchState);
    assertEngineTurnModelRef(options.model);
    const { engineTurnAdapter: bridge, preparePiNativeDispatch } = await import("../execution/pi/run.js");
    const callObservers = Array.isArray(options.observers) ? options.observers : [];
    const hub = createObserverHub({
      observers: [...hostObservers, ...callObservers],
    });
    const lifecycleGate = createToolLifecycleEventGate({
      sink: options.toolLifecycleSink,
      // Observer delivery keeps the runtime's synchronous contract. Only the
      // client-facing lifecycle event waits for its serialized persistence.
      onObserve: (event: any) => hub.emit(event),
      onLifecycleAdmitted: (event: any) => hub.recordToolLifecycle(event),
      onEvent: options.onEvent,
      abortSignal: options.abortSignal,
    } as Parameters<typeof createToolLifecycleEventGate>[0]);
    const liveInput = instrumentLiveInputAppliedEvents(options.liveInput, lifecycleGate.emit);
    const prompts = resolvePrompts(host.prompts, options.prompts);
    // A request-scoped environment must never mutate the long-lived runtime's
    // shared ToolContext. Clone only for this call, preserving configureTools
    // updates while keeping credentials isolated between concurrent turns.
    const runToolContext = options.toolEnvironment === undefined
      ? capturedToolContext
      : { ...capturedToolContext, toolEnvironment: options.toolEnvironment };
    // Default the nested-run callback so the Agent built-in is usable without
    // host wiring; the depth field is left exactly as the caller set it, since
    // defaultSubagentRun is what increments it for the child.
    const subagents = options.subagents === undefined
      ? undefined
      : {
          ...options.subagents,
          run: options.subagents.run ?? ((request: RuntimeSubagentRunRequest) => defaultSubagentRun({
            ...request,
            ...(options.webSearchConfig === undefined ? {} : { webSearchConfig: options.webSearchConfig }),
            ...(options.webRequestCoordinator === undefined ? {} : { webRequestCoordinator: options.webRequestCoordinator }),
            ...(options.webFetchConfig === undefined ? {} : { webFetchConfig: options.webFetchConfig }),
            ...(options.webBrowserCommandResolver === undefined ? {} : { webBrowserCommandResolver: options.webBrowserCommandResolver }),
          })),
        };
    const { onCompactionRecorded: ownedRecorder, ...requestOptions } = options;
    delete (requestOptions as Record<string, unknown>).continuityRecording;
    const request = {
        ...hostDefaults,
        ...requestOptions,
        ...(ownedRecorder === undefined ? {} : { ...(options.onCompactionPreparing === undefined ? {} : { continuityRecording: true as const }),
          onCompactionRecorded: async (record: Parameters<NonNullable<TurnHostOptions["onCompactionRecorded"]>>[0]) => {
            try { await ownedRecorder(record); }
            finally { if (hostDefaults.onCompactionRecorded !== ownedRecorder) await hostDefaults.onCompactionRecorded?.(record); }
          } }),
        webSearchState,
        ...(subagents === undefined ? {} : { subagents }),
        // `...options` alone doesn't carry the `options.model` narrowing above
        // (spread reads the parameter's declared — Partial — type); re-assert
        // the already-validated model so the request satisfies RuntimeRequest.
        model: options.model,
        runtimeBrand,
        toolContext: runToolContext,
        observerHub: hub,
        onEvent: lifecycleGate.emit,
        // Observe only ordinary parent loadouts, never a provider/access probe,
        // child turn or no-tools continuation. Requests cannot inject the hook.
        observeToolRoster: !options.manualCompaction && !options.providerCheckMaxTokens && !options.subagents?.depth
          && options.allowedTools?.length !== 0 ? toolRosterScope.getStore() ?? host.observeToolRoster : undefined,
        // The host gate is the sole persistence owner. Provider subscribe
        // callbacks are synchronous and must never await the storage sink.
        toolLifecycleSink: undefined,
        ...(liveInput === undefined ? {} : { liveInput }),
        // Merged AFTER the spreads so the per-field run>host>default precedence
        // wins over either bag's whole-object `prompts`.
        ...(prompts === undefined ? {} : { prompts }),
    };
 let flushed: Promise<void>;
    const flush = () => flushed ??= (async () => { await lifecycleGate.flush(); await hub.flush(); })();
    if (prepare) {
      try {
        return await preparePiNativeDispatch(systemPrompt, request, flush);
      } catch (error) { await flush(); throw error; }
    }
    try { return await bridge.execute(systemPrompt, request); }
    finally { await flush(); }
  };

  self = {
    /**
     * @param [options] Optional only so the
     *   `options.model` guard below can throw a descriptive error; every
     *   real caller must supply a model (see AgentRuntimeInstance.run).
     */
    run: (systemPrompt: string, options?: Partial<RuntimeRunOptions>): Promise<RuntimeResult> => ((executeRequest(systemPrompt, options)) as Promise<RuntimeResult>),
    prepareNativeDispatch: (systemPrompt: any, options: any) => (
      (executeRequest(systemPrompt, snapshotNativeDispatchOptions(options), true)) as Promise<NativePreparedDispatch>),
    configureTools(next: TurnToolOptions = {}) {
      updateToolContext(toolContext, pickPresent(next, TOOL_RUNTIME_KEYS));
    },
    sessionTurnReconciliation: "v1",
    async reconcileSessionTurn(request: any) { return reconcileNativeSessionTurn(request); },
    async recoverSession(receipt: any, context: any) {
      return recoverDurableNativeSession(receipt, context);
    },
    async syncSession(providerSessionId: any) {
      return syncProviderSession(providerSessionId);
    },
    async refreshSession(providerSessionId: any) {
      return refreshProviderSession(providerSessionId);
    },
    async salvageDurableSession(providerSessionId: any, sessionsRoot: any) {
      return salvageDurableNativeSession(providerSessionId, sessionsRoot);
    },
    async retireDurableSession(providerSessionId: any, sessionsRoot: any, deletionOptions: any) {
      return deletionOptions === undefined ? retireDurableNativeSession(providerSessionId, sessionsRoot)
        : retireDurableNativeSession(providerSessionId, sessionsRoot, deletionOptions);
    },
    async disposeSession(providerSessionId: any) {
      return disposeProviderSession(providerSessionId);
    },
    async invalidateSession(providerSessionId: any) {
      return invalidateProviderSession(providerSessionId);
    },
    async disposeAllSessions() {
      return disposeAllProviderSessions();
    },
  };

  return self;
}

export type TurnHostOptions = import("../contracts/runtime.js").TurnHostOptions;
export type TurnToolOptions = import("../contracts/runtime.js").TurnToolOptions;
export type AgentRuntimeInstance = import("../contracts/runtime.js").AgentRuntimeInstance;
export type RuntimeRunOptions = import("../contracts/runtime.js").RuntimeRunOptions;
export type RuntimeResult = import("../contracts/runtime.js").RuntimeResult;
