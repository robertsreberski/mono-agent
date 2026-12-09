import { useId, useRef, useState } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useConsoleStore } from "../../console-store";
import { useDataMode, useDataModeSetting, writeDataModeSetting } from "../../data-mode";
import { dataUsageRatePerMinute, dataUsageSummary, useDataUsage } from "../../data-usage";
import { useNotifications } from "../../notifications-context";

const dataModes = { auto: "Auto", lean: "Lean", full: "Full" } as const;

export function BrowserDataSection() {
  const { clearCachedData } = useConsoleStore();
  const id = useId();
  const dataMode = useDataMode();
  const setting = useDataModeSetting();
  const usage = useDataUsage();
  const meter = dataUsageSummary(usage, dataUsageRatePerMinute());
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);

  const clear = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await clearCachedData();
      setConfirm(false);
      setStatus("Cleared cached conversations from this browser.");
    } catch { setError("Could not clear this browser’s cache. Try again."); }
    finally { setBusy(false); }
  };

  return <>
    <fieldset className="settings-field browser-data-field" aria-describedby={`${id}-mode-help`}>
      <legend className="dashboard-section-label"><span>Data mode</span><span className="settings-chip">{dataModes[dataMode]} active</span></legend>
      <div className="wake-segmented browser-data-modes">
        {(Object.keys(dataModes) as (keyof typeof dataModes)[]).map(mode => <label key={mode} className={`wake-segment${setting === mode ? " is-selected" : ""}`}>
          <input type="radio" name={`${id}-data-mode`} value={mode} checked={setting === mode} onChange={() => writeDataModeSetting(mode)} />
          {dataModes[mode]}
        </label>)}
      </div>
      <p className="settings-field-note" id={`${id}-mode-help`}>Auto follows the connection. Lean loads pictures and apps only when you ask. Full loads them automatically.</p>
    </fieldset>
    <div className="settings-group browser-settings-group">
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">This session</span><span className="settings-row-note">{usage.measured ? "Browser-measured transfers" : "Estimated data use"}</span></span>
        <span className="browser-settings-value"><span aria-hidden="true">{meter.text}</span><span className="sr-only">{meter.spoken}</span></span>
      </div>
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">Cached conversations</span><span className="settings-row-note">Copies kept by this browser for faster reopening.</span></span>
        <AlertDialog.Root open={confirm} onOpenChange={next => { if (!busy) { setConfirm(next); setError(""); } }}>
          <AlertDialog.Trigger className="settings-button">Clear cache…</AlertDialog.Trigger>
          <AlertDialog.Portal>
            <AlertDialog.Backdrop className="browser-cache-backdrop" />
            <AlertDialog.Popup className="browser-cache-confirm" initialFocus={cancel}>
              <AlertDialog.Title>Clear cached conversations?</AlertDialog.Title>
              <AlertDialog.Description>Remove copies kept by this browser. The open conversation stays visible. Server history and other devices are unchanged.</AlertDialog.Description>
              {error && <p className="settings-notice" role="alert">{error}</p>}
              <div className="browser-cache-actions">
                <AlertDialog.Close ref={cancel} className="settings-button" disabled={busy}>Cancel</AlertDialog.Close>
                <button type="button" className="settings-button is-danger" disabled={busy} onClick={() => void clear()}>{busy ? "Clearing…" : "Clear cache"}</button>
              </div>
            </AlertDialog.Popup>
          </AlertDialog.Portal>
        </AlertDialog.Root>
      </div>
    </div>
    <p className="settings-field-note browser-settings-feedback" role="status">{status}</p>
  </>;
}

const permissions = { granted: "Granted", denied: "Denied", default: "Not decided", unsupported: "Unsupported" } as const;

export function BrowserNotificationsSection() {
  const { preference, permission, canTest, busy, toggle, test } = useNotifications();
  const id = useId();
  const [feedback, setFeedback] = useState("");
  const enabled = permission === "granted" && preference === "enabled";
  const disabled = permission === "denied" || permission === "unsupported";
  const guidance = permission === "denied" ? "Allow notifications in this site’s browser settings, then reopen the console."
    : permission === "unsupported" ? "Use a secure browser that supports notifications. On iPhone or iPad, open the console from the Home Screen."
    : permission === "default" ? "Your browser will ask for permission when you turn notifications on."
    : preference === "degraded" ? "Background push isn’t connected. Turn on notifications to reconnect."
    : enabled && !canTest ? "Background push isn’t connected. Keep this page open for notifications."
    : "Get notified when a response is ready.";
  return <>
    <div className="settings-group browser-settings-group">
      <button type="button" className="settings-row settings-switch-row browser-notifications-toggle" role="switch"
        aria-checked={enabled} aria-labelledby={`${id}-push-title`} aria-describedby={`${id}-push-help`}
        aria-busy={busy || undefined} disabled={disabled || busy} onClick={() => { setFeedback(""); void toggle(setFeedback); }}>
        <span className="settings-row-copy"><span className="settings-row-title" id={`${id}-push-title`}>Push notifications on this device</span><span className="settings-row-note" id={`${id}-push-help`}>{guidance}</span></span>
        <span aria-hidden="true" className="settings-switch" data-disabled={disabled || undefined} data-checked={enabled || undefined}><span className="settings-switch-thumb" /></span>
      </button>
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">Permission</span><span className="settings-row-note">Controlled by this browser.</span></span>
        <span className="browser-settings-value">{permissions[permission]}</span>
      </div>
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">Test notification</span><span className="settings-row-note">{canTest ? "Queue a push notification for this device." : "Connect background push to send a test."}</span></span>
        <button type="button" className="settings-button" disabled={!canTest || busy} onClick={() => { setFeedback(""); void test(setFeedback); }}>Send test</button>
      </div>
    </div>
    <p className="settings-field-note browser-settings-feedback" role="status">{feedback}</p>
  </>;
}
