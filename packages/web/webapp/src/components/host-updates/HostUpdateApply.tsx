import { AlertDialog } from "@base-ui/react/alert-dialog";
import { useRef } from "react";
import type { RefObject } from "react";

import type { DisplayUpdateOperation, DisplayUpdateStatus, ExpectedApplyTarget } from "../../host-update-validate";
import type { HostUpdateApplyRequest, HostUpdateService, HostUpdateStatus } from "../../types";
import { moveNeedsRepair, needsUpdateRecovery } from "./useHostUpdateApply";
import type { useHostUpdateApply } from "./useHostUpdateApply";

export type ApplyConfirmation = {
  readonly service?: HostUpdateService;
  readonly retriesStoppedServices: boolean;
} & (
  | { readonly mode: "update" | "first-move"; readonly target: ExpectedApplyTarget }
  | { readonly mode: "resume"; readonly resume: NonNullable<HostUpdateStatus["apply"]["resumeTarget"]> }
);

/** The fixed command for the managed clone's CLI (the same text the host prints). */
export const MANAGED_CLONE_COMMAND = 'node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"';

function MoveConfirmText({ confirmation }: { readonly confirmation: ApplyConfirmation }) {
  if (confirmation.mode === "resume") {
    return <>The host continues the interrupted move with the same target (main · {confirmation.resume.commit.slice(0, 8)}). Services already moved are left alone;
      the rest restart on the managed clone, busy agents are interrupted, and the web console restarts last.
      This page may disconnect for about 10 seconds while the console restarts.</>;
  }
  return <>Target: main · {confirmation.mode === "first-move" ? confirmation.target.commit.slice(0, 8) : ""}. The host first creates and builds the managed clone
    in its private update directory. This needs about 4 GB of free disk space and can take 10–30 minutes; nothing stops before it is built.
    Then every running agent of this install restarts on the clone, busy agents are interrupted, and the web console restarts last.
    Stopped services and services managed by another install are left alone; the npm installation is not changed.
    This page may disconnect for about 10 seconds while the console restarts.</>;
}

export function HostUpdateConfirm({ confirmation, source, progressHeading, disabled, close, apply }: {
  readonly confirmation: ApplyConfirmation | undefined;
  readonly source: RefObject<HTMLButtonElement | null>;
  readonly progressHeading: RefObject<HTMLHeadingElement | null>;
  readonly disabled: boolean;
  readonly close: () => void;
  readonly apply: (input: HostUpdateApplyRequest) => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const confirmed = useRef(false);
  const service = confirmation?.service;
  const target = confirmation !== undefined && confirmation.mode !== "resume" ? confirmation.target : undefined;
  const move = confirmation?.mode === "first-move" || confirmation?.mode === "resume";
  const restartsConsole = service === undefined || service.kind === "web-console";
  return <AlertDialog.Root open={confirmation !== undefined} onOpenChange={(open) => { if (!open) close(); }}>
    <AlertDialog.Portal>
      <AlertDialog.Backdrop className="host-update-confirm-backdrop" />
      <AlertDialog.Popup className="host-update-confirm" initialFocus={cancel} finalFocus={() => {
        const destination = confirmed.current ? progressHeading.current : source.current;
        confirmed.current = false;
        return destination;
      }}>
        <AlertDialog.Title>{confirmation?.mode === "first-move" ? "Move to the managed clone?"
          : confirmation?.mode === "resume" ? "Resume the interrupted move?"
            : service === undefined ? "Update all services?" : `Update ${service.displayName}?`}</AlertDialog.Title>
        {move && confirmation !== undefined ? <AlertDialog.Description><MoveConfirmText confirmation={confirmation} /></AlertDialog.Description> : <AlertDialog.Description>
          {target !== undefined && <>Target: {targetText(target)}. </>}
          {service === undefined ? "Owned running agents may restart, followed by the web console."
            : <>Only {service.displayName} may restart.</>}{" "}
          Services already on the target are left alone. {service?.kind !== "web-console" && "Busy agents being restarted will be interrupted. "}
          {confirmation?.retriesStoppedServices ? "Services left stopped by a previous update may restart. "
            : service?.kind !== "web-console" && "Stopped agents won’t be started. "}
          {restartsConsole && "This page may disconnect for about 10 seconds while the console restarts. It will reconnect and show progress."}
        </AlertDialog.Description>}
        <div className="host-update-confirm-actions">
          <AlertDialog.Close ref={cancel} className="settings-button">Cancel</AlertDialog.Close>
          <button type="button" className="settings-button is-danger" disabled={disabled || confirmation === undefined} onClick={() => {
            if (confirmation === undefined) return;
            confirmed.current = true;
            close();
            if (confirmation.mode === "resume") {
              apply({ confirmed: true, selection: { all: true }, resume: confirmation.resume });
              return;
            }
            apply({ confirmed: true, expectedTarget: confirmation.target, selection: service === undefined || confirmation.mode === "first-move" ? { all: true } : {
              agents: service.kind === "agent" ? [service.id] : [], console: service.kind === "web-console",
            } });
          }}>{confirmation?.mode === "first-move" ? "Confirm move" : confirmation?.mode === "resume" ? "Confirm resume"
            : service === undefined ? "Confirm update all" : "Confirm update"}</button>
        </div>
      </AlertDialog.Popup>
    </AlertDialog.Portal>
  </AlertDialog.Root>;
}

const RESULT = { succeeded: "Update succeeded", failed: "Update failed", interrupted: "Update interrupted", unknown: "Update result unknown" } as const;
const MOVE_RESULT = { succeeded: "Moved to the managed clone", failed: "Move failed — nothing was moved", interrupted: "Move interrupted", unknown: "Move result unknown" } as const;
const STAGE = { preparing: "Preparing update…", "creating-clone": "Creating the managed clone…", building: "Building the target…", "restarting-services": "Restarting services…", "restarting-console": "Console restarting — reconnecting…", unknown: "Updating…" } as const;
const SERVICE = { pending: "Pending", restarting: "Restarting", new: "Updated", failed: "Failed", "not-running": "Not running", "on-target": "Already on target", "skipped-managed-elsewhere": "Managed elsewhere", "skipped-changed": "Changed since planning — skipped", "needs-repair": "Needs repair on the host", unknown: "Unknown" } as const;
const CLI = <code>mono-agent update status</code>;

function targetText(target: DisplayUpdateOperation["target"]): string {
  return `${target.channel === "stable" ? `v${target.version}` : "main"} · ${target.commit.slice(0, 8)}`;
}

function ageText(elapsed: number): string {
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });
  return days >= 7 ? format.format(-Math.floor(days / 7), "week") : days > 0 ? format.format(-days, "day")
    : hours > 0 ? format.format(-hours, "hour") : format.format(-minutes, "minute");
}

/** The host's typed cause of a failed or interrupted operation (fixed text) and the next step. */
function FailureCause({ failure }: { readonly failure: NonNullable<DisplayUpdateOperation["failure"]> }) {
  return <>
    <p className="host-update-detail host-update-failure" data-code={failure.code}>{failure.message}</p>
    <p className="host-update-detail">Next: {failure.remedy}</p>
  </>;
}

function ServiceProgress({ operation }: { readonly operation: DisplayUpdateOperation }) {
  return operation.services.length > 0 && <ul className="host-update-progress-list">
    {operation.services.map((row) => <li key={row.id}><span>{row.displayName}</span>
      <span data-state={row.state}>{row.state === "pending" && operation.result !== "active" && operation.result !== "unknown" ? "Not reached" : SERVICE[row.state]}</span></li>)}
  </ul>;
}

export function HostUpdateProgress({ apply, headingRef, status }: {
  readonly apply: ReturnType<typeof useHostUpdateApply>;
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
  const waiting = watch !== undefined || current?.result === "active";
  const headline = readIssue && read === "unreadable" ? "Update progress unreadable"
    : watch !== undefined ? (submitting ? "Submitting update…" : "Looking for update progress…")
      : current?.result === "active" ? (read === "offline" && current.stage !== "restarting-console" ? "Connection lost — reconnecting…" : STAGE[current.stage])
        : current !== null ? (current.kind === "move" ? MOVE_RESULT : RESULT)[current.result]
          : feedback !== undefined ? "Update request" : readIssue ? "Update progress unavailable" : undefined;
  return <>
    {headline !== undefined && <section className="host-update-progress" aria-label="Update progress" data-result={current?.result}>
      <div role="status" aria-atomic="true">
        <h2 className="host-update-headline" tabIndex={-1} ref={headingRef}>{headline}</h2>
        {feedback !== undefined && <p className={`host-update-detail${feedback.tone === "warning" ? " is-warning" : ""}`}>{feedback.text}</p>}
        {current !== null && <p className="host-update-detail">{targetText(current.target)}</p>}
        {current?.result === "succeeded" && current.services.some((row) => row.state === "skipped-changed")
          && <p className="host-update-detail">Services that changed since planning were left untouched.</p>}
        {readIssue && read === "unreadable" ? <p className="host-update-detail">The host returned unreadable update progress. Run {CLI} on the host for details.</p>
          : current?.result === "unknown" ? <p className="host-update-detail">This console does not recognize the result. Run {CLI} on the host for details.</p>
            : recovery && current?.kind === "move" && moveNeedsRepair(status, current) ? <p className="host-update-detail">The move stopped after it began moving services.
              Repair the service marked below on the host, then resume; services already moved keep running on the managed clone.</p>
            : recovery && current?.kind === "move" ? <p className="host-update-detail">The move stopped after it began moving services. Resume it to finish; services already moved keep running on the managed clone.</p>
              : recovery ? <p className="host-update-detail">The updater ended without finishing. Run {CLI} for details and recover the interrupted update from the host CLI before applying here.</p>
              : waiting ? <p className="host-update-detail">If progress stays unavailable, run {CLI} on the host. Don’t submit again while progress is unknown.</p>
                : readIssue ? <p className="host-update-detail">Wait for readable progress before trying to apply another update.</p>
                  : current?.failure !== undefined && (current.result === "failed" || current.result === "interrupted") ? <FailureCause failure={current.failure} />
                    : current?.result === "failed" || current?.result === "interrupted" ? failureHint : null}
      </div>
      {current !== null && <ServiceProgress operation={current} />}
    </section>}
    {operation?.kind === "move" && operation.result === "succeeded" && <p className="host-update-note" data-state="moved">
      This host's services now run from the managed clone, and updates run there. On the host, use <code>{MANAGED_CLONE_COMMAND}</code> followed by
      the command (for example <code>update status</code>); <code>mono-agent</code> on the PATH stays the npm installation.</p>}
    {history && <details className="host-update-history" key={operation.operationId}>
      <summary>Last {(operation.kind === "move" ? MOVE_RESULT : RESULT)[operation.result].toLowerCase()} · <time dateTime={operation.updatedAt}>{ageText(age)}</time></summary>
      <div className="host-update-history-body">
        <p className="host-update-detail">{targetText(operation.target)}</p>
        {operation.result !== "succeeded" && (operation.failure === undefined ? failureHint : <FailureCause failure={operation.failure} />)}
        <ServiceProgress operation={operation} />
      </div>
    </details>}
  </>;
}
