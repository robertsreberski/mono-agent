import { useEffect, useSyncExternalStore } from "react";

import type { WebConsoleTimeAction, WebConsoleTimeDevice, WebConsoleTimeSegment, WebConsoleTimeTracking } from "../../src/contracts";
import { api, ApiError } from "./api";
import { CONSOLE_TIME_DEVICE_STORAGE_KEY, ensureConsoleTimeDeviceKey, forgetConsoleTimeDeviceKey, readConsoleTimeDeviceKey } from "./console-time-device";
import { ConsoleTimeRecorder, type ConsoleTimeClock } from "./console-time-recorder";
import { serverNow } from "./server-clock";

/**
 * The browser side of console time tracking: one shared tracking state, one
 * recorder, and the flushes that carry its stretches to the service.
 *
 * Nothing here listens for activity or writes until the console's state is
 * `on`. Owner actions are serialized and their answers are authoritative: a
 * read or activity answer is applied only when no action started or finished
 * while it was in flight, and never over a newer answer. Timestamps use the
 * shared server clock, which only the live event stream calibrates; a slow
 * activity answer never moves it.
 */
export const FLUSH_INTERVAL_MS = 60_000;
/** How long pausing or opening a report waits for buffered time to reach the service. */
export const DRAIN_DEADLINE_MS = 2_000;
const TICK_MS = 5_000;
const REFRESH_MIN_MS = 60_000;
const BACKOFF_MS = [15_000, 60_000, 300_000] as const;
const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

/** This browser profile as a named device. */
export type ConsoleTimeThisDevice =
  /** Tracking is off, or paused before this browser ever had a key. */
  | { readonly status: "none" }
  | { readonly status: "pending" }
  | ({ readonly status: "named" } & WebConsoleTimeDevice)
  /** Site storage is blocked: this browser's time counts, unattributed. */
  | { readonly status: "unavailable" }
  /** The console already keeps the maximum number of devices. */
  | { readonly status: "limit" }
  /** The lookup failed; Retry, or the next state answer, asks again. */
  | { readonly status: "failed" };

export interface ConsoleTimeTrackingStatus {
  /** The last authoritative state, or null before the first answer. */
  readonly tracking: WebConsoleTimeTracking | null;
  /** The latest read failed; the state shown (if any) may be out of date. */
  readonly failed: boolean;
  readonly device: ConsoleTimeThisDevice;
}

type Listener = () => void;
const listeners = new Set<Listener>();
let status: ConsoleTimeTrackingStatus = { tracking: null, failed: false, device: { status: "none" } };
/** Device answers apply only for the newest lookup or rename. */
let deviceSeq = 0;
/** The epoch and key this browser's device was last resolved (or is being resolved) under. */
let deviceEpoch: string | null = null;
let deviceKeyAt: string | null | "creating" | "failed" = null;
let requestSeq = 0;
let appliedSeq = 0;
/** Changes whenever an owner action starts or ends; observations from across it are dropped. */
let actionGeneration = 0;
let actionsInFlight = 0;
let actionChain: Promise<unknown> = Promise.resolve();
/** Tracking changed under this tab (a 409) or a read failed: ask again on the next chance. */
let stale = false;
let lastRefresh = Number.NEGATIVE_INFINITY;
let refreshRetryAt = 0;
let refreshFailures = 0;
let clock: ConsoleTimeClock = { server: serverNow, mono: () => performance.now() };
let recorder = new ConsoleTimeRecorder(clock);

let inflight: Promise<FlushOutcome> | null = null;
/**
 * A batch whose answer was lost: resent exactly as first sent, with the same
 * device key, before any new time. The service may already have it, so a key
 * changed meanwhile (cleared site data) must not count it on a second device.
 */
let retryBatch: { readonly epoch: string; readonly device: string | undefined; readonly segments: readonly WebConsoleTimeSegment[] } | null = null;
let failures = 0;
let retryAt = 0;
let lastFlush = 0;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function apply(next: WebConsoleTimeTracking): void {
  stale = false;
  refreshFailures = 0;
  refreshRetryAt = 0;
  status = { ...status, tracking: next, failed: false };
  const epoch = next.state === "on" ? next.epoch ?? null : null;
  if (epoch !== recorder.epoch) { retryBatch = null; failures = 0; retryAt = 0; }
  recorder.setEpoch(epoch);
  syncDevice(next);
  notify();
}

function setDevice(seq: number, device: ConsoleTimeThisDevice): void {
  if (seq !== deviceSeq) return;
  status = { ...status, device };
  notify();
}

/** The stored key, or null when there is none or storage cannot be read. */
function storedDeviceKey(): string | null {
  const key = readConsoleTimeDeviceKey();
  return typeof key === "string" && key !== "unavailable" ? key : null;
}

/**
 * Keep this browser's device in step with the state and the stored key: no
 * key while off (an existing one is forgotten), a key created once tracking
 * is on, and its name looked up once per epoch and key. Any change of epoch
 * or key drops the shown name and number at once, before asking again, so
 * nothing from deleted history or another key is ever shown as this browser.
 */
function syncDevice(next: WebConsoleTimeTracking, force = false): void {
  if (next.state === "off" || next.epoch === undefined) {
    deviceSeq += 1;
    deviceEpoch = null;
    deviceKeyAt = null;
    forgetConsoleTimeDeviceKey();
    if (status.device.status !== "none") status = { ...status, device: { status: "none" } };
    return;
  }
  const current = storedDeviceKey();
  if (!force && deviceEpoch === next.epoch && (deviceKeyAt === "creating" || deviceKeyAt === current)) return;
  deviceEpoch = next.epoch;
  deviceKeyAt = next.state === "on" && current === null ? "creating" : current;
  const seq = ++deviceSeq;
  const epoch = next.epoch;
  const create = next.state === "on";
  status = { ...status, device: { status: "pending" } };
  void (async () => {
    // The fence is checked inside the lock and the fallback, right before any
    // write: a turn-off (or a newer epoch) while waiting creates nothing.
    const stored = create ? await ensureConsoleTimeDeviceKey(() => seq === deviceSeq) : readConsoleTimeDeviceKey();
    if (seq !== deviceSeq) return;
    if (stored === null && !create) { deviceKeyAt = null; setDevice(seq, { status: "none" }); return; }
    if (stored === null || stored === "unavailable") { deviceKeyAt = null; setDevice(seq, { status: "unavailable" }); return; }
    deviceKeyAt = stored;
    try {
      const answer = await api.consoleTimeDevice({ epoch, device: stored });
      setDevice(seq, answer.device === null ? { status: "limit" } : { status: "named", ...answer.device });
    } catch {
      // Shown as failed with Retry; the next state answer under this epoch also asks again.
      if (seq !== deviceSeq) return;
      deviceKeyAt = "failed";
      setDevice(seq, { status: "failed" });
    }
  })();
}

/** Ask for this browser's device again (after a failed lookup, or the key changed in another tab). */
export function retryConsoleTimeDevice(): void {
  if (status.tracking === null) return;
  syncDevice(status.tracking, true);
  notify();
}

/** The key sent with new activity: read at each flush, so every tab converges on the stored one. */
function deviceKeyForActivity(): string | undefined {
  return storedDeviceKey() ?? undefined;
}

/**
 * Rename this browser profile for all its retained time. Fenced by the
 * current epoch on the service; a lookup answer still in flight cannot
 * overwrite the new name here. Only the key whose name is shown is renamed.
 */
export async function renameConsoleTimeDevice(name: string): Promise<WebConsoleTimeDevice | null> {
  const tracking = status.tracking;
  const key = storedDeviceKey();
  if (tracking === null || tracking.state === "off" || tracking.epoch === undefined || key === null
    || status.device.status !== "named" || key !== deviceKeyAt) {
    retryConsoleTimeDevice();
    throw new Error("This browser's device changed; check its name and try again.");
  }
  const seq = ++deviceSeq;
  try {
    const answer = await api.consoleTimeDevice({ epoch: tracking.epoch, device: key, name });
    setDevice(seq, answer.device === null ? { status: "limit" } : { status: "named", ...answer.device });
    return answer.device;
  } catch (error) {
    if (seq === deviceSeq) deviceEpoch = null;
    if (error instanceof ApiError && error.status === 409) void refreshConsoleTimeTracking(true);
    throw error;
  }
}

interface Ticket { readonly seq: number; readonly generation: number }
function observe(): Ticket {
  return { seq: ++requestSeq, generation: actionGeneration };
}

/** A read or activity answer: dropped if an owner action overlapped it or a newer answer exists. */
function adoptObservation(next: WebConsoleTimeTracking, ticket: Ticket): void {
  if (actionsInFlight > 0 || ticket.generation !== actionGeneration || ticket.seq < appliedSeq) return;
  appliedSeq = ticket.seq;
  apply(next);
}

export function useConsoleTimeTrackingStatus(): ConsoleTimeTrackingStatus {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => status,
    () => status,
  );
}

export function useConsoleTimeTrackingState(): WebConsoleTimeTracking | null {
  return useConsoleTimeTrackingStatus().tracking;
}

/** Read the console state, at most once a minute unless forced. */
export async function refreshConsoleTimeTracking(force = false): Promise<void> {
  const started = clock.mono();
  if (!force && (started - lastRefresh < REFRESH_MIN_MS || started < refreshRetryAt)) return;
  lastRefresh = started;
  const ticket = observe();
  try {
    adoptObservation(await api.consoleTimeTracking(), ticket);
  } catch {
    // Unknown state records nothing new; focus, the tick or Retry asks again.
    if (ticket.seq < appliedSeq) return;
    stale = true;
    lastRefresh = Number.NEGATIVE_INFINITY;
    refreshRetryAt = clock.mono() + BACKOFF_MS[Math.min(refreshFailures, BACKOFF_MS.length - 1)]!;
    refreshFailures += 1;
    status = { ...status, failed: true };
    notify();
  }
}

type FlushOutcome = "empty" | "sent" | "joined" | "changed" | "refused" | "failed";

/**
 * Send buffered stretches, closing and reopening the open one. A lost answer
 * is retried with the identical timestamps (the service unions them), a
 * changed state discards the buffer, and a refused body is dropped rather
 * than retried forever.
 */
export async function flushConsoleTime(options: { readonly keepalive?: boolean } = {}): Promise<FlushOutcome> {
  if (inflight !== null && options.keepalive !== true) { await inflight; return "joined"; }
  let batch = retryBatch;
  retryBatch = null;
  if (batch === null || batch.epoch !== recorder.epoch) {
    const taken = recorder.take();
    if (taken === null) return "empty";
    batch = { epoch: taken.epoch, device: deviceKeyForActivity(), segments: taken.segments };
  }
  const sent = batch;
  lastFlush = clock.mono();
  const ticket = observe();
  const run = (async (): Promise<FlushOutcome> => {
    try {
      adoptObservation(await api.recordConsoleTime({ epoch: sent.epoch, ...(sent.device === undefined ? {} : { device: sent.device }), segments: sent.segments },
        options.keepalive === true), ticket);
      if (sent.epoch === recorder.epoch) { failures = 0; retryAt = 0; }
      return "sent";
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // Only the epoch this tab still records under is affected; an answer
        // about an older epoch must not wipe time captured after a change.
        if (sent.epoch === recorder.epoch) {
          retryBatch = null;
          recorder.setEpoch(null);
          stale = true;
          await refreshConsoleTimeTracking(true);
        }
        return "changed";
      }
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
        return "refused"; // invalid; never resent
      }
      if (sent.epoch === recorder.epoch) {
        // At most one uncertain batch: a later failure while one waits keeps the older one.
        retryBatch ??= sent;
        retryAt = clock.mono() + BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]!;
        failures += 1;
      }
      return "failed";
    }
  })();
  if (options.keepalive === true) return await run;
  inflight = run.finally(() => { inflight = null; });
  return await inflight;
}

/**
 * Send what was captured up to this call, waiting at most `deadlineMs` (the
 * requests themselves are not cancelled and may finish later): join a flush
 * already in flight, then send once more for the time captured meanwhile
 * (the open stretch included). At most one new request, so activity that
 * continues during the round trip never makes it repeat.
 */
export async function drainConsoleTime(deadlineMs = DRAIN_DEADLINE_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, deadlineMs); });
  const work = (async () => {
    if (inflight !== null) await inflight;
    if (retryBatch !== null || recorder.hasActivity) await flushConsoleTime();
  })();
  try { await Promise.race([work, deadline]); } finally { clearTimeout(timer); }
}

/**
 * Owner actions, one at a time. Pausing sends what is buffered first, when
 * it can; deleting discards it with the rotated epoch.
 */
export function changeConsoleTimeTracking(action: WebConsoleTimeAction, confirmed = false): Promise<WebConsoleTimeTracking> {
  const run = actionChain.then(async () => {
    if (action === "pause" && status.tracking?.state === "on") await drainConsoleTime();
    actionsInFlight += 1;
    actionGeneration += 1;
    try {
      const next = await api.changeConsoleTimeTracking(action, confirmed);
      appliedSeq = ++requestSeq;
      apply(next);
      return next;
    } catch (error) {
      // The outcome is unknown: read the state again once this action is over.
      stale = true;
      throw error;
    } finally {
      actionsInFlight -= 1;
      actionGeneration += 1;
    }
  });
  actionChain = run.catch(() => undefined);
  return run;
}

function attentive(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

/**
 * Track the console while it is open. `threadId` is the conversation whose
 * messages are actually on screen (null on the dashboard, Settings, a project
 * page, a phone's list or a conversation that failed to load).
 *
 * Regaining focus or visibility does not by itself count: a trusted input is
 * still needed. The click or key that brings the window back is such an
 * input, so it starts a new stretch right away.
 */
export function useConsoleTimeRecorder(threadId: string | null, connected: boolean): void {
  const { tracking } = useConsoleTimeTrackingStatus();
  const on = tracking?.state === "on";
  useEffect(() => { recorder.setScope(threadId); }, [threadId]);
  useEffect(() => {
    if (!connected) return;
    void refreshConsoleTimeTracking(true);
    // While on and in step, every flush answer carries the state; otherwise re-read on return.
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      if (stale) void refreshConsoleTimeTracking(true);
      else if (status.tracking?.state !== "on") void refreshConsoleTimeTracking();
    };
    // Another tab changed this profile's key (created, replaced, or removed by
    // a turn-off or cleared site data): drop the shown name at once, then read
    // the state; the answer resolves the device again, or forgets it when off.
    // Nothing is created here, so a stale tab cannot recreate a removed key.
    const storage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== CONSOLE_TIME_DEVICE_STORAGE_KEY) return;
      if (status.tracking === null || status.tracking.state === "off") return;
      deviceSeq += 1;
      deviceEpoch = null;
      deviceKeyAt = null;
      status = { ...status, device: { status: "pending" } };
      notify();
      void refreshConsoleTimeTracking(true);
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("storage", storage);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("storage", storage);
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
      // A 409 or failed read left this tab out of step: keep asking, with backoff.
      if (stale && now >= refreshRetryAt) { void refreshConsoleTimeTracking(true); return; }
      // A failed final send can be the only pending time once the user goes idle.
      if ((retryBatch !== null || recorder.hasActivity) && now - lastFlush >= FLUSH_INTERVAL_MS && now >= retryAt) void flushConsoleTime();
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
  status = { tracking: null, failed: false, device: { status: "none" } };
  deviceSeq = 0;
  deviceEpoch = null;
  deviceKeyAt = null;
  retryBatch = null;
  requestSeq = 0;
  appliedSeq = 0;
  actionGeneration = 0;
  actionsInFlight = 0;
  actionChain = Promise.resolve();
  stale = false;
  lastRefresh = Number.NEGATIVE_INFINITY;
  refreshRetryAt = 0;
  refreshFailures = 0;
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
