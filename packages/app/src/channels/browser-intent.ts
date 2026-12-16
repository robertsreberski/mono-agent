import { uploadOperator } from "./upload-streams.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentEntryScope, BrowserTurnOperator, BrowserTurnScope } from "@mono-agent/channel-operator";
import { confirmWebAgentEntry, confirmWebBrowserTurn } from "@mono-agent/web";

// Separate from diagnostic availability. Only the exact final TUI responder
// wired with the protected request extension may advertise this protocol.
const operators = new WeakMap<object, BrowserTurnOperator>();
export function bindBrowserIntent(responder: object, sourceId: string, computerUse?: { readonly configured: boolean },
  onEntryUnavailable?: (reason: string) => void): void {
  operators.set(responder, { ...browserTurnOperator(sourceId, undefined, computerUse, onEntryUnavailable === undefined ? {} : { onUnavailable: onEntryUnavailable }),
    runUpload: uploadOperator() });
}
export function browserIntentFor(responder: object, sourceId: string | undefined) {
  const operator = operators.get(responder);
  return operator?.sourceId === sourceId ? operator : undefined;
}

interface Dispatch {
  readonly scope: BrowserTurnScope;
  readonly confirm: () => Promise<void>;
  state: "claimed" | "binding" | "bound" | "closed";
}

// Like native process-job admission, this travels by original metadata identity,
// never by a serializable value. No proof in model context, records or history.
const dispatches = new WeakMap<object, Dispatch>();
// A wrapper dropping *both* the metadata object and the public hint must still
// stop before inference. This guard can only refuse; it never grants access.
// `web` marks every web-client turn at operator ingress, so dropped or rebuilt
// metadata can never make one look like a non-web operator turn.
const pending = new AsyncLocalStorage<{ metadata?: object; readonly web: true }>();
export const bindingFailure = (scope?: Pick<BrowserTurnScope, "mode" | "computer">) => Object.assign(new Error(!scope?.computer
  ? "Browser access could not be verified. Send again after checking the connection."
  : scope.mode === undefined ? "Use Computer could not be verified. Check the agent's desktop control setup, then send again."
    : "Browser and desktop access could not be verified. Check the connection and desktop control setup, then send again."), { code: "browser_binding_failed" });

export function browserTurnOperator(sourceId: string, verify = confirmWebBrowserTurn, computerUse?: { readonly configured: boolean },
  agentEntry?: { readonly verify?: AgentEntryVerify; readonly onUnavailable?: (reason: string) => void }): BrowserTurnOperator {
  return {
    sourceId,
    ...(computerUse === undefined ? {} : { computerUse: { configured: computerUse.configured } }),
    ...(agentEntry === undefined ? {} : {
      agentEntry: { version: 1 as const }, chromeEntry: { version: 1 as const },
      arm: (scope, metadata, respond, onEntered) => armAgentEntry(sourceId, computerUse, agentEntry.verify ?? confirmWebAgentEntry,
        scope, metadata, respond, onEntered, agentEntry.onUnavailable),
    }),
    async run(scope, metadata, respond) {
      if (scope.sourceId !== sourceId || dispatches.has(metadata) || (scope.computer && computerUse?.configured !== true)) throw bindingFailure(scope);
      try { await verify(scope, "claim"); } catch { throw bindingFailure(scope); }
      const dispatch: Dispatch = { scope, state: "claimed", confirm: () => verify(scope, "bind") };
      dispatches.set(metadata, dispatch);
      const guard: { metadata?: object; readonly web: true } = { metadata, web: true };
      try {
        const response = await pending.run(guard, respond);
        if (dispatch.state !== "bound") throw bindingFailure(scope);
        return response;
      } catch (error) {
        throw dispatch.state === "bound" ? error : bindingFailure(scope);
      } finally {
        delete guard.metadata;
        dispatch.state = "closed";
        dispatches.delete(metadata);
      }
    },
    runWeb: (_metadata, respond) => pending.run({ web: true }, respond),
  };
}

export function takeBrowserDispatch(metadata: Record<string, unknown> | undefined, sourceId: string, conversationId: string) {
  const expected = pending.getStore()?.metadata;
  if (expected && expected !== metadata && dispatches.get(expected)?.state !== "bound") throw bindingFailure();
  const dispatch = metadata && dispatches.get(metadata);
  const web = metadata?.web as Record<string, unknown> | undefined;
  const hint = web?.sharedBrowser as Record<string, unknown> | undefined;
  const computerHint = web?.computerUse as Record<string, unknown> | undefined;
  if (!dispatch) {
    if (metadata?.source === "web" && (hint?.schema === 2 || computerHint !== undefined)) throw bindingFailure();
    return;
  }
  const { scope } = dispatch;
  if (dispatch.state !== "claimed" || sourceId !== scope.sourceId || metadata?.source !== "web"
    || metadata.cron !== undefined || metadata.webhook !== undefined || web?.trigger !== undefined
    || (scope.mode === undefined ? hint !== undefined : hint?.schema !== 2 || hint.mode !== scope.mode)
    || (scope.computer ? computerHint?.schema !== 1 : computerHint !== undefined)
    || web?.turnId !== scope.turnId
    || web.userMessageId !== scope.userMessageId || typeof web.ownerText !== "string" || web.threadId !== scope.threadId
    || conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, "") !== `web:${scope.threadId}`) throw bindingFailure(scope);
  dispatch.state = "binding";
  return { scope, async bind() {
    await dispatch.confirm();
    if (dispatch.state !== "binding") throw bindingFailure(scope);
    dispatch.state = "bound";
  } };
}

/**
 * Whether this exact request carries a claimed, not yet closed dispatch that
 * selected Use Computer. Never authority: it only keeps a "not selected" fact
 * off a message whose own binding decides next.
 */
export function computerDispatchPending(metadata: Record<string, unknown> | undefined): boolean {
  const dispatch = metadata && dispatches.get(metadata);
  return dispatch !== undefined && dispatch.scope.computer === true && dispatch.state !== "closed";
}

/**
 * Who may see the built-in desktop tools on the operator responder.
 * `admitted`: this request's own one-shot dispatch selected Use Computer and
 * is bound. `configured`: a non-web operator client (tui or ACP), unchanged.
 * Everything else, including any web-origin turn and unknown or missing
 * metadata, is `withheld`. This is the single decision point a later
 * owner-verified on-demand activation would extend.
 */
export type ComputerExposure = "configured" | "admitted" | "withheld";
export function computerExposure(metadata: Record<string, unknown> | undefined): ComputerExposure {
  const dispatch = metadata && dispatches.get(metadata);
  if (dispatch?.state === "bound" && dispatch.scope.computer === true) return "admitted";
  if (pending.getStore()?.web === true) return "withheld";
  return metadata?.source === "tui" || metadata?.source === "acp" ? "configured" : "withheld";
}

// ---------------------------------------------------------------------------
// Agent-started access: what the agent may start itself on first use (only
// the negotiated browser, and the configured desktop driver), confirmed by the
// owning console at every step. Bound to the exact request metadata object,
// like a manual dispatch, but wrapped in no guard of its own: the manual
// dispatch guard (or the web marker) stays the outer one.

export type AgentEntryCapability = "browser" | "computer";
type AgentEntryStep = { readonly phase: "claim" } | { readonly phase: "activate" | "bind" | "use" | "abandon"; readonly capability: AgentEntryCapability; readonly mode?: "shared" | "isolated" };
export type AgentEntryVerify = (scope: AgentEntryScope, step: AgentEntryStep) => Promise<void>;

interface EntryRecord {
  readonly scope?: AgentEntryScope;
  /** Capabilities this request may still start or use. */
  readonly offered: ReadonlySet<AgentEntryCapability>;
  /** Neutral capabilities that could not be offered, with the truthful reason. */
  readonly unavailable: ReadonlyMap<AgentEntryCapability, string>;
  readonly verify: AgentEntryVerify;
  readonly onEntered: () => void;
  state: "armed" | "taken" | "closed";
}
const entries = new WeakMap<object, EntryRecord>();

async function armAgentEntry<T>(sourceId: string, computerUse: { readonly configured: boolean } | undefined, verify: AgentEntryVerify,
  scope: AgentEntryScope, metadata: object, respond: () => Promise<T>, onEntered: () => void, onUnavailable?: (reason: string) => void): Promise<T> {
  // A duplicate or foreign envelope is refused before inference.
  if (scope.sourceId !== sourceId || entries.has(metadata)) throw bindingFailure();
  const requested = new Set<AgentEntryCapability>([...(scope.browser !== undefined ? ["browser" as const] : []), ...(scope.computer ? ["computer" as const] : [])]);
  const unavailable = new Map<AgentEntryCapability, string>();
  if (requested.has("computer") && computerUse?.configured !== true) unavailable.set("computer", "desktop_control_not_configured");
  let claimed = false;
  try {
    await verify(scope, { phase: "claim" });
    claimed = true;
  } catch {
    // A valid neutral request the console no longer confirms runs without it.
    for (const capability of requested) if (!unavailable.has(capability)) unavailable.set(capability, "agent_entry_unavailable");
    try { onUnavailable?.("agent_entry_unavailable"); } catch { /* diagnostics only */ }
  }
  const offered = new Set([...requested].filter(capability => claimed && !unavailable.has(capability)));
  const record: EntryRecord = { ...(claimed ? { scope } : {}), offered, unavailable, verify, onEntered, state: "armed" };
  entries.set(metadata, record);
  try { return await respond(); }
  finally {
    record.state = "closed";
    entries.delete(metadata);
  }
}

/** Whether this exact request may still start desktop control itself. Never authority. */
export function computerEntryArmed(metadata: Record<string, unknown> | undefined): boolean {
  const record = metadata && entries.get(metadata);
  return record !== undefined && record.state !== "closed" && (record.offered.has("computer") || record.unavailable.has("computer"));
}

/** One capability's local lifecycle: one activation, then a console gate before every action. */
export interface AgentEntryHandle {
  readonly scope: AgentEntryScope;
  readonly offered: ReadonlySet<AgentEntryCapability>;
  readonly unavailable: ReadonlyMap<AgentEntryCapability, string>;
  /** The one activation: the console projects "starting". Never a second time. */
  enter(capability: AgentEntryCapability, signal: AbortSignal, mode?: "shared" | "isolated"): Promise<void>;
  /** Prepared: the console projects "active". */
  bind(capability: AgentEntryCapability, signal: AbortSignal): Promise<void>;
  /** Before every action, the first one after `bind` included. */
  gate(capability: AgentEntryCapability, signal: AbortSignal): Promise<void>;
  /**
   * Final for the capability: preparation failed, or what started is gone.
   * Tells the console (best effort, exact scope). Idempotent; never throws.
   */
  abandon(capability: AgentEntryCapability): void;
}

type Local = "idle" | "starting" | "active" | "ended";

export class AgentEntryEnded extends Error {
  readonly code = "agent_entry_ended";
  constructor(capability: AgentEntryCapability) {
    super(capability === "computer"
      ? "Desktop control is not available for the rest of this response (stopped, ended or not confirmed)."
      : "The browser is not available for the rest of this response (stopped, ended or not confirmed).");
  }
}

/**
 * Take this request's agent-started access, once. Unarmed, closed or
 * mismatching requests get nothing; neutral access that could not be offered
 * still returns a handle so the request can state why.
 */
export function takeAgentEntry(metadata: Record<string, unknown> | undefined, sourceId: string, conversationId: string): AgentEntryHandle | Pick<AgentEntryHandle, "unavailable"> | undefined {
  const record = metadata && entries.get(metadata);
  if (!record || record.state !== "armed") return;
  record.state = "taken";
  const web = metadata?.web as Record<string, unknown> | undefined;
  const scope = record.scope;
  if (scope === undefined) return { unavailable: record.unavailable };
  if (sourceId !== scope.sourceId || metadata?.source !== "web" || metadata.cron !== undefined || metadata.webhook !== undefined
    || web?.trigger !== undefined || web?.turnId !== scope.turnId || web.userMessageId !== scope.userMessageId
    || typeof web.ownerText !== "string" || web.threadId !== scope.threadId
    || conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, "") !== `web:${scope.threadId}`) return;
  const states = new Map<AgentEntryCapability, Local>([...record.offered].map(capability => [capability, "idle" as Local]));
  const queues = new Map<AgentEntryCapability, Promise<unknown>>();
  // One step at a time per capability, so concurrent calls never race a start.
  const serial = <T>(capability: AgentEntryCapability, step: () => Promise<T>): Promise<T> => {
    const next = (queues.get(capability) ?? Promise.resolve()).then(step, step);
    queues.set(capability, next.catch(() => undefined));
    return next;
  };
  // Any failure ends the capability for the rest of the request and tells the
  // console, so it never keeps showing access nothing here can use. Nothing
  // is retried: a lost acknowledgement or an abort after an accepted step is
  // as final as a refusal.
  let mode: "shared" | "isolated" | undefined;
  const selection = (capability: AgentEntryCapability) => capability === "browser" && mode ? { mode } : {};
  const end = (capability: AgentEntryCapability) => {
    if (!states.has(capability) || states.get(capability) === "ended") return;
    const started = states.get(capability) !== "idle";
    states.set(capability, "ended");
    if (started && record.state !== "closed") void record.verify(scope, { phase: "abandon", capability, ...selection(capability) }).catch(() => undefined);
  };
  // An out-of-order step (a second activation, a gate before binding) is
  // refused without touching what already started.
  const live = (capability: AgentEntryCapability, signal: AbortSignal, expected: Local) => {
    if (record.state === "closed") { end(capability); throw new AgentEntryEnded(capability); }
    if (states.get(capability) !== expected) throw new AgentEntryEnded(capability);
    if (signal.aborted) { end(capability); signal.throwIfAborted(); }
  };
  const step = async (capability: AgentEntryCapability, phase: "activate" | "bind" | "use", signal: AbortSignal) => {
    try { await record.verify(scope, { phase, capability, ...selection(capability) }); } catch {
      end(capability);
      throw new AgentEntryEnded(capability);
    }
    if (record.state === "closed" || states.get(capability) === "ended") { end(capability); throw new AgentEntryEnded(capability); }
    if (signal.aborted) { end(capability); signal.throwIfAborted(); }
  };
  return {
    scope, offered: record.offered, unavailable: record.unavailable,
    enter: (capability, signal, browser) => serial(capability, async () => {
      live(capability, signal, "idle");
      if (capability === "browser" && scope.version === 2) {
        if (!browser) throw new AgentEntryEnded(capability);
        mode = browser;
      } else if (browser) throw new AgentEntryEnded(capability);
      states.set(capability, "starting");
      await step(capability, "activate", signal);
      try { record.onEntered(); } catch { /* steering guard only */ }
    }),
    bind: (capability, signal) => serial(capability, async () => {
      live(capability, signal, "starting");
      await step(capability, "bind", signal);
      states.set(capability, "active");
    }),
    gate: (capability, signal) => serial(capability, async () => {
      live(capability, signal, "active");
      await step(capability, "use", signal);
    }),
    abandon: end,
  };
}
