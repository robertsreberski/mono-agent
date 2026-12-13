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
const reconnectText = { waiting: "Waiting", verified: "Running the saved settings", not_confirmed: "Not confirmed", not_running: "Not running" } as const;
const time = (date: string) => new Date(date).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

interface RetainedApply {
  readonly status: ManagedSettingsStatus | null;
  // Read fence for a verification we witnessed, not a key for the history banner.
  readonly verifiedId: string | undefined;
}

const latestStep = (status: ManagedSettingsStatus | null | undefined) => status?.restore ?? status;
function waitingUntil(status: ManagedSettingsStatus | null | undefined) {
  const step = latestStep(status);
  return step?.reconnect === "waiting" && step.waitingUntil ? Date.parse(step.waitingUntil) : -Infinity;
}

/** One retained status owner for both Settings leaves, including a source missing from discovery. */
export function useManagedSettingsOwner(source: string | undefined) {
  const [values, setValues] = useState<ReadonlyMap<string, RetainedApply>>(new Map());
  const [submission, setSubmission] = useState<{ source: string; kind: "save" | "restore" }>();
  const inFlight = useRef(false);
  const requestOrder = useRef(new Map<string, number>());
  const entry = source === undefined ? undefined : values.get(source);
  const retained = entry?.status ?? undefined;
  const [, nextDeadlineTick] = useState(0);
  const now = Date.now();
  const expired = latestStep(retained)?.reconnect === "waiting" && !(waitingUntil(retained) >= now);
  const status: ManagedSettingsStatus | undefined = !retained || !expired ? retained
    : retained.restore ? { ...retained, restore: { ...retained.restore, reconnect: "not_confirmed" } }
    : { ...retained, reconnect: "not_confirmed" };
  const currentReconnect = latestStep(status)?.reconnect;
  const nextRequest = useCallback((key: string) => {
    const next = (requestOrder.current.get(key) ?? 0) + 1;
    requestOrder.current.set(key, next);
    return next;
  }, []);
  const remember = useCallback((key: string, next: ManagedSettingsStatus | null, submitted = false) => {
    setValues((prior) => {
      const previous = prior.get(key);
      const step = latestStep(next);
      const before = latestStep(previous?.status);
      // Initial verified history can arrive after editing or Review starts.
      // Only a direct write result or a transition for a tracked operation
      // invalidates live reads. Removing history after Save only does neither.
      const tracked = previous?.status?.id === next?.id && (before?.id !== step?.id || before?.reconnect !== "verified");
      const verified = step?.reconnect === "verified" && (submitted || tracked);
      const verifiedId = verified ? step.id : previous?.verifiedId;
      if (previous?.verifiedId === verifiedId && JSON.stringify(previous?.status ?? null) === JSON.stringify(next)) return prior;
      return new Map(prior).set(key, { status: next, verifiedId });
    });
  }, []);
  const readStatus = useCallback(async (key: string, signal?: AbortSignal) => {
    const request = nextRequest(key);
    try {
      const next = await api.managedSettingsStatus(key, signal);
      if (!signal?.aborted && request === requestOrder.current.get(key)) remember(key, next);
    } catch { /* Retain the last evidence; never dispatch to refresh it. */ }
  }, [nextRequest, remember]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (source !== undefined) await readStatus(source, signal);
  }, [source, readStatus]);
  const pending = submission?.source === source ? submission?.kind : undefined;
  const waiting = pending !== undefined || currentReconnect === "waiting";
  const isApplying = (key: string) => submission?.source === key || waitingUntil(values.get(key)?.status) >= now;

  // A waiting source keeps one bounded status-only poll across picker changes.
  // Settling another source must not cancel or restart an in-flight check.
  const open = source !== undefined;
  const polls = useRef(new Map<string, { until: number; stop: () => void }>());
  useEffect(() => {
    const active = polls.current;
    for (const [key, poll] of active) {
      if (!open || poll.until !== waitingUntil(values.get(key)?.status)) poll.stop();
    }
    if (!open) return;
    for (const [key, value] of values) {
      const until = waitingUntil(value.status);
      if (!(until >= now) || active.has(key)) continue;
      const controller = new AbortController();
      let reading = false;
      const timer = window.setInterval(async () => {
        if (reading || Date.now() > until) return;
        reading = true;
        await readStatus(key, controller.signal);
        reading = false;
      }, 1500);
      const deadline = window.setTimeout(() => {
        stop();
        nextDeadlineTick(last => last + 1);
      }, Math.max(1, until - Date.now() + 1));
      function stop() {
        controller.abort();
        window.clearInterval(timer);
        window.clearTimeout(deadline);
        active.delete(key);
      }
      active.set(key, { until, stop });
    }
  }, [open, values, readStatus]);
  useEffect(() => () => { for (const poll of polls.current.values()) poll.stop(); }, []);
  useEffect(() => {
    if (source === undefined || polls.current.has(source)) return;
    const abort = new AbortController();
    void refresh(abort.signal);
    return () => abort.abort();
  }, [source, refresh]);
  const finish = useCallback((key: string, operation: ManagedSettingsStatus | null) => {
    inFlight.current = false;
    setSubmission(undefined);
    if (operation === null) void readStatus(key);
    else { nextRequest(key); remember(key, operation, true); }
  }, [nextRequest, readStatus, remember]);
  const save = useCallback(async (input: SettingsSaveRequest | SettingsV2SaveRequest) => {
    if (source === undefined || inFlight.current) return null;
    inFlight.current = true; setSubmission({ source, kind: "save" });
    let operation: ManagedSettingsStatus | null = null;
    try {
      operation = await api.saveAndRestartSettings(source, input);
      return operation;
    } finally { finish(source, operation); }
  }, [source, finish]);
  const preview = useCallback(async (id: string, version: 1 | 2 = 1) => {
    if (source === undefined) return { status: "unavailable", reason: "controller_unavailable" } as const;
    return version === 2 ? await api.previewRestoreSettingsV2(source, id) : await api.previewRestoreSettings(source, id);
  }, [source]);
  const restore = useCallback(async (id: string, receipt: string, version: 1 | 2 = 1) => {
    if (source === undefined || inFlight.current) return { status: "unavailable", reason: "busy" } as const;
    inFlight.current = true; setSubmission({ source, kind: "restore" });
    let operation: ManagedSettingsStatus | null = null;
    try {
      const next = version === 2 ? await api.restoreAndRestartSettings(source, id, receipt, 2) : await api.restoreAndRestartSettings(source, id, receipt);
      operation = next.operation;
      return next.result;
    } finally { finish(source, operation); }
  }, [source, finish]);
  return { status, currentReconnect, waiting, pending, verifiedId: entry?.verifiedId, isApplying, save, refresh, preview, restore };
}

/** The three stages are evidence, not time estimates. In particular a lost
 * acknowledgement is not proof of either a refusal or a successful restart. */
function ApplySteps({ restoring, waitingForReply, disposition }: {
  readonly restoring: boolean; readonly waitingForReply: boolean; readonly disposition: ManagedSettingsStatus["restart"] | undefined;
}) {
  const start = restoring ? "Start" : "Restart";
  const steps = [
    { label: restoring ? "Restore" : "Save", state: waitingForReply ? "active" : "done" },
    { label: waitingForReply || !disposition ? start : `${start} ${startText[disposition].toLowerCase()}`,
      state: waitingForReply ? "pending" : disposition === "accepted" ? "done" : "unknown" },
    { label: "Reconnect", state: waitingForReply ? "pending" : "active" },
  ];
  return <ol className="apply-steps" aria-label="Settings progress">
    {steps.map(({ label, state }) => <li key={label} aria-current={state === "active" ? "step" : undefined}>
      <span className="host-update-bar-segment" data-indeterminate={state === "active" ? "" : undefined} aria-hidden="true">
        {state === "done" && <span className="host-update-bar-fill" style={{ width: "100%" }} />}
      </span>
      {label}{state !== "unknown" && <span className="sr-only">, {state === "active" ? "in progress" : state}</span>}
    </li>)}
  </ol>;
}

function applyResult(status: ManagedSettingsStatus, label: string, compact: boolean, offline: boolean) {
  const { save, restore } = status;
  const reconnect = restore === undefined ? status.reconnect : restore.reconnect;
  const disposition = restore?.start ?? status.restart;
  if (restore?.kind === "unknown") return { title: "Restore not confirmed", detail: "The config file may be either version. Check it in the owner terminal. Nothing is retried." };
  if (restore?.kind === "not_done") return { title: "Nothing was restored", detail: recoveryCopy.restore_not_done };
  if (save.kind === "unknown") return { title: "Save not confirmed", detail: "Check the saved file before trying again. Nothing is retried automatically." };
  if (save.kind !== "committed") return { title: "Nothing was saved", detail: "Review your changes again before saving." };
  if (reconnect === "verified") {
    const version = restore ? "restored" : "saved";
    return { title: offline ? `Last ${restore ? "start" : "restart"} verified` : `${compact ? "Running" : `${label} is running`} the ${version} settings` };
  }
  if (reconnect === "not_running") {
    const savedTime = time(save.savedAt);
    if (restore) return { title: `Restored. ${label} still has not started`, detail: `The config file is as it was before the ${savedTime} save. Undo is used up, and the console will not try anything else.` };
    return { title: `${label} did not come back`, detail: `Saved at ${savedTime}. ${label} is not running. Nothing has been undone.` };
  }
  if (reconnect === "not_confirmed" && disposition !== "refused") {
    return { title: `Reconnect was not confirmed for ${label}`, detail: status.recovery.status === "unavailable" && status.recovery.reason === "down_unverified"
      ? "The console couldn’t verify the new process. This doesn’t mean the agent stopped. Check again before taking action." : undefined };
  }
  const title = `${restore ? "Restored · Start" : "Saved · Restart"} ${startText[disposition].toLowerCase()}`;
  if (disposition === "unknown" || disposition === "accepted") return { title, detail: "Check the agent’s status before trying again." };
  return { title, detail: restore ? "Check the restored file and start the agent from the owner terminal." : "The saved settings apply on next start. Use Restart & status when ready." };
}

export function ManagedSettingsStatusGroup({ owner, label, compact = false, offline = false }: { readonly owner: ReturnType<typeof useManagedSettingsOwner>; readonly label: string; readonly compact?: boolean; readonly offline?: boolean }) {
  const { status, pending, preview, restore, refresh } = owner;
  const [review, setReview] = useState<{ id: string; result: SettingsRestoreReview | SettingsV2RestoreReview }>();
  const [loading, setLoading] = useState(false);
  const [refusal, setRefusal] = useState<{ id: string; result: SettingsRecovery }>();
  const [dismissed, setDismissed] = useState<string>();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const applying = owner.waiting;
  useEffect(() => {
    if (!applying) return;
    // Let the review dialog release its focus trap before handing off.
    const frame = requestAnimationFrame(() => titleRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [applying]);
  const isRestore = pending ? pending === "restore" : status?.restore !== undefined;
  const action = isRestore ? "Undo & restart" : "Save & restart";
  const disposition = status?.restore?.start ?? status?.restart ?? "not_requested";
  const progressTitle = pending === "save" ? `Saving settings for ${label}…` : pending === "restore" ? `Restoring settings for ${label}…`
    : disposition !== "accepted" ? `Waiting for ${label} to reconnect`
    : isRestore ? `Starting ${label} with the restored settings` : `Restarting ${label} with the saved settings`;
  if (applying) return <section className="host-update-progress managed-settings-status" data-result="active" aria-labelledby="managed-settings-title">
    <div className="host-update-progress-head"><div className="host-update-progress-copy">
      <span className="settings-row-note">{action}</span>
      <h2 className="host-update-headline" id="managed-settings-title" tabIndex={-1} ref={titleRef} aria-live="polite">{progressTitle}</h2>
    </div></div>
    <ApplySteps restoring={isRestore} waitingForReply={pending !== undefined} disposition={disposition} />
    <p className="host-update-detail">{pending ? `Waiting for confirmation. The console will check for ${label} after ${isRestore ? "startup" : "restart"}.`
      : `A brief disconnect is normal. The console will verify the ${isRestore ? "restored" : "saved"} settings and refresh this page automatically.`}</p>
  </section>;
  if (status === undefined) return null;
  const restoring = status.restore;
  const reconnect = owner.currentReconnect;
  const available = status.recovery.status === "available";
  const unverified = status.recovery.status === "unavailable" && status.recovery.reason === "down_unverified";
  const restored = restoring?.kind === "restored";
  const { title, detail } = applyResult(status, label, compact, offline);
  const verified = reconnect === "verified";
  const resultId = restoring?.id ?? status.id;
  if (compact && verified && dismissed === resultId) return null;
  const savedTime = status.save.kind === "committed" ? time(status.save.savedAt) : undefined;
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
    finally { setReview(undefined); }
  };
  const canCheck = (reconnect === "not_confirmed" && disposition !== "refused" && issue?.reason !== "owner_restore_only")
    || (reconnect === "not_running" && !available) || restoring?.kind === "unknown" || status.save.kind === "unknown" || disposition === "unknown" && !reconnect;
  return <section className="host-update-progress managed-settings-status" data-result={verified ? "succeeded" : "interrupted"} aria-labelledby="managed-settings-title">
    <div className="host-update-progress-head"><div className="host-update-progress-copy">
      <span className="settings-row-note">{action}{verified && savedTime && ` · ${restoring?.restoredAt ? time(restoring.restoredAt) : savedTime}`}</span>
      <h2 className="host-update-headline" id="managed-settings-title" tabIndex={-1} ref={titleRef} aria-live="polite">{title}</h2>
      {detail !== undefined && <span className="host-update-detail">{detail}</span>}
    </div>{verified && compact ? <button className="settings-button is-ghost" type="button" onClick={() => setDismissed(resultId)}>Dismiss</button>
      : canCheck && <button className="settings-button" type="button" onClick={() => void refresh()}>Check again</button>}</div>
    {(!compact || !verified) && <dl><div className="settings-row"><dt>Save</dt><dd data-state={status.save.kind}>{status.save.kind === "committed" ? <>Committed <small>{time(status.save.savedAt)} · {status.save.changeCount} {status.save.changeCount === 1 ? "setting" : "settings"}</small></> : status.save.kind === "unknown" ? "Not confirmed" : "Not done"}</dd></div>
      <div className="settings-row"><dt>Restart</dt><dd data-state={status.restart}>{startText[status.restart]}</dd></div>
      {restoring && <><div className="settings-row"><dt>Restore</dt><dd data-state={restored ? "committed" : restoring.kind}><span>{restored ? "Restored" : restoring.kind === "not_done" ? "Not done" : "Not confirmed"}</span> {restoring.restoredAt && <small>{time(restoring.restoredAt)}</small>}</dd></div>
        <div className="settings-row"><dt>Start</dt><dd data-state={restoring.start}>{startText[restoring.start]}</dd></div></>}
      <div className="settings-row"><dt>Reconnect</dt><dd data-state={reconnect}>{reconnect === undefined ? "Not started" : reconnect === "verified" && offline ? "Verified at startup" : reconnect === "verified" && restored ? "Running the restored settings" : reconnectText[reconnect]}</dd></div></dl>}
    {available && rejected?.status === "unavailable" && <p role="alert" className="host-update-detail">{recoveryCopy[rejected.reason]}</p>}
    {available ? <div className="settings-row"><span className="settings-row-copy"><span className="settings-row-title">Undo the last save and start {label}</span>
      <span className="settings-row-note">Restores the config file from before the {savedTime} save, then starts {label} once.</span></span><button className="settings-button" type="button" disabled={loading} onClick={() => void open()}>{loading ? "Checking…" : "Undo & restart…"}</button></div>
      : issue && !(restoring !== undefined && issue.reason === "already_used") && !(restoring?.kind === "not_done" && issue.reason === "restore_not_done") && !unverified && !verified && <div className="settings-row">{recoveryCopy[issue.reason]}</div>}
    {issue?.reason === "owner_restore_only" && <div className="settings-row"><span>Check recovery from the owner terminal with <code>mono-agent restore-settings --config &lt;path&gt;</code>. Use the agent’s config path. This command does not start the agent.</span></div>}
    {reconnect === "not_running" && issue?.reason === "hold_expired" && <div className="settings-row"><span>The owner terminal can recheck recovery with <code>mono-agent restore-settings --config &lt;path&gt;</code>, including after <code>mono-agent stop</code>.</span></div>}
    {reconnect === "not_running" && !available && <div className="settings-row"><div className="settings-row-copy">
      <span className="settings-row-title">{restored ? `Start ${label} from the owner terminal` : `Check ${label} from the owner terminal`}</span>
      {restored ? <span className="settings-row-note">Run <code>mono-agent validate</code>, then <code>mono-agent start --config &lt;path&gt;</code>. Check <code>mono-agent logs</code> if it does not start.</span>
        : <span className="settings-row-note">Check <code>mono-agent status</code> and <code>mono-agent logs</code>. Nothing is retried automatically.</span>}
    </div></div>}
    {available && review?.id === status.id && <Dialog.Root open onOpenChange={open => { if (!open) setReview(undefined); }}>
      <Dialog.Portal><Dialog.Backdrop className="cap-review-backdrop" /><Dialog.Popup className="sheet cap-review">
        <header className="cap-review-head"><Dialog.Title>Undo &amp; restart {label}</Dialog.Title><Dialog.Description>{label} · restores its config file · starts {label}</Dialog.Description></header>
        <div className="cap-review-body">{review.result.status === "ready" ? <>{"effects" in review.result && <SettingsEffects label={label} effects={review.result.effects} undo />}<p>Restore the exact config from before {time(review.result.savedAt)} and start {label} once. This uses the single Undo slot. Credentials and environment files are unchanged.</p><p>If the config or backup has changed, nothing is replaced.</p></> : <p role="alert">{recoveryCopy[review.result.reason]}</p>}</div>
        <footer className="cap-review-actions"><button className="settings-button" type="button" onClick={() => setReview(undefined)}>Back</button>{review.result.status === "ready" && <button className="settings-button is-primary" type="button" onClick={() => void confirm()}>Undo &amp; restart</button>}</footer>
      </Dialog.Popup></Dialog.Portal>
    </Dialog.Root>}
  </section>;
}
