import type { RestartOperation } from "../../types";
import { LifecycleProgress, type LifecycleStep } from "./LifecycleProgress";

export interface RestartProgressView {
  readonly title: string;
  readonly detail?: string;
  readonly steps: readonly LifecycleStep[];
}

/**
 * An in-flight agent restart as evidence: the console's request, the agent's
 * acceptance, then a new process. Reconnect is never shown done; success is
 * only ever the operation's terminal outcome, which this panel doesn't show.
 */
export function restartProgress(label: string, requesting: boolean, operation: RestartOperation | null): RestartProgressView {
  if (requesting) return {
    title: `Asking ${label} to restart…`,
    detail: "Waiting for the console to confirm the request. Nothing is retried automatically.",
    steps: [{ label: "Request", state: "active" }, { label: "Restart", state: "pending" }, { label: "Reconnect", state: "pending" }],
  };
  // A linked proposal or a restored operation whose status hasn't been read yet.
  if (operation === null) return {
    title: "Checking restart status…",
    steps: [{ label: "Request", state: "done" }, { label: "Restart", state: "pending" }, { label: "Reconnect", state: "pending" }],
  };
  if (operation.stage === "requesting") {
    // The console records a reason here only when it couldn't confirm the
    // agent accepted. It keeps looking for a new process until the deadline.
    const reason = operation.reason?.slice(0, 280);
    return reason === undefined || reason.length === 0 ? {
      title: `Waiting for ${label} to accept the restart`,
      detail: `The console will check for ${label} after it restarts.`,
      steps: [{ label: "Request", state: "done" }, { label: "Restart", state: "active" }, { label: "Reconnect", state: "pending" }],
    } : {
      title: `Waiting for ${label} to reconnect`,
      detail: `${reason} The console keeps checking for ${label}; this doesn't mean the restart failed.`,
      steps: [{ label: "Request", state: "done" }, { label: "Restart not confirmed", state: "unknown" }, { label: "Reconnect", state: "active" }],
    };
  }
  return {
    title: `Restarting ${label}`,
    detail: `A brief disconnect is normal. The console checks for ${label} and updates this automatically.`,
    steps: [{ label: "Request", state: "done" }, { label: "Restart accepted", state: "done" }, { label: "Reconnect", state: "active" }],
  };
}

/** The one in-flight restart presentation for transcript cards and Settings. */
export function AgentRestartProgress({ label, requesting, operation, pollWarning, className, headingLevel, live, focusOnMount }: {
  readonly label: string;
  readonly requesting: boolean;
  readonly operation: RestartOperation | null;
  readonly pollWarning?: string | null;
  readonly className?: string;
  readonly headingLevel?: 2 | 3;
  readonly live?: boolean;
  readonly focusOnMount?: boolean;
}) {
  const view = restartProgress(label, requesting, operation);
  return <LifecycleProgress eyebrow="Restart" title={view.title} result="active" steps={{ label: "Restart progress", items: view.steps }}
    {...(view.detail === undefined ? {} : { detail: view.detail })}
    {...(className === undefined ? {} : { className })} {...(headingLevel === undefined ? {} : { headingLevel })}
    {...(live === undefined ? {} : { live })} {...(focusOnMount === undefined ? {} : { focusOnMount })}>
    {pollWarning && <p className="host-update-detail is-warning" role="status">{pollWarning}</p>}
  </LifecycleProgress>;
}
