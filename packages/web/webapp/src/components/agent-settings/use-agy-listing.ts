import { useCallback, useEffect, useRef, useState } from "react";
import type { SettingsV2AntigravityModels } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { listedAgyModels, type AgyListing } from "./ModelChoicePicker";

/** A listing older than this is read again the next time a picker needs Antigravity models. */
export const AGY_LISTING_STALE_MS = 10 * 60_000;
/** Automatic listings in a row without a usable answer; after these only the picker's own button asks again. */
export const AGY_AUTO_ATTEMPTS = 3;
/** One follow-up after an empty or transient answer, while a picker still waits for the models. */
export const AGY_RETRY_MS = 2_000;

/** Failures worth one quiet follow-up: Antigravity may simply not have been ready yet. */
const transient = (listing: AgyListing) => listing === "error"
  || (typeof listing === "object" && (listing.status === "ok" ? listedAgyModels(listing).length === 0 : listing.reason === "failed" || listing.reason === "timeout"));
const usable = (listing: AgyListing) => typeof listing === "object" && listing.status === "ok" && listedAgyModels(listing).length > 0;

export interface AgyListingState {
  /** The last settled answer for this agent process; kept on screen while it is read again. */
  readonly listing: AgyListing;
  readonly loading: boolean;
  /** The operator's own request: always asks (once at a time), whatever was listed before. */
  readonly list: (() => void) | undefined;
  /** A picker needs Antigravity models now (opened on, or switched to, Antigravity): lists when missing, empty, stale or failed. */
  readonly ensure: (() => void) | undefined;
  /** The picker that needed them closed: no follow-up is started for it. */
  readonly release: () => void;
}

/**
 * The agent's Antigravity model listing, scoped to one agent process. The agent reads the model IDs over ACP with
 * telemetry off and without a prompt; this only asks when a picker needs them, never on page load or on a timer.
 * One request at a time, answers for another agent or process (or a superseded request) are dropped, and automatic
 * attempts stop after {@link AGY_AUTO_ATTEMPTS} without a usable answer until the operator asks or the scope changes.
 */
export function useAgyListing(discover: (() => Promise<SettingsV2AntigravityModels>) | undefined, scope: string,
  process: { readonly pid: number; readonly startedAt: string } | undefined, now: () => number = Date.now): AgyListingState {
  const [state, setState] = useState<{ readonly scope: string; readonly listing: AgyListing; readonly at?: number; readonly loading: boolean }>({ scope, listing: undefined, loading: false });
  const current = useRef({ scope, process, discover, now });
  current.current = { scope, process, discover, now };
  const flight = useRef<{ readonly scope: string; readonly id: number } | undefined>(undefined);
  const autos = useRef({ scope, count: 0 });
  const wanted = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const seq = useRef(0);
  const mounted = useRef(true);
  const settled = useRef(state);
  settled.current = state;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; window.clearTimeout(timer.current); }; }, []);
  // Another agent or process: nothing listed for the earlier one counts, and its follow-up is dropped.
  useEffect(() => { window.clearTimeout(timer.current); timer.current = undefined; }, [scope]);

  const run = useCallback((auto: boolean) => {
    const { discover: ask, scope: at, process: owner } = current.current;
    if (ask === undefined || flight.current?.scope === at) return;
    const id = ++seq.current;
    flight.current = { scope: at, id };
    window.clearTimeout(timer.current); timer.current = undefined;
    setState((previous) => previous.scope === at ? { ...previous, loading: true } : { scope: at, listing: undefined, loading: true });
    const settle = (listing: AgyListing) => {
      if (!mounted.current || flight.current?.id !== id) return;
      flight.current = undefined;
      // A late answer for an agent or process no longer shown is never applied to the current one.
      if (current.current.scope !== at) return;
      setState({ scope: at, listing, at: current.current.now(), loading: false });
      if (usable(listing)) { autos.current = { scope: at, count: 0 }; return; }
      if (!auto || !transient(listing) || !wanted.current || autos.current.count >= AGY_AUTO_ATTEMPTS) return;
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        if (!mounted.current || !wanted.current || current.current.scope !== at || autos.current.count >= AGY_AUTO_ATTEMPTS) return;
        autos.current = { scope: at, count: autos.current.count + 1 };
        run(true);
      }, AGY_RETRY_MS);
    };
    ask().then((result) => settle(owner !== undefined && (result.process.pid !== owner.pid || result.process.startedAt !== owner.startedAt) ? "error" : result),
      () => settle("error"));
  }, []);

  const ensure = useCallback(() => {
    const { scope: at, now: clock } = current.current;
    wanted.current = true;
    if (flight.current?.scope === at) return;
    const known = settled.current.scope === at ? settled.current : undefined;
    if (known !== undefined && usable(known.listing) && known.at !== undefined && clock() - known.at < AGY_LISTING_STALE_MS) return;
    if (autos.current.scope !== at) autos.current = { scope: at, count: 0 };
    if (autos.current.count >= AGY_AUTO_ATTEMPTS) return;
    autos.current = { scope: at, count: autos.current.count + 1 };
    run(true);
  }, [run]);
  const list = useCallback(() => run(false), [run]);
  const release = useCallback(() => { wanted.current = false; window.clearTimeout(timer.current); timer.current = undefined; }, []);
  const mine = state.scope === scope;
  return { listing: mine ? state.listing : undefined, loading: mine ? state.loading : false,
    list: discover === undefined ? undefined : list, ensure: discover === undefined ? undefined : ensure, release };
}
