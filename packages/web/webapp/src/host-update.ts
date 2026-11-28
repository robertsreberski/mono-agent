import { useSyncExternalStore } from "react";

import { api } from "./api";
import type { HostUpdateView } from "./types";

/**
 * Console-wide host update state. Reads are the server's cached status (no
 * network fetch on the host); only `checkHostUpdateNow` asks the host to
 * refresh. One shared store so the header indicator and the Updates screen
 * never issue duplicate requests.
 */
export interface HostUpdateState {
  readonly view: HostUpdateView | null;
  readonly loading: boolean;
  readonly loadError: boolean;
  /** A check requested from this browser is in flight. */
  readonly requesting: boolean;
  /** Outcome of the last check requested from this browser. */
  readonly checkFeedback: { readonly tone: "ok" | "warning"; readonly message: string } | null;
}

const initial: HostUpdateState = { view: null, loading: false, loadError: false, requesting: false, checkFeedback: null };
let state: HostUpdateState = initial;
let lastLoadAt = 0;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();
const READ_THROTTLE_MS = 60_000;

function set(patch: Partial<HostUpdateState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function useHostUpdate(): HostUpdateState {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => state,
    () => state,
  );
}

/** Read the cached host status; throttled unless `force`. */
export function loadHostUpdate(options: { readonly force?: boolean } = {}): Promise<void> {
  if (loading !== undefined) return loading;
  if (options.force !== true && state.view !== null && Date.now() - lastLoadAt < READ_THROTTLE_MS) return Promise.resolve();
  set({ loading: true });
  // Deferred so a missing or throwing client still settles as a load error.
  loading = Promise.resolve().then(() => api.hostUpdate())
    .then((view) => { lastLoadAt = Date.now(); set({ view, loading: false, loadError: false }); })
    .catch(() => { set({ loading: false, loadError: true }); })
    .finally(() => { loading = undefined; });
  return loading;
}

export async function checkHostUpdateNow(): Promise<void> {
  if (state.requesting) return;
  set({ requesting: true, checkFeedback: null });
  try {
    const result = await api.checkHostUpdate();
    lastLoadAt = Date.now();
    set({
      view: { update: result.update, checking: false },
      requesting: false,
      loadError: false,
      checkFeedback: result.checkError === null
        ? { tone: "ok", message: "Update check finished." }
        : { tone: "warning", message: `Update check failed: ${result.checkError.message}` },
    });
  } catch {
    set({ requesting: false, checkFeedback: { tone: "warning", message: "The update check could not be started. Try again shortly." } });
  }
}

/** True when the header should offer the Updates screen. */
export function hostUpdateNeedsAttention(view: HostUpdateView | null): boolean {
  if (view?.update.state !== "ready") return false;
  const status = view.update.status;
  return status.availability?.state === "available" || status.rollout.restart.state === "restart_pending";
}

/** Test seam: forget cached state between tests. */
export function resetHostUpdateState(): void {
  state = initial;
  lastLoadAt = 0;
  loading = undefined;
  for (const listener of listeners) listener();
}
