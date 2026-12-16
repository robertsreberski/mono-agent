import { useEffect, useSyncExternalStore } from "react";

import type { WebConsoleTimeAction, WebConsoleTimeTracking } from "../../src/contracts";
import { api, ApiError } from "./api";
import { ConsoleTimeRecorder, type ConsoleTimeClock } from "./console-time-recorder";
import { recordServerTime, serverNow } from "./server-clock";

/**
 * The browser side of console time tracking: one shared tracking state, one
 * recorder, and the flushes that carry its stretches to the service.
 *
 * Nothing here listens for activity or writes until the console's state is
 * `on`. State answers are applied in request order, so a slow read can never
 * overwrite a newer pause, resume or clear.
 */
export const FLUSH_INTERVAL_MS = 60_000;
const TICK_MS = 5_000;
const REFRESH_MIN_MS = 60_000;
const BACKOFF_MS = [15_000, 60_000, 300_000] as const;
const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

type Listener = () => void;
const listeners = new Set<Listener>();
let tracking: WebConsoleTimeTracking | null = null;
let requestSeq = 0;
let appliedSeq = 0;
let lastRefresh = Number.NEGATIVE_INFINITY;
let clock: ConsoleTimeClock = { server: serverNow, mono: () => performance.now() };
let recorder = new ConsoleTimeRecorder(clock);

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Apply a state answer unless a request issued later has already answered. */
function adopt(next: WebConsoleTimeTracking, seq: number): void {
  if (seq < appliedSeq) return;
  appliedSeq = seq;
  recordServerTime(next.serverTime);
  tracking = next;
  recorder.setEpoch(next.state === "on" ? next.epoch ?? null : null);
  notify();
}

export function useConsoleTimeTrackingState(): WebConsoleTimeTracking | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => tracking,
    () => null,
  );
}

/** Read the console state, at most once a minute unless forced. */
export async function refreshConsoleTimeTracking(force = false): Promise<void> {
  const started = clock.mono();
  if (!force && started - lastRefresh < REFRESH_MIN_MS) return;
  lastRefresh = started;
  const seq = ++requestSeq;
  try {
    adopt(await api.consoleTimeTracking(), seq);
  } catch {
    // Unknown state records nothing; the next focus or reconnect asks again.
    lastRefresh = Number.NEGATIVE_INFINITY;
  }
}

let inflight: Promise<void> | null = null;
let failures = 0;
let retryAt = 0;
let lastFlush = 0;

/**
 * Send buffered stretches. A lost answer is retried with the identical
 * timestamps (the service unions them), a changed state discards the buffer,
 * and a refused body is dropped rather than retried forever.
 */
export async function flushConsoleTime(options: { readonly keepalive?: boolean } = {}): Promise<void> {
  if (inflight !== null && options.keepalive !== true) return await inflight;
  const batch = recorder.take();
  if (batch === null) return;
  lastFlush = clock.mono();
  const seq = ++requestSeq;
  const run = (async () => {
    try {
      adopt(await api.recordConsoleTime({ epoch: batch.epoch, segments: batch.segments }, options.keepalive === true), seq);
      failures = 0;
      retryAt = 0;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        recorder.setEpoch(null);
        await refreshConsoleTimeTracking(true);
      } else if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        // Refused as invalid; never resent.
      } else {
        recorder.requeue(batch.epoch, batch.segments);
        retryAt = clock.mono() + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]!;
        failures += 1;
      }
    }
  })();
  if (options.keepalive === true) return await run;
  inflight = run.finally(() => { inflight = null; });
  return await inflight;
}

/** Owner actions. Pausing or deleting sends what is buffered first, when it can. */
export async function changeConsoleTimeTracking(action: WebConsoleTimeAction, confirmed = false): Promise<WebConsoleTimeTracking> {
  if (action === "pause" && tracking?.state === "on") {
    await Promise.race([flushConsoleTime(), new Promise(resolve => setTimeout(resolve, 2_000))]);
  }
  const seq = ++requestSeq;
  const next = await api.changeConsoleTimeTracking(action, confirmed);
  adopt(next, seq);
  return next;
}

function attentive(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/**
 * Track the console while it is open. `threadId` is the conversation actually
 * on screen (null on the dashboard, Settings, a project page or a phone's
 * list), not merely the selected one.
 */
export function useConsoleTimeRecorder(threadId: string | null, connected: boolean): void {
  const state = useConsoleTimeTrackingState();
  const on = state?.state === "on";
  useEffect(() => { recorder.setScope(threadId); }, [threadId]);
  useEffect(() => {
    if (!connected) return;
    void refreshConsoleTimeTracking(true);
    // While on, every flush answer carries the state; otherwise re-read at most once a minute on return.
    const refresh = () => { if (document.visibilityState === "visible" && tracking?.state !== "on") void refreshConsoleTimeTracking(); };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [connected]);
  useEffect(() => {
    if (!on) return;
    const input = (event: Event) => { if (event.isTrusted) recorder.input(); };
    const attention = () => recorder.setAttention(attentive());
    const hide = () => {
      recorder.setAttention(false);
      void flushConsoleTime({ keepalive: true });
    };
    const visibility = () => { if (document.visibilityState === "hidden") hide(); else attention(); };
    for (const type of INPUT_EVENTS) window.addEventListener(type, input, { capture: true, passive: true });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", attention);
    window.addEventListener("blur", attention);
    window.addEventListener("pagehide", hide);
    document.addEventListener("freeze", hide);
    attention();
    lastFlush = clock.mono();
    const timer = window.setInterval(() => {
      recorder.tick();
      const now = clock.mono();
      if (recorder.pendingCount > 0 && now - lastFlush >= FLUSH_INTERVAL_MS && now >= retryAt) void flushConsoleTime();
    }, TICK_MS);
    return () => {
      window.clearInterval(timer);
      for (const type of INPUT_EVENTS) window.removeEventListener(type, input, { capture: true });
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", attention);
      window.removeEventListener("blur", attention);
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("freeze", hide);
      recorder.setAttention(false);
    };
  }, [on]);
}

/** Test seam: fresh module state with an injected clock. */
export function resetConsoleTimeTracker(nextClock?: ConsoleTimeClock): void {
  tracking = null;
  requestSeq = 0;
  appliedSeq = 0;
  lastRefresh = Number.NEGATIVE_INFINITY;
  inflight = null;
  failures = 0;
  retryAt = 0;
  lastFlush = 0;
  clock = nextClock ?? { server: serverNow, mono: () => performance.now() };
  recorder = new ConsoleTimeRecorder(clock);
  notify();
}

export function consoleTimeRecorderForTest(): ConsoleTimeRecorder {
  return recorder;
}
