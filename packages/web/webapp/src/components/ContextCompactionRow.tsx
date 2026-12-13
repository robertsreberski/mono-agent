import { useEffect, useRef, useState } from "react";
import { formatCompactionTokenCount, isCompactionOperationId, parseCompactionProgress, type AgentCompactionProgress } from "../compaction-presentation";
import { compactionFailureDetail, compactionSuccessDetail } from "../manual-compaction";
import { CompactionPreviewAction } from "./CompactionPreview";
import { useCompactionFold } from "./compaction-motion";

type Status = "running" | "succeeded" | "skipped" | "failed" | "interrupted";
const tokens = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function estimate(fact: AgentCompactionProgress): number {
  // The dispatch ordinal survives reconnects, including history revision
  // after prefix validation. Leave distinct bands for each real request.
  const [start, validation] = fact.summaryIndex === 1 ? [20, 64] as const : fact.summaryIndex === 2 ? [66, 81] as const : [83, 91] as const;
  switch (fact.stage) {
    case "prepare": return 12;
    case "summarize": {
      if (!fact.summaryIndex) return fact.part === "prefix" || (fact.attempt > 1 && fact.sequence > 3) ? 80 : 42;
      const ratio = fact.sample ? Math.min(1, fact.sample.characters / fact.sample.targetCharacters) : 0;
      return Math.round(start + ratio * (validation - start - 1));
    }
    // A reused history can be validated before the first prefix dispatch.
    case "validate": return fact.summaryIndex ? validation : fact.stageStartedAt ? 16 : 80;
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

const targetExplanation = "Based on current writing speed and the requested summary size. This stage may finish earlier or later.";

function approximateTime(seconds: number) {
  if (seconds < 55) return `${Math.max(1, Math.round(seconds / 10)) * 10}s`;
  return `${Math.round(seconds / 60)} min`;
}

/** Only this non-live line ticks. Wall time survives tab suspension and
 * reattachment; never infer output (or a new estimate) from elapsed time. */
function StageTiming({ fact, startedAt, receivedAt }: { fact?: AgentCompactionProgress; startedAt?: number; receivedAt?: number }) {
  const [mounted] = useState(Date.now);
  const [, tick] = useState(0);
  useEffect(() => {
    const refresh = () => tick(value => value + 1);
    const timer = window.setInterval(refresh, 1000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  const now = Date.now();
  const start = fact ? fact.stageStartedAt : startedAt;
  const since = start && start <= mounted && mounted - start < 86_400_000 ? start : mounted;
  const elapsed = Math.max(0, Math.floor((now - since) / 1000));
  const sample = fact?.stage === "summarize" ? fact.sample : undefined;
  // Freeze clock-skew eligibility on receipt. A tick can expire a projection,
  // never create one. Don't count down based on unobserved writing.
  const observed = sample && Math.min(sample.at, receivedAt ?? mounted);
  const age = (now - (observed ?? since)) / 1000;
  const remaining = sample && sample.at === observed ? sample.remainingSeconds : undefined;
  const eta = remaining && age >= 0 && age < Math.min(30, remaining / 3) ? approximateTime(remaining) : undefined;
  const reachedTarget = sample && sample.characters >= sample.targetCharacters;
  return <span className="compaction-progress-time" aria-live="off">
    <span>{elapsed >= 60 && `${Math.floor(elapsed / 60)}m `}{elapsed % 60}s elapsed</span>
    {reachedTarget ? <span>Still summarizing</span> : eta ? <span title={targetExplanation}>
      ≈{eta} to target<span className="sr-only">. {targetExplanation}</span>
    </span> : age >= 30 && <span>Waiting for update</span>}
  </span>;
}

function RunningProgress({ fact, startedAt }: { readonly fact?: AgentCompactionProgress; readonly startedAt?: number }) {
  const [highest, setHighest] = useState<{ fact: AgentCompactionProgress; percent: number; receivedAt: number } | undefined>(undefined);
  let current = highest;
  if (fact && (!current || fact.sequence > current.fact.sequence)) {
    current = { fact, receivedAt: Date.now(), percent: Math.max(current?.percent ?? 0, estimate(fact)) };
    setHighest(current);
  }
  const stage = current ? stageLabel(current.fact) : "Compacting context…";
  const attempt = current?.fact.stage === "summarize" && current.fact.attempt > 1 ? current.fact.attempt : undefined;
  return <span className="compaction-progress">
    <span className="compaction-progress-info">
      <span role={current ? "status" : undefined}>{stage}
        {attempt !== undefined && <> <span className="compaction-progress-attempt">(attempt {attempt})</span></>}
      </span>
      {current && <span aria-hidden="true" className="compaction-progress-estimate" title="Estimated from the stage and available summary output measurements">≈{current.percent}%</span>}
    </span>
    <span className="compaction-progress-track" role="progressbar" aria-label="Context compaction progress"
      aria-valuenow={current?.percent} aria-valuetext={current ? `Estimated progress: ${current.percent}%` : undefined}>
      <span className="compaction-progress-fill" data-indeterminate={!current || undefined} style={current ? { width: `${current.percent}%` } : undefined} />
    </span>
    <StageTiming key={`${stage}:${attempt}:${current?.fact.stageStartedAt}`} fact={current?.fact} startedAt={startedAt} receivedAt={current?.receivedAt} />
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
        : <RunningProgress key={typeof payload.operationId === "string" ? payload.operationId : "undetailed"} fact={fact} startedAt={tokens(payload.timestamp)} />}
    </div> : status === "succeeded" ? <CompactionPreviewAction operationId={payload.operationId} trigger={trigger}
      markerId={markerId} label={label} description={description} /> : <>
      <span className="compaction-pill" title={description}>{label}</span>
      {detail !== undefined && <span className="context-compaction-detail">{detail}</span>}
    </>}
  </div>;
}
