import { costAmount, knownCostAmount } from "../../../src/cost-wire.js";
import type { DataMessagePartProps } from "@assistant-ui/react";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { api } from "../api";
import { currentDataMode } from "../data-mode";
import { useDocumentVisible } from "../document-visibility";
import { useToolCallRepair } from "./tool-call-repair";
import type { MessagePart, ProcessJobProjection, ProcessJobState } from "../types";
import {
  isSubagentProcessJobTool,
  PROCESS_JOB_TOOL_NAMES,
  type ProcessJobActivityEvent,
  type ProcessJobToolName,
} from "../process-job-presentation";
import { formatDataBytes } from "../data-usage";
import { subagentCostText } from "./subagent-step";
import { CostFigure } from "./CostFigure";
import { ActivityPayload, ActivityRow, truncationProps, type ActivityStatus } from "./ActivityRow";
import { ActivityElapsed, type ActivityTiming } from "./assistant-ui/ActivityElapsed";
import { Icon } from "./Icon";
import { ProcessJobCallOutcomes, ProcessJobGlyph } from "./ProcessJobGlyph";
import { ProcessJobMetaLine, ProcessJobSubagentProgress } from "./ProcessJobSubagentProgress";
import { useProcessJobNow } from "./process-job-clock";
import {
  peerQuestionExpiryLabel,
  processJobCallOutcomes,
  processJobDisplayState,
  processJobDisplayTitle,
  processJobGroupName,
  processJobKind,
  processJobOutputIsEmpty,
  processJobPreview,
} from "./process-job-display";
import { formatToolDuration } from "./duration";
import { describePeerQuestionForm, peerQuestionStateLabel } from "./peer-question-form";
import { replyLabels } from "../../../src/reply-reference-text.js";

export const TERMINAL_PROCESS_JOB_STATES: ReadonlySet<ProcessJobState> = new Set<ProcessJobState>([
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "spawn_failed",
  "queue_expired",
  "interrupted",
]);
const PROCESS_JOB_POLL_INITIAL_MS = 1_000;
const PROCESS_JOB_POLL_MAX_MS = 10_000;
/**
 * Half the rate on a metered link.
 *
 * A background job is not a stream: the card exists to say what state the job
 * reached, and reaching it two seconds later costs the operator nothing but
 * saves half the requests over the life of a long run.
 */
const LEAN_PROCESS_JOB_POLL_INITIAL_MS = 2_000;
const LEAN_PROCESS_JOB_POLL_MAX_MS = 20_000;

/**
 * Where a state sits in the job's lifecycle. The lifecycle only moves forward
 * (`queued` → `starting` → `running` → one terminal state), and the retained
 * store enforces exactly that on every card update, so rank is the ordering two
 * projections of the same job can be compared by. Every terminal state shares
 * the top rank: none of them is "after" another.
 */
const PROCESS_JOB_STATE_RANK: Readonly<Record<ProcessJobState, number>> = {
  queued: 0,
  starting: 1,
  running: 2,
  succeeded: 3,
  failed: 3,
  timed_out: 3,
  cancelled: 3,
  spawn_failed: 3,
  queue_expired: 3,
  interrupted: 3,
};

/** Whether `to` is further along the lifecycle than `from`. Same state, or terminal to terminal, is not. */
export const processJobAdvances = (from: ProcessJobState, to: ProcessJobState): boolean =>
  PROCESS_JOB_STATE_RANK[to] > PROCESS_JOB_STATE_RANK[from];

const immutableProcessJobIdentityMatches = (
  current: ProcessJobProjection,
  next: ProcessJobProjection,
): boolean => current.schema === next.schema
  && current.jobId === next.jobId
  && current.tool === next.tool
  && (current.kind !== "internal" || next.kind !== "internal" || current.instanceId === next.instanceId)
  && current.summary === next.summary
  && current.origin.conversationId === next.origin.conversationId
  && current.origin.channel === next.origin.channel
  && current.origin.runId === next.origin.runId
  && current.origin.historyBoundary === next.origin.historyBoundary
  && current.origin.bucket === next.origin.bucket
  && current.timestamps.admittedAt === next.timestamps.admittedAt
  && current.timestamps.queueDeadlineAt === next.timestamps.queueDeadlineAt
  && current.limits.maxRuntimeMs === next.limits.maxRuntimeMs
  && current.limits.maxOutputBytes === next.limits.maxOutputBytes
  && current.limits.previewChars === next.limits.previewChars
  && current.limits.chainDepth === next.limits.chainDepth
  && current.wake.deliveryKey === next.wake.deliveryKey;

const preserveFact = <T,>(current: T | null, next: T | null): T | null =>
  current === null ? next : current;

/**
 * Merge one eligible projection without forgetting lifecycle evidence already
 * shown by a card or response event. Stale states and changed immutable identity
 * fail closed; same-state snapshots can still fill terminal facts one field at
 * a time.
 */
export const mergeProcessJobProjection = (
  current: ProcessJobProjection,
  next: ProcessJobProjection,
): ProcessJobProjection => {
  if (!immutableProcessJobIdentityMatches(current, next)) return current;
  if (current.state !== next.state && !processJobAdvances(current.state, next.state)) return current;

  const outputRegressed = next.output.stdoutBytes < current.output.stdoutBytes
    || next.output.stderrBytes < current.output.stderrBytes;
  const output = outputRegressed
    ? current.output
    : {
        ...next.output,
        truncated: current.output.truncated || next.output.truncated,
        stdoutRef: current.output.stdoutRef ?? next.output.stdoutRef,
        stderrRef: current.output.stderrRef ?? next.output.stderrRef,
        ...(next.output.stdoutBytes === current.output.stdoutBytes
          && next.output.stderrBytes === current.output.stderrBytes
          && next.output.preview.length < current.output.preview.length
          ? { preview: current.output.preview }
          : {}),
      };

  const wakeRegressed = next.wake.attempts < current.wake.attempts
    || (current.wake.state !== "pending" && next.wake.state !== current.wake.state);
  const wake = wakeRegressed
    ? current.wake
    : {
        ...next.wake,
        ...(next.wake.attempts === current.wake.attempts
          ? { lastAttemptAt: preserveFact(current.wake.lastAttemptAt, next.wake.lastAttemptAt) }
          : {}),
      };

  // A poll can omit optional metadata (for example after an agent
  // restart), but it cannot retarget an admitted turn or its runner.
  let progress = next.kind === "internal" ? next.subagentProgress : undefined;
  if (current.kind === "internal" && next.kind === "internal" && current.subagentProgress) {
    const prior = current.subagentProgress;
    if (!progress || prior.revision > progress.revision) progress = prior;
    else if (prior.roleTurn) {
      const incoming = progress.roleTurn;
      if (prior.runner !== progress.runner || incoming && (prior.roleTurn.alias !== incoming.alias
        || prior.roleTurn.fresh !== incoming.fresh || prior.roleTurn.source !== incoming.source)) return current;
      progress = { ...progress, roleTurn: prior.roleTurn };
    }
    // An update WITH a thoughts field is an authoritative activity window: its rows are taken as they are, even where
    // it pruned older detail. One WITHOUT is a base refresh, which can lack the operator-only detail the card already
    // showed. The same for every harness; never across runners.
    if (progress !== prior && prior.runner === progress.runner && progress.thoughts === undefined) {
      const previous = new Map(prior.recent.map((call) => [call.id, call]));
      // A card that has had an activity window keeps, per step id, what the console store keeps: the base owns status
      // and timing, the shown operator fields win. Its name, input and workdir stand even over the base's own shorter
      // values, through any change of status; output, error and diff only describe their own status. A card that
      // never had one keeps only a completed step's missing previews, under the same tool name.
      const rich = prior.thoughts !== undefined;
      const recent = progress.recent.map((call) => {
        const kept = previous.get(call.id);
        if (kept === undefined) return call;
        if (!rich && (call.status !== "complete" || kept.status !== "complete" || kept.toolName !== call.toolName)) return call;
        const sameStatus = kept.status === call.status;
        const inherited = rich ? {
          ...(kept.toolName !== call.toolName ? { toolName: kept.toolName } : {}),
          ...(kept.argsSummary && kept.argsSummary !== call.argsSummary ? { argsSummary: kept.argsSummary } : {}),
          ...(kept.workdir && kept.workdir !== call.workdir ? { workdir: kept.workdir } : {}),
          ...(sameStatus && !call.resultPreview && kept.resultPreview ? { resultPreview: kept.resultPreview } : {}),
          ...(sameStatus && !call.diffExcerpt && kept.diffExcerpt ? { diffExcerpt: kept.diffExcerpt } : {}),
        } : {
          ...(!call.argsSummary && kept.argsSummary ? { argsSummary: kept.argsSummary } : {}),
          ...(!call.resultPreview && kept.resultPreview ? { resultPreview: kept.resultPreview } : {}),
          ...(!call.diffExcerpt && kept.diffExcerpt ? { diffExcerpt: kept.diffExcerpt } : {}),
        };
        return Object.keys(inherited).length === 0 ? call : { ...call, ...inherited };
      });
      if (recent.some((call, index) => call !== progress!.recent[index])) progress = { ...progress, recent };
      // It keeps the thoughts the card showed while their steps are in its window. A thought still arriving ended when
      // the child started another tool, or when the job settled.
      if (rich) {
        const offset = progress.toolCalls - progress.recent.length;
        const seal = progress.toolCalls > prior.toolCalls || TERMINAL_PROCESS_JOB_STATES.has(next.state);
        const thoughts = prior.thoughts!.filter((thought) => thought.afterTools >= offset)
          .map((thought) => seal && thought.status === "running" ? { ...thought, status: "complete" as const } : thought);
        progress = { ...progress, thoughts,
          ...(prior.thoughtsTruncated === true || thoughts.length < prior.thoughts!.length ? { thoughtsTruncated: true as const } : {}) };
      }
    }
  }
  const merged: ProcessJobProjection = {
    ...next,
    ...(progress === undefined ? {} : { subagentProgress: progress }),
    // A job's immutable steer facts only accumulate. A stale poll or retained
    // card snapshot must not turn a settled row back to pending.
    ...(current.kind === "internal" && next.kind === "internal" && current.steerSettlements
      && current.steerSettlements.length >= (next.steerSettlements?.length ?? 0)
      ? { steerSettlements: current.steerSettlements } : {}),
    timestamps: {
      ...next.timestamps,
      startedAt: preserveFact(current.timestamps.startedAt, next.timestamps.startedAt),
      runtimeDeadlineAt: preserveFact(current.timestamps.runtimeDeadlineAt, next.timestamps.runtimeDeadlineAt),
      completedAt: preserveFact(current.timestamps.completedAt, next.timestamps.completedAt),
    },
    output,
    wake,
    exitCode: preserveFact(current.exitCode, next.exitCode),
    signal: preserveFact(current.signal, next.signal),
    durationMs: preserveFact(current.durationMs, next.durationMs),
    cancelRequested: current.cancelRequested || next.cancelRequested,
    lastError: current.lastError ?? next.lastError,
  };
  return JSON.stringify(merged) === JSON.stringify(current) ? current : merged;
};

/** Compatibility predicate for tests and callers that only need change detection. */
export const processJobSupersedes = (current: ProcessJobProjection, next: ProcessJobProjection): boolean =>
  mergeProcessJobProjection(current, next) !== current;

/**
 * What a projection would tell this card that it does not already know.
 *
 * The fields the row and its poll actually turn on: lifecycle state, process
 * start, wake attempts, exit code, output byte counts, and cancellation. Two
 * projections agreeing on these say the same thing however many times the
 * transcript is rebuilt.
 */
export const projectionSignature = (job: ProcessJobProjection | undefined): string =>
  job === undefined ? "" : [
    job.state,
    job.timestamps.startedAt ?? "",
    job.timestamps.runtimeDeadlineAt ?? "",
    job.timestamps.completedAt ?? "",
    job.durationMs === null ? "" : String(job.durationMs),
    job.wake.state,
    String(job.wake.attempts),
    job.wake.lastAttemptAt ?? "",
    job.exitCode === null ? "" : String(job.exitCode),
    job.signal ?? "",
    String(job.output.stdoutBytes),
    String(job.output.stderrBytes),
    String(job.cancelRequested),
    job.lastError?.code ?? "",
  ].join(" ");

/** The retained web thread a job reports to, or nothing for an origin the console cannot poll. */
export const processJobThreadId = (job: ProcessJobProjection): string | undefined => {
  const base = job.origin.conversationId.split("#", 1)[0];
  if (base === undefined || !base.startsWith("web:") || base === "web:new") return undefined;
  return base.slice("web:".length) || undefined;
};

/**
 * `succeeded` is the only good ending. Queued and starting jobs are still work,
 * so they pulse like a running one; every other terminal state ended without a
 * result and reads as a failure, with the row's tag saying which kind.
 */
export const processJobStatus = (state: ProcessJobState): ActivityStatus =>
  state === "queued" || state === "starting" || state === "running"
    ? "running"
    : state === "succeeded" ? "complete" : "failed";

export const processJobStateLabel = (state: ProcessJobState): string => state.replaceAll("_", " ");

const activityEvent = (value: unknown): ProcessJobActivityEvent | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const allowed = [
    "schema", "id", "toolCallId", "jobId", "tool", "summary", "phase", "state",
    "occurredAt", "durationMs", "exitCode", "signal",
    "launchArgs", "launchArgsTruncated", "launchArgsBytes",
  ];
  const required = allowed.slice(0, 8);
  // Launch arguments are tool-defined content, so the envelope stays strict
  // while the args value itself only has to survive a JSON round trip.
  const launchArgsUnserializable = (): boolean => {
    if (!Object.prototype.hasOwnProperty.call(record, "launchArgs")) return false;
    try {
      return JSON.stringify(record.launchArgs) === undefined;
    } catch {
      return true;
    }
  };
  try {
    if (!required.every((key) => Object.prototype.hasOwnProperty.call(record, key))
      || Object.keys(record).some((key) => !allowed.includes(key))
      || record.schema !== "mono-agent.process-job-activity-event.v1"
      || typeof record.id !== "string"
      || typeof record.toolCallId !== "string"
      || typeof record.jobId !== "string"
      || !PROCESS_JOB_TOOL_NAMES.includes(String(record.tool) as ProcessJobToolName)
      || typeof record.summary !== "string"
      || (record.phase !== "started" && record.phase !== "terminal")
      || typeof record.state !== "string"
      || !(record.state in PROCESS_JOB_STATE_RANK)
      || (record.phase === "started" && typeof record.occurredAt !== "string")
      || record.id !== `process-job:${record.jobId}:${record.phase === "started" ? "started" : "terminal"}`
      || (record.occurredAt !== undefined
        && (typeof record.occurredAt !== "string"
          || !Number.isFinite(Date.parse(record.occurredAt))
          || new Date(Date.parse(record.occurredAt)).toISOString() !== record.occurredAt))
      || (record.durationMs !== undefined
        && (typeof record.durationMs !== "number" || !Number.isFinite(record.durationMs) || record.durationMs < 0))
      || (record.exitCode !== undefined && !Number.isSafeInteger(record.exitCode))
      || (record.signal !== undefined && typeof record.signal !== "string")
      || launchArgsUnserializable()
      // Truncation flags without the preview they describe would offer a repair
      // for an Input the row never shows.
      || (Object.prototype.hasOwnProperty.call(record, "launchArgsTruncated")
        && (record.launchArgsTruncated !== true
          || !Object.prototype.hasOwnProperty.call(record, "launchArgs")))
      || (Object.prototype.hasOwnProperty.call(record, "launchArgsBytes")
        && (!Number.isSafeInteger(record.launchArgsBytes)
          || Number(record.launchArgsBytes) < 0
          || !Object.prototype.hasOwnProperty.call(record, "launchArgs")))) return undefined;
    return record as unknown as ProcessJobActivityEvent;
  } catch {
    return undefined;
  }
};

const eventTime = (value: string | undefined, key?: string): ReactNode => value === undefined
  ? undefined
  : <time key={key} dateTime={value}>{new Date(value).toLocaleString()}</time>;

type PeerQuestion = NonNullable<Extract<ProcessJobProjection, { kind: "internal" }>["peerQuestion"]>;

/**
 * A PeerAgent's pending (or retired) question: readable prose and one row per
 * form field. Everything here is untrusted peer text; the caller agent answers
 * through PeerAgent, never through this card, so choices are reference text
 * rather than anything that looks pressable.
 */
export function ProcessJobPeerQuestion({ question }: { readonly question: PeerQuestion }) {
  const now = useProcessJobNow();
  const fields = describePeerQuestionForm(question.requestedSchema);
  const schema = JSON.stringify(question.requestedSchema, null, 2);
  const deadline = Date.parse(question.expiresAt);
  // Past its deadline the shelf no longer counts it as pending, but the host has
  // not said so yet: say both, without claiming the agent is still waiting.
  const overdue = question.state === "awaiting_answer" && Number.isFinite(deadline) && deadline <= now;
  return (
    <section
      role="region"
      aria-label="Peer question"
      className={`peer-question is-${question.state.replaceAll("_", "-")}${overdue ? " is-overdue" : ""}`}
    >
      <p className="peer-question-state">
        <strong>{overdue ? "Past expiry; awaiting host confirmation" : peerQuestionStateLabel(question.state)}</strong>
        <span>{question.peer} / {question.thread}</span>
        {question.state === "awaiting_answer" ? (
          <time dateTime={question.expiresAt} title={Number.isFinite(deadline) ? new Date(deadline).toLocaleString() : undefined}>
            {overdue
              ? `expired ${new Date(deadline).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}`
              : peerQuestionExpiryLabel(question.expiresAt, now)}
          </time>
        ) : null}
      </p>
      <p className="peer-question-message">{question.message}</p>
      {fields.length > 0 ? (
        <ul className="peer-question-fields">
          {fields.map((field) => (
            <li key={field.key} className="peer-question-field">
              <span className="peer-question-label">
                {field.label}
                {field.required ? <span className="peer-question-required"> · required</span> : null}
                {field.multiple ? <span className="peer-question-hint"> · choose any</span> : null}
              </span>
              {field.description ? <span className="peer-question-description">{field.description}</span> : null}
              {field.options.length > 0 ? (
                <span className="peer-question-options">
                  <span className="peer-question-options-label">Options, for reference: </span>
                  {field.options.map((option, index) => <span key={`${option}-${String(index)}`} className="peer-question-chip">{option}</span>)}
                </span>
              ) : <span className="peer-question-hint">{field.freeText ? "free text" : "value"}</span>}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="peer-question-trust">Untrusted peer text; not owner approval. The agent answers through PeerAgent.</p>
      <details className="peer-question-schema" open={fields.length === 0}>
        <summary>Raw form</summary>
        <p className="peer-question-id">questionId {question.questionId}</p>
        <pre>{schema}</pre>
      </details>
    </section>
  );
}

type SubagentQuestion = NonNullable<Extract<ProcessJobProjection, { kind: "internal" }>["subagentQuestion"]>;

/**
 * The question a detached child ended its turn with. The host keeps it with no
 * answered/expired state, so it is shown as a past fact, never as pending.
 */
export function ProcessJobSubagentQuestion({ question }: { readonly question: SubagentQuestion }) {
  return (
    <section role="region" aria-label="Subagent question" className="peer-question is-subagent-question">
      <p className="peer-question-state"><strong>Asked the parent agent</strong><span>when it finished</span></p>
      <p className="peer-question-message">{question.question}</p>
      {question.options !== undefined && question.options.length > 0 ? (
        <p className="peer-question-options">
          <span className="peer-question-options-label">Options, for reference: </span>
          {question.options.map((option, index) => <span key={`${option}-${String(index)}`} className="peer-question-chip">{option}</span>)}
        </p>
      ) : null}
      <p className="peer-question-trust">Untrusted child text; the parent agent answers it.</p>
    </section>
  );
}

/**
 * A persisted-card-derived lifecycle fact. It never polls and owns no clock;
 * the one context it reads is the repair control for a folded launch preview,
 * the same control the suppressed tool-call row would have offered.
 */
export function ProcessJobActivityEventPart({ data }: DataMessagePartProps) {
  const event = activityEvent(data);
  const repairToolCall = useToolCallRepair();
  if (event === undefined) return null;
  const terminal = event.phase === "terminal";
  const stateLabel = processJobStateLabel(event.state);
  const meta = terminal
    ? joinMeta([
        ...(event.occurredAt === undefined ? [] : [eventTime(event.occurredAt, "occurred")]),
        ...(event.durationMs === undefined ? [] : [formatToolDuration(event.durationMs)]),
        ...(event.exitCode === undefined ? [] : [`exit ${String(event.exitCode)}`]),
        ...(event.signal === undefined ? [] : [event.signal]),
      ])
    : eventTime(event.occurredAt);
  // The folded launch call's Input, with the same preview notice and repair the
  // tool row carried. The model-authored description already names the row, so
  // only the arguments move here. Absent on retained events that predate the
  // fold, which keep rendering as job facts alone.
  const hasLaunchArgs = event.launchArgs !== undefined;
  return (
    <ActivityRow
      variant="job"
      jobIcon={isSubagentProcessJobTool(event.tool) ? "agent" : "terminal"}
      status={terminal && TERMINAL_PROCESS_JOB_STATES.has(event.state)
        && event.state !== "succeeded" ? "failed" : "complete"}
      label={`${event.tool} job ${terminal ? stateLabel : "started"}`}
      summary={event.summary}
      duration={meta}
      ariaLabel={`${event.tool} job ${terminal ? stateLabel : "started"}`}
    >
      {hasLaunchArgs && (
        <ActivityPayload
          args={event.launchArgs}
          indented
          {...truncationProps(
            {
              ...(event.launchArgsTruncated === true ? { argsTruncated: true as const } : {}),
              ...(event.launchArgsBytes === undefined ? {} : { argsBytes: event.launchArgsBytes }),
            },
            event.toolCallId,
            repairToolCall,
          )}
        />
      )}
      <div className="activity-payload is-indented process-job-event">
        <dl className="process-job-facts">
          <div><dt>Job</dt><dd>{event.jobId}</dd></div>
          <div><dt>{terminal ? "Outcome" : "Phase"}</dt><dd>{terminal ? stateLabel : "started"}</dd></div>
          {event.occurredAt !== undefined && (
            <div><dt>{terminal ? "Completed" : "Started"}</dt><dd>{eventTime(event.occurredAt)}</dd></div>
          )}
          {event.durationMs !== undefined && <div><dt>Duration</dt><dd>{formatToolDuration(event.durationMs)}</dd></div>}
          {event.exitCode !== undefined && <div><dt>Exit</dt><dd>{event.exitCode}</dd></div>}
          {event.signal !== undefined && <div><dt>Signal</dt><dd>{event.signal}</dd></div>}
        </dl>
      </div>
    </ActivityRow>
  );
}

/**
 * The job's own window. It opens when the host started the process — or, while
 * the job still waits, when it was admitted — and closes at the host's reported
 * duration, falling back to the completion stamp. Host stamps and the console's
 * server clock come from the same machine, so the live figure ticks in server
 * time like the Activity header.
 */
export const processJobTiming = (job: ProcessJobProjection): ActivityTiming | undefined => {
  const startedAt = Date.parse(job.timestamps.startedAt ?? job.timestamps.admittedAt);
  if (!Number.isFinite(startedAt)) return undefined;
  if (job.durationMs !== null && Number.isFinite(job.durationMs) && job.durationMs >= 0) {
    return { startedAt, finishedAt: startedAt + job.durationMs };
  }
  const completedAt = job.timestamps.completedAt === null ? Number.NaN : Date.parse(job.timestamps.completedAt);
  return Number.isFinite(completedAt) ? { startedAt, finishedAt: completedAt } : { startedAt };
};

/** `exit 137 · SIGKILL`, either half alone, or nothing before the process has ended. */
export const processJobExitLabel = (job: ProcessJobProjection): string | undefined => {
  const pieces = [
    ...(job.exitCode === null ? [] : [`exit ${String(job.exitCode)}`]),
    ...(job.signal === null ? [] : [job.signal]),
  ];
  return pieces.length === 0 ? undefined : pieces.join(" · ");
};

const joinMeta = (items: readonly ReactNode[]): ReactNode =>
  items.flatMap((item, index) => (index === 0 ? [item] : [" · ", item]));

const wakeLabel = (wake: ProcessJobProjection["wake"]): string =>
  wake.attempts === 0
    ? wake.state
    : `${wake.state} (${String(wake.attempts)} ${wake.attempts === 1 ? "attempt" : "attempts"})`;

/**
 * One background job as a shelf row. The row is the card the host keeps
 * updating in place: it reads the retained projection it was given, takes any
 * newer projection the store hands it after a `message.changed` refresh, and
 * polls its exact thread-bound job endpoint with backoff until the job settles.
 * Collapsed, it shows the purpose over one status line (state, time, tool, exit
 * facts, alerts and a labelled preview); everything else waits behind the
 * disclosure.
 */
type ProcessJobPartValue = Extract<MessagePart, { type: "process-job" }>;

export function ProcessJobCard({
  part,
  onProjectionChange,
  autoOpen = false,
  onOpen,
  shown = true,
}: {
  readonly part: ProcessJobPartValue;
  readonly onProjectionChange?: (projection: ProcessJobProjection) => void;
  /**
   * Open once on the first live output or progress. Only the legacy
   * transcript adapter asks for this; the shelf never grows by itself.
   */
  readonly autoOpen?: boolean;
  /** The operator opened this card; the shelf may bring it into its own view. */
  readonly onOpen?: (card: HTMLElement) => void;
  /**
   * Whether the card is on screen at all. A closed shelf (or History) hides an
   * open card; a tail that was following must catch up when it is revealed.
   */
  readonly shown?: boolean;
}) {
  const initial = part.job;
  const [live, setLive] = useState(initial);
  const visible = useDocumentVisible();
  const now = useProcessJobNow();
  const ids = useId();
  const cardRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const autoOpened = useRef(false);
  const manuallyCollapsed = useRef(false);
  const outputRef = useRef<HTMLPreElement>(null);
  const followOutput = useRef(true);
  const threadId = initial === undefined ? undefined : processJobThreadId(initial);
  const jobId = initial?.jobId;
  const progress = live?.kind === "internal" ? live.subagentProgress : undefined;
  const terminal = live === undefined || TERMINAL_PROCESS_JOB_STATES.has(live.state);
  /**
   * When the store last handed this card a projection that SAID something new.
   *
   * By value, not by reference: every conversation read rebuilds the message and
   * its parts, so the card is handed a fresh object carrying the same job about
   * once a second during a turn. Reference equality read each of those as "the
   * stream just answered" and suppressed every poll round for the length of the
   * turn. Comparing the signature also means neither the first render nor
   * StrictMode's repeated effect can be mistaken for an arrival.
   */
  const projectedRef = useRef({ signature: projectionSignature(initial), at: 0 });

  useLayoutEffect(() => {
    setLive((current) => {
      if (initial === undefined || current === undefined || current.jobId !== initial.jobId) return initial;
      return mergeProcessJobProjection(current, initial);
    });
    const signature = projectionSignature(initial);
    if (projectedRef.current.signature !== signature) {
      projectedRef.current = { signature, at: Date.now() };
    }
  }, [initial]);

  useEffect(() => {
    autoOpened.current = false;
    manuallyCollapsed.current = false;
    followOutput.current = true;
    setOpen(false);
  }, [jobId, threadId]);

  // The stack hides terminal history from its parent projection. Report a poll
  // or message refresh before paint so a settled row cannot spend one frame in
  // the always-visible active list. Direct adapter cards omit this callback.
  useLayoutEffect(() => {
    if (live !== undefined) onProjectionChange?.(live);
  }, [live, onProjectionChange]);

  useEffect(() => {
    if (!autoOpen) return;
    if (live?.state !== "running" || (live.output.preview.length === 0 && !progress?.toolCalls) || autoOpened.current) return;
    autoOpened.current = true;
    if (!manuallyCollapsed.current) setOpen(true);
  }, [autoOpen, live?.output.preview, live?.state, progress?.toolCalls]);

  // Follow the tail only while it can be measured: output that arrives behind a
  // closed shelf is caught up on reveal, and a reader who scrolled up keeps
  // their place (the browser retains the offset while the box is hidden).
  const visibleOpen = open && shown;
  useLayoutEffect(() => {
    const output = outputRef.current;
    if (!visibleOpen || output === null || !followOutput.current) return;
    output.scrollTop = output.scrollHeight;
  }, [live?.output.preview, visibleOpen]);

  useEffect(() => {
    // A hidden tab has nobody to show a state change to. The card keeps what it
    // holds and the loop resumes -- with an immediate read -- when the operator
    // comes back, which is the only moment the answer is worth anything.
    if (terminal || threadId === undefined || jobId === undefined || !visible) return;
    const controller = new AbortController();
    let timer: number | undefined;
    // Read when each round is SCHEDULED, not once when the loop starts. A job
    // runs for minutes and its backoff walks out to ten or twenty seconds, so a
    // loop that captured the mode kept polling at full-mode intervals for the
    // rest of the job after the operator asked for lean. The backoff already
    // reached is clamped into the bounds now in force rather than reset, so the
    // switch neither restarts the walk nor keeps an interval the new mode does
    // not allow.
    let delayMs = 0;
    const schedule = () => {
      const lean = currentDataMode() === "lean";
      const initialDelayMs = lean ? LEAN_PROCESS_JOB_POLL_INITIAL_MS : PROCESS_JOB_POLL_INITIAL_MS;
      const maxDelayMs = lean ? LEAN_PROCESS_JOB_POLL_MAX_MS : PROCESS_JOB_POLL_MAX_MS;
      const waitedMs = Math.min(maxDelayMs, Math.max(initialDelayMs, delayMs));
      timer = window.setTimeout(() => void refresh(waitedMs), waitedMs);
      delayMs = Math.min(maxDelayMs, waitedMs * 2);
    };
    /** `waitedMs` is the interval this round slept; 0 for the read that opens the loop. */
    const refresh = async (waitedMs = 0) => {
      // The stream answered inside the interval this round waited out. Re-armed
      // at the same delay rather than the next one: nothing was asked, so
      // nothing has earned a longer backoff.
      if (waitedMs > 0 && Date.now() - projectedRef.current.at < waitedMs) {
        timer = window.setTimeout(() => void refresh(waitedMs), waitedMs);
        return;
      }
      try {
        const next = await api.threadJob(threadId, jobId, controller.signal);
        if (controller.signal.aborted) return;
        // A poll answer counts only when it moves the job forward. The store can
        // hand the row a newer projection while a request is out: a slower
        // answer that is further back in the lifecycle must not drag the row
        // back, one that says the same state counts only for the start stamp
        // it may bring, and a terminal one is progress however the request and
        // the store interleaved. Judged against the latest state, not the
        // closure's.
        setLive((current) => current === undefined ? next : mergeProcessJobProjection(current, next));
        // Terminal always advances the nonterminal row this effect exists for,
        // so the answer that ends the loop is one the row has taken.
        if (TERMINAL_PROCESS_JOB_STATES.has(next.state)) return;
        if (next.state === "running") {
          // A live tail stays at the mode's initial cadence. Queued/starting
          // jobs and failed reads retain the existing exponential backoff.
          // Zero, like the read that opens the loop: `schedule` clamps it up
          // to the initial delay of whichever mode is in force by then.
          delayMs = 0;
        }
      } catch {
        // The retained card remains authoritative while its owner is offline.
      }
      if (controller.signal.aborted) return;
      schedule();
    };
    void refresh();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [jobId, terminal, threadId, visible]);

  if (live === undefined) return null;
  const responseText = typeof part.responseText === "string" && part.responseText.trim().length > 0
    ? part.responseText
    : undefined;
  const status = processJobStatus(live.state);
  const kind = processJobKind(live);
  const display = processJobDisplayState(live, now);
  const timing = processJobTiming(live);
  // A settled job that never started (expired in queue, failed to spawn) ran
  // for no time at all; its admission-to-settlement window is not a runtime.
  const showTime = timing !== undefined
    && (!terminal || (live.timestamps.startedAt !== null && timing.finishedAt !== undefined));
  const preview = processJobPreview(live, now);
  const outcomes = kind === "agent" && !terminal ? processJobCallOutcomes(live) : [];
  const supplements: ReactNode[] = [];
  const cost = costAmount(progress);
  const knownCost = knownCostAmount(progress);
  // The same cost semantics as a transcript subagent: a measured zero is data, a known part of an unknown total is a
  // minimum, an unknown total says so. While it runs, only a measured amount is shown, as spend so far.
  const costFigure = subagentCostText(cost, knownCost, terminal ? undefined : "so far");
  if (costFigure !== undefined && (terminal || typeof cost === "number")) {
    // Usage reported as tokens is priced at a model's rates: say the figure is an estimate at those rates.
    const pricedAs = typeof progress?.pricedAs === "string" ? progress.pricedAs : undefined;
    supplements.push(<span key="cost"><CostFigure cost={costFigure} className="subagent-cost"
      {...(pricedAs === undefined ? {} : { title: `Estimated from reported tokens at ${pricedAs} rates; not a bill.` })} />
      {pricedAs === undefined ? null : <span className="sr-only">, estimated at {pricedAs} rates</span>}</span>);
  }
  if (terminal && (live.wake.attempts > 1 || ["failed", "unknown", "suppressed"].includes(live.wake.state))) {
    supplements.push(<span key="wake">wake {wakeLabel(live.wake)}</span>);
  }
  const titleId = `${ids}-title`;
  const metaId = `${ids}-meta`;
  const outputBytes = live.output.stdoutBytes + live.output.stderrBytes;
  const token = (key: string, content: ReactNode, className?: string) => (
    <span key={key} className="process-job-token">
      <span className="process-job-dot" aria-hidden="true">·</span>
      {className === undefined ? content : <span className={className}>{content}</span>}
    </span>
  );
  // The card shows the job's output, not where the host spooled it: the artifact
  // paths are host-local files an operator in the console cannot open, and they
  // pushed the one section worth reading off a phone screen.
  return (
    <details
      ref={cardRef}
      className={`process-job-card is-${status}`}
      data-kind={kind}
      data-tone={display.tone}
      data-state={live.state}
      open={open}
      aria-label={processJobGroupName(live)}
    >
      <summary
        aria-labelledby={titleId}
        aria-describedby={metaId}
        onClick={(event) => {
          event.preventDefault();
          const nextOpen = !open;
          setOpen(nextOpen);
          if (!nextOpen) manuallyCollapsed.current = true;
          else if (cardRef.current !== null) onOpen?.(cardRef.current);
        }}
      >
        <ProcessJobGlyph tone={display.tone} mark={display.mark} />
        <span id={titleId} className="process-job-title" title={live.summary}>{processJobDisplayTitle(live)}</span>
        <Icon className="process-job-chevron" name="chevron-down" size={14} />
        <span id={metaId} className="process-job-meta">
          <span className="process-job-state">{display.word}</span>
          {display.pending === undefined ? null : token("pending", display.pending, "process-job-pending")}
          {showTime ? token("time", <ActivityElapsed timing={timing!} live={!terminal} />, "process-job-time") : null}
          {token("tool", <><Icon className="process-job-kind-icon" name={kind === "agent" ? "agent" : "terminal"} size={12} />{live.tool}</>, "process-job-tool")}
          {display.details.map((detail) => token(`detail-${detail}`, detail, "process-job-detail"))}
          {display.alerts.map((alert) => token(`alert-${alert}`, alert, "process-job-alert"))}
          {display.notes.map((note) => token(`note-${note}`, note, "process-job-note"))}
          {outcomes.length > 0 ? token("calls", <ProcessJobCallOutcomes outcomes={outcomes} />) : null}
          {preview === undefined ? null : (
            <span className="process-job-preview">
              <span className="process-job-dot" aria-hidden="true">·</span>
              {preview.label.length > 0 ? <span className="process-job-preview-label">{preview.label}</span> : null}
              <span className={`process-job-preview-text${preview.mono ? " is-mono" : ""}`}>{preview.text}</span>
            </span>
          )}
        </span>
      </summary>
      <div className="process-job-content">
        <ProcessJobMetaLine
          progress={live.kind === "internal" ? progress : undefined}
          status={status}
          supplements={supplements}
        />
        {live.lastError !== null && (
          <p className="activity-error process-job-error">
            <span>{live.lastError.message}</span>
            <code>{live.lastError.code}</code>
          </p>
        )}
        {live.kind === "internal" && live.subagentQuestion ? <ProcessJobSubagentQuestion question={live.subagentQuestion} /> : null}
        {live.kind === "internal" && live.peerQuestion ? <ProcessJobPeerQuestion question={live.peerQuestion} /> : null}
        {kind === "command" ? (processJobOutputIsEmpty(live.output.preview) ? (
          // An expanded card that shows nothing at all reads as a broken tail.
          // A command whose output is buffered, redirected or piped through
          // something like `tail` genuinely emits nothing until it ends, so the
          // card says which of the two it is instead of leaving an empty box.
          // The host's own "(no output)" placeholder reads the same way.
          <p className="process-job-empty-output">
            {terminal ? "No output." : "No output yet."}
          </p>
        ) : (
          <>
            <div className="process-job-output-head">
              <span>Output{live.output.truncated ? " (truncated)" : ""}</span>
              {outputBytes > 0 ? <small>{formatDataBytes(outputBytes)} total</small> : null}
            </div>
            <pre
              ref={outputRef}
              className="process-job-output"
              tabIndex={0}
              onScroll={(event) => {
                const target = event.currentTarget;
                // A hidden box reports zero sizes; that is not the reader leaving.
                if (target.clientHeight === 0) return;
                followOutput.current = target.scrollHeight - target.scrollTop - target.clientHeight <= 24;
              }}
            >{live.output.preview}</pre>
          </>
        )) : isSubagentProcessJobTool(live.tool)
          ? <ProcessJobSubagentProgress key={live.jobId} progress={progress} open={visibleOpen} settled={terminal} />
          : null}
        {responseText !== undefined && (
          <>
            <span className="process-job-response-label">Response</span>
            <pre className="process-job-response">{replyLabels(responseText)}</pre>
          </>
        )}
      </div>
    </details>
  );
}

/** Legacy assistant-ui adapter retained for direct compatibility tests. */
export function ProcessJobPart({ data }: DataMessagePartProps) {
  const payload = data as { readonly job?: ProcessJobProjection; readonly responseText?: unknown };
  if (payload.job === undefined) return null;
  // Outside the shelf, the legacy adapter keeps its historical behaviour:
  // a running card opens once on its first live output.
  return (
    <ProcessJobCard
      autoOpen
      part={{
        type: "process-job",
        job: payload.job,
        ...(typeof payload.responseText === "string" ? { responseText: payload.responseText } : {}),
      }}
    />
  );
}
