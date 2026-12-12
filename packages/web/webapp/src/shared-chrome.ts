import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "./api";

type WebBrowserStatus = import("../../src/contracts.js").WebBrowserStatus;
type WebBrowserHandoff = import("../../src/contracts.js").WebBrowserHandoff;

/** The console store re-dispatches every SSE `browser.changed` as this window event. */
export const BROWSER_CHANGED_EVENT = "mono-agent:browser-changed";
/** What the conversation header shows about shared Chrome for one conversation. */
export type SharedChromeChip =
  | { readonly kind: "agent-driving"; readonly tabCount: number }
  | { readonly kind: "user-driving"; readonly tabCount: number }
  | { readonly kind: "needs-you"; readonly handoff: WebBrowserHandoff };

/** Show only activity in this conversation. A waiting handoff always wins. */
export function sharedChromeChip(
  status: WebBrowserStatus | null,
  thread: { readonly id: string; readonly trigger?: unknown } | null,
): SharedChromeChip | null {
  if (thread === null || thread.trigger !== undefined || status === null) return null;
  const handoff = status.handoffs.find((item) => item.threadId === thread.id);
  if (handoff !== undefined) return { kind: "needs-you", handoff };
  if (!status.connected) return null;
  const group = status.groups.find((item) => item.threadId === thread.id);
  const tabCount = group?.tabCount ?? 0;
  if (group?.driver === "user") return { kind: "user-driving", tabCount };
  if (group?.driver === "agent") return { kind: "agent-driving", tabCount };
  return null;
}

function isStatus(value: unknown): value is WebBrowserStatus {
  const status = value as Partial<WebBrowserStatus> | null;
  return typeof status === "object" && status !== null && typeof status.connected === "boolean"
    && Array.isArray(status.groups) && Array.isArray(status.handoffs);
}

/**
 * The relay's status: read once, then followed through the console's event
 * stream. `failed` says the first read failed and nothing was pushed since;
 * `retry` reads again. The header ignores both: a status the console cannot
 * give only hides its chip.
 */
export function useSharedChromeStatus(): {
  readonly status: WebBrowserStatus | null;
  readonly failed: boolean;
  readonly apply: (status: WebBrowserStatus) => void;
  readonly retry: () => void;
} {
  const [status, setStatus] = useState<WebBrowserStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // A pushed change is newer than any read still in flight: a read that
  // answers after one (Chrome reconnected meanwhile) is dropped.
  const pushed = useRef(false);
  const apply = (next: WebBrowserStatus): void => {
    setStatus(next);
    setFailed(false);
  };
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => api.browserStatus(controller.signal))
      .then((next) => {
        if (pushed.current || controller.signal.aborted) return;
        if (isStatus(next)) apply(next);
        else setFailed(true);
      })
      .catch(() => { if (!pushed.current && !controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);
  useEffect(() => {
    const onChanged = (event: Event): void => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isStatus(detail)) return;
      pushed.current = true;
      apply(detail);
    };
    window.addEventListener(BROWSER_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(BROWSER_CHANGED_EVENT, onChanged);
  }, []);
  const retry = useCallback(() => {
    setFailed(false);
    setAttempt((value) => value + 1);
  }, []);
  return { status, failed, apply, retry };
}
