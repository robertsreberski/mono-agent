import { SettingsEffects } from "./ExpandedSettings";
import { Dialog } from "@base-ui/react/dialog";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ManagedSettingsStatus, SettingsEligibility, SettingsRecovery, SettingsRestoreReview, SettingsSaveRequest, SettingsV2RestoreReview, SettingsV2SaveRequest } from "../../../../src/managed-settings.js";
import { api } from "../../api";

export function eligibilityCopy(reason: Extract<SettingsEligibility, { available: false }>["reason"], label: string): string {
  return {
    platform_unsupported: "The console can restart agents only on macOS for now.",
    not_managed: `${label} was not started as a background service on this Mac, so the console can't restart it.`,
    protocol_unavailable: `${label}'s version can't save and restart in one step. Update ${label} to use it.`,
    target_unverified: `The console couldn't verify ${label}'s startup. If it was started with an older approval, run mono-agent restart from its folder first.`,
    credential_setup_unfinished: "Restart isn’t offered while token setup is unfinished. Check Capabilities or use the owner terminal.",
    pending_settings: "An earlier save is waiting for a restart. Restart from Restart & status first.",
    controller_unavailable: `The console couldn't confirm it can bring ${label} back if a restart fails.`,
    busy: "A settings change or restart is already in progress.",
  }[reason];
}
const recoveryCopy: Record<Extract<SettingsRecovery, { status: "unavailable" }>["reason"], string> = {
  no_confirmed_save: "The save was not confirmed.", restart_not_attempted: "No restart was requested.", restart_refused: "The agent refused the restart.",
  worker_running: "The agent is still running.", down_unverified: "The console can't confirm the agent is down.",
  target_changed: "The background service changed.", owner_restore_only: "The background service is unloaded.",
  restore_not_done: "The config file was not replaced. Review again before restoring.", config_changed: "The config file changed after the save.",
  backup_missing: "The one-level backup is missing.", backup_invalid: "The backup can't be verified.", backup_changed: "The backup changed after the save.",
  credential_setup_unfinished: "Token setup is unfinished. Finish it in Capabilities or use mono-agent reconcile-credentials in the owner terminal before restoring settings.",
  prior_invalid: "The earlier settings can’t be verified. Set legacy listener hostnames in the agent folder, not through Undo.", hold_expired: "The console recovery window expired.",
  review_expired: "This recovery review expired. Check again.", automations_changed: "Automations changed this job’s pause after Review. Review again to see the current state.", already_used: "This recovery slot is no longer available.",
  controller_unavailable: "The console couldn't confirm recovery.", busy: "Another lifecycle operation is running.",
};
const startText = { not_requested: "Not requested", refused: "Refused", unknown: "Not confirmed", accepted: "Accepted" } as const;
const reconnectText = { verified: "Running the saved settings", not_confirmed: "Not confirmed", not_running: "Not running" } as const;
const time = (date: string) => new Date(date).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** One retained status owner for both Settings leaves, including a source missing from discovery. */
export function useManagedSettingsOwner(source: string | undefined) {
  const [values, setValues] = useState<ReadonlyMap<string, ManagedSettingsStatus>>(new Map());
  const [pending, setPending] = useState<string>();
  const inFlight = useRef(false);
  const requestOrder = useRef(new Map<string, number>());
  const retained = source === undefined ? undefined : values.get(source);
  const [, nextDeadlineTick] = useState(0);
  const now = Date.now();
  const expire = (state: ManagedSettingsStatus["reconnect"], until: string | undefined) => state === "waiting"
    && !(until !== undefined && now <= Date.parse(until)) ? "not_confirmed" : state;
  const reconnect = expire(retained?.reconnect, retained?.waitingUntil);
  const restoreReconnect = expire(retained?.restore?.reconnect, retained?.restore?.waitingUntil);
  const status = retained === undefined ? undefined : {
    ...retained, ...(reconnect === undefined ? {} : { reconnect }),
    ...(retained.restore === undefined ? {} : { restore: { ...retained.restore, ...(restoreReconnect === undefined ? {} : { reconnect: restoreReconnect }) } }),
  };
  const currentReconnect = status?.restore === undefined ? status?.reconnect : status.restore.reconnect;
  const deadline = retained?.restore === undefined ? retained?.waitingUntil : retained.restore.waitingUntil;
  const waitingDeadline = currentReconnect === "waiting" && deadline !== undefined ? Date.parse(deadline) : Infinity;
  useEffect(() => {
    if (!Number.isFinite(waitingDeadline)) return;
    const timer = window.setTimeout(() => nextDeadlineTick((last) => last + 1), Math.max(1, waitingDeadline - Date.now() + 1));
    return () => window.clearTimeout(timer);
  }, [waitingDeadline]);
  const nextRequest = useCallback((key: string) => {
    const next = (requestOrder.current.get(key) ?? 0) + 1;
    requestOrder.current.set(key, next);
    return next;
  }, []);
  const remember = useCallback((key: string, next: ManagedSettingsStatus | null) => {
    setValues((prior) => {
      if (next === null) {
        if (!prior.has(key)) return prior;
        const map = new Map(prior); map.delete(key); return map;
      }
      return JSON.stringify(prior.get(key)) === JSON.stringify(next) ? prior : new Map(prior).set(key, next);
    });
  }, []);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (source !== undefined) {
      const request = nextRequest(source);
      try {
        const next = await api.managedSettingsStatus(source, signal);
        if (!signal?.aborted && request === requestOrder.current.get(source)) remember(source, next);
      } catch { /* Retain the last evidence; never dispatch to refresh it. */ }
    }
  }, [source, nextRequest, remember]);
  const waiting = pending === source && source !== undefined || currentReconnect === "waiting";
  useEffect(() => {
    const abort = new AbortController();
    void refresh(abort.signal);
    const timer = waiting ? window.setInterval(() => { void refresh(abort.signal); }, 1500) : undefined;
    return () => { abort.abort(); if (timer !== undefined) window.clearInterval(timer); };
  }, [refresh, waiting]);
  const save = useCallback(async (input: SettingsSaveRequest | SettingsV2SaveRequest) => {
    if (source === undefined || inFlight.current) return null;
    inFlight.current = true; setPending(source);
    try { const next = await api.saveAndRestartSettings(source, input); if (next !== null) { nextRequest(source); remember(source, next); } if (next !== null) requestAnimationFrame(() => document.getElementById("managed-settings-title")?.focus()); return next; }
    finally { inFlight.current = false; setPending(undefined); void refresh(); }
  }, [source, nextRequest, remember, refresh]);
  const preview = useCallback(async (id: string, version: 1 | 2 = 1) => {
    if (source === undefined) return { status: "unavailable", reason: "controller_unavailable" } as const;
    return version === 2 ? await api.previewRestoreSettingsV2(source, id) : await api.previewRestoreSettings(source, id);
  }, [source]);
  const restore = useCallback(async (id: string, receipt: string, version: 1 | 2 = 1) => {
    if (source === undefined || inFlight.current) return { status: "unavailable", reason: "busy" } as const;
    inFlight.current = true; setPending(source);
    try { const next = version === 2 ? await api.restoreAndRestartSettings(source, id, receipt, 2) : await api.restoreAndRestartSettings(source, id, receipt); if (next.operation !== null) { nextRequest(source); remember(source, next.operation); } return next.result; }
    finally { inFlight.current = false; setPending(undefined); void refresh(); }
  }, [source, nextRequest, remember, refresh]);
  return { status, currentReconnect, waiting, pending: source !== undefined && pending === source, save, refresh, preview, restore };
}

export function ManagedSettingsStatusGroup({ owner, label, compact = false, offline = false }: { readonly owner: ReturnType<typeof useManagedSettingsOwner>; readonly label: string; readonly compact?: boolean; readonly offline?: boolean }) {
  const { status, pending, preview, restore, refresh } = owner;
  const [review, setReview] = useState<{ id: string; result: SettingsRestoreReview | SettingsV2RestoreReview }>();
  const [loading, setLoading] = useState(false);
  const [refusal, setRefusal] = useState<{ id: string; result: SettingsRecovery }>();
  const [dismissed, setDismissed] = useState<string>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  if (status === undefined) return null;
  const restoring = status.restore;
  const reconnect = restoring?.reconnect ?? (restoring === undefined ? status.reconnect : undefined);
  const disposition = restoring?.start ?? status.restart;
  const available = status.recovery.status === "available";
  const maybeDown = status.recovery.status === "unavailable" && status.recovery.reason === "down_unverified" && (reconnect !== "waiting" || offline);
  const restored = restoring?.kind === "restored";
  const summary = restoring?.kind === "unknown" ? "Restore not confirmed" : restoring?.kind === "not_done" ? "Nothing was restored"
    : reconnect === "verified" ? `${label} is running the ${restored ? "restored" : "saved"} settings`
      : reconnect === "waiting" ? restored ? `Starting ${label} with the restored settings` : `Restarting ${label} with the saved settings`
        : reconnect === "not_running" ? restored ? `Restored. ${label} still has not started` : `${label} did not come back`
          : reconnect === "not_confirmed" && disposition !== "refused" ? `Reconnect was not confirmed for ${label}`
            : restored ? `Restored · Start ${startText[disposition].toLowerCase()}`
              : status.save.kind === "committed" ? `Saved · Restart ${startText[disposition].toLowerCase()}`
                : status.save.kind === "not_done" ? "Nothing was saved" : "Save not confirmed";
  if (compact && reconnect === "verified" && restoring === undefined) return dismissed === status.id ? null : <div className="cap-savebar-dock">
    <div className="settings-savebar cap-savebar is-saved cap-verified-savebar" role="status">
      <span className="settings-savebar-text">Saved · <strong>Running the saved settings</strong></span>
      <button type="button" className="settings-button is-ghost" onClick={() => setDismissed(status.id)}>Dismiss</button>
    </div>
  </div>;
  const savedTime = status.save.kind === "committed" ? time(status.save.savedAt) : undefined;
  const detail = restoring?.kind === "unknown" ? "The config file may be either version. Nothing is retried."
    : restoring?.kind === "not_done" ? recoveryCopy.restore_not_done
      : reconnect === "waiting" ? "You can leave this page while the console checks."
        : reconnect === "not_running" && savedTime !== undefined && restored ? `The config file is as it was before the ${savedTime} save. Undo is used up, and the console will not try anything else.`
          : reconnect === "not_running" && savedTime !== undefined ? status.restart === "accepted"
            ? `Saved and restarted at ${savedTime}. ${label} has not started since. Nothing has been undone.`
            : `Saved at ${savedTime}. Restart was not confirmed and ${label} is not running. Nothing has been undone.` : undefined;
  const rejected = refusal?.id === status.id ? refusal.result : undefined;
  const issue = rejected?.status === "unavailable" ? rejected : status.recovery.status === "unavailable" ? status.recovery : undefined;
  const open = async () => {
    setLoading(true); setRefusal(undefined);
    try { setReview({ id: status.id, result: await preview(status.id, status.reviewVersion) }); }
    catch { setRefusal({ id: status.id, result: { status: "unavailable", reason: "controller_unavailable" } }); }
    finally { setLoading(false); }
  };
  const confirm = async () => {
    if (review?.id !== status.id || review.result.status !== "ready") return;
    try { setRefusal({ id: status.id, result: await restore(status.id, review.result.receipt, "version" in review.result ? 2 : 1) }); }
    catch { setRefusal({ id: status.id, result: { status: "unavailable", reason: "controller_unavailable" } }); }
    finally { setReview(undefined); requestAnimationFrame(() => titleRef.current?.focus()); }
  };
  return <section className="settings-group managed-settings-status" aria-busy={reconnect === "waiting" || pending} aria-labelledby="managed-settings-title">
    <div className="settings-row"><div className="settings-row-copy">
      <span className="settings-row-note">{restoring === undefined ? "Settings change" : "Undo & restart"}</span>
      <h3 id="managed-settings-title" tabIndex={-1} ref={titleRef} aria-live="polite">{summary}</h3>
      {detail !== undefined && <span className="settings-row-note">{detail}</span>}
    </div>{reconnect === "not_confirmed" && <button className="settings-button" type="button" onClick={() => void refresh()}>Check again</button>}</div>
    <dl><div className="settings-row"><dt>Save</dt><dd data-state={status.save.kind}>{status.save.kind === "committed" ? <>Committed <small>{time(status.save.savedAt)} · {status.save.changeCount} {status.save.changeCount === 1 ? "setting" : "settings"}</small></> : status.save.kind === "unknown" ? "Not confirmed" : "Not done"}</dd></div>
      <div className="settings-row"><dt>Restart</dt><dd data-state={status.restart}>{startText[status.restart]}</dd></div>
      {restoring && <><div className="settings-row"><dt>Restore</dt><dd data-state={restored ? "committed" : restoring.kind}><span>{restored ? "Restored" : restoring.kind === "not_done" ? "Not done" : "Not confirmed"}</span> {restoring.restoredAt && <small>{time(restoring.restoredAt)}</small>}</dd></div>
        <div className="settings-row"><dt>Start</dt><dd data-state={restoring.start}>{startText[restoring.start]}</dd></div></>}
      <div className="settings-row"><dt>Reconnect</dt><dd data-state={reconnect}>{reconnect === undefined ? "Not started" : reconnect === "waiting" ? `Waiting for ${label}…` : reconnect === "verified" && restored ? "Running the restored settings" : reconnectText[reconnect]}</dd></div></dl>
    {(available || maybeDown) ? <div className="settings-row"><span className="settings-row-copy"><span className="settings-row-title">Undo the last save and start {label}</span>
      <span className="settings-row-note">Restores the config file from before the {savedTime} save, then starts {label} once.</span></span><button className="settings-button" type="button" disabled={loading || pending} onClick={() => void open()}>{loading ? "Checking…" : available ? "Undo & restart…" : "Check recovery"}</button></div>
      : issue && !(restoring !== undefined && issue.reason === "already_used") && !(restoring?.kind === "not_done" && issue.reason === "restore_not_done") && reconnect !== "waiting" && reconnect !== "verified" && <div className="settings-row">{recoveryCopy[issue.reason]}</div>}
    {issue?.reason === "owner_restore_only" && <div className="settings-row"><span>Check recovery from the owner terminal with <code>mono-agent restore-settings --config &lt;path&gt;</code>. Use the agent’s config path. This command does not start the agent.</span></div>}
    {reconnect === "not_running" && issue?.reason === "hold_expired" && <div className="settings-row"><span>The owner terminal can recheck recovery with <code>mono-agent restore-settings --config &lt;path&gt;</code>, including after <code>mono-agent stop</code>.</span></div>}
    {reconnect === "not_running" && !available && <div className="settings-row"><div className="settings-row-copy">
      <span className="settings-row-title">{restored ? `Start ${label} from the owner terminal` : `Check ${label} from the owner terminal`}</span>
      {restored ? <span className="settings-row-note">Run <code>mono-agent validate</code>, then <code>mono-agent start --config &lt;path&gt;</code>. Check <code>mono-agent logs</code> if it does not start.</span>
        : <span className="settings-row-note">Check <code>mono-agent status</code> and <code>mono-agent logs</code>. Nothing is retried automatically.</span>}
    </div></div>}
    {review?.id === status.id && <Dialog.Root open onOpenChange={open => { if (!open && !pending) setReview(undefined); }}>
      <Dialog.Portal><Dialog.Backdrop className="cap-review-backdrop" /><Dialog.Popup className="sheet cap-review">
        <header className="cap-review-head"><Dialog.Title>Undo &amp; restart {label}</Dialog.Title><Dialog.Description>{label} · restores its config file · starts {label}</Dialog.Description></header>
        <div className="cap-review-body">{review.result.status === "ready" ? <>{"effects" in review.result && <SettingsEffects label={label} effects={review.result.effects} undo />}<p>Restore the exact config from before {time(review.result.savedAt)} and start {label} once. This uses the single Undo slot. Credentials and environment files are unchanged.</p><p>If the config or backup has changed, nothing is replaced.</p></> : <p role="alert">{recoveryCopy[review.result.reason]}</p>}</div>
        <footer className="cap-review-actions"><button className="settings-button" type="button" disabled={pending} onClick={() => setReview(undefined)}>Back</button>{review.result.status === "ready" && <button className="settings-button is-primary" type="button" disabled={pending} onClick={() => void confirm()}>{pending ? "Restoring…" : "Undo & restart"}</button>}</footer>
      </Dialog.Popup></Dialog.Portal>
    </Dialog.Root>}
  </section>;
}
