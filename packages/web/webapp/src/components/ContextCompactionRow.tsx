import { useRef, useState } from "react";
import { formatCompactionTokenCount, isCompactionOperationId, parseCompactionProgress, type AgentCompactionProgress } from "../compaction-presentation";
import { compactionFailureDetail, compactionSuccessDetail } from "../manual-compaction";
import { CompactionPreviewAction } from "./CompactionPreview";
import { useCompactionFold } from "./compaction-motion";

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
      if (fact.part === "history") return fact.attempt === 1 ? "Summarizing history" : "Retrying the history summary";
      return fact.attempt === 1 ? "Summarizing the start of this turn" : "Retrying this turn’s summary";
    }
    case "validate": return "Validating summary";
    case "save": return "Saving summary";
  }
}

function RunningProgress({ fact }: { readonly fact?: AgentCompactionProgress }) {
  const [highest, setHighest] = useState<{ fact: AgentCompactionProgress; percent: number } | undefined>(undefined);
  let current = highest;
  if (fact && (!current || fact.sequence > current.fact.sequence)) {
    current = { fact, percent: Math.max(current?.percent ?? 0, estimate(fact)) };
    setHighest(current);
  }
  const stage = current ? stageLabel(current.fact) : "Compacting context…";
  const attempt = current?.fact.stage === "summarize" && current.fact.attempt > 1 ? current.fact.attempt : undefined;
  return <span className="compaction-progress">
    <span className="compaction-progress-info">
      <span role={current ? "status" : undefined}>{stage}
        {attempt !== undefined && <> <span className="compaction-progress-attempt">(attempt {attempt})</span></>}
      </span>
      {current && <span aria-hidden="true" className="compaction-progress-estimate" title="Estimated progress">≈{current.percent}%</span>}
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
  const count = (value: number) => formatCompactionTokenCount(value, payload.tokenCountsExact === true);
  const counts = status === "succeeded" && before !== undefined && after !== undefined
    ? `${count(before)} → ${count(after)} tokens`
    : status === "succeeded" && before !== undefined ? `${count(before)} tokens before`
      : status === "succeeded" && after !== undefined ? `${count(after)} tokens after` : undefined;
  const detail = status === "succeeded" ? compactionSuccessDetail(payload.reason) : compactionFailureDetail(payload);
  const progress = parseCompactionProgress(payload.progress);
  const fact = progress?.operationId === payload.operationId ? progress : undefined;

  const row = useRef<HTMLDivElement>(null);
  const active = status === "running";
  useCompactionFold(row, isCompactionOperationId(payload.operationId) ? `${trigger}:${payload.operationId}` : undefined,
    active ? awaitingOutcome ? "waiting" : "active" : status === "succeeded" ? "saved" : "discard", fact?.sequence);
  const description = [label, counts, detail, trigger].filter(Boolean).join(" · ");
  return <div ref={row} className={`context-compaction-row is-${status}`} role="note" aria-label={description}>
    {active ? <div className="context-compaction-card">
      <div className="context-compaction-provenance">{trigger === "manual" ? "Manual compaction" : "Automatic compaction"}</div>
      {awaitingOutcome ? <div className="context-compaction-checking">{label}</div>
        : <RunningProgress key={typeof payload.operationId === "string" ? payload.operationId : "undetailed"} fact={fact} />}
    </div> : status === "succeeded" ? <CompactionPreviewAction operationId={payload.operationId} trigger={trigger}
      markerId={markerId} label={label} description={description} /> : <>
      <span className="compaction-pill" title={description}>{label}</span>
      {detail !== undefined && <span className="context-compaction-detail">{detail}</span>}
    </>}
  </div>;
}
