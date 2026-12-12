import { useState } from "react";
import { parseCompactionProgress, type AgentCompactionProgress } from "../compaction-presentation";
import { compactionFailureDetail, compactionSuccessDetail } from "../manual-compaction";
import { formatTokenCount } from "../usage";
import { CompactionPreviewAction } from "./CompactionPreview";

type Status = "running" | "succeeded" | "skipped" | "failed" | "interrupted";
const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function estimate(fact: AgentCompactionProgress): number {
  switch (fact.stage) {
    case "prepare": return 12;
    // A split prefix follows an intermediate validation; a history revision
    // can also follow validation. Keep them level even after a reconnect.
    case "summarize": return fact.part === "prefix" || (fact.attempt > 1 && fact.sequence > 3) ? 80 : 42;
    case "validate": return 80;
    case "save": return 94;
  }
}

function stageLabel(fact: AgentCompactionProgress): string {
  switch (fact.stage) {
    case "prepare": return "Preparing context";
    case "summarize": {
      const part = fact.part === "history" ? "history" : "turn prefix";
      return fact.attempt === 1 ? `Summarizing ${part}` : `Retrying ${part} summary · attempt ${fact.attempt}`;
    }
    case "validate": return "Validating summary";
    case "save": return "Saving checkpoint";
  }
}

function RunningProgress({ fact }: { readonly fact?: AgentCompactionProgress }) {
  const [highest, setHighest] = useState<{ fact: AgentCompactionProgress; percent: number } | undefined>(undefined);
  let current = highest;
  if (fact && (!current || fact.sequence > current.fact.sequence)) {
    current = { fact, percent: Math.max(current?.percent ?? 0, estimate(fact)) };
    setHighest(current);
  }
  const stage = current ? stageLabel(current.fact) : "Stage not reported";
  return <span className="compaction-progress">
    <span className="compaction-progress-info">
      <span role={current ? "status" : undefined}>{stage}</span>
      {current && <span aria-hidden="true" className="compaction-progress-estimate">≈{current.percent}% estimated</span>}
    </span>
    <span className="compaction-progress-track" role="progressbar" aria-label="Context compaction progress"
      aria-valuenow={current?.percent} aria-valuetext={current ? `About ${current.percent}% complete` : undefined}>
      <span className="compaction-progress-fill" data-indeterminate={!current || undefined} style={current ? { width: `${current.percent}%` } : undefined} />
    </span>
  </span>;
}

/** Same divider for inline automatic, transient manual and durable marker rows. */
export function ContextCompactionRow({ payload, isRunning = false, awaitingOutcome = false, markerId }: {
  readonly payload: Record<string, unknown>;
  readonly isRunning?: boolean;
  readonly awaitingOutcome?: boolean;
  readonly markerId?: string;
}) {
  const status: Status = payload.status === "running" ? isRunning ? "running" : "interrupted"
    : payload.status === "succeeded" || payload.status === "skipped" ? payload.status : "failed";
  const label = {
    running: awaitingOutcome ? "Checking compaction outcome…" : "Compacting context…", succeeded: "Context compacted", skipped: "Context compaction skipped",
    failed: payload.reason === "outcome_unknown" ? "Context compaction outcome unknown" : "Context compaction failed",
    interrupted: "Context compaction interrupted",
  }[status];
  const trigger = payload.trigger === "manual" ? "manual" : "automatic";
  const before = tokens(payload.tokensBefore), after = tokens(payload.tokensAfter);
  const count = (value: number) => `${payload.tokenCountsExact === true ? "" : "≈"}${formatTokenCount(value)}`;
  const counts = status === "succeeded" && before !== undefined && after !== undefined
    ? `${formatTokenCount(before)} → ${count(after)} tokens`
    : status === "succeeded" && before !== undefined ? `${count(before)} tokens before`
      : status === "succeeded" && after !== undefined ? `${count(after)} tokens after` : undefined;
  const detail = status === "succeeded" ? compactionSuccessDetail(payload.reason) : compactionFailureDetail(payload);
  const progress = parseCompactionProgress(payload.progress);
  const fact = progress?.operationId === payload.operationId ? progress : undefined;

  return <div className={`context-compaction-row is-${status}`} role="note"
    aria-label={[label, counts, detail, trigger].filter(Boolean).join(" · ")}>
    <div className="context-compaction-content">
      <div>
        <span className="context-compaction-label">{label}</span>
        {counts !== undefined && <span className="context-compaction-counts"> · {counts}</span>}
        {detail !== undefined && <span className="context-compaction-detail"> · {detail}</span>}
        <span className="context-compaction-trigger"> · {trigger}</span>
      </div>
      {status === "running" && !awaitingOutcome && <RunningProgress key={typeof payload.operationId === "string" ? payload.operationId : "undetailed"} fact={fact} />}
      {status === "succeeded" && <CompactionPreviewAction operationId={payload.operationId} trigger={trigger} markerId={markerId} />}
    </div>
  </div>;
}
