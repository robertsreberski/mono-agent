import { useSyncExternalStore } from "react";

import { api } from "./api";
import { parseCheckError, parseHostUpdateView } from "./host-update-validate";

/**
 * Console-wide host update state. Reads are the server's cached status (no
 * network fetch on the host); only `checkHostUpdateNow` asks the host to
 * refresh. One shared store so the header indicator and the Updates screen
 * never issue duplicate requests.
 *
 * Every response is validated before it reaches the store: a malformed or
 * future envelope becomes `unrecognized` and a 404 from an older server
 * becomes `server_unsupported`, so nothing downstream ever throws on shape.
 * A request barrier keeps a read issued before (or during) a manual check
 * from replacing that check's result when it resolves late.
 */
export type HostUpdateDisplay =
  | NonNullable<ReturnType<typeof parseHostUpdateView>>["update"]
  | { readonly state: "unrecognized" }
  | { readonly state: "server_unsupported" };

export interface HostUpdateDisplayView {
  readonly update: HostUpdateDisplay;
  readonly checking: boolean;
}

export interface HostUpdateState {
  readonly view: HostUpdateDisplayView | null;
  readonly loading: boolean;
  readonly loadError: boolean;
  /** A check requested from this browser is in flight. */
  readonly requesting: boolean;
  /** Outcome of the last check requested from this browser. */
  readonly checkFeedback: { readonly tone: "ok" | "warning"; readonly message: string } | null;
  /** The managed console answered 503: it is still verifying itself; reads retry shortly. */
  readonly starting: boolean;
  /** The 503 persisted through the bounded retries; only an explicit Retry (or the slow header poll) reads again. */
  readonly unavailable: boolean;
}

const initial: HostUpdateState = {
  view: null, loading: false, loadError: false, requesting: false, checkFeedback: null, starting: false, unavailable: false,
};
let state: HostUpdateState = initial;
let lastLoadAt = 0;
let loading: Promise<void> | undefined;
/** Monotonic request sequence; a read publishes only when issued after the latest check started and finished. */
let sequence = 0;
let barrier = 0;
const listeners = new Set<() => void>();
const READ_THROTTLE_MS = 60_000;
const UNRECOGNIZED: HostUpdateDisplayView = { update: { state: "unrecognized" }, checking: false };
const SERVER_UNSUPPORTED: HostUpdateDisplayView = { update: { state: "server_unsupported" }, checking: false };

function set(patch: Partial<HostUpdateState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function useHostUpdate(): HostUpdateState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      resumeStartingRetry();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) pauseStartingRetry();
      };
    },
    () => state,
    () => state,
  );
}

function displayOf(value: unknown): HostUpdateDisplayView {
  return parseHostUpdateView(value) ?? UNRECOGNIZED;
}

/** The HTTP status of an `ApiError` (a server answer), or undefined when no response arrived. */
const statusOf = (error: unknown): number | undefined => {
  const status = error instanceof Error ? (error as { readonly status?: unknown }).status : undefined;
  return typeof status === "number" ? status : undefined;
};
/** A 404: an older console server without the host update routes. */
const isNotFound = (error: unknown): boolean => statusOf(error) === 404;
/** A 503: the managed console is still verifying itself and building its first snapshot. */
const isStarting = (error: unknown): boolean => statusOf(error) === 503;

/** One stalled read never blocks the loop. */
const READ_TIMEOUT_MS = 15_000;

async function readHostUpdate(): Promise<unknown> {
  if (typeof AbortSignal.timeout === "function") return await api.hostUpdate(AbortSignal.timeout(READ_TIMEOUT_MS));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), READ_TIMEOUT_MS);
  try {
    return await api.hostUpdate(abort.signal);
  } finally {
    clearTimeout(timer);
  }
}

const STARTING_RETRY_MS = 5_000;
/** Fast retries for a console that is still loading; afterwards the state is `unavailable`. */
const MAX_STARTING_RETRIES = 6;
let loadingIssued = 0;
let startingRetry: ReturnType<typeof setTimeout> | undefined;
let startingRetries = 0;
/** A fast retry is owed but waits for a subscriber and a visible document. */
let startingRetryOwed = false;
let visibilityListening = false;

const documentVisible = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

function scheduleStartingRetry(): void {
  startingRetryOwed = true;
  if (startingRetry !== undefined || listeners.size === 0 || !documentVisible()) return;
  startingRetry = setTimeout(() => {
    startingRetry = undefined;
    if (listeners.size === 0 || !documentVisible()) return;
    startingRetryOwed = false;
    void loadHostUpdate({ force: true });
  }, STARTING_RETRY_MS);
}

function pauseStartingRetry(): void {
  if (startingRetry === undefined) return;
  clearTimeout(startingRetry);
  startingRetry = undefined;
}

function resumeStartingRetry(): void {
  if (!visibilityListening && typeof document !== "undefined") {
    visibilityListening = true;
    document.addEventListener("visibilitychange", () => {
      if (documentVisible()) resumeStartingRetry();
      else pauseStartingRetry();
    });
  }
  if (startingRetryOwed && state.starting) scheduleStartingRetry();
}

/** The Updates screen's Retry: a fresh round of bounded retries. */
export function retryHostUpdate(): Promise<void> {
  startingRetries = 0;
  set({ unavailable: false, loadError: false });
  return loadHostUpdate({ force: true });
}

/** Read the cached host status; throttled unless `force`. */
export function loadHostUpdate(options: { readonly force?: boolean } = {}): Promise<void> {
  // Share an in-flight read only when no later check superseded it.
  if (loading !== undefined && loadingIssued > barrier) return loading;
  if (options.force !== true && state.view !== null && Date.now() - lastLoadAt < READ_THROTTLE_MS) return Promise.resolve();
  const issued = ++sequence;
  loadingIssued = issued;
  set({ loading: true });
  // Deferred so a missing or throwing client still settles as a load error.
  const read: Promise<void> = Promise.resolve().then(readHostUpdate)
    .then((value: unknown) => {
      if (issued <= barrier) { set({ loading: false }); return; }
      lastLoadAt = Date.now();
      startingRetries = 0;
      startingRetryOwed = false;
      set({ view: displayOf(value), loading: false, loadError: false, starting: false, unavailable: false });
    })
    .catch((error: unknown) => {
      if (issued <= barrier) { set({ loading: false }); return; }
      if (isNotFound(error)) {
        lastLoadAt = Date.now();
        set({ view: SERVER_UNSUPPORTED, loading: false, loadError: false, starting: false });
        return;
      }
      if (isStarting(error)) {
        if (state.unavailable || startingRetries >= MAX_STARTING_RETRIES) {
          // Bounded: stop the fast loop; the screen offers Retry, the header stays silent.
          startingRetryOwed = false;
          set({ loading: false, loadError: false, starting: false, unavailable: true });
          return;
        }
        // Still loading on the host: stay silent and retry shortly (only while watched and visible).
        startingRetries += 1;
        set({ loading: false, loadError: false, starting: true });
        scheduleStartingRetry();
        return;
      }
      set({ loading: false, loadError: true, starting: false });
    })
    .finally(() => { if (loading === read) loading = undefined; });
  loading = read;
  return read;
}

export async function checkHostUpdateNow(): Promise<void> {
  if (state.requesting) return;
  barrier = ++sequence;
  set({ requesting: true, checkFeedback: null });
  try {
    const result: unknown = await api.checkHostUpdate();
    const view = displayOf(result);
    const checkError = typeof result === "object" && result !== null ? parseCheckError((result as { checkError?: unknown }).checkError) : undefined;
    lastLoadAt = Date.now();
    set({
      // Keep the host's in-flight state: another (scheduled) check may still be running.
      view: { update: view.update, checking: view.checking },
      requesting: false,
      loadError: false,
      checkFeedback: view.update.state !== "ready" || checkError === undefined ? null
        : checkError === null ? { tone: "ok", message: "Update check finished." }
          : checkError.code === "recently_checked" ? { tone: "ok", message: checkError.message }
            : { tone: "warning", message: `Update check failed: ${checkError.message}` },
    });
  } catch (error) {
    const status = statusOf(error);
    set(isNotFound(error)
      ? { view: SERVER_UNSUPPORTED, requesting: false, checkFeedback: null }
      : {
          requesting: false,
          checkFeedback: {
            tone: "warning",
            message: status === undefined
              // Sent, but no response arrived: the host may still have checked.
              ? "The update check was sent, but its outcome is unknown. Showing the latest status."
              : isStarting(error)
                ? "The console is still loading the update status. Try again shortly."
                : "The update check could not be started. Try again shortly.",
          },
        });
    barrier = ++sequence;
    // A fresh read, never one superseded by this check.
    if (!isNotFound(error)) void loadHostUpdate({ force: true });
    return;
  }
  // Reads issued while the check ran may carry its in-flight state: never let them land afterwards.
  barrier = ++sequence;
}

/** True when the header should offer the Updates screen: an update is offered or an owned service needs a restart. */
export function hostUpdateNeedsAttention(view: HostUpdateDisplayView | null): boolean {
  if (view?.update.state !== "ready") return false;
  const status = view.update.status;
  return status.availability?.state === "available"
    || status.services.some((service) => service.ownership === "owned" && service.needsRestart);
}

/** Test seam: forget cached state between tests. */
export function resetHostUpdateState(): void {
  state = initial;
  lastLoadAt = 0;
  loading = undefined;
  loadingIssued = 0;
  if (startingRetry !== undefined) clearTimeout(startingRetry);
  startingRetry = undefined;
  startingRetries = 0;
  startingRetryOwed = false;
  sequence = 0;
  barrier = 0;
  for (const listener of listeners) listener();
}
