import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserTurnOperator, BrowserTurnScope } from "@mono-agent/channel-operator";
import { confirmWebBrowserTurn } from "@mono-agent/web";

// Separate from diagnostic availability. Only the exact final TUI responder
// wired with the protected request extension may advertise this protocol.
const operators = new WeakMap<object, BrowserTurnOperator>();
export function bindBrowserIntent(responder: object, sourceId: string, computerUse?: { readonly configured: boolean }): void {
  operators.set(responder, browserTurnOperator(sourceId, undefined, computerUse));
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

export function browserTurnOperator(sourceId: string, verify = confirmWebBrowserTurn, computerUse?: { readonly configured: boolean }): BrowserTurnOperator {
  return {
    sourceId,
    ...(computerUse === undefined ? {} : { computerUse: { configured: computerUse.configured } }),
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
