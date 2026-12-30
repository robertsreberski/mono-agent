import { createHash } from "node:crypto";
import type { RuntimeSubagentActivityEvent, RuntimeSubagentIdentity } from "../../contracts/events.js";
import { SUBAGENT_CAPABILITIES, type SubagentHarness } from "@mono-agent/contracts";
import type { RuntimeSubagentsOptions, RuntimeSubagentInstance, RuntimeSubagentRunResult, RuntimeSubagentProgressEvent } from "../../contracts/runtime.js";
import { attachOperatorThought, operatorThought, attachOperatorToolPreview, operatorToolPreview } from "./operator-preview.js";
type Activity = RuntimeSubagentActivityEvent & {
  name: string;
  subagent: RuntimeSubagentIdentity & { runner?: SubagentHarness; pricedAs?: string; reasoning?: number };
};
type ChildEvent = Activity | { type: "runtime_warning"; subagentId: string };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function reportedTokens(usage: { input: number; output: number; cacheRead: number; cacheWrite: number }) {
  const { input, output, cacheRead, cacheWrite } = usage;
  const values = [input, output, cacheRead, cacheWrite];
  return values.every((value) => Number.isSafeInteger(value) && value >= 0)
    && values.some((value) => value > 0) ? { input, output, cacheRead, cacheWrite } : undefined;
}
/** Hard cap on any single forwarded payload, so the operator wire's binary-search reducer never has to run. */
const WIRE_CONTENT_MAX_CHARS = 2_000;
const ROUTE_HISTORY_MAX_ENTRIES = 32;

function boundedRouteString(value: unknown, max: number = 256) {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;
}

function boundedRouteIndex(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function appendRouteEntry(entries: object[], entry: object, routeState: { truncated: boolean }) {
  entries.push(entry);
  if (entries.length <= ROUTE_HISTORY_MAX_ENTRIES) return;
  entries.splice(1, entries.length - ROUTE_HISTORY_MAX_ENTRIES);
  routeState.truncated = true;
}

/**
 * Drop all provider payloads before the private job callback, especially prompts/results.
 * @param [launch] The route the child will
 *   really run on: explicit pins completed with the inherited parent route.
 *   Reported as the progress `requested` route so the job card badges while
 *   running; the completed bookend's own attribution still wins.
 */
export function reportDetachedProgress(event: ChildEvent, report?: (event: RuntimeSubagentProgressEvent) => void, launch: { model?: string; effort?: string; } = {}) {
  if (!report || event.type !== "subagent_activity") return;
  if (event.phase === "agent_started") {
    report({ type: "started", profile: event.subagent.name,
      ...(event.subagent.label ? { label: event.subagent.label } : {}),
      ...(event.subagent.runner === "antigravity-cli" ? { runner: event.subagent.runner } : {}) });
    if (launch.model !== undefined || launch.effort !== undefined) {
      report({ type: "route", requested: launch });
    }
  } else if (event.phase === "agent_completed") {
    if (typeof event.subagent?.pricedAs === "string" || Number.isSafeInteger(event.subagent?.reasoning)) {
      report({ type: "pricing", ...(typeof event.subagent?.pricedAs === "string" ? { pricedAs: event.subagent.pricedAs } : {}),
        ...(event.subagent.reasoning !== undefined && Number.isSafeInteger(event.subagent.reasoning) ? { reasoning: event.subagent.reasoning } : {}) });
    }
    const attribution = event.subagent?.attribution;
    const routeKnown = attribution?.requested?.model !== undefined
      || attribution?.requested?.effort !== undefined
      || attribution?.executed?.model !== undefined
      || attribution?.executed?.effort !== undefined
      || attribution?.executed?.effectiveEffort !== undefined;
    if (attribution !== undefined && routeKnown) {
      const executedKnown = attribution.executed?.model !== undefined
        || attribution.executed?.effort !== undefined
        || attribution.executed?.effectiveEffort !== undefined;
      report({ type: "route", requested: attribution.requested,
        ...(executedKnown ? { executed: attribution.executed } : {}),
        disposition: attribution.disposition });
    }
  } else if (event.phase === "message") {
    const thought = operatorThought(event);
    if (!thought) return;
    const descriptor = { type: "thought" as const, id: thought.id };
    attachOperatorThought(descriptor, thought);
    report(descriptor);
  } else if (event.phase === "started") {
    // Retain the v1 native argument selection for the legacy ledger. A
    // configured policy can veto the whole input, and ACP never supplies args.
    const preview = operatorToolPreview(event);
    const args: unknown = preview && !preview.argsSummary ? undefined : event.arguments;
    // No prompt/message or unknown-object fallback. Redaction precedes retention in the host.
    const toolName = event.name.slice(event.name.indexOf("▸") + 1);
    const summary = isRecord(args)
      ? toolName === "Exec" && typeof args.executable === "string"
        ? [args.executable, ...(Array.isArray(args.args) ? args.args.filter((value: unknown): value is string => typeof value === "string") : [])]
          .map((value: string) => /[^\w@%+=:,./-]/u.test(value) ? `'${value.replaceAll("'", "'\\''")}'` : value).join(" ")
        : ["file_path", "path", "filePath", "pattern", "command", "query", "url", "description", "name", "executable"]
          .map((key) => args[key]).find((value): value is string => typeof value === "string" && !!value.trim()) : undefined;
    const descriptor = { type: "tool_started" as const, id: event.id, toolName,
      ...(summary === undefined ? {} : { argsSummary: summary }),
      ...((toolName === "Bash" || toolName === "Exec") && isRecord(args) && typeof args.workdir === "string" && args.workdir.trim()
        ? { workdir: args.workdir } : {}) };
    if (preview) attachOperatorToolPreview(descriptor, preview);
    report(descriptor);
  } else if (event.phase === "completed") {
    const descriptor = { type: "tool_completed" as const, id: event.id, failed: event.isError === true,
      ...(event.executionMs === undefined ? {} : { executionMs: event.executionMs }) };
    const preview = operatorToolPreview(event);
    if (preview) attachOperatorToolPreview(descriptor, preview);
    report(descriptor);
  }
}

/**
 * Translates the child's raw provider events into (a) a bounded per-tool-call
 * log for the parent's context and (b) `subagent_activity` events on the
 * parent's operator stream.
 *
 * Tool ids are namespaced `agent:<callId>:<toolUseId>` because both the TUI
 * (`toolPanels`) and the web store (`upsertToolCall`) key tool state FLATLY on
 * the id — two subagents running Read concurrently would otherwise collapse
 * into a single panel.
 *
 * Only content-free descriptors and the legacy tool fields are enumerable.
 * Display snapshots use sidecars; prose reaches the parent by report only.
 */
export function createActivityCollector({ callId, profileName, callIndex, harness, requested = {}, launch = {}, roleTurn, label, emit, recordUsage, previews }: {
  previews?: ReturnType<NonNullable<RuntimeSubagentsOptions["createOperatorPreviews"]>> | undefined;
  callId: string; profileName: string; callIndex: number; harness: SubagentHarness;
  requested?: { model?: string; effort?: string }; launch?: { model?: string; effort?: string };
  roleTurn?: import("@mono-agent/contracts").SubagentRoleTurn; label?: string | undefined;
  emit?: (event: ChildEvent) => void; recordUsage?: (usage: RuntimeSubagentInstance["usage"], observedCost: boolean) => void;
}) {
  const capabilities = SUBAGENT_CAPABILITIES[harness];
  const runner = capabilities.remoteBinding ? harness : undefined;
  const open: Map<string, { id: string; name: string; args: unknown; startedAt: number; ms?: number | undefined; }> = new Map();
  const done: { name: string; args: unknown; ms?: number | undefined; isError: boolean; }[] = [];
  /**
   * What the child reported spending, so the parent run can own it: one main
   * phase and, after a max-turns exhaustion, at most one wrap-up phase. Each
   * phase's events are cumulative within that provider run, so a later event
   * replaces an earlier one; each phase settles from its authoritative result
   * (including an explicit unknown) or else its last event, never both; the
   * settled phases are then added once.
   */
  const phases: ChildPhase[] = [newChildPhase()];
  const currentPhase = () => phases[phases.length - 1]!;
  const subagent = { id: callId, name: profileName, callIndex, ...(roleTurn ? { roleTurn } : {}), ...(label === undefined ? {} : { label }), ...(runner === undefined ? {} : { runner }) };
  /** Pricing provenance a host reported for this child's measured usage. */
  let pricedAs: string | undefined;
  let finalAttribution: { executed?: { model?: string | undefined; effort?: string | undefined; effectiveEffort?: string | undefined } } | undefined;
  // `requested` is the explicit route only: call-time overrides and profile
  // pins. `launch` completes it with the inherited parent route for display on
  // the started bookend. The two stay separate so the completion-time
  // disposition never verdicts an inherited route as a fallback.
  const routeState = { requested: { ...requested }, launch: { ...launch },
    attempted: undefined as { model?: string; effort?: string; effectiveEffort?: string } | undefined, transitions: [], retries: [], truncated: false };

  const publish = (event: Omit<Activity, "type" | "subagent"> & { subagent?: Activity["subagent"] }, preview?: ReturnType<typeof operatorToolPreview>) => {
    if (emit === undefined) return;
    try {
      const activity: Activity = { type: "subagent_activity", subagent, ...event };
      if (preview) attachOperatorToolPreview(activity, preview);
      emit(activity);
    } catch {
      // Operator telemetry is additive; never fail a subagent over it.
    }
  };

  let toolStarts = 0, segments = 0, retired = false;
  const boundedId = (id: string) => Buffer.byteLength(id) <= 256 ? id : `agent:${createHash("sha256").update(id).digest("hex")}`;
  const seen = new Set<string>();
  let segment: { id: string; revision: number; last?: string } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function flush(close = true) {
    clearTimeout(timer);
    timer = undefined;
    const current = segment;
    if (!current || !previews || !emit) return;
    if (close) segment = undefined;
    try {
      const text = previews.snapshot(close) || (close ? current.last : undefined);
      if (!text || (!close && text === current.last)) return;
      current.last = text;
      const activity: Activity = { type: "subagent_activity", subagent, id: current.id, name: profileName,
        phase: "message", kind: "thinking" };
      attachOperatorThought(activity, { id: current.id, revision: ++current.revision, afterTools: toolStarts,
        status: close ? "complete" : "running", text });
      if (operatorThought(activity)) emit(activity);
    } catch { /* Never fail a delegation over presentation. */ }
  }
  function thinking(text: string) {
    if (!text || !previews || !emit) return;
    segment ??= { id: boundedId(`thought:${callId}:${phases.length}:${++segments}`), revision: 0 };
    try { previews.append(text); } catch { return; }
    timer ??= setTimeout(() => flush(false), 250);
  }

  return {
    observer(prompt: string, instructions: string) {
      const phase = currentPhase();
      try { previews?.phase(prompt, instructions); } catch { previews = undefined; }
      return (event: unknown) => {
        if (!retired && phase === currentPhase() && !phase.settled) this.observe(event);
      };
    },
    entries: () => done,
    attribution: () => finalAttribution,
    pricedAs: () => pricedAs,
    /** The combined receipt every settlement path uses (budget, bookend, job, instance). */
    usage: () => combineChildPhases(phases),
    /** Settle the running phase from its provider-run result, when it returned one. */
    endPhase(result?: RuntimeSubagentRunResult) {
      flush();
      settleChildPhase(currentPhase(), result);
    },
    nextRun() {
      this.drain("phase ended before this tool reported");
      seen.clear();
      retired = false;
      settleChildPhase(currentPhase(), undefined);
      phases.push(newChildPhase());
    },
    /** Lifecycle bookends so the subagent is visible before its first tool call. */
    started() {
      // Badge the row from the moment the delegation starts. `requested` here
      // is the launch route, so consumers render it requested-only — never as
      // a confirmed run — and the completed bookend replaces it. Unknown stays
      // unknown: no launch route means no attribution, not a guessed one.
      const launchAttribution = routeState.launch.model === undefined && routeState.launch.effort === undefined
        ? undefined
        : {
            requested: { ...routeState.launch },
            disposition: "unknown",
            transitions: [],
            retries: [],
          };
      publish({
        phase: "agent_started",
        id: `agent:${callId}`,
        name: `Agent(${profileName})`,
        arguments: { name: profileName, ...(label === undefined ? {} : { description: label }) },
        ...(launchAttribution === undefined ? {} : { subagent: { ...subagent, attribution: launchAttribution } }),
      });
    },
    finished({ status, durationMs, result }: { status: string; durationMs: number; result?: RuntimeSubagentRunResult; }) {
      flush();
      retired = true;
      // Before the bookend, so the run's own usage report can already include
      // it, and so an abandoned child still hands over whatever it spent.
      const usage = combineChildPhases(phases);
      const observedCost = usage.costUsd !== undefined;
      if (observedCost || reportedTokens(usage) !== undefined) {
        recordUsage?.({ input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, costUsd: usage.costUsd === undefined ? 0 : usage.costUsd,
          ...(usage.knownCostUsd === undefined ? {} : { knownCostUsd: usage.knownCostUsd }) }, observedCost);
      }
      pricedAs = boundedRouteString(result?.metering?.pricedAs);
      const executed = capabilities.executedRoute && ["ok", "awaiting_reply"].includes(status) ? result?.executed : undefined;
      const requestedModel = routeState.requested.model;
      const fallback = routeState.transitions.length > 0
        || (executed?.model !== undefined && requestedModel !== undefined && executed.model !== requestedModel);
      const attribution = requestedModel === undefined && routeState.requested.effort === undefined && routeState.attempted === undefined && executed === undefined
        ? undefined
        : {
            requested: routeState.requested,
            ...(routeState.attempted === undefined ? {} : { attempted: routeState.attempted }),
            ...(executed === undefined ? {} : { executed }),
            disposition: requestedModel === undefined || !capabilities.executedRoute ? "unknown" : fallback ? "fallback" : "requested",
            transitions: routeState.transitions,
            retries: routeState.retries,
            ...(routeState.truncated ? { truncated: true } : {}),
          };
      finalAttribution = attribution;
      const tokenUsage = reportedTokens(usage);
      publish({
        phase: "agent_completed",
        id: `agent:${callId}`,
        name: `Agent(${profileName})`,
        // The one place the child's price is knowable per delegation: operator
        // surfaces show it on the row so an expensive one is identifiable, not
        // just visible in the run total it disappears into.
        // An observed true zero is data too; compact cards decide whether to show it.
        ...((observedCost || tokenUsage !== undefined || attribution !== undefined)
          ? { subagent: {
              ...subagent,
              ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
              ...(usage.knownCostUsd === undefined ? {} : { knownCostUsd: usage.knownCostUsd }),
              ...(tokenUsage === undefined ? {} : { usage: tokenUsage }),
              ...(pricedAs === undefined || !observedCost ? {} : { pricedAs }),
              // Reported reasoning is already inside output: informational, never another token category.
              ...(tokenUsage === undefined || usage.reasoning === undefined ? {} : { reasoning: usage.reasoning }),
              ...(attribution === undefined ? {} : { attribution }),
            } }
          : {}),
        isError: !["ok", "awaiting_reply"].includes(status),
        executionMs: durationMs,
        content: `${status} · ${done.length} tool call${done.length === 1 ? "" : "s"}`,
      });
    },
    /** Close any tool left open when a run ends abnormally, exactly once. */
    drain(reason: string) {
      flush();
      retired = true;
      for (const entry of open.values()) {
        done.push({ name: entry.name, args: entry.args, ms: Date.now() - entry.startedAt, isError: true });
        publish({
          phase: "completed",
          id: entry.id,
          name: `${profileName}▸${entry.name}`,
          isError: true,
          content: reason,
        });
      }
      open.clear();
    },
    observe(event: unknown) {
      if (retired || currentPhase().settled || !isRecord(event)) return;
      if (event.type === "assistant_message_boundary") flush();
      const type = event.type;
      if (type === "provider_execution_config") {
        const model = boundedRouteString(event.model);
        const effort = boundedRouteString(event.effort, 64);
        const effectiveEffort = boundedRouteString(event.effectiveEffort, 64);
        routeState.attempted = {
          ...(model === undefined ? {} : { model }),
          ...(effort === undefined ? {} : { effort }),
          ...(effectiveEffort === undefined ? {} : { effectiveEffort }),
        };
        if (routeState.requested.model === undefined && routeState.transitions.length === 0) {
          routeState.requested = {
            ...(model === undefined ? {} : { model }),
            ...(effort === undefined ? {} : { effort }),
            ...routeState.requested,
          };
        }
        return;
      }
      if (type === "provider_failover_started") {
        const from = boundedRouteString(event.from);
        const to = boundedRouteString(event.to);
        if (from !== undefined && to !== undefined) {
          if (routeState.requested.model === undefined) routeState.requested = { ...routeState.requested, model: from };
          const attemptIndex = boundedRouteIndex(event.attemptIndex);
          const reason = boundedRouteString(event.reason, 128);
          appendRouteEntry(routeState.transitions, {
            from,
            to,
            ...(attemptIndex === undefined ? {} : { attemptIndex }),
            ...(reason === undefined ? {} : { reason }),
          }, routeState);
          routeState.attempted = { model: to };
        }
        return;
      }
      if (type === "provider_retry_started") {
        const model = boundedRouteString(event.model);
        const retryIndex = boundedRouteIndex(event.retryIndex);
        const attempts = boundedRouteIndex(event.attempts);
        const reason = boundedRouteString(event.reason, 128);
        appendRouteEntry(routeState.retries, {
          ...(model === undefined ? {} : { model }),
          ...(retryIndex === undefined ? {} : { retryIndex }),
          ...(attempts === undefined ? {} : { attempts }),
          ...(reason === undefined ? {} : { reason }),
        }, routeState);
        return;
      }
      if (type === "provider_failover_completed") {
        const model = boundedRouteString(event.model);
        if (model !== undefined) routeState.attempted = { ...(routeState.attempted || {}), model };
        return;
      }
      // Providers legitimately forward multiple blocks in one message; the
      // Claude bridges do routinely. Inspecting only content[0] dropped every
      // tool call after the first.
      const blocks: unknown[] = isRecord(event.message) && Array.isArray(event.message.content) ? event.message.content : [];
      if (type === "assistant") {
        for (const block of blocks) {
          if (!isRecord(block)) continue;
          if (block.type === "thinking") {
            if (typeof block.text === "string") thinking(block.text);
            continue;
          }
          if (block.type === "text") flush();
          if (block.type !== "tool_use" || typeof block.id !== "string" || seen.has(block.id)) continue;
          flush();
          seen.add(block.id);
          toolStarts++;
          const id = boundedId(`${phases.length === 1 ? "agent" : "wrap"}:${callId}:${block.id}`);
          const name = String(block.name ?? "?");
          // ACP previews belong to the operator alone. The collector's log
          // also feeds the parent reply and its full-result artifact.
          const external = capabilities.operatorPreviews;
          open.set(block.id, { id, name, args: external ? undefined : block.input, startedAt: Date.now() });
          let preview = operatorToolPreview(block);
          if (!external && previews) {
            preview = {};
            try {
              const { argsSummary, workdir } = previews.tool(name, block.input, {}) ?? {};
              preview = { ...(argsSummary ? { argsSummary } : {}), ...(workdir ? { workdir } : {}) };
            } catch { /* Fail closed for unsupported input. */ }
          }
          publish({
            phase: "started",
            id,
            name: `${profileName}▸${name}`,
            ...(external ? {} : { arguments: block.input }),
          }, preview);
        }
        return;
      }
      if (type === "tool_timing" && typeof event.tool_use_id === "string") {
        const entry = open.get(event.tool_use_id);
        if (entry && typeof event.execution_ms === "number") entry.ms = event.execution_ms;
        return;
      }
      if (type === "user") {
        for (const block of blocks) {
          if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
          const entry = open.get(block.tool_use_id);
          if (!entry) continue;
          flush();
          open.delete(block.tool_use_id);
          const ms = entry.ms ?? Date.now() - entry.startedAt;
          const isError = block.is_error === true;
          let preview: ReturnType<typeof operatorToolPreview>;
          try {
            preview = capabilities.operatorPreviews ? operatorToolPreview(block) : previews?.tool(entry.name, entry.args, block);
            if (isError && preview?.diffExcerpt) {
              const { diffExcerpt, ...failure } = preview;
              preview = failure;
            }
          } catch { /* No display detail for an unsupported value. */ }
          done.push({ name: entry.name, args: entry.args, ms, isError });
          publish({
            phase: "completed",
            id: entry.id,
            name: `${profileName}▸${entry.name}`,
            isError,
            executionMs: ms,
            ...(summarizeForWire(block.content) === undefined ? {} : { content: summarizeForWire(block.content) }),
          }, preview);
        }
        return;
      }
      if (type === "cost_accumulated") {
        // Read as a running total, not a delta — the same rule
        // `telemetry/observer.js` applies to the parent's own events, because a bridge
        // emits one of these per completed provider run carrying that run's
        // totals. Keeping one rule means a child that failed over undercounts
        // exactly as its parent does today rather than inventing a second.
        // Not republished on the parent stream: consumers treat `usage_update`
        // as the run's cumulative figure, and a child's smaller total arriving
        // last would read as the run getting cheaper.
        const phase = currentPhase();
        if (phase.settled) return;
        if (event.cumulativeUsd === null || costNumber(event.cumulativeUsd) !== null) {
          phase.observed = true;
          // A "so far" receipt is never a certified total; see combineChildPhases.
          phase.provisional = event.provisional === true;
          phase.costUsd = costNumber(event.cumulativeUsd);
          const known = costNumber(event.knownCostUsd);
          if (phase.costUsd === null && known !== null) phase.knownCostUsd = known;
          else delete phase.knownCostUsd;
        }
        // A cost-only update must not erase the tokens an earlier one reported.
        const tokens = isRecord(event.tokens) ? event.tokens : {};
        for (const [key, field] of [["input", "input"], ["output", "output"], ["cacheRead", "cacheReadTokens"], ["cacheWrite", "cacheCreationTokens"]] as const) {
          const value = tokenCount(tokens[field]);
          if (value !== undefined) phase.tokens[key] = value;
        }
        return;
      }
      // Child warnings are worth surfacing; everything else (context usage,
      // partial tool output) stays inside the subagent for now.
      if (type === "runtime_warning" && emit !== undefined) {
        try {
          emit({ ...event, type: "runtime_warning", subagentId: callId });
        } catch {
          // additive
        }
      }
    },
  };
}

type ChildTokenKey = "input" | "output" | "cacheRead" | "cacheWrite";
/** A combined child receipt; `costUsd` is absent without any reported cost. */
type ChildReceipt = Record<ChildTokenKey, number> & { costUsd?: number | null | undefined; knownCostUsd?: number | undefined; reasoning?: number };
type ChildPhase = {
  /** A cost was reported for this phase (a price, zero, or explicit unknown). */
  observed: boolean;
  costUsd: number | null;
  knownCostUsd?: number;
  /** The phase's cost is a child run's provisional ("so far") receipt, not a final one. */
  provisional?: boolean;
  tokens: Record<ChildTokenKey, number>;
  /** Reported reasoning tokens, a subset of `output`; informational only. */
  reasoning?: number;
  settled: boolean;
};

function newChildPhase(): ChildPhase {
  return { observed: false, costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, settled: false };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Settle a phase once. A returned result is the phase's authoritative receipt:
 * its price (including an explicit unknown) replaces the phase's last event
 * rather than adding to it, and each of its valid token counters wins over the
 * event's. Without a result (a throw or an abandoned run) the last event stands.
 */
function settleChildPhase(phase: ChildPhase, result: RuntimeSubagentRunResult | undefined): void {
  if (phase.settled) return;
  phase.settled = true;
  if (!result?.metering) return;
  const { cost, tokens } = result.metering;
  phase.observed = true;
  phase.provisional = false;
  phase.costUsd = cost.kind === "exact" ? costNumber(cost.usd) : null;
  if (cost.kind === "lower_bound" && costNumber(cost.knownUsd) !== null) phase.knownCostUsd = cost.knownUsd;
  else delete phase.knownCostUsd;
  if (!tokens) return;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) phase.tokens[key] = tokenCount(tokens[key]) ?? 0;
  if (tokens.reasoning && tokenCount(tokens.reasoning) && tokens.reasoning <= tokens.output) phase.reasoning = tokens.reasoning;
}

/**
 * Add the phases once. A child that reported nothing carries no observation.
 * An explicit unknown — or a phase that measurably worked (tokens) without
 * reporting any price — makes the total unknown while everything priced stays
 * known. Every caller settles the delegation (budget, bookend, job, instance),
 * so a phase whose last cost is a provisional ("so far") receipt, with no final
 * receipt or result after it, counts as explicit unknown with its amount known.
 */
function combineChildPhases(phases: readonly ChildPhase[]): ChildReceipt {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const phase of phases) for (const key of Object.keys(tokens) as ChildTokenKey[]) tokens[key] += phase.tokens[key];
  const reasoned = phases.filter((phase) => phase.reasoning !== undefined);
  const reasoning = reasoned.length === 0 ? {} : { reasoning: reasoned.reduce((sum, phase) => sum + phase.reasoning!, 0) };
  const observed = phases.filter((phase) => phase.observed).map((phase) => phase.provisional === true && phase.costUsd !== null
    ? { ...phase, costUsd: null, knownCostUsd: phase.costUsd } : phase);
  const unpricedWork = phases.some((phase) => !phase.observed && Object.values(phase.tokens).some((value) => value > 0));
  if (observed.length === 0) return unpricedWork ? { costUsd: null, ...tokens, ...reasoning } : { ...tokens, ...reasoning };
  const unknown = unpricedWork || observed.some((phase) => phase.costUsd === null);
  const known = observed.reduce((sum, phase) => sum + (phase.costUsd ?? phase.knownCostUsd ?? 0), 0);
  if (!unknown) return { costUsd: known, ...tokens, ...reasoning };
  const hasKnown = observed.some((phase) => phase.costUsd !== null || phase.knownCostUsd !== undefined);
  return { costUsd: null, ...(hasKnown ? { knownCostUsd: known } : {}), ...tokens, ...reasoning };
}

function summarizeForWire(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : safeJson(value);
  return text.length <= WIRE_CONTENT_MAX_CHARS ? text : `${text.slice(0, WIRE_CONTENT_MAX_CHARS)}…`;
}

function safeJson(value: unknown) {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}


/**
 * The settled child receipt every consumer of one delegation shares. Detached
 * accounting stays independent of the parent run, including late settlement;
 * no observation stays an omitted price, never a $0.
 */
export function childReceipt(usage: ChildReceipt) {
  return { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
    ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
    ...(usage.costUsd === null && usage.knownCostUsd !== undefined ? { knownCostUsd: usage.knownCostUsd } : {}) };
}
export function costNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
