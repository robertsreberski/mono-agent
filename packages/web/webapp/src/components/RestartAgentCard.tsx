import { useEffect, useState } from "react";
import { api } from "../api";
import { shortReason, useAgentRestart } from "./use-agent-restart";
import type { RestartOperation, RestartProposalPart } from "../types";

type RestartAvailability = NonNullable<RestartProposalPart["restartable"]>;

export interface RestartAgentCardProps {
  readonly sourceId: string;
  readonly agentLabel: string;
  readonly reason?: string;
  /** A persisted proposal; absent for the selected agent's settings dialog. */
  readonly proposal?: {
    readonly threadId: string;
    readonly messageId: string;
    readonly partId: string;
    readonly restartable: RestartAvailability;
  };
  /** From activeThreads.runningCounts, before POST; advisory, never a gate. */
  readonly approximateRunningCount?: number;
  /** Settings can restore this from GET /api/v1/agents/:id/restart. */
  readonly initialOperation?: RestartOperation | null;
  /** Settings only: retained outcomes may be followed by a fresh confirmed request. */
  readonly allowRestartAgain?: boolean;
  readonly unavailableReason?: string;
}

const STAGES: readonly { readonly key: RestartOperation["stage"]; readonly label: string }[] = [
  { key: "requesting", label: "Requesting" },
  { key: "restarting", label: "Restarting" },
  { key: "back_online", label: "Back online" },
];

type PersistedProposalProps = Pick<RestartAgentCardProps, "sourceId" | "agentLabel" | "reason" | "approximateRunningCount"> & {
  readonly proposal: NonNullable<RestartAgentCardProps["proposal"]>;
};

/** A transcript cache can outlive the proposal state, which isn't a transcript edit. */
export function PersistedRestartProposalCard(props: PersistedProposalProps) {
  const { threadId, messageId, partId, restartable } = props.proposal;
  const needsCheck = props.sourceId !== "" && threadId !== "" && messageId !== "" && partId !== ""
    && restartable.state !== "used" && restartable.state !== "stale";
  const [checked, setChecked] = useState<RestartAvailability | "error">();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!needsCheck) return;
    const controller = new AbortController();
    void api.message(threadId, messageId, controller.signal).then((message) => {
      if (controller.signal.aborted) return;
      const part = message.parts.find((part): part is RestartProposalPart =>
        part.type === "restart_proposal" && part.id === partId);
      setChecked(part?.restartable ?? { state: "unsupported", reason: "This restart proposal is unavailable." });
    }).catch(() => {
      if (!controller.signal.aborted) setChecked("error");
    });
    return () => controller.abort();
  }, [needsCheck, threadId, messageId, partId, attempt]);

  // On a cache hit, withhold the action until the exact persisted part has
  // been checked. A used or superseded part is immutable and needs no check.
  const current = needsCheck ? checked : restartable;
  if (current === undefined || current === "error") {
    return (
      <section className="restart-agent-card" aria-label="Agent restart" aria-live="polite">
        <p className="restart-agent-outcome">{current === "error"
          ? "Couldn't check this restart proposal." : "Checking restart status…"}</p>
        {current === "error" && <div className="restart-agent-actions">
          <button type="button" onClick={() => { setChecked(undefined); setAttempt((value) => value + 1); }}>
            Check restart status
          </button>
        </div>}
      </section>
    );
  }
  return <RestartAgentCard {...props} proposal={{ ...props.proposal, restartable: current }} />;
}

export function RestartAgentCard({
  sourceId, agentLabel, reason, proposal, approximateRunningCount = 0, initialOperation,
  allowRestartAgain = false, unavailableReason,
}: RestartAgentCardProps) {
  const { confirming, setConfirming, requesting, requestUnknown, pollWarning, operationId, disabled, submit, outcome, outcomeReason, progressStage, restartAgain } = useAgentRestart({ sourceId, proposal, initialOperation, unavailableReason });
  const settledProposalNote = operationId !== undefined ? undefined
    : proposal?.restartable.state === "stale"
      ? shortReason(proposal.restartable.reason) ?? "The agent has restarted since this suggestion."
      : proposal?.restartable.state === "used" ? "This proposal was used, but its restart status is unavailable." : undefined;
  if (settledProposalNote !== undefined) {
    return <section className="restart-agent-card" aria-label="Agent restart" aria-live="polite">
      <p className="restart-agent-outcome">{settledProposalNote}</p>
    </section>;
  }
  return (
    <section className={`restart-agent-card${outcome === undefined ? "" : ` is-${outcome}`}`} aria-label="Agent restart" aria-live="polite">
      {outcome === undefined && !requesting && operationId === undefined && (
        <p className="restart-agent-copy">{shortReason(reason) ?? "Restart this agent when ready."}</p>
      )}
      {confirming && outcome === undefined && operationId === undefined ? (
        <div className="restart-agent-confirm">
          <p>Restarting may interrupt active conversations, jobs and monitors.</p>
          {approximateRunningCount > 0 && (
            <p>About {approximateRunningCount} running conversation{approximateRunningCount === 1 ? "" : "s"} will be interrupted (approximate).</p>
          )}
          <div className="restart-agent-actions">
            <button type="button" onClick={() => { void submit(); }} disabled={requesting}>Confirm restart</button>
            <button type="button" onClick={() => setConfirming(false)} disabled={requesting}>Cancel</button>
          </div>
        </div>
      ) : outcome === undefined && operationId === undefined && !requesting ? (
        <div className="restart-agent-actions">
          <button type="button" disabled={disabled !== undefined} onClick={() => setConfirming(true)}>
            Restart {agentLabel}
          </button>
          {disabled !== undefined && <span className="restart-agent-disabled">{disabled}</span>}
        </div>
      ) : null}
      {(requesting || operationId !== undefined) && outcome === undefined && (
        <ol className="restart-agent-stages" aria-label="Restart progress">
          {STAGES.map(({ key, label }) => (
            <li key={key} className={progressStage === key ? "is-current" : ""}
              {...(progressStage === key ? { "aria-current": "step" as const } : {})}>{label}</li>
          ))}
        </ol>
      )}
      {outcome === "success" && <p className="restart-agent-outcome">Restarted — agent is back online.</p>}
      {outcome === "failure" && <p className="restart-agent-outcome">Restart failed{outcomeReason === undefined ? "." : `: ${outcomeReason}`}</p>}
      {outcome === "not_confirmed" && <p className="restart-agent-outcome">Restart not confirmed — check the agent{outcomeReason === undefined ? "." : `. ${outcomeReason}`}</p>}
      {outcome !== undefined && allowRestartAgain && (
        <div className="restart-agent-actions">
          <button type="button" disabled={disabled !== undefined} onClick={restartAgain}>Restart {agentLabel} again</button>
          {disabled !== undefined && <span className="restart-agent-disabled">{disabled}</span>}
        </div>
      )}
      {requestUnknown !== null && outcome === undefined && <p className="restart-agent-disabled" role="status">{requestUnknown}</p>}
      {pollWarning !== null && outcome === undefined && <p className="restart-agent-disabled">{pollWarning}</p>}
    </section>
  );
}
