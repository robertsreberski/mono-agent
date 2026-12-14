import { useCallback, useLayoutEffect, useRef, useState } from "react";

import { api } from "./api";

type WebBrowserStatus = import("../../src/contracts.js").WebBrowserStatus;

/** The console store re-dispatches every SSE `browser.changed` as this window event. */
export const BROWSER_CHANGED_EVENT = "mono-agent:browser-changed";
function isStatus(value: unknown): value is WebBrowserStatus {
  const status = value as Partial<WebBrowserStatus> | null;
  return typeof status === "object" && status !== null && typeof status.connected === "boolean"
    && Array.isArray(status.groups) && status.groups.every(item => typeof item?.threadId === "string")
    && Array.isArray(status.handoffs) && status.handoffs.every(item => typeof item?.threadId === "string");
}

/** A push wins over the current read, not all future refreshes. Invalidate
 * synchronously too: a click can arrive before React commits the change. */
export function useSharedChromeStatus(enabled = true) {
  const [status, setStatus] = useState<WebBrowserStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const read = useRef<AbortController | null>(null);
  const latest = useRef<WebBrowserStatus | null>(null);
  const current = useCallback(() => latest.current, []);
  const apply = useCallback((value: unknown) => {
    read.current?.abort();
    const next = isStatus(value) ? value : null;
    latest.current = next;
    setStatus(next);
    setFailed(next === null);
  }, []);
  const retry = useCallback(() => {
    read.current?.abort();
    latest.current = null;
    setStatus(null);
    setFailed(false);
    if (!enabled) return;
    const controller = new AbortController();
    read.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    void Promise.resolve().then(() => api.browserStatus(signal))
      .then(next => { if (!controller.signal.aborted) apply(next); })
      .catch(() => { if (!controller.signal.aborted) apply(null); });
  }, [apply, enabled]);
  useLayoutEffect(() => {
    retry();
    if (!enabled) return;
    const onChanged = (event: Event) => apply((event as CustomEvent<unknown>).detail);
    window.addEventListener(BROWSER_CHANGED_EVENT, onChanged);
    return () => {
      read.current?.abort();
      latest.current = null;
      window.removeEventListener(BROWSER_CHANGED_EVENT, onChanged);
    };
  }, [apply, enabled, retry]);
  return { status, failed, current, apply, retry };
}
