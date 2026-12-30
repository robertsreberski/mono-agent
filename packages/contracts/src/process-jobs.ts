import { isSubagentThought, type SubagentThought, isDelegationTool, isSubagentRoleTurn, operatorDelegationText, type SubagentRoleTurn, type SubagentStep } from "./subagent-presentation.js";
import { AGENT_LIVE_INPUT_MAX_MESSAGES } from "./request.js";

/** Durable lifecycle states shared by process-job hosts and operator clients. */
export const PROCESS_JOB_STATES = [
  "queued",
  "starting",
  "running",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
  "spawn_failed",
  "queue_expired",
  "interrupted",
] as const;

/**
 * Maximum process-job lifecycle identities a channel adapter must retain at
 * once. Hosts may keep fewer, but must not expose a larger simultaneously
 * outstanding population through the shared projection contract.
 */
export const MAX_PROCESS_JOB_OUTSTANDING_LIFECYCLES = 10_096;

export type ProcessJobState = (typeof PROCESS_JOB_STATES)[number];

/** Stable machine-readable failures exposed at the runtime/operator boundary. */
const PROCESS_JOB_ERROR_CODES = [
  "background_unsupported",
  "background_unsupported_channel",
  "process_job_disabled",
  "process_job_controller_unavailable",
  "process_job_platform_unsupported",
  "process_job_not_found",
  "process_job_conflict",
  "process_job_capacity",
  "process_job_conversation_capacity",
  "process_job_queue_full",
  "process_job_queue_expired",
  "process_job_chain_depth_exceeded",
  "process_job_spawn_failed",
  "process_job_failed",
  "process_job_timeout",
  "process_job_cancelled",
  "process_job_agent_restarted",
  "process_job_cleanup_incomplete",
  "process_job_store_error",
  "process_job_wake_failed",
  "process_job_wake_unknown",
  "process_job_response_too_large",
  "process_job_invalid",
] as const;

export type ProcessJobErrorCode = (typeof PROCESS_JOB_ERROR_CODES)[number];

/** Stable secret-free messages paired with public process-job error codes. */
const PROCESS_JOB_PUBLIC_ERROR_MESSAGES: Readonly<Record<ProcessJobErrorCode, string>> = Object.freeze({
  background_unsupported: "Background process jobs are unsupported for this tool call.",
  background_unsupported_channel: "Background process jobs are unsupported for this channel.",
  process_job_disabled: "Process jobs are disabled.",
  process_job_controller_unavailable: "The process-job controller is unavailable.",
  process_job_platform_unsupported: "Process jobs are unsupported on this platform.",
  process_job_not_found: "The process job was not found.",
  process_job_conflict: "The process job is no longer in the required state.",
  process_job_capacity: "Process-job capacity is full.",
  process_job_conversation_capacity: "This conversation reached its process-job capacity.",
  process_job_queue_full: "The process-job queue is full.",
  process_job_queue_expired: "The process job expired before launch.",
  process_job_chain_depth_exceeded: "The process-job chain-depth limit was reached.",
  process_job_spawn_failed: "The process job could not be launched.",
  process_job_failed: "The process job failed.",
  process_job_timeout: "The process job exceeded its runtime limit.",
  process_job_cancelled: "The process job was cancelled.",
  process_job_agent_restarted: "The process job was interrupted by an agent restart.",
  process_job_cleanup_incomplete: "Process-job cleanup could not be confirmed.",
  process_job_store_error: "Process-job storage failed.",
  process_job_wake_failed: "Process-job wake delivery failed.",
  process_job_wake_unknown: "Process-job wake delivery outcome is unknown; replay was suppressed.",
  process_job_response_too_large: "The process-job response exceeded its size limit.",
  process_job_invalid: "The process-job request is invalid.",
});

/** Construct one stable public failure without retaining ambient exception text. */
export function processJobPublicError(code: ProcessJobErrorCode): ProcessJobProjectionError {
  return { code, message: PROCESS_JOB_PUBLIC_ERROR_MESSAGES[code] };
}

type ProcessJobWakeState = "pending" | "delivered" | "failed" | "unknown" | "suppressed";

interface ProcessJobProjectionOrigin {
  /** Exact conversation identity, including any host-owned rollover bucket. */
  readonly conversationId: string;
  readonly channel: string;
  readonly runId: string;
  readonly historyBoundary: string;
  readonly bucket: string | null;
}

interface ProcessJobProjectionTimestamps {
  readonly admittedAt: string;
  readonly queueDeadlineAt: string;
  readonly startedAt: string | null;
  readonly runtimeDeadlineAt: string | null;
  readonly completedAt: string | null;
}

interface ProcessJobProjectionLimits {
  readonly maxRuntimeMs: number;
  readonly maxOutputBytes: number;
  readonly previewChars: number;
  readonly chainDepth: number;
}

interface ProcessJobProjectionOutput {
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly truncated: boolean;
  /** Bounded, redacted, untrusted output tail; it may evolve before settlement and is safe for operator UI. */
  readonly preview: string;
  /** Agent-root-relative artifact references; never arbitrary filesystem paths. */
  readonly stdoutRef: string | null;
  readonly stderrRef: string | null;
}

interface ProcessJobProjectionWake {
  readonly state: ProcessJobWakeState;
  readonly attempts: number;
  readonly deliveryKey: string;
  readonly lastAttemptAt: string | null;
}

interface ProcessJobProjectionError {
  readonly code: ProcessJobErrorCode;
  readonly message: string;
}

interface ProcessJobSubagentRoute {
  readonly requested: { readonly model?: string; readonly effort?: string };
  readonly executed?: { readonly model?: string; readonly effort?: string; readonly effectiveEffort?: string };
  /** Present once the child settled; absent while only the request is known. */
  readonly disposition?: "requested" | "fallback" | "unknown";
}

/** Bounded, redacted UI evidence; never included in the parent's wake output. */
export interface ProcessJobSubagentProgress {
  readonly revision: number;
  readonly profile: string;
  /** Projection only; strict v1 job records never contain this field. */
  readonly roleTurn?: SubagentRoleTurn;
  readonly label?: string;
  /** Host-attested execution route when not the built-in runtime. */
  readonly runner?: "antigravity-cli";
  /** Model reference whose published rates priced this child's measured usage (an estimate, not a bill). */
  readonly pricedAs?: string;
  readonly route?: ProcessJobSubagentRoute;
  readonly toolCalls: number;
  readonly failedCalls: number;
  /** This detached child turn's priced usage in USD; absent when pricing is unavailable. */
  readonly costUsd?: number | null;
  /** Separately known spend, never a substitute for an unknown total. */
  readonly knownCostUsd?: number;
  /** Non-zero tokens for this detached job's child turn, not the persistent instance's cumulative usage. */
  readonly usage?: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number;
    /** Reported reasoning tokens, already included in `output`; informational, never added to totals. */
    readonly reasoning?: number };
  readonly recent: readonly SubagentStep[];
  /** Opt-in display only. Presence (including []) identifies an authoritative activity window. */
  readonly thoughts?: readonly SubagentThought[];
  readonly thoughtsTruncated?: true;
  readonly answerHead?: string;
  readonly answerTruncated?: boolean;
}

const PROCESS_JOB_SUBAGENT_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const PROCESS_JOB_SUBAGENT_EFFORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;

export function isProcessJobSubagentRoute(value: unknown): value is ProcessJobSubagentRoute {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["requested", ...["executed", "disposition"].filter((key) => Object.hasOwn(value, key))])
    || !isRecord(value.requested)
    || !hasExactlyKeys(value.requested, ["model", "effort"].filter((key) => Object.hasOwn(value.requested as Record<string, unknown>, key)))
    || (value.requested.model !== undefined && (typeof value.requested.model !== "string" || !PROCESS_JOB_SUBAGENT_MODEL.test(value.requested.model)))
    || (value.requested.effort !== undefined && (typeof value.requested.effort !== "string" || !PROCESS_JOB_SUBAGENT_EFFORT.test(value.requested.effort)))
    || (value.disposition !== undefined
      && (typeof value.disposition !== "string" || !["requested", "fallback", "unknown"].includes(value.disposition)))) return false;
  if (value.executed !== undefined
    && (!isRecord(value.executed)
      || !hasExactlyKeys(value.executed, ["model", "effort", "effectiveEffort"].filter((key) => Object.hasOwn(value.executed as Record<string, unknown>, key)))
      || (value.executed.model !== undefined && (typeof value.executed.model !== "string" || !PROCESS_JOB_SUBAGENT_MODEL.test(value.executed.model)))
      || (value.executed.effort !== undefined && (typeof value.executed.effort !== "string" || !PROCESS_JOB_SUBAGENT_EFFORT.test(value.executed.effort)))
      || (value.executed.effectiveEffort !== undefined && (typeof value.executed.effectiveEffort !== "string" || !PROCESS_JOB_SUBAGENT_EFFORT.test(value.executed.effectiveEffort))))) return false;
  return value.requested.model !== undefined || value.requested.effort !== undefined || value.executed !== undefined;
}

/** Snapshot only a non-zero, safe, per-child-turn token sample for progress. */
export function normalizeProcessJobSubagentUsage(value: unknown): ProcessJobSubagentProgress["usage"] {
  if (!isRecord(value) || !hasExactlyKeys(value, ["input", "output", "cacheRead", "cacheWrite", ...(Object.hasOwn(value, "reasoning") ? ["reasoning"] : [])])) return undefined;
  const { input, output, cacheRead, cacheWrite, reasoning } = value;
  if (![input, output, cacheRead, cacheWrite].every(nonNegativeInteger)
    || ![input, output, cacheRead, cacheWrite].some((token) => Number(token) > 0)) return undefined;
  const subset = reasoning !== undefined && nonNegativeInteger(reasoning) && Number(reasoning) > 0 && Number(reasoning) <= Number(output);
  if (reasoning !== undefined && !subset) return undefined;
  return { input: input as number, output: output as number, cacheRead: cacheRead as number, cacheWrite: cacheWrite as number,
    ...(subset ? { reasoning: reasoning as number } : {}) };
}

const ACTIVITY_BYTES = 128 * 1024;

/** Keep row identity and counts even when older detail no longer fits. Reserve
 * space for the adjacent marker wrapper; GET can also budget its envelope. */
export function boundSubagentActivity(progress: ProcessJobSubagentProgress, envelopeBytes = 0): ProcessJobSubagentProgress {
  const recent = [...progress.recent];
  const offset = progress.toolCalls - recent.length;
  const thoughts = (progress.thoughts ?? []).filter((item) => item.afterTools >= offset).slice(-32);
  let truncated = progress.thoughtsTruncated || thoughts.length !== (progress.thoughts?.length ?? 0);
  let bytes = utf8Bytes(JSON.stringify({ ...progress, recent, thoughts, thoughtsTruncated: true })) + Math.max(2048, envelopeBytes);
  let index = 0;
  while (bytes > ACTIVITY_BYTES && (thoughts.length || index < recent.length)) {
    if (thoughts.length && (index === recent.length || thoughts[0]!.afterTools <= offset + index)) {
      bytes -= utf8Bytes(JSON.stringify(thoughts.shift()));
      truncated = true;
    } else {
      const call = recent[index]!;
      const { argsSummary, workdir, resultPreview, diffExcerpt, ...row } = call;
      recent[index++] = row;
      bytes -= utf8Bytes(JSON.stringify(call)) - utf8Bytes(JSON.stringify(row));
    }
  }
  return { ...progress, recent, thoughts, ...(truncated ? { thoughtsTruncated: true } : {}) };
}

function validThoughtWindow(items: unknown, count: number, retained: number): boolean {
  if (!Array.isArray(items) || items.length > 32) return false;
  const ids = new Set<string>();
  let anchor = count - retained;
  return items.every((item, index) => {
    if (!isSubagentThought(item) || ids.has(item.id) || item.afterTools < anchor || item.afterTools > count
      || (item.status === "running" && (index !== items.length - 1 || item.afterTools !== count))) return false;
    anchor = item.afterTools;
    ids.add(item.id);
    return true;
  });
}

/** Shared strict validator for both durable records and operator projections. */
export function isProcessJobSubagentProgress(value: unknown, activity = false): value is ProcessJobSubagentProgress {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["revision", "profile", "toolCalls", "failedCalls", "recent",
      ...(activity ? ["thoughts", ...(Object.hasOwn(value, "thoughtsTruncated") ? ["thoughtsTruncated"] : [])] : []),
      ...["label", "roleTurn", "runner", "pricedAs", "route", "costUsd", "knownCostUsd", "usage", "answerHead", "answerTruncated"].filter((key) => Object.hasOwn(value, key))])
    || !nonNegativeInteger(value.revision) || !boundedNonEmptyString(value.profile, 128)
    || (value.label !== undefined && !boundedString(value.label, 256))
    || (value.runner !== undefined && value.runner !== "antigravity-cli")
    || (Object.hasOwn(value, "roleTurn") && (!isSubagentRoleTurn(value.roleTurn) || value.roleTurn.source !== (value.runner ?? "native")))
    || (value.pricedAs !== undefined && (typeof value.pricedAs !== "string" || !PROCESS_JOB_SUBAGENT_MODEL.test(value.pricedAs)))
    || (value.route !== undefined && !isProcessJobSubagentRoute(value.route))
    || !nonNegativeInteger(value.toolCalls) || !nonNegativeInteger(value.failedCalls)
    || (value.costUsd !== undefined && value.costUsd !== null && (typeof value.costUsd !== "number" || !Number.isFinite(value.costUsd)
      || value.costUsd < 0 || value.costUsd > Number.MAX_SAFE_INTEGER))
    || (value.knownCostUsd !== undefined && (typeof value.knownCostUsd !== "number" || !Number.isFinite(value.knownCostUsd)
      || value.knownCostUsd < 0 || value.knownCostUsd > Number.MAX_SAFE_INTEGER
      || (typeof value.costUsd === "number" && value.knownCostUsd !== value.costUsd)))
    || (value.usage !== undefined && normalizeProcessJobSubagentUsage(value.usage) === undefined)
    || value.failedCalls > value.toolCalls
    || (value.answerHead !== undefined && !boundedString(value.answerHead, 8_000))
    || (value.answerTruncated !== undefined && typeof value.answerTruncated !== "boolean")
    || !Array.isArray(value.recent) || value.recent.length > 50 || value.recent.length > value.toolCalls) return false;
  if (activity && (!validThoughtWindow(value.thoughts, value.toolCalls, value.recent.length)
    || (Object.hasOwn(value, "thoughtsTruncated") && value.thoughtsTruncated !== true)
    || utf8Bytes(JSON.stringify(value)) > ACTIVITY_BYTES)) return false;
  const ids = new Set<string>();
  return value.recent.every((call: unknown) => {
    if (!isRecord(call)
      || !hasExactlyKeys(call, ["id", "toolName", "status",
        ...[...(activity ? ["diffExcerpt"] : []), "argsSummary", "resultPreview", "workdir", "executionMs"].filter((key) => Object.hasOwn(call, key))])
      || !boundedNonEmptyString(call.id, 256) || ids.has(call.id)
      || !boundedNonEmptyString(call.toolName, 128)
      || (call.argsSummary !== undefined && !boundedString(call.argsSummary, activity ? 1024 : 256))
      || (Object.hasOwn(call, "resultPreview") && ((!activity && value.runner !== "antigravity-cli") || call.status !== "complete"
        || !boundedNonEmptyString(call.resultPreview, activity ? 2000 : 512)))
      || (activity && call.status !== "complete" && (call.argsSummary !== undefined || call.workdir !== undefined))
      || (Object.hasOwn(call, "diffExcerpt") && (call.toolName !== "Edit" || call.status !== "complete"
        || !boundedNonEmptyString(call.diffExcerpt, 1024)))
      || (call.workdir !== undefined && !boundedString(call.workdir, 256))
      || (call.status !== "running" && call.status !== "complete" && call.status !== "failed")
      || (call.executionMs !== undefined && !nonNegativeInteger(call.executionMs))) return false;
    ids.add(call.id);
    return true;
  });
}

/**
 * Tool names an internal process job can carry (managed subagents or local ACP peers).
 *
 * `"AgentSend"` is legacy history: the tool was renamed to `AgentManage` with
 * no alias, so records and projections persisted before the rename keep the old
 * name. It stays valid on the read/validation path — stored jobs must still
 * load and render — and must never be emitted for a new job.
 */
export type InternalProcessJobTool = "Agent" | "AgentManage" | "AgentSend" | "PeerAgent";

/** Accepted internal tool names, including the legacy `AgentSend` history value. */
const INTERNAL_PROCESS_JOB_TOOLS: readonly InternalProcessJobTool[] = ["Agent", "AgentManage", "AgentSend", "PeerAgent"];

/**
 * Secret-free operator projection of one durable process job.
 *
 * This intentionally excludes argv, environment values, sandbox settings
 * paths, the separate owner-private normalized reply-target fields, PIDs, and
 * process-incarnation evidence. `origin.conversationId` deliberately remains:
 * it is the exact bound originating conversation and therefore the operator
 * projection's reply route, including any host-owned rollover bucket.
 */
export interface PeerProcessJobQuestion {
  readonly state: "awaiting_answer" | "answered" | "expired" | "interrupted";
  readonly questionId: string;
  readonly peer: string;
  readonly thread: string;
  readonly message: string;
  readonly requestedSchema: Readonly<Record<string, unknown>>;
  readonly expiresAt: string;
}

export function isPeerProcessJobQuestion(value: unknown): value is PeerProcessJobQuestion {
  if (!isRecord(value) || !hasExactlyKeys(value, ["state", "questionId", "peer", "thread", "message", "requestedSchema", "expiresAt"])) return false;
  if (!["awaiting_answer", "answered", "expired", "interrupted"].includes(String(value.state))
    || !boundedNonEmptyString(value.questionId, 64)
    || !boundedNonEmptyString(value.peer, 40) || !boundedNonEmptyString(value.thread, 40)
    || !boundedNonEmptyString(value.message, 2_000) || !boundedNonEmptyString(value.expiresAt, 40)
    || !isRecord(value.requestedSchema)) return false;
  try { return JSON.stringify(value.requestedSchema).length <= 8_192 && Number.isFinite(Date.parse(value.expiresAt)); }
  catch { return false; }
}

/** One bounded, display-only row derived from an untrusted peer ACP form schema. */
interface PeerQuestionFormField {
  readonly key: string;
  readonly label: string;
  readonly description?: string;
  readonly options: readonly string[];
  readonly required: boolean;
  readonly multiple: boolean;
  readonly freeText: boolean;
}

const PEER_FORM_TEXT = 200;
const PEER_FORM_FIELDS = 20;
const PEER_FORM_OPTIONS = 12;

function peerFormText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length === 0 ? undefined : text.length > PEER_FORM_TEXT ? `${text.slice(0, PEER_FORM_TEXT - 1)}…` : text;
}

function peerFormOptions(schema: Record<string, unknown>): string[] {
  for (const key of ["oneOf", "anyOf"] as const) {
    const choices = schema[key];
    if (Array.isArray(choices)) {
      return choices.flatMap((choice) => {
        if (!isRecord(choice)) return [];
        const label = peerFormText(choice.title) ?? peerFormText(typeof choice.const === "string" ? choice.const : undefined);
        return label === undefined ? [] : [label];
      });
    }
  }
  if (Array.isArray(schema.enum)) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    return schema.enum.flatMap((value, index) => {
      // Only primitives are displayable; arbitrary JSON (objects, null) is skipped, never coerced.
      const primitive = typeof value === "string" ? value
        : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
      const label = peerFormText(names[index]) ?? peerFormText(primitive);
      return label === undefined ? [] : [label];
    });
  }
  return [];
}

/**
 * Summarize a peer ACP form for humans: labels, choices, required and free-text
 * hints. Output is bounded display text only; the peer bridge remains the sole
 * validator of any answer. Returns no rows for a schema it cannot interpret.
 */
export function describePeerQuestionForm(schema: unknown): readonly PeerQuestionFormField[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === "string") : []);
  return Object.entries(schema.properties).slice(0, PEER_FORM_FIELDS).flatMap(([key, property]): PeerQuestionFormField[] => {
    if (!isRecord(property)) return [];
    const multiple = property.type === "array";
    const source = multiple && isRecord(property.items) ? property.items : property;
    const all = peerFormOptions(source);
    const options = all.length > PEER_FORM_OPTIONS ? [...all.slice(0, PEER_FORM_OPTIONS), `+${String(all.length - PEER_FORM_OPTIONS)} more`] : all;
    const description = peerFormText(property.description);
    return [{
      key: peerFormText(key) ?? "field",
      label: peerFormText(property.title) ?? peerFormText(key) ?? "field",
      ...(description === undefined ? {} : { description }),
      options,
      required: required.has(key),
      multiple,
      freeText: options.length === 0 && (source.type === "string" || source.type === undefined),
    }];
  });
}

/** Human wording for a peer question lifecycle state. */
export function peerQuestionStateLabel(state: PeerProcessJobQuestion["state"]): string {
  return state === "awaiting_answer" ? "Waiting for the agent's answer"
    : state === "answered" ? "Answered" : state === "expired" ? "Expired" : "Interrupted";
}

/** A final observation of one steer offer, not a claim that the child obeyed it. */
export type ProcessJobSteerSettlement = { readonly offerId: string; readonly settledAt: string } & (
  | { readonly status: "applied" }
  | { readonly status: "unsupported"; readonly reason: "unsupported" }
  | { readonly status: "not_applied"; readonly reason: "closed" | "failed" | "cancelled" | "delivery_uncertain" }
);

export function isProcessJobSteerSettlement(value: unknown): value is ProcessJobSteerSettlement {
  if (!isRecord(value) || typeof value.offerId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value.offerId)
    || !validDate(value.settledAt)) return false;
  const keys = ["offerId", "settledAt", "status"];
  if (value.status === "applied") return hasExactlyKeys(value, keys);
  return hasExactlyKeys(value, [...keys, "reason"]) && (
    (value.status === "unsupported" && value.reason === "unsupported")
    || (value.status === "not_applied" && (value.reason === "closed" || value.reason === "failed"
      || value.reason === "cancelled" || value.reason === "delivery_uncertain"))
  );
}

function validSteerSettlements(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > AGENT_LIVE_INPUT_MAX_MESSAGES) return false;
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isProcessJobSteerSettlement(entry) || ids.has(entry.offerId)) return false;
    ids.add(entry.offerId);
  }
  return true;
}

export type ProcessJobProjection = ProcessJobProjectionBase & (
  | { readonly tool: "Exec" | "Bash"; readonly kind?: never }
  | { readonly tool: InternalProcessJobTool; readonly kind: "internal"; readonly instanceId: string;
      readonly childStillBusy: boolean; readonly subagentProgress?: ProcessJobSubagentProgress;
      readonly subagentQuestion?: { readonly question: string; readonly options?: string[] }; readonly peerQuestion?: PeerProcessJobQuestion;
      readonly steerSettlements?: readonly ProcessJobSteerSettlement[] }
);

interface ProcessJobProjectionBase {
  readonly schema: "mono-agent.process-job-projection.v1";
  readonly jobId: string;
  readonly state: ProcessJobState;
  readonly summary: string;
  readonly origin: ProcessJobProjectionOrigin;
  readonly timestamps: ProcessJobProjectionTimestamps;
  readonly limits: ProcessJobProjectionLimits;
  readonly output: ProcessJobProjectionOutput;
  readonly wake: ProcessJobProjectionWake;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly durationMs: number | null;
  readonly cancelRequested: boolean;
  readonly lastError: ProcessJobProjectionError | null;
}

/** Neutral owner-authorized operator surface used by app, TUI, CLI, and web proxy. */
export interface ProcessJobOperator {
  /** Owner-only bearer used by local operator routes. Never expose to a model. */
  readonly operatorToken: string;
  list(): Promise<readonly ProcessJobProjection[]>;
  get(jobId: string, options?: { subagentActivity?: boolean }): Promise<ProcessJobProjection | undefined>;
  cancel(jobId: string): Promise<ProcessJobProjection>;
}

const PROJECTION_KEYS = [
  "schema",
  "jobId",
  "tool",
  "state",
  "summary",
  "origin",
  "timestamps",
  "limits",
  "output",
  "wake",
  "exitCode",
  "signal",
  "durationMs",
  "cancelRequested",
  "lastError",
] as const;

/** Filter only presentation fields of a validated job. In particular do not
 * rewrite job ids, owner identity, paths, lifecycle or usage on old records. */
export function operatorSubagentJob(job: ProcessJobProjection): ProcessJobProjection {
  if (job.kind !== "internal" || !isDelegationTool(job.tool)) return job;
  const progress = job.subagentProgress;
  const summary = operatorDelegationText(job.summary);
  const preview = operatorDelegationText(job.output.preview);
  const answerHead = progress?.answerHead === undefined ? undefined : operatorDelegationText(progress.answerHead);
  const label = progress?.label === undefined ? undefined : operatorDelegationText(progress.label);
  const recent = progress?.recent.map((call) => {
    const argsSummary = call.argsSummary === undefined ? undefined : operatorDelegationText(call.argsSummary);
    const resultPreview = call.resultPreview === undefined ? undefined : operatorDelegationText(call.resultPreview);
    if (argsSummary === call.argsSummary && resultPreview === call.resultPreview) return call;
    return { ...call, ...(argsSummary === undefined ? {} : { argsSummary }), ...(resultPreview === undefined ? {} : { resultPreview }) };
  });
  if (summary === job.summary && preview === job.output.preview && answerHead === progress?.answerHead && label === progress?.label
    && !recent?.some((call, index) => call !== progress!.recent[index])) return job;
  return { ...job, summary, output: { ...job.output, preview },
    ...(progress && recent ? { subagentProgress: { ...progress, recent,
      ...(label === undefined ? {} : { label }), ...(answerHead === undefined ? {} : { answerHead }) } } : {}) };
}

/** Strictly parse one projection, rejecting unknown keys at every depth. */
export function parseProcessJobProjection(value: unknown, options?: { subagentActivity?: boolean }): ProcessJobProjection {
  if (!isRecord(value) || !hasExactlyKeys(value, [...PROJECTION_KEYS, ...["kind", "instanceId", "childStillBusy", "subagentQuestion", "subagentProgress", "peerQuestion", "steerSettlements"].filter((key) => Object.prototype.hasOwnProperty.call(value, key))])) {
    throw invalid("envelope");
  }
  const activity = options?.subagentActivity === true && isRecord(value.subagentProgress) && Object.hasOwn(value.subagentProgress, "thoughts");
  if (activity && (!isRecord(value.origin) || value.origin.channel !== "web" || (value.tool !== "Agent" && value.tool !== "AgentManage")
    || utf8Bytes(JSON.stringify(value)) > ACTIVITY_BYTES)) throw invalid("operator activity");
  if (value.schema !== "mono-agent.process-job-projection.v1"
    || !boundedNonEmptyString(value.jobId, 256)
    || (value.kind === "internal" ? !INTERNAL_PROCESS_JOB_TOOLS.includes(String(value.tool) as InternalProcessJobTool)
      || typeof value.instanceId !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/u.test(value.instanceId)
      || (value.tool === "PeerAgent" && (value.subagentProgress !== undefined || value.subagentQuestion !== undefined))
      || (value.steerSettlements !== undefined && (value.tool === "PeerAgent" || !validSteerSettlements(value.steerSettlements)))
      || (value.peerQuestion !== undefined && (value.tool !== "PeerAgent" || !isPeerProcessJobQuestion(value.peerQuestion)))
      || (value.subagentProgress !== undefined && !isProcessJobSubagentProgress(value.subagentProgress, activity))
      || typeof value.childStillBusy !== "boolean" || (value.subagentQuestion !== undefined && !validSubagentJobQuestion(value.subagentQuestion))
      : value.kind !== undefined || value.instanceId !== undefined || value.childStillBusy !== undefined || value.subagentQuestion !== undefined || value.subagentProgress !== undefined || value.peerQuestion !== undefined || value.steerSettlements !== undefined
        || (value.tool !== "Exec" && value.tool !== "Bash"))
    || !isProcessJobState(value.state)
    || !boundedString(value.summary, 8_000)
    || typeof value.cancelRequested !== "boolean"
    || !nullableInteger(value.exitCode)
    || !nullableBoundedString(value.signal, 128)
    || !nullableNonNegativeInteger(value.durationMs)) {
    throw invalid("envelope");
  }

  parseOrigin(value.origin);
  parseTimestamps(value.timestamps);
  parseLimits(value.limits);
  parseOutput(value.output);
  parseWake(value.wake);
  parseError(value.lastError);
  if (value.output.preview.length > value.limits.previewChars
    || value.output.stdoutBytes + value.output.stderrBytes > value.limits.maxOutputBytes) {
    throw invalid("output limits");
  }
  const parsed = operatorSubagentJob(value as unknown as ProcessJobProjection);
  if (parsed.kind === "internal" && parsed.origin.channel !== "web"
    && parsed.subagentProgress?.recent.some((call) => call.resultPreview !== undefined)) throw invalid("operator preview");
  return parsed.lastError === null
    || parsed.lastError.message === PROCESS_JOB_PUBLIC_ERROR_MESSAGES[parsed.lastError.code]
    ? parsed
    : { ...parsed, lastError: processJobPublicError(parsed.lastError.code) };
}

/** Strictly parse a bounded operator list response. */
export function parseProcessJobProjections(value: unknown): readonly ProcessJobProjection[] {
  if (!Array.isArray(value) || value.length > MAX_PROCESS_JOB_OUTSTANDING_LIFECYCLES) {
    throw new TypeError("Process-job projection list is invalid.");
  }
  return value.map((entry) => parseProcessJobProjection(entry));
}

export function isProcessJobState(value: unknown): value is ProcessJobState {
  return typeof value === "string" && (PROCESS_JOB_STATES as readonly string[]).includes(value);
}

export function isProcessJobErrorCode(value: unknown): value is ProcessJobErrorCode {
  return typeof value === "string" && (PROCESS_JOB_ERROR_CODES as readonly string[]).includes(value);
}

function parseOrigin(value: unknown): asserts value is ProcessJobProjectionOrigin {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["conversationId", "channel", "runId", "historyBoundary", "bucket"])
    || !boundedNonEmptyString(value.conversationId, 2_048)
    || !boundedNonEmptyString(value.channel, 128)
    || !boundedNonEmptyString(value.runId, 512)
    || !boundedNonEmptyString(value.historyBoundary, 512)
    || !nullableBoundedString(value.bucket, 512)) {
    throw invalid("origin");
  }
}

function parseTimestamps(value: unknown): asserts value is ProcessJobProjectionTimestamps {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["admittedAt", "queueDeadlineAt", "startedAt", "runtimeDeadlineAt", "completedAt"])
    || !validDate(value.admittedAt)
    || !validDate(value.queueDeadlineAt)
    || !nullableValidDate(value.startedAt)
    || !nullableValidDate(value.runtimeDeadlineAt)
    || !nullableValidDate(value.completedAt)) {
    throw invalid("timestamps");
  }
}

function parseLimits(value: unknown): asserts value is ProcessJobProjectionLimits {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["maxRuntimeMs", "maxOutputBytes", "previewChars", "chainDepth"])
    || !boundedPositiveInteger(value.maxRuntimeMs, 24 * 60 * 60 * 1_000)
    || !boundedPositiveInteger(value.maxOutputBytes, 8 * 1024 * 1024)
    || !boundedPositiveInteger(value.previewChars, 8_000)
    || !nonNegativeInteger(value.chainDepth)
    || Number(value.chainDepth) > 64) {
    throw invalid("limits");
  }
}

function parseOutput(value: unknown): asserts value is ProcessJobProjectionOutput {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["stdoutBytes", "stderrBytes", "truncated", "preview", "stdoutRef", "stderrRef"])
    || !nonNegativeInteger(value.stdoutBytes)
    || !nonNegativeInteger(value.stderrBytes)
    || typeof value.truncated !== "boolean"
    || !boundedCharacters(value.preview, 8_000)
    || !nullableArtifactRef(value.stdoutRef)
    || !nullableArtifactRef(value.stderrRef)) {
    throw invalid("output");
  }
}

function parseWake(value: unknown): asserts value is ProcessJobProjectionWake {
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["state", "attempts", "deliveryKey", "lastAttemptAt"])
    || (value.state !== "pending" && value.state !== "delivered" && value.state !== "failed"
      && value.state !== "unknown" && value.state !== "suppressed")
    || !nonNegativeInteger(value.attempts)
    || !boundedNonEmptyString(value.deliveryKey, 512)
    || !nullableValidDate(value.lastAttemptAt)) {
    throw invalid("wake");
  }
}

function parseError(value: unknown): asserts value is ProcessJobProjectionError | null {
  if (value === null) return;
  if (!isRecord(value)
    || !hasExactlyKeys(value, ["code", "message"])
    || !isProcessJobErrorCode(value.code)
    || !boundedNonEmptyString(value.message, 8_000)) {
    throw invalid("lastError");
  }
}

function invalid(part: string): TypeError {
  return new TypeError(`Process-job projection has an invalid ${part}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function hasExactlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function boundedString(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && utf8Bytes(value) <= maxBytes;
}

function boundedCharacters(value: unknown, maxCharacters: number): value is string {
  return typeof value === "string" && value.length <= maxCharacters;
}

function boundedNonEmptyString(value: unknown, maxBytes: number): value is string {
  return boundedString(value, maxBytes) && value.trim().length > 0;
}

function nullableBoundedString(value: unknown, maxBytes: number): value is string | null {
  return value === null || boundedString(value, maxBytes);
}

function nullableArtifactRef(value: unknown): value is string | null {
  if (value === null) return true;
  return boundedNonEmptyString(value, 1_024)
    && !value.startsWith("/")
    && !value.includes("\\")
    && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function positiveInteger(value: unknown): value is number {
  return nonNegativeInteger(value) && Number(value) > 0;
}

function boundedPositiveInteger(value: unknown, max: number): value is number {
  return positiveInteger(value) && Number(value) <= max;
}

function nullableInteger(value: unknown): value is number | null {
  return value === null || Number.isSafeInteger(value);
}

function nullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || nonNegativeInteger(value);
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function nullableValidDate(value: unknown): value is string | null {
  return value === null || validDate(value);
}

function validSubagentJobQuestion(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every((key) => key === "question" || key === "options")
    && typeof record.question === "string" && record.question.trim().length > 0 && record.question.length <= 2000
    && (record.options === undefined || (Array.isArray(record.options) && record.options.length >= 2 && record.options.length <= 5
      && record.options.every((option) => typeof option === "string" && option.trim().length > 0 && option.length <= 200)
      && new Set(record.options).size === record.options.length));
}
