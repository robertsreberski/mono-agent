import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

import { isHostTimestamp } from "../../host-update-validate";
import type { DisplayProgress, DisplayServiceProgress, DisplayUpdateOperation, DisplayUpdateStatus } from "../../host-update-validate";
import { ActivityElapsed } from "../assistant-ui/ActivityElapsed";
import {
  cohortText, CONSOLE_STEPS, nextAnnouncement, operationDuration, overallFraction, phaseHeadline, plural, restartCohort, segmentDuration, SEGMENT_LABELS,
  segmentShares, serviceStepText, stepText,
} from "./host-update-progress";
import type { Announcement } from "./host-update-progress";
import { moveNeedsRepair, needsUpdateRecovery } from "./useHostUpdateApply";
import type { useHostUpdateApply } from "./useHostUpdateApply";

const RESULT = { succeeded: "Update succeeded", failed: "Update failed", interrupted: "Update interrupted", unknown: "Update result unknown" } as const;
const MOVE_RESULT = { succeeded: "Moved to the managed clone", failed: "Move failed — nothing was moved", interrupted: "Move interrupted", unknown: "Move result unknown" } as const;
/** Older hosts: one coarse stage, no segments. */
const STAGE = { preparing: "Preparing update…", "creating-clone": "Creating the managed clone…", building: "Building the target…", "restarting-services": "Restarting services…", "restarting-console": "Console restarting — reconnecting…", unknown: "Updating…" } as const;
const SERVICE = { pending: "Pending", restarting: "Restarting", new: "Updated", failed: "Failed", "not-running": "Not running", "on-target": "Already on target", "skipped-managed-elsewhere": "Managed elsewhere", "skipped-changed": "Changed since planning — skipped", "needs-repair": "Needs repair on the host", unknown: "Unknown" } as const;
const CLI = <code>mono-agent update status</code>;
/** Rows an update works through; the others were left as they are (an agent that changed since planning among them). */
const WORKED = new Set<DisplayServiceProgress["state"]>(["pending", "restarting", "new", "failed", "needs-repair", "unknown"]);

/** The fixed command for the managed clone's CLI (the same text the host prints). */
export const MANAGED_CLONE_COMMAND = 'node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"';

export function targetText(target: DisplayUpdateOperation["target"]): string {
  return `${target.channel === "stable" ? `v${target.version ?? ""}` : "main"} · ${target.commit.slice(0, 8)}`;
}

export function ageText(elapsed: number): string {
  if (!Number.isFinite(elapsed)) return "at an unknown time";
  const minutes = Math.floor(Math.max(0, elapsed) / 60_000);
  if (minutes < 1) return "just now";
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });
  return days >= 7 ? format.format(-Math.floor(days / 7), "week") : days > 0 ? format.format(-days, "day")
    : hours > 0 ? format.format(-hours, "hour") : format.format(-minutes, "minute");
}

/** How long ago a host time was; undefined when the host sent no usable time. */
export function ageOf(iso: string | null | undefined, now = Date.now()): string | undefined {
  return isHostTimestamp(iso) ? ageText(now - Date.parse(iso)) : undefined;
}

function clockTime(iso: string): string {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "";
}

/** The host's typed cause of a failed or interrupted operation (fixed text) and the next step. */
function FailureCause({ failure }: { readonly failure: NonNullable<DisplayUpdateOperation["failure"]> }) {
  return <>
    <p className="host-update-detail host-update-failure" data-code={failure.code}>{failure.message}</p>
    <p className="host-update-detail">Next: {failure.remedy}</p>
  </>;
}

/**
 * A segment as shown: once the operation is no longer active nothing is in
 * progress (an older host may still report a part active; it stopped there).
 */
function shownState(state: DisplayProgress["segments"][number]["state"], active: boolean): DisplayProgress["segments"][number]["state"] {
  return !active && state === "active" ? "failed" : state;
}

/**
 * The segmented bar: each applicable segment's share by fixed weight, filled
 * by step count. An active segment without a count shimmers (no motion under
 * reduced motion). One `progressbar` with a spoken summary; the segments
 * themselves are presentation. While the checks have no count, the value is
 * the work already done and the spoken text says the services are being
 * checked.
 */
function ProgressBar({ progress, label, active }: { readonly progress: DisplayProgress; readonly label: string; readonly active: boolean }) {
  const percent = Math.round(overallFraction(progress) * 100);
  const indeterminate = active && progress.segments.some((segment) => segment.state === "active" && (segment.total === null || segment.total <= 0));
  const checking = indeterminate && progress.segments.some((segment) => segment.id === "preflight" && segment.state === "active");
  const valueText = checking ? `Checking services — ${String(percent)}% of the update done` : `${String(percent)}% · ${label}`;
  return <div className="host-update-bar" role="progressbar" aria-label="Overall progress" aria-valuemin={0} aria-valuemax={100}
    aria-valuenow={percent} aria-valuetext={valueText}>
    {segmentShares(progress).map(({ segment, share }) => {
      const state = shownState(segment.state, active);
      const fill = segment.state === "done" ? 1 : segment.total === null || segment.total <= 0 ? 0 : Math.min(1, segment.completed / segment.total);
      return <span key={segment.id} className="host-update-bar-segment" data-segment={segment.id} data-state={state}
        data-indeterminate={state === "active" && (segment.total === null || segment.total <= 0) ? "" : undefined} style={{ flexGrow: share }}>
        <span className="host-update-bar-fill" style={{ width: `${String(Math.round(fill * 1000) / 10)}%` }} />
      </span>;
    })}
  </div>;
}

/** The parts of the update, with what each took once it ended. Only an active operation has a current part. */
function PhaseList({ progress, active }: { readonly progress: DisplayProgress; readonly active: boolean }) {
  return <ol className="host-update-phases" aria-label="Update steps">
    {progress.segments.filter((segment) => segment.id !== "prepare").map((segment) => {
      const shown = shownState(segment.state, active);
      const duration = shown === "done" ? segmentDuration(segment) : undefined;
      const state = !active && shown === "pending" ? "not-reached" : shown;
      return <li key={segment.id} data-state={state} aria-current={shown === "active" ? "step" : undefined}>
        <i aria-hidden="true" />
        <span className="host-update-phase-name">{SEGMENT_LABELS[segment.id]}</span>
        <span className="sr-only">{shown === "done" ? ", done" : shown === "active" ? ", in progress" : shown === "failed" ? (segment.state === "active" ? ", stopped" : ", failed")
          : shown === "skipped" ? ", nothing to do" : !active ? ", not reached" : ", waiting"}</span>
        {duration !== undefined && <span className="host-update-phase-time" aria-label={`took ${duration}`}>{duration}</span>}
        {shown === "skipped" && <span className="host-update-phase-time" aria-hidden="true">—</span>}
      </li>;
    })}
  </ol>;
}

function ServiceState({ row, live, active, withStep = true }: {
  readonly row: DisplayServiceProgress; readonly live: boolean; readonly active: boolean; readonly withStep?: boolean;
}) {
  const ended = !active && row.state === "pending" ? "not-reached" : !active && row.state === "restarting" ? "interrupted" : row.state;
  const text = ended === "not-reached" ? "Not reached" : ended === "interrupted" ? "Stopped while restarting" : SERVICE[row.state];
  return <span className="host-update-run-status">
    {withStep && <ServiceStep row={row} live={live} />}
    <span className="host-update-run-state" data-state={ended}>{text}</span>
    {row.state === "new" && row.since !== undefined && <time className="host-update-run-time" dateTime={row.since}>{clockTime(row.since)}</time>}
  </span>;
}

/** What a restarting service is doing (or last did), and for how long while it is current (host clock). */
function ServiceStep({ row, live }: { readonly row: DisplayServiceProgress; readonly live: boolean }) {
  if (row.state !== "restarting") return null;
  const since = row.since === undefined ? undefined : Date.parse(row.since);
  return <>
    {row.step !== undefined && <span className="host-update-run-step">{serviceStepText(row.step)}</span>}
    {live && since !== undefined && Number.isFinite(since) && <span className="host-update-run-elapsed"><ActivityElapsed timing={{ startedAt: since }} live /></span>}
  </>;
}

/**
 * Agents only, the current one highlighted; agents left as they are follow,
 * muted (one that changed since planning among them, counted on its own).
 * Only an active operation has a current agent.
 */
function AgentRuns({ operation, live }: { readonly operation: DisplayUpdateOperation; readonly live: boolean }) {
  const active = operation.result === "active";
  const agents = operation.services.filter((row) => row.kind === "agent");
  if (agents.length === 0) return null;
  const worked = agents.filter((row) => WORKED.has(row.state));
  const left = agents.filter((row) => !WORKED.has(row.state));
  const cohort = restartCohort(operation);
  return <div className="host-update-run-group">
    <h3 className="host-update-run-title">Agents{(cohort.total > 0 || cohort.skipped > 0) && <span className="host-update-run-count">
      {cohort.total > 0 && cohortText(cohort)}{cohort.total > 0 && cohort.skipped > 0 && " · "}
      {cohort.skipped > 0 && `${String(cohort.skipped)} skipped (changed since planning)`}</span>}</h3>
    <ul className="host-update-progress-list host-update-run-list">
      {[...worked, ...left].map((row) => {
        const current = row.state === "restarting" && active;
        const state = !active && row.state === "restarting" ? "interrupted" : row.state;
        return <li key={row.id} className={current ? "is-current" : undefined} data-state={state} data-left={WORKED.has(row.state) ? undefined : ""}
          aria-current={current ? "step" : undefined}>
          <i className="host-update-run-icon" aria-hidden="true" />
          <span className="host-update-run-name">{row.displayName}</span>
          <ServiceState row={row} live={live && current} active={active} />
        </li>;
      })}
    </ul>
  </div>;
}

/** The console on its own: it restarts last, and this page reconnects to it. */
function ConsoleRun({ operation, offline, live }: { readonly operation: DisplayUpdateOperation; readonly offline: boolean; readonly live: boolean }) {
  const row = operation.services.find((entry) => entry.kind === "web-console");
  if (row === undefined) return null;
  const active = operation.result === "active";
  const restarting = row.state === "restarting" && active;
  const index = row.step === undefined ? -1 : (CONSOLE_STEPS as readonly string[]).indexOf(row.step);
  return <div className={`host-update-run-console${restarting ? " is-current" : ""}`} data-state={!active && row.state === "restarting" ? "interrupted" : row.state}>
    <div className="host-update-run-console-head">
      <h3 className="host-update-run-title">Web console</h3>
      <ServiceState row={row} live={false} active={active} withStep={false} />
    </div>
    {restarting && row.step !== undefined && <p className="host-update-run-console-step"><ServiceStep row={row} live={live} /></p>}
    {restarting && <p className="host-update-detail host-update-run-note">
      {offline ? "This page lost its connection while the console restarts. It reconnects on its own and keeps showing progress."
        : index >= 0 ? `Step ${String(index + 1)} of ${String(CONSOLE_STEPS.length)}. This page may disconnect briefly while the new console starts.`
          : "This page may disconnect briefly while the new console starts. It reconnects on its own."}
    </p>}
    {!restarting && row.state === "pending" && active && <p className="host-update-detail host-update-run-note">Restarts last, after every agent.</p>}
  </div>;
}

function successText(agents: number, console: boolean): string {
  if (agents > 0 && console) return `${plural(agents, "agent")} and the console now run the new build.`;
  if (agents > 0) return `${plural(agents, "agent")} now ${agents === 1 ? "runs" : "run"} the new build.`;
  return console ? "The console now runs the new build." : "Nothing needed a restart.";
}

type ReadState = ReturnType<typeof useHostUpdateApply>["read"];

/** What the live region says when progress stops (or starts again) being readable. */
function readText(issue: ReadState | "ok", previous: ReadState | "ok" | undefined): string | undefined {
  if (issue === "unreadable") return "Update progress unreadable.";
  if (issue === "offline" || issue === "unavailable") return "Update progress unavailable. Reconnecting…";
  return previous === "unreadable" || previous === "offline" || previous === "unavailable" ? "Update progress available again." : undefined;
}

/**
 * The polite live region: phase changes, agent milestones at most every 30 s,
 * the result, Apply feedback (once per distinct text) and progress becoming
 * unreadable or readable again. Never elapsed ticks.
 */
function useAnnouncement(operation: DisplayUpdateOperation | null, enabled: boolean, feedback: string | undefined, readIssue: ReadState | "ok"): string {
  const last = useRef<Announcement | undefined>(undefined);
  const lastFeedback = useRef<string | undefined>(undefined);
  const lastRead = useRef<ReadState | "ok" | undefined>(undefined);
  const [text, setText] = useState("");
  useEffect(() => {
    // Everything that changed in this render, in reading order: never one change hiding another.
    const parts: string[] = [];
    if (readIssue !== lastRead.current) {
      const said = readText(readIssue, lastRead.current);
      lastRead.current = readIssue;
      if (said !== undefined) parts.push(said);
    }
    if (enabled && operation !== null) {
      const next = nextAnnouncement(operation, last.current, Date.now());
      if (next !== undefined) {
        last.current = next;
        parts.push(next.text);
      }
    }
    if (feedback !== lastFeedback.current) {
      lastFeedback.current = feedback;
      if (feedback !== undefined) parts.push(feedback);
    }
    if (parts.length > 0) setText(parts.join(" "));
  }, [enabled, operation, feedback, readIssue]);
  return text;
}

export function HostUpdateProgressPanel({ apply, headingRef, status }: {
  readonly apply: Pick<ReturnType<typeof useHostUpdateApply>, "operation" | "isCurrent" | "submitting" | "watch" | "read" | "feedback">;
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly status?: DisplayUpdateStatus;
}) {
  const { operation, isCurrent, submitting, watch, read, feedback } = apply;
  const recovery = needsUpdateRecovery(operation);
  const knownFinished = operation?.result === "succeeded" || operation?.result === "failed" || operation?.result === "interrupted";
  const history = knownFinished && !isCurrent && !recovery;
  const current = history || watch !== undefined ? null : operation;
  const age = operation === null ? 0 : Math.max(0, Date.now() - Date.parse(operation.updatedAt));
  const build = status?.install.build;
  const latestTarget = status?.target;
  const movedOn = operation !== null && (
    (latestTarget?.commit !== undefined && (latestTarget.commit !== operation.target.commit || latestTarget.channel !== operation.target.channel || latestTarget.version !== operation.target.version))
    || (build?.state === "attested" && build.commit !== operation.target.commit && Date.parse(build.completedAt) > Date.parse(operation.updatedAt))
  );
  const recent = !movedOn && age < 60 * 60_000;
  const failureHint = <p className="host-update-detail">Run {CLI} on the host for details{recent ? " before retrying" : ""}.</p>;
  const readIssue = read !== "ready" && read !== "loading" && (watch !== undefined || operation !== null || status?.apply.available === true);
  const announcement = useAnnouncement(current, current !== null && isCurrent, feedback?.text, readIssue ? read : "ok");
  const waiting = watch !== undefined || current?.result === "active";
  const offline = read === "offline" || read === "unavailable";
  const progress = current?.progress;
  const active = current?.result === "active";
  const headline = readIssue && read === "unreadable" ? "Update progress unreadable"
    : watch !== undefined ? (submitting ? "Submitting update…" : "Looking for update progress…")
      : active ? (read === "offline" && current.stage !== "restarting-console" ? "Connection lost — reconnecting…"
        : current.stage === "restarting-console" || progress === undefined ? STAGE[current.stage] : phaseHeadline(progress.phase))
        : current !== null ? (current.kind === "move" ? MOVE_RESULT : RESULT)[current.result]
          : feedback !== undefined ? "Update request" : readIssue ? "Update progress unavailable" : undefined;
  const started = current?.startedAt === undefined ? undefined : Date.parse(current.startedAt);
  const step = active ? progress?.step : undefined;
  const restartingAgent = current?.services.find((row) => row.kind === "agent" && row.state === "restarting")?.displayName;
  const stepSince = step === undefined ? undefined : Date.parse(step.since);
  const took = current !== null && current.result !== "active" ? operationDuration(current) : undefined;
  const historyTook = history ? operationDuration(operation) : undefined;
  const updated = current?.services.filter((row) => row.kind === "agent" && row.state === "new").length ?? 0;
  const consoleUpdated = current?.services.some((row) => row.kind === "web-console" && row.state === "new") === true;
  return <>
    <div className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>
    {headline !== undefined && <section className="host-update-progress" aria-label="Update progress" data-result={current?.result}
      data-phase={active ? progress?.phase ?? current.stage : undefined}>
      <div className="host-update-progress-head">
        <div className="host-update-progress-copy">
          <h2 className="host-update-headline" tabIndex={-1} ref={headingRef}>{headline}</h2>
          {current !== null && <p className="host-update-detail host-update-progress-target">{targetText(current.target)}
            {took !== undefined && <> · took {took}</>}</p>}
        </div>
        {active && started !== undefined && Number.isFinite(started) && <span className="host-update-elapsed" title="Time since the update started">
          <ActivityElapsed timing={{ startedAt: started }} live />
        </span>}
      </div>
      {current !== null && progress !== undefined && <>
        <ProgressBar progress={progress} label={step === undefined ? headline : stepText(step, restartingAgent)} active={active} />
        <PhaseList progress={progress} active={active} />
      </>}
      {step !== undefined && <p className="host-update-step">
        <span className="host-update-step-text">{stepText(step, restartingAgent)}</span>
        {stepSince !== undefined && Number.isFinite(stepSince) && <span className="host-update-step-elapsed"><ActivityElapsed timing={{ startedAt: stepSince }} live /></span>}
      </p>}
      {active && progress !== undefined && progress.phase === "preflight" && !progress.detailed && <p className="host-update-detail">
        The host checks every service and prepares the new runtime before anything stops. This can take a few minutes.
      </p>}
      {feedback !== undefined && <p className={`host-update-detail${feedback.tone === "warning" ? " is-warning" : ""}`}>{feedback.text}</p>}
      {current?.result === "succeeded" && <p className="host-update-detail">{successText(updated, consoleUpdated)}</p>}
      {current?.result === "succeeded" && current.services.some((row) => row.state === "skipped-changed")
        && <p className="host-update-detail">Services that changed since planning were left untouched.</p>}
      {readIssue && read === "unreadable" ? <p className="host-update-detail">The host returned unreadable update progress. Run {CLI} on the host for details.</p>
        : current?.result === "unknown" ? <p className="host-update-detail">This console does not recognize the result. Run {CLI} on the host for details.</p>
          : recovery && current?.kind === "move" && moveNeedsRepair(status, current) ? <p className="host-update-detail">The move stopped after it began moving services.
            Repair the service marked below on the host, then resume; services already moved keep running on the managed clone.</p>
          : recovery && current?.kind === "move" ? <p className="host-update-detail">The move stopped after it began moving services. Resume it to finish; services already moved keep running on the managed clone.</p>
            : recovery ? <p className="host-update-detail">The updater ended without finishing. Run {CLI} for details and recover the interrupted update from the host CLI before applying here.</p>
            : waiting && (watch !== undefined || read !== "ready") ? <p className="host-update-detail host-update-progress-help">If progress stays unavailable, run {CLI} on the host. Don’t submit again while progress is unknown.</p>
              : waiting ? null
              : readIssue ? <p className="host-update-detail">Wait for readable progress before trying to apply another update.</p>
                : current?.failure !== undefined && (current.result === "failed" || current.result === "interrupted") ? <FailureCause failure={current.failure} />
                  : current?.result === "failed" || current?.result === "interrupted" ? failureHint : null}
      {current !== null && <>
        <AgentRuns operation={current} live={active} />
        <ConsoleRun operation={current} offline={offline} live={active} />
      </>}
    </section>}
    {operation?.kind === "move" && operation.result === "succeeded" && <p className="host-update-note" data-state="moved">
      This host's services now run from the managed clone, and updates run there. On the host, use <code>{MANAGED_CLONE_COMMAND}</code> followed by
      the command (for example <code>update status</code>); <code>mono-agent</code> on the PATH stays the npm installation.</p>}
    {history && <details className="host-update-history" key={operation.operationId}>
      <summary>Last {(operation.kind === "move" ? MOVE_RESULT : RESULT)[operation.result].toLowerCase()} · <time dateTime={operation.updatedAt}>{ageText(age)}</time>
        {historyTook !== undefined && <> · took {historyTook}</>}</summary>
      <div className="host-update-history-body">
        <p className="host-update-detail">{targetText(operation.target)}</p>
        {operation.result !== "succeeded" && (operation.failure === undefined ? failureHint : <FailureCause failure={operation.failure} />)}
        <AgentRuns operation={operation} live={false} />
        <ConsoleRun operation={operation} offline={false} live={false} />
      </div>
    </details>}
  </>;
}
