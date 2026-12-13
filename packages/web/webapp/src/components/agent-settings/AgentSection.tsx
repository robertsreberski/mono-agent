import { useEffect, useState } from "react";
import type { AgentSummary } from "../../types";
import { useConsoleStore } from "../../console-store";
import { Icon } from "../Icon";
import { relativeTime } from "../time";
import type { useRestartOwner } from "./RestartOwner";

// Independent of the restart owner: pin is usable while restart status loads.
export function AgentPinRow({ agent, onError }: { readonly agent: AgentSummary; readonly onError: (message: string) => void }) {
  const store = useConsoleStore();
  const [requestedPin, setRequestedPin] = useState<boolean | null>(null);
  const [pinPending, setPinPending] = useState(false);
  useEffect(() => { if (!pinPending) setRequestedPin(null); }, [agent.pinned, pinPending]);
  const togglePin = () => {
    if (pinPending) return;
    const next = !Boolean(agent.pinned);
    setRequestedPin(next); setPinPending(true);
    void Promise.resolve().then(() => store.setAgentPinned(agent.sourceId, next, { localFeedback: true })).catch(() => onError(`Could not ${next ? "pin" : "unpin"} ${agent.label}.`)).finally(() => { setPinPending(false); setRequestedPin(null); });
  };
  return <button type="button" className="settings-agent-switch-pin" aria-label={`Pin ${agent.label} first`}
    title={`Pin ${agent.label} first`} aria-pressed={requestedPin ?? Boolean(agent.pinned)} aria-busy={pinPending || undefined}
    aria-disabled={pinPending || undefined} onClick={togglePin}><Icon name="star" size={14} /></button>;
}

export function AgentSection({ agent, runningCount, restart }: { readonly agent: AgentSummary; readonly runningCount: number | undefined; readonly restart: ReturnType<typeof useRestartOwner> }) {
  const inProgress = restart.requesting || (restart.operationId !== undefined && restart.outcome === undefined);
  // An in-flight operation is not a past outcome, even when it was restored
  // from the latest-operation endpoint after reopening the screen.
  const lastOperation = inProgress ? restart.initialOperation : restart.currentOperation ?? restart.initialOperation;
  const last = lastOperation?.outcome ? lastOperation : null;
  const lastAge = last ? relativeTime(last.requestedAt) : null;
  const lastWhen = lastAge === "now" ? "just now" : `${lastAge} ago`;
  const successfulNow = restart.restartedThisVisit && restart.outcome === "success";
  const stage = restart.requesting ? "requesting" : restart.progressStage;
  return <>
    <div className="settings-group">
      {restart.readState === "loading" && <div className="settings-row">Checking restart status…</div>}
      {restart.readState === "error" && <div className="settings-row"><span className="settings-row-copy"><b className="settings-row-title">Couldn't read restart status</b></span><button className="settings-button" type="button" onClick={restart.retry}>Retry</button></div>}
      {restart.readState === "ready" && <div className="settings-row settings-restart-row">
        <span className="settings-row-copy"><b className="settings-row-title">{inProgress ? `Restarting ${agent.label}` : restart.confirming ? `Restart ${agent.label} now?` : successfulNow ? `${agent.label} is back online` : `Restart ${agent.label}`}</b>
          {restart.confirming && !inProgress ? <span className="settings-row-note">Restarting may interrupt active conversations, jobs and monitors.{runningCount !== undefined && runningCount > 0 && <> About {runningCount} running conversation{runningCount === 1 ? "" : "s"} will be interrupted (approximate).</>}</span> : successfulNow ? <span className="settings-row-note">Restarted just now.</span> : <span className="settings-row-note">Relaunches the agent process. Running conversations, jobs and monitors are interrupted.</span>}
          {inProgress && <ol className="settings-stepper" aria-label="Restart progress">{(["requesting", "restarting", "back_online"] as const).map((step) => <li key={step} aria-current={stage === step ? "step" : undefined} className={step === stage ? "" : "is-done"}><i />{step === "back_online" ? "Back online" : step === "requesting" ? "Requesting" : "Restarting"}</li>)}</ol>}
          {restart.requestUnknown && <span className="settings-row-note is-warning">{restart.requestUnknown}</span>}
          {restart.outcome === "not_confirmed" && <span className="settings-row-note is-warning">Restart not confirmed — check the agent{restart.outcomeReason ? `. ${restart.outcomeReason}` : "."}</span>}
          {restart.outcome === "failure" && restart.currentOperation === null && <span className="settings-row-note is-danger">Restart failed: {restart.outcomeReason ?? "The agent refused the request."}</span>}
          {restart.pollWarning && <span className="settings-row-note is-warning">{restart.pollWarning}</span>}
          {restart.disabled && <span className="settings-row-note is-warning">{restart.disabled}</span>}
        </span>
        {!inProgress && !restart.disabled?.startsWith("Restart isn’t offered while token setup is unfinished") && <span className="settings-row-actions">{restart.confirming ? <><button type="button" className="settings-button" onClick={() => restart.setConfirming(false)}>Cancel</button><button type="button" className="settings-button is-danger" disabled={restart.requesting} onClick={() => void restart.submit()}>Confirm restart</button></> : <button className="settings-button" type="button" aria-label={`Restart ${agent.label}`} disabled={restart.disabled !== undefined} onClick={() => { restart.restartAgain(); }}>{"Restart…"}</button>}</span>}
      </div>}
      <div className="settings-row settings-agent-fact-row"><span className="settings-row-copy"><b className="settings-row-title">Running now</b></span><span className="settings-row-value">{runningCount === undefined ? "—" : runningCount === 0 ? "None" : `${runningCount} conversation${runningCount === 1 ? "" : "s"}`}</span></div>
      {restart.readState === "ready" && !successfulNow && (!inProgress || last !== null) && <div className="settings-row settings-agent-fact-row"><span className="settings-row-copy"><b className="settings-row-title">Last restart</b></span><span className="settings-row-value" title={last?.requestedAt}>{last ? `${last.outcome === "failure" ? "Failed" : last.outcome === "success" ? "Back online" : "Not confirmed"} · ${lastWhen}${last.outcome === "failure" && last.reason ? ` · ${last.reason}` : ""}` : "No recent restart"}</span></div>}
    </div>
  </>;
}

type Build = AgentSummary["build"];

export function BuildRow({ label, build, differs = false }: {
  readonly label: string; readonly build: Build; readonly differs?: boolean;
}) {
  const detail = build === undefined ? "Unknown build" : [
    build.version,
    build.commit?.slice(0, 8) ?? build.closureId?.slice(0, 8) ?? "commit unknown",
    ...(build.sourceState === "dirty" ? ["modified"] : []),
  ].join(" · ");
  return <div className="settings-row settings-agent-fact-row">
    <span className="settings-row-copy"><b className="settings-row-title">{label}</b></span>
    <span className="settings-row-value settings-build-value"><span title={build?.commit ?? build?.closureId}>{detail}</span>
      {differs && <span className="settings-row-note">Differs from console</span>}
    </span>
  </div>;
}

function buildsDiffer(agent: Build, console: Build): boolean {
  if (agent === undefined || console === undefined) return false;
  // Closure contents (including agent plugins) and Node ABI describe the
  // deployment, not a difference in framework source.
  if (agent.version !== console.version) return true;
  return (agent.commit !== undefined && console.commit !== undefined && agent.commit !== console.commit)
    || (agent.sourceState !== undefined && console.sourceState !== undefined && agent.sourceState !== console.sourceState);
}

export function AgentAbout({ agent, consoleBuild, includeConsoleBuild = true }: { readonly agent: AgentSummary; readonly consoleBuild: Build; readonly includeConsoleBuild?: boolean }) {
  const capabilities = [
    [agent.supportsAttachments, "Attachments"], [agent.supportsManualCompaction, "Manual compaction"],
    [agent.cron?.read, "Automations"], [agent.supportsProviderAuth, "Provider sign-in"],
    [agent.supportsProviderUsage, "Usage limits"], [agent.restart?.supported, "Console restart"],
  ] as const;
  const agentBuild = agent.status === "offline" ? undefined : agent.build;
  return <div className="settings-group">
    <BuildRow label="Agent build" build={agentBuild} differs={buildsDiffer(agentBuild, consoleBuild)} />
    {includeConsoleBuild && <BuildRow label="Console build" build={consoleBuild} />}
    <div className="settings-row settings-agent-fact-row"><span className="settings-row-copy"><b className="settings-row-title">Source</b></span><code className="settings-row-value">{agent.sourceId}</code></div>
    <div className="settings-row settings-agent-fact-row"><span className="settings-row-copy"><b className="settings-row-title">Supports</b></span><span className="settings-chips settings-row-value">{capabilities.filter(([available]) => available === true).map(([, label]) => <span className="settings-chip" key={label}>{label}</span>)}</span></div>
  </div>;
}
