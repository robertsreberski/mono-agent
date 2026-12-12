import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserTurnOperator, BrowserTurnScope } from "@mono-agent/channel-operator";
import { confirmWebBrowserTurn } from "@mono-agent/web";

// Separate from diagnostic availability. Only the exact final TUI responder
// wired with the protected request extension may advertise this protocol.
const operators = new WeakMap<object, BrowserTurnOperator>();
export function bindBrowserIntent(responder: object, sourceId: string): void {
  operators.set(responder, browserTurnOperator(sourceId));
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
const pending = new AsyncLocalStorage<{ metadata?: object }>();
export const bindingFailure = () => Object.assign(new Error("Browser access could not be verified. Send again after checking the connection."), { code: "browser_binding_failed" });

export function browserTurnOperator(sourceId: string, verify = confirmWebBrowserTurn): BrowserTurnOperator {
  return {
    sourceId,
    async run(scope, metadata, respond) {
      if (scope.sourceId !== sourceId || dispatches.has(metadata)) throw bindingFailure();
      try { await verify(scope, "claim"); } catch { throw bindingFailure(); }
      const dispatch: Dispatch = { scope, state: "claimed", confirm: () => verify(scope, "bind") };
      dispatches.set(metadata, dispatch);
      const guard: { metadata?: object } = { metadata };
      try {
        const response = await pending.run(guard, respond);
        if (dispatch.state !== "bound") throw bindingFailure();
        return response;
      } catch (error) {
        throw dispatch.state === "bound" ? error : bindingFailure();
      } finally {
        delete guard.metadata;
        dispatch.state = "closed";
        dispatches.delete(metadata);
      }
    },
  };
}

export function takeBrowserDispatch(metadata: Record<string, unknown> | undefined, sourceId: string, conversationId: string) {
  const expected = pending.getStore()?.metadata;
  if (expected && expected !== metadata && dispatches.get(expected)?.state !== "bound") throw bindingFailure();
  const dispatch = metadata && dispatches.get(metadata);
  const web = metadata?.web as Record<string, unknown> | undefined;
  const hint = web?.sharedBrowser as Record<string, unknown> | undefined;
  if (!dispatch) {
    if (metadata?.source === "web" && hint?.schema === 2) throw bindingFailure();
    return;
  }
  const { scope } = dispatch;
  if (dispatch.state !== "claimed" || sourceId !== scope.sourceId || metadata?.source !== "web"
    || metadata.cron !== undefined || metadata.webhook !== undefined || web?.trigger !== undefined
    || hint?.schema !== 2 || hint.mode !== scope.mode || web?.turnId !== scope.turnId
    || web.userMessageId !== scope.userMessageId || typeof web.ownerText !== "string" || web.threadId !== scope.threadId
    || conversationId.replace(/#\d{4}-\d{2}-\d{2}$/u, "") !== `web:${scope.threadId}`) throw bindingFailure();
  dispatch.state = "binding";
  return { scope, async bind() {
    await dispatch.confirm();
    if (dispatch.state !== "binding") throw bindingFailure();
    dispatch.state = "bound";
  } };
}
