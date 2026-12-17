import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { AlertDialog } from "@base-ui/react/alert-dialog";

import type { WebConsoleTimeReport, WebConsoleTimeTracking } from "../../../../src/contracts";
import {
  civilDate, civilDay, CONSOLE_TIME_DEVICE_NAME_MAX, CONSOLE_TIME_MAX_DAYS, formatConsoleDuration, localDate, normalizeConsoleTimeDeviceName, plainConsoleLabel,
} from "../../../../src/console-time";
import { api } from "../../api";
import {
  changeConsoleTimeTracking, drainConsoleTime, refreshConsoleTimeTracking, renameConsoleTimeDevice, retryConsoleTimeDevice, useConsoleTimeTrackingStatus,
  type ConsoleTimeThisDevice,
} from "../../console-time-tracker";
import { serverNow } from "../../server-clock";
import "./time-tracking.css";

type Range = "today" | "7" | "30" | "custom";
type Scope = { kind: "console" } | { kind: "agent"; sourceId: string; label: string } | { kind: "project"; projectId: string; name: string; sourceId: string; agentLabel?: string }
  | { kind: "conversation"; threadId: string; title: string; parents: readonly Scope[] };
const DAY_MS = 86_400_000;
const ranges: readonly { id: Range; label: string }[] = [{ id: "today", label: "Today" }, { id: "7", label: "7 days" }, { id: "30", label: "30 days" }, { id: "custom", label: "Custom" }];

function sinceLabel(at: string | undefined, timeZone: string): string {
  if (at === undefined) return "";
  return new Date(at).toLocaleString(undefined, { timeZone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
/**
 * Which bars carry a date: every day up to a week, then weekly (30 days) or
 * fortnightly (90 days), counted back from the last day so it is always
 * labelled. Edge labels align to the chart's edges so none is clipped.
 */
function labelPlacement(index: number, days: number): "start" | "center" | "end" | null {
  const step = days <= 7 ? 1 : days <= 31 ? 7 : 15;
  if ((days - 1 - index) % step !== 0) return null;
  if (days > 7 && index === days - 1) return "end";
  if (days > 7 && index < step / 2) return "start";
  return "center";
}
function dayLabel(date: string, days: number): string {
  const at = new Date(`${date}T12:00:00Z`);
  return at.toLocaleDateString(undefined, days > 7 ? { timeZone: "UTC", month: "numeric", day: "numeric" } : { timeZone: "UTC", weekday: "short", day: "numeric" });
}

export function TimeTrackingScreen({ onOpenConversation, offline = false }: {
  readonly onOpenConversation: (id: string) => void;
  readonly offline?: boolean;
}) {
  const { tracking, failed, device } = useConsoleTimeTrackingStatus();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  // A rename relabels earlier time too: the open report is fetched again, keeping its range and scope.
  const [renamed, setRenamed] = useState(0);
  // Read on open and again whenever the connection comes back.
  useEffect(() => { void refreshConsoleTimeTracking(true); }, [offline]);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const act = async (action: "enable" | "pause" | "resume" | "clear" | "disable", confirmed = false): Promise<boolean> => {
    if (busy) return false;
    setBusy(true); setError(null); setStatus("");
    try {
      const next = await changeConsoleTimeTracking(action, confirmed);
      setStatus({ enable: "Time tracking is on.", pause: "Time tracking is paused. History is kept.", resume: "Time tracking resumed.",
        clear: "Time history deleted.", disable: "Time tracking is off and its history is deleted." }[action]);
      if (next.state !== "off" || next.hasHistory) setRevision(value => value + 1);
      return true;
    } catch {
      setError("The console did not confirm this change. Refresh to check the current state.");
      void refreshConsoleTimeTracking(true);
      return false;
    } finally { setBusy(false); }
  };

  if (tracking === null && (offline || failed)) {
    return <p className="settings-notice" role={failed ? "alert" : undefined}>
      {offline ? "Time tracking needs a connection to the console service." : "Time tracking could not be loaded."}{" "}
      {failed && <button type="button" className="time-report-link" onClick={() => void refreshConsoleTimeTracking(true)}>Retry</button>}</p>;
  }
  if (tracking === null) return <p className="settings-row-note">Loading time tracking…</p>;
  return <div className="time-tracking">
    <TrackingControls tracking={tracking} timeZone={timeZone} busy={busy} act={act} />
    {/* A new epoch or device remounts the editor: no draft, message or name from before survives. */}
    {tracking.state !== "off" && <ThisBrowser key={`${tracking.epoch ?? ""}:${device.status === "named" ? String(device.deviceId) : "-"}`} device={device} paused={tracking.state === "paused"} onRenamed={() => setRenamed(value => value + 1)} />}
    <p className="settings-field-note time-tracking-feedback" role="status">{status}</p>
    {error && <p className="settings-notice" role="alert">{error}</p>}
    {!error && failed && <p className="settings-notice" role="alert">Couldn’t confirm the current state; it may be out of date.{" "}
      <button type="button" className="time-report-link" onClick={() => void refreshConsoleTimeTracking(true)}>Retry</button></p>}
    {(tracking.state !== "off" || tracking.hasHistory) && <TimeReport key={revision} timeZone={timeZone} tracking={tracking} renamed={renamed}
      thisDeviceId={device.status === "named" ? device.deviceId : null} onOpenConversation={onOpenConversation} />}
  </div>;
}

function TrackingControls({ tracking, timeZone, busy, act }: {
  readonly tracking: WebConsoleTimeTracking; readonly timeZone: string; readonly busy: boolean;
  readonly act: (action: "enable" | "pause" | "resume" | "clear" | "disable", confirmed?: boolean) => Promise<boolean>;
}) {
  const [confirm, setConfirm] = useState<"clear" | "disable" | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const state = tracking.state;
  const headline = state === "on" ? "On" : state === "paused" ? "Paused" : "Off";
  const detail = state === "on" ? `Recording since ${sinceLabel(tracking.since, timeZone)}.`
    : state === "paused" ? `Paused since ${sinceLabel(tracking.since, timeZone)}. Nothing is recorded; history stays readable.`
    : "Nothing is recorded until you turn it on.";
  const dialog = confirm === "clear"
    ? { title: "Delete time history?", body: `Deletes all recorded console time and every device name on the console host, for every device. Tracking stays ${state === "off" ? "off" : state}.`, action: "Delete history" }
    : { title: "Turn off and delete history?", body: "Stops time tracking for every device using this console and deletes all recorded console time and device names on the console host. Each browser forgets its device key.", action: "Turn off and delete" };
  return <section className="settings-page-section time-tracking-controls" aria-label="Time tracking status">
    <div className="settings-group">
      <div className="settings-row">
        <span className="settings-row-copy"><span className="settings-row-title">{headline}</span><span className="settings-row-note">{detail}</span></span>
      </div>
    </div>
    <div className="time-tracking-actions">
      {state === "off" && <button type="button" className="settings-button is-primary" disabled={busy} onClick={() => void act("enable")}>Turn on time tracking</button>}
      {state === "on" && <button type="button" className="settings-button" disabled={busy} onClick={() => void act("pause")}>Pause</button>}
      {state === "paused" && <button type="button" className="settings-button is-primary" disabled={busy} onClick={() => void act("resume")}>Resume</button>}
      {(state !== "off" || tracking.hasHistory) && <button type="button" className="settings-button" disabled={busy} onClick={() => setConfirm("clear")}>Delete history…</button>}
      {state !== "off" && <button type="button" className="settings-button is-danger" disabled={busy} onClick={() => setConfirm("disable")}>Turn off and delete history…</button>}
    </div>
    <AlertDialog.Root open={confirm !== null} onOpenChange={next => { if (!busy && !next) setConfirm(null); }}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="browser-cache-backdrop" />
        <AlertDialog.Popup className="settings-surface browser-cache-confirm" initialFocus={cancel}>
          <AlertDialog.Title>{dialog.title}</AlertDialog.Title>
          <AlertDialog.Description>{dialog.body}</AlertDialog.Description>
          <div className="browser-cache-actions">
            <AlertDialog.Close ref={cancel} className="settings-button" disabled={busy}>Cancel</AlertDialog.Close>
            <button type="button" className="settings-button is-danger" disabled={busy}
              onClick={() => { const action = confirm!; void act(action, true).then(done => { if (done) setConfirm(null); }); }}>{busy ? "Deleting…" : dialog.action}</button>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
    <details className="time-tracking-about" open={state === "off"}>
      <summary>What is measured and who can see it</summary>
      <ul>
        <li>Estimated active time: a console window is visible and focused, and you clicked, typed, scrolled or touched it within the last 2 minutes. Reading counts until then.</li>
        <li>Time with a conversation on screen counts toward that conversation. Everything else (dashboard, projects, settings) is other console time. Agent runs, streaming replies, background tabs and notifications never count.</li>
        <li>This is one record for the whole console, shared by every browser and device that opens it. Tabs or devices in use at the same moment count once in the total. It cannot tell people apart.</li>
        <li>Each browser profile is a device you can name, such as “Kitchen laptop”. It keeps a random key in this site’s storage, made when tracking is on and removed when it is turned off; nothing is read from the hardware. Another browser, a private window or clearing this site’s data counts as a new device. A device is a browser, not a person.</li>
        <li>Stored on the console host for 90 days: which minutes were active, which conversation was on screen, and on which named device. Device names are deleted with the history; no messages, titles, clicks or keystrokes are stored.</li>
        <li>Anyone who can open this console, on any device, can see this history and every device name. Days follow this browser’s time zone ({timeZone}).</li>
      </ul>
    </details>
  </section>;
}

function ThisBrowser({ device, paused, onRenamed }: { readonly device: ConsoleTimeThisDevice; readonly paused: boolean; readonly onRenamed: () => void }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ readonly text: string; readonly error: boolean } | null>(null);
  const named = device.status === "named" ? device : null;
  const value = draft ?? named?.name ?? "";
  const normalized = normalizeConsoleTimeDeviceName(value);
  const invalid = draft !== null && normalized === undefined;
  const save = async () => {
    if (named === null || normalized === undefined || saving) return;
    setSaving(true); setMessage(null);
    try {
      const saved = await renameConsoleTimeDevice(normalized);
      setDraft(null);
      onRenamed();
      setMessage({ text: saved === null ? "This console keeps no more devices." : `This browser is now “${saved.name}”, including its earlier time.`, error: false });
    } catch {
      setMessage({ text: "The name was not saved. Tracking may have changed on another device; try again.", error: true });
    } finally { setSaving(false); }
  };
  const note = device.status === "unavailable"
    ? "This browser can’t keep a device key (its site storage is blocked or full), so it has no name. Its time still counts in the total, as unnamed browsers."
    : device.status === "limit" ? "This console already keeps 64 named devices. This browser’s time still counts, as unnamed browsers, until older devices leave the 90-day history."
    : device.status === "none" ? (paused ? "This browser gets a device name the next time tracking is on." : "")
    : device.status === "pending" ? "Preparing this browser’s device name…"
    : device.status === "failed" ? "This browser’s device name could not be loaded." : "";
  return <section className="settings-page-section time-device" aria-labelledby={`${id}-title`}>
    <h2 id={`${id}-title`} className="time-report-title">This browser</h2>
    {named === null ? <p className={device.status === "failed" ? "settings-notice" : "settings-row-note"} role={device.status === "failed" ? "alert" : "status"}>{note}
      {device.status === "failed" && <>{" "}<button type="button" className="time-report-link" onClick={retryConsoleTimeDevice}>Retry</button></>}</p> : <form className="time-device-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="time-device-label" htmlFor={`${id}-name`}>Device name</label>
      <div className="time-device-row">
        <input id={`${id}-name`} className="settings-input" value={value} maxLength={CONSOLE_TIME_DEVICE_NAME_MAX * 2} autoComplete="off" spellCheck={false}
          aria-invalid={invalid || undefined} aria-describedby={`${id}-help`} onChange={event => { setDraft(event.target.value); setMessage(null); }} />
        <button type="submit" className="settings-button" disabled={saving || draft === null || normalized === undefined || normalized === named.name}>{saving ? "Saving…" : "Rename"}</button>
      </div>
      <p id={`${id}-help`} className={`settings-field-note${invalid ? " is-warning" : ""}`}>
        {invalid ? `Use 1 to ${String(CONSOLE_TIME_DEVICE_NAME_MAX)} characters, without control characters.` : "Name this browser profile, for example “Kitchen laptop”. Renaming also relabels its earlier time."}
      </p>
    </form>}
    {message && <p className={message.error ? "settings-notice" : "settings-field-note"} role={message.error ? "alert" : "status"}>{message.text}</p>}
  </section>;
}

function TimeReport({ timeZone, tracking, renamed, thisDeviceId, onOpenConversation }: {
  readonly timeZone: string; readonly tracking: WebConsoleTimeTracking; readonly renamed: number; readonly thisDeviceId: number | null;
  readonly onOpenConversation: (id: string) => void;
}) {
  const id = useId();
  const today = localDate(serverNow(), timeZone);
  const oldest = civilDate(civilDay(today)! - (CONSOLE_TIME_MAX_DAYS - 1) * DAY_MS);
  const [range, setRange] = useState<Range>("today");
  const [custom, setCustom] = useState({ from: civilDate(civilDay(today)! - 13 * DAY_MS), to: today });
  const [scope, setScope] = useState<Scope>({ kind: "console" });
  // Every answer is stored with the exact request it answers; only the one
  // for the current request (range, scope, tracking epoch, refresh) is shown.
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly report: WebConsoleTimeReport } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const fromDay = civilDay(custom.from), toDay = civilDay(custom.to);
  const customDays = fromDay !== undefined && toDay !== undefined && toDay >= fromDay ? Math.round((toDay - fromDay) / DAY_MS) + 1 : 0;
  const customError = range !== "custom" ? null
    : fromDay === undefined || toDay === undefined ? "Choose a start and an end date."
    : custom.to > today ? "The end date cannot be in the future."
    : customDays < 1 ? "The start date must be on or before the end date."
    : custom.from < oldest ? `History is kept for 90 days. Choose a start on or after ${oldest}.`
    : customDays > CONSOLE_TIME_MAX_DAYS ? `Choose at most ${String(CONSOLE_TIME_MAX_DAYS)} days.` : null;
  const query: Record<string, string> | null = customError ? null : {
    date: range === "custom" ? custom.to : today,
    days: String(range === "custom" ? customDays : range === "today" ? 1 : Number(range)),
    timeZone,
    ...(scope.kind === "agent" ? { sourceId: scope.sourceId } : scope.kind === "project" ? { projectId: scope.projectId } : scope.kind === "conversation" ? { threadId: scope.threadId } : {}),
  };
  const key = query === null ? null : JSON.stringify([query, tracking.state, tracking.epoch ?? null, refresh, renamed]);
  useEffect(() => {
    if (query === null || key === null) return;
    const controller = new AbortController();
    // Nothing from an earlier request is shown while this one runs, even for the same range.
    setLoaded(null); setFailure(null); setShowAll(false);
    void (async () => {
      // Include this browser's buffered minutes; never wait long for them.
      await drainConsoleTime();
      try {
        const next = await api.consoleTimeReport(query, controller.signal);
        if (controller.signal.aborted) return;
        setLoaded({ key, report: next });
        // Another device paused, resumed or cleared: read the state, which asks for a fresh report.
        if (next.tracking.state !== tracking.state || (next.tracking.epoch ?? null) !== (tracking.epoch ?? null)) void refreshConsoleTimeTracking(true);
      } catch {
        if (!controller.signal.aborted) { setLoaded(null); setFailure(key); }
      }
    })();
    return () => controller.abort();
  }, [key]);
  const report = loaded !== null && loaded.key === key ? loaded.report : null;
  const error = failure !== null && failure === key ? "The time report could not be loaded." : null;

  const drill = (next: Scope) => setScope(next);
  const crumbs: Scope[] = scope.kind === "conversation" ? [...scope.parents, scope] : scope.kind === "project" && scope.agentLabel ? [{ kind: "console" }, { kind: "agent", sourceId: scope.sourceId, label: scope.agentLabel }, scope]
    : scope.kind === "console" ? [scope] : [{ kind: "console" }, scope];
  const crumbLabel = (item: Scope) => item.kind === "console" ? "All activity" : item.kind === "agent" ? plainConsoleLabel(item.label, 60)
    : item.kind === "project" ? plainConsoleLabel(item.name, 60) : plainConsoleLabel(item.title, 60);
  const visible = report !== null;
  const days = report?.days ?? [];
  const max = Math.max(1, ...days.map(day => day.seconds));
  const isConsole = report?.scope.kind === "console";
  const limit = showAll ? Infinity : 10;
  const rangeLabel = range === "today" ? "Today" : range === "custom" ? `${custom.from} – ${custom.to}` : `Last ${range} days`;

  return <section className="settings-page-section time-report" aria-labelledby={`${id}-title`}>
    <div className="time-report-head">
      <h2 id={`${id}-title`} className="time-report-title">Estimated active time</h2>
      <span className="settings-row-note">Days in {timeZone}{report ? ` · updated ${new Date(report.computedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}` : ""}</span>
      <button type="button" className="settings-button is-ghost time-report-refresh" onClick={() => setRefresh(value => value + 1)}>Refresh</button>
    </div>
    <div className="settings-segmented time-report-ranges" role="radiogroup" aria-label="Range">
      {ranges.map(item => <label key={item.id} className={range === item.id ? "is-selected" : undefined}>
        <input type="radio" name={`${id}-range`} value={item.id} checked={range === item.id} onChange={() => setRange(item.id)} />{item.label}
      </label>)}
    </div>
    {range === "custom" && <div className="time-report-custom">
      <label>From <input className="settings-input" type="date" min={oldest} max={today} value={custom.from} aria-invalid={customError ? true : undefined}
        onChange={event => setCustom(value => ({ ...value, from: event.target.value }))} /></label>
      <label>To <input className="settings-input" type="date" min={oldest} max={today} value={custom.to} aria-invalid={customError ? true : undefined}
        onChange={event => setCustom(value => ({ ...value, to: event.target.value }))} /></label>
      {customError && <p className="settings-field-note is-warning" role="alert">{customError}</p>}
    </div>}
    <nav className="time-report-crumbs" aria-label="Time report scope">
      <ol>{crumbs.map((item, index) => <li key={index}>{index === crumbs.length - 1
        ? <span aria-current="page">{crumbLabel(item)}</span>
        : <button type="button" className="time-report-link" onClick={() => drill(item)}>{crumbLabel(item)}</button>}</li>)}</ol>
    </nav>
    {error && <p className="settings-notice" role="alert">{error} <button type="button" className="time-report-link" onClick={() => setRefresh(value => value + 1)}>Try again</button></p>}
    {!visible && !error && query !== null && <p className="settings-row-note">Loading…</p>}
    {visible && report && <>
      {report.partialRange && <p className="settings-field-note is-warning">History is kept for 90 days, so this range starts before the retained time.</p>}
      {tracking.state === "paused" && <p className="settings-field-note">Paused: nothing new is recorded until you resume.</p>}
      <dl className="time-report-totals" aria-label={`${rangeLabel} totals`}>
        <div><dt>Total</dt><dd>{formatConsoleDuration(report.totals.seconds)}</dd></div>
        {isConsole && <div><dt>In conversations</dt><dd>{formatConsoleDuration(report.totals.conversationSeconds)}</dd></div>}
        {isConsole && <div><dt>Other console time</dt><dd>{formatConsoleDuration(report.totals.otherSeconds ?? 0)}</dd></div>}
        {report.scope.kind === "agent" && report.agents[0] && <div><dt>No project</dt><dd>{formatConsoleDuration(report.agents[0].unassignedSeconds)}</dd></div>}
      </dl>
      {report.scope.kind === "conversation" && <button type="button" className="settings-button time-report-open" onClick={() => onOpenConversation((report.scope as { threadId: string }).threadId)}>Open conversation</button>}
      {report.totals.seconds === 0 ? <p className="settings-row-note time-report-empty">No active time recorded for this range.</p> : <>
        {days.length > 1 && <figure className="time-report-chart">
          <figcaption className="sr-only">Daily active time, {rangeLabel}</figcaption>
          <div className="time-report-bars" aria-hidden="true" style={{ "--time-report-bars": days.length } as CSSProperties}>
            {days.map((day, index) => {
              const placement = labelPlacement(index, days.length);
              return <div key={day.date} className="time-report-bar" title={`${day.date}: ${formatConsoleDuration(day.seconds)}`}>
                <span className="time-report-bar-stack" style={{ height: `${(day.seconds / max) * 100}%` }}>
                  {isConsole && <span className="time-report-other" style={{ flexGrow: day.otherSeconds ?? 0 }} />}
                  <span className="time-report-conversation" style={{ flexGrow: day.conversationSeconds }} />
                </span>
                {placement && <span className={`time-report-bar-label is-${placement}`}>{dayLabel(day.date, days.length)}</span>}
              </div>;
            })}
          </div>
          {isConsole && <p className="time-report-legend" aria-hidden="true"><span className="time-report-conversation" />In conversations <span className="time-report-other" />Other</p>}
          <details className="time-report-table">
            <summary>Daily values</summary>
            <table>
              <thead><tr><th scope="col">Day</th><th scope="col">Total</th>{isConsole && <><th scope="col">Conversations</th><th scope="col">Other</th></>}</tr></thead>
              <tbody>{days.map(day => <tr key={day.date}><th scope="row">{day.date}</th><td>{formatConsoleDuration(day.seconds)}</td>
                {isConsole && <><td>{formatConsoleDuration(day.conversationSeconds)}</td><td>{formatConsoleDuration(day.otherSeconds ?? 0)}</td></>}</tr>)}</tbody>
            </table>
          </details>
        </figure>}
        {report.scope.kind === "console" && report.agents.length > 0 && <TimeList title="By agent" total={report.totals.seconds} omitted={report.omitted.agents} rows={report.agents.slice(0, limit).map(row => ({
          key: row.sourceId, label: row.label, seconds: row.seconds, onSelect: () => drill({ kind: "agent", sourceId: row.sourceId, label: row.label }),
        }))} />}
        {(report.scope.kind === "console" || report.scope.kind === "agent") && report.projects.length > 0 && <TimeList title="By project" total={report.totals.seconds} omitted={report.omitted.projects}
          rows={report.projects.slice(0, limit).map(row => ({ key: row.projectId, label: row.name,
            note: report.scope.kind === "console" ? report.agents.find(agent => agent.sourceId === row.sourceId)?.label : undefined, seconds: row.seconds,
            onSelect: () => drill({ kind: "project", projectId: row.projectId, name: row.name, sourceId: row.sourceId,
              ...(scope.kind === "agent" ? { agentLabel: scope.label } : {}) }) }))} />}
        {report.scope.kind !== "conversation" && report.conversations.length > 0 && <TimeList title="Conversations" total={report.totals.seconds} omitted={report.omitted.conversations}
          rows={report.conversations.slice(0, limit).map(row => ({ key: row.threadId, label: row.title, seconds: row.seconds,
            note: row.archived ? "Archived" : undefined,
            onSelect: () => drill({ kind: "conversation", threadId: row.threadId, title: row.title, parents: crumbs }) }))} />}
        {report.scope.kind === "console" && (report.devices.length > 0 || report.unattributedDeviceSeconds > 0) && <>
          <TimeList title="By device" total={report.totals.seconds} omitted={report.omitted.devices}
            rows={[...report.devices.slice(0, limit).map(row => ({ key: `device-${String(row.deviceId)}`, label: row.name, seconds: row.seconds,
              note: row.deviceId === thisDeviceId ? "This browser" : undefined })),
            ...(report.unattributedDeviceSeconds > 0 ? [{ key: "device-unnamed", label: "Unnamed browsers", seconds: report.unattributedDeviceSeconds,
              note: "No device key: storage blocked, or beyond the device limit" }] : [])]} />
          <p className="settings-field-note time-device-overlap">Devices are browser profiles, not people. Time on two devices at the same moment counts on each, so devices can add up to more than the total.</p>
        </>}
        {!showAll && Math.max(report.agents.length, report.projects.length, report.conversations.length, report.devices.length) > 10
          && <button type="button" className="settings-button is-ghost" onClick={() => setShowAll(true)}>Show all rows</button>}
      </>}
    </>}
  </section>;
}

function TimeList({ title, total, rows, omitted }: {
  readonly title: string; readonly total: number;
  readonly rows: readonly { key: string; label: string; note?: string | undefined; seconds: number; onSelect?: () => void }[];
  readonly omitted: { readonly count: number; readonly seconds: number };
}) {
  const content = (row: (typeof rows)[number]) => <>
    <span className="settings-row-copy"><span className="settings-row-title time-report-row-title">{plainConsoleLabel(row.label)}</span>
      {row.note && <span className="settings-row-note">{plainConsoleLabel(row.note, 60)}</span>}</span>
    <span className="time-report-share" aria-hidden="true"><span style={{ width: `${String(Math.min(100, Math.max(2, Math.round((row.seconds / Math.max(total, 1)) * 100))))}%` }} /></span>
    <span className="settings-fact-value time-report-value">{formatConsoleDuration(row.seconds)}</span>
  </>;
  return <div className="time-report-list">
    <h3 className="dashboard-section-label">{title}</h3>
    <ul className="settings-group">
      {rows.map(row => <li key={row.key}>
        {row.onSelect ? <button type="button" className="settings-row time-report-row" onClick={row.onSelect}>{content(row)}</button>
          : <div className="settings-row time-report-row is-static">{content(row)}</div>}
      </li>)}
    </ul>
    {omitted.count > 0 && <p className="settings-field-note">{omitted.count} more not listed · {formatConsoleDuration(omitted.seconds)}</p>}
  </div>;
}
