import { isAbsolute, join, resolve } from "node:path";

import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import { scrubCredentials } from "./diagnostic-scrub.js";
import { ensurePrivateUpdatesDirectory, isErrno, verifyUpdateStateChain } from "./policy.js";
import type { UpdatePaths } from "./policy.js";
import { APPLY_MAX_ROSTER, parseApplyPlan } from "./apply-plan.js";
import type { ApplyPlan } from "./apply-plan.js";
import { parseHandoffRecord } from "./handoff-plan.js";
import type { HandoffRecord } from "./handoff-plan.js";
import { UPDATE_CHANNELS } from "./types.js";
import type { UpdateChannel } from "./types.js";

/**
 * Owner-private, versioned journal of one `update apply` operation. The
 * submitting CLI writes it (state `submitting`) BEFORE the one-shot updater
 * job is bootstrapped; the updater authenticates itself against it and records
 * every transition. Status only ever reads it.
 */
export const APPLY_JOURNAL_SCHEMA = "mono-agent.update-apply-journal.v1";
/** A full roster (256 services, each with a bounded detail) plus the pinned plan fits. */
const MAX_JOURNAL_BYTES = 512 * 1024;
/** Room for every phase of a move resumed up to its attempt bound. */
const MAX_PHASES = 256;
/** Every cohort agent plus the console. */
const MAX_SERVICES = APPLY_MAX_ROSTER + 1;
const MAX_DETAIL = 500;

/**
 * `resumable`: a move to the managed clone whose updater ended after it may
 * have stopped a service; only an explicit resume continues it (same pin,
 * cohort and evidence), and nothing else may start until it ends.
 */
export const APPLY_JOURNAL_STATES = ["submitting", "running", "resumable", "terminal"] as const;
export type ApplyJournalState = (typeof APPLY_JOURNAL_STATES)[number];

export const APPLY_PHASE_NAMES = [
  "submitting",
  "running",
  "web:restarting",
  "web:launch-boundary",
  "web:new",
  "web:failed",
  "build:verified-plan",
  "build:hold",
  "build:checkout",
  "build:install",
  "build:build",
  "build:attested",
  "build:failed",
  "cutover:preflight",
  "cutover:ready",
  "cutover:failed",
  "handoff:reserved",
  "handoff:published",
  "handoff:built",
  "handoff:failed",
  "handoff:resumable",
  "handoff:resumed",
  "handoff:commit-intent",
  "handoff:committed",
  "terminal",
] as const;
export type ApplyPhaseName = (typeof APPLY_PHASE_NAMES)[number];

/**
 * Per-service cutover states. `pending → restarting → new | failed`; a
 * service that is not loaded is `not-running` (never started by apply; it
 * picks up the new build when next started); `on-target` already runs the
 * target build (re-run) and is not touched; `skipped-managed-elsewhere` is
 * owned by another install and is never touched; `skipped-changed` changed
 * owner, state or definition between planning and its restart (re-proved
 * under its lifecycle lock) and was left untouched. `needs-repair`: an
 * earlier attempt of this operation stopped it, and its definitions now
 * match neither what was stopped nor the replacement written (a write was
 * interrupted). It is left untouched, and the operation cannot finish
 * until the owner repairs it.
 */
export const APPLY_SERVICE_STATES = [
  "pending",
  "restarting",
  "new",
  "failed",
  "not-running",
  "on-target",
  "skipped-managed-elsewhere",
  "skipped-changed",
  "needs-repair",
] as const;
export type ApplyServiceState = (typeof APPLY_SERVICE_STATES)[number];

export const APPLY_OUTCOMES = ["succeeded", "failed", "abandoned"] as const;
export type ApplyOutcomeResult = (typeof APPLY_OUTCOMES)[number];

/** The admitted channel target (null only in journals written before every admission carried a plan). */
export interface ApplyTarget {
  readonly channel: UpdateChannel;
  readonly commit: string;
  readonly version?: string;
}

export interface ApplyPhase {
  readonly name: ApplyPhaseName;
  readonly at: string;
  readonly detail?: string;
}

export interface ApplyServiceEntry {
  /** Stable service id: `web` or the agent's LaunchAgent label. */
  readonly id: string;
  readonly kind: "web" | "agent";
  readonly label: string;
  readonly state: ApplyServiceState;
  readonly updatedAt: string;
  readonly previousPid?: number;
  readonly newPid?: number;
  /** Start identity of `newPid` (process-incarnation start id): the exact incarnation this run launched. */
  readonly newProcessStartedAt?: string;
  /**
   * The service was running when an update began restarting it (or an
   * earlier update left it stopped mid-restart). Until it is `new`, the next
   * update restarts it even when it is not loaded (`plan.retry`).
   */
  readonly wasRunning?: true;
  /**
   * Stop evidence: the digest of the service's definitions, recorded under
   * its lifecycle lock immediately before the update stopped it. Once set it
   * stays with the entry. A move retries an absent member only with it.
   */
  readonly stoppedDefinition?: string;
  /**
   * The digest of the replacement definitions this operation wrote for the
   * service (the latest attempt's), recorded immediately before writing them.
   * A refused bootstrap keeps them, so a retry accepts them too.
   */
  readonly replacementDefinition?: string;
  readonly detail?: string;
}

export interface ApplyUpdaterIdentity {
  readonly label: string;
  /** Present once the updater authenticated itself as the job's process. */
  readonly pid?: number;
  /** Process start time as observed for `pid` (opaque, OS-formatted). */
  readonly processStartedAt?: string;
}

export interface ApplyOutcome {
  readonly result: ApplyOutcomeResult;
  readonly at: string;
  readonly detail?: string;
}

export interface ApplyJournal {
  readonly schema: typeof APPLY_JOURNAL_SCHEMA;
  readonly operationId: string;
  readonly checkoutPath: string;
  readonly target: ApplyTarget | null;
  readonly state: ApplyJournalState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly phases: readonly ApplyPhase[];
  readonly services: readonly ApplyServiceEntry[];
  readonly updater: ApplyUpdaterIdentity;
  readonly outcome: ApplyOutcome | null;
  /** The preflight's pinned plan; absent only in journals written before every admission carried one (the runner refuses those). */
  readonly plan?: ApplyPlan;
  /** A move to the managed clone instead of an in-place update (never together with `plan`). */
  readonly handoff?: HandoffRecord;
}

export type ApplyJournalRead =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly journal: ApplyJournal }
  | { readonly kind: "invalid"; readonly detail: string };

export interface ApplyPaths {
  readonly journalPath: string;
  /** One owner-private operation lock serializing admission and runner writes. */
  readonly operationLockPath: string;
  /** Private updater plist: deliberately NOT in the LaunchAgents autoload directory. */
  readonly updaterPlistPath: string;
  /** Root under which the runner's immutable closure is materialized per operation. */
  readonly runnerRoot: string;
  /** Owner-only runner log (truncated per operation, capped). */
  readonly runnerLogPath: string;
  /** Owner-only advisory progress of the running operation (its own schema; never the journal's authority). */
  readonly progressPath: string;
}

export function applyPaths(paths: UpdatePaths): ApplyPaths {
  return {
    journalPath: join(paths.directory, "apply-journal.json"),
    operationLockPath: join(paths.directory, ".apply.lock"),
    updaterPlistPath: join(paths.directory, "apply-updater.plist"),
    runnerRoot: join(paths.directory, "apply-runner"),
    runnerLogPath: join(paths.directory, "apply-runner.log"),
    progressPath: join(paths.directory, "apply-progress.json"),
  };
}

const OPERATION_ID = /^[A-Za-z0-9_-]{8,128}$/u;
// SHA-1 or SHA-256 object names, exactly as the plan accepts them.
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;

export function isApplyOperationId(value: unknown): value is string {
  return typeof value === "string" && OPERATION_ID.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(Date.parse(value)).toISOString() === value;
}

function isDetail(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && value.length > 0 && value.length <= MAX_DETAIL);
}

function isPid(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 1);
}

function hasOnlyKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key))
    && keys.every((key) => required.includes(key) || optional.includes(key));
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isCanonicalPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && resolve(value) === value && !CONTROL.test(value);
}

/** Strict structural parser; any unknown key, value or ordering anomaly is refused. */
export function parseApplyJournal(value: unknown): ApplyJournal | string {
  if (!isObject(value)) return "the apply journal is not an object";
  if (!hasOnlyKeys(value, [
    "schema", "operationId", "checkoutPath", "target", "state",
    "createdAt", "updatedAt", "phases", "services", "updater", "outcome",
  ], ["plan", "handoff"])) return "the apply journal has unexpected fields";
  if (value.schema !== APPLY_JOURNAL_SCHEMA) return "the apply journal schema is unsupported";
  if (!isApplyOperationId(value.operationId)) return "the apply operation id is invalid";
  if (!isCanonicalPath(value.checkoutPath)) return "the apply checkout path is not canonical";
  const target = value.target;
  if (target !== null) {
    if (!isObject(target) || !hasOnlyKeys(target, ["channel", "commit"], ["version"])
      || !includes(UPDATE_CHANNELS, target.channel)
      || typeof target.commit !== "string" || !COMMIT.test(target.commit)
      || (target.version !== undefined && (typeof target.version !== "string"
        || !/^[0-9A-Za-z.+-]{1,64}$/u.test(target.version)))) return "the apply target is invalid";
  }
  if (!includes(APPLY_JOURNAL_STATES, value.state)) return "the apply state is invalid";
  if (!isIsoTimestamp(value.createdAt) || !isIsoTimestamp(value.updatedAt)
    || Date.parse(value.updatedAt) < Date.parse(value.createdAt)) return "the apply timestamps are invalid";
  if (!Array.isArray(value.phases) || value.phases.length === 0 || value.phases.length > MAX_PHASES) {
    return "the apply phases are invalid";
  }
  let previousAt = Date.parse(value.createdAt);
  for (const phase of value.phases as unknown[]) {
    if (!isObject(phase) || !hasOnlyKeys(phase, ["name", "at"], ["detail"])
      || !includes(APPLY_PHASE_NAMES, phase.name) || !isIsoTimestamp(phase.at) || !isDetail(phase.detail)
      || Date.parse(phase.at) < previousAt) return "an apply phase is invalid or out of order";
    previousAt = Date.parse(phase.at);
  }
  if ((value.phases[0] as ApplyPhase).name !== "submitting") return "the apply journal does not start with submitting";
  if (!Array.isArray(value.services) || value.services.length > MAX_SERVICES) return "the apply services are invalid";
  const ids = new Set<string>();
  for (const service of value.services as unknown[]) {
    if (!isObject(service)
      || !hasOnlyKeys(service, ["id", "kind", "label", "state", "updatedAt"], ["previousPid", "newPid", "newProcessStartedAt", "wasRunning", "stoppedDefinition", "replacementDefinition", "detail"])
      || (service.wasRunning !== undefined && service.wasRunning !== true)
      || (service.stoppedDefinition !== undefined && (typeof service.stoppedDefinition !== "string" || !/^[0-9a-f]{64}$/u.test(service.stoppedDefinition)))
      || (service.replacementDefinition !== undefined && (typeof service.replacementDefinition !== "string" || !/^[0-9a-f]{64}$/u.test(service.replacementDefinition)))
      || (service.newProcessStartedAt !== undefined && (typeof service.newProcessStartedAt !== "string"
        || service.newProcessStartedAt.length === 0 || service.newProcessStartedAt.length > 64 || CONTROL.test(service.newProcessStartedAt)
        || service.newPid === undefined))
      || typeof service.id !== "string" || !LABEL.test(service.id) || ids.has(service.id)
      || (service.kind !== "web" && service.kind !== "agent")
      || typeof service.label !== "string" || !LABEL.test(service.label)
      || !includes(APPLY_SERVICE_STATES, service.state) || !isIsoTimestamp(service.updatedAt)
      || !isPid(service.previousPid) || !isPid(service.newPid) || !isDetail(service.detail)) {
      return "an apply service entry is invalid";
    }
    ids.add(service.id);
  }
  const updater = value.updater;
  if (!isObject(updater) || !hasOnlyKeys(updater, ["label"], ["pid", "processStartedAt"])
    || typeof updater.label !== "string" || !LABEL.test(updater.label) || !isPid(updater.pid)
    || (updater.processStartedAt !== undefined && (typeof updater.processStartedAt !== "string"
      || updater.processStartedAt.length === 0 || updater.processStartedAt.length > 64
      || CONTROL.test(updater.processStartedAt)))
    || ((updater.pid === undefined) !== (updater.processStartedAt === undefined))) return "the apply updater identity is invalid";
  const outcome = value.outcome;
  if (outcome !== null) {
    if (!isObject(outcome) || !hasOnlyKeys(outcome, ["result", "at"], ["detail"])
      || !includes(APPLY_OUTCOMES, outcome.result) || !isIsoTimestamp(outcome.at) || !isDetail(outcome.detail)) {
      return "the apply outcome is invalid";
    }
  }
  // Exactly two shapes: no plan <=> target null (an operation from an older
  // build, which the runner ends without acting); a plan pins every target
  // field and the selection.
  // Anything else is unreadable, never silently a different action.
  if (value.handoff !== undefined) {
    if (value.plan !== undefined) return "an apply operation is both an update and a move";
    const handoff = parseHandoffRecord(value.handoff);
    if (typeof handoff === "string") return handoff;
    if (handoff.plan.operationId !== value.operationId || handoff.plan.clone.repo !== value.checkoutPath) return "the handoff plan names another operation";
    if (target === null || target.channel !== "nightly" || target.commit !== handoff.plan.pins.mainCommit || target.version !== undefined) {
      return "the handoff plan disagrees with its target";
    }
  } else if (value.plan === undefined) {
    if (target !== null) return "an apply operation with a target has no plan";
  } else {
    const plan = parseApplyPlan(value.plan);
    if (typeof plan === "string") return plan;
    if (plan.operationId !== value.operationId || plan.checkoutPath !== value.checkoutPath) return "the apply plan names another operation";
    if (target === null || target.commit !== plan.targetCommit || target.channel !== plan.channel
      || target.version !== plan.targetVersion) return "the apply plan disagrees with its target";
  }
  if ((value.state === "terminal") !== (outcome !== null)) return "the apply outcome does not match its state";
  if ((value.state === "submitting" || value.state === "resumable") && updater.pid !== undefined) {
    return "a submitting or resumable apply already names an updater process";
  }
  if (value.state === "resumable" && value.handoff === undefined) return "only a move to the managed clone is resumable";
  return value as unknown as ApplyJournal;
}

/** Read only: never creates, repairs or migrates anything. */
export async function readApplyJournal(paths: UpdatePaths): Promise<ApplyJournalRead> {
  const { journalPath } = applyPaths(paths);
  let text: string;
  try {
    await verifyUpdateStateChain(paths);
    text = await readBoundedOwnerOnlyFile(journalPath, MAX_JOURNAL_BYTES, "Update apply journal");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "absent" };
    return { kind: "invalid", detail: "the apply journal is unreadable or not owner-private" };
  }
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch { return { kind: "invalid", detail: "the apply journal is not valid JSON" }; }
  const parsed = parseApplyJournal(value);
  return typeof parsed === "string" ? { kind: "invalid", detail: parsed } : { kind: "valid", journal: parsed };
}

/** Atomic owner-private replace. Callers hold the operation lock. */
export async function writeApplyJournal(paths: UpdatePaths, journal: ApplyJournal): Promise<void> {
  const parsed = parseApplyJournal(journal);
  if (typeof parsed === "string") throw new Error(`Refusing to write an invalid apply journal: ${parsed}`);
  await ensurePrivateUpdatesDirectory(paths);
  await writeJsonAtomic(applyPaths(paths).journalPath, journal, true, MAX_JOURNAL_BYTES);
}

/** Pure transition helper: append a phase and optionally replace fields. */
export function withApplyPhase(
  journal: ApplyJournal,
  name: ApplyPhaseName,
  at: string,
  change: Partial<Pick<ApplyJournal, "state" | "services" | "updater" | "outcome" | "handoff">> = {},
  detail?: string,
): ApplyJournal {
  const outcome = change.outcome?.detail === undefined ? change.outcome : { ...change.outcome, detail: boundedDetail(change.outcome.detail) };
  return {
    ...journal,
    ...change,
    ...(outcome === undefined ? {} : { outcome }),
    updatedAt: at,
    phases: [...journal.phases, { name, at, ...(detail === undefined ? {} : { detail: boundedDetail(detail) }) }],
  };
}

/** Replaces (or adds) the entry; its stop evidence, once recorded, is kept. */
export function withApplyService(journal: ApplyJournal, input: ApplyServiceEntry): ApplyJournal {
  const existing = journal.services.find((service) => service.id === input.id);
  const stopped = input.stoppedDefinition ?? existing?.stoppedDefinition;
  const replacement = input.replacementDefinition ?? existing?.replacementDefinition;
  const kept = { ...input, ...(stopped === undefined ? {} : { stoppedDefinition: stopped }), ...(replacement === undefined ? {} : { replacementDefinition: replacement }) };
  const entry = kept.detail === undefined ? kept : { ...kept, detail: boundedDetail(kept.detail) };
  const services = journal.services.some((service) => service.id === entry.id)
    ? journal.services.map((service) => (service.id === entry.id ? entry : service))
    : [...journal.services, entry];
  return { ...journal, services, updatedAt: entry.updatedAt };
}

export function boundedDetail(detail: string): string {
  // Journal details reach `update status` and its JSON: never a URL or credential.
  const clean = scrubCredentials(detail).trim();
  const text = clean.length === 0 ? "unspecified" : clean;
  return text.length <= MAX_DETAIL ? text : `${text.slice(0, MAX_DETAIL - 1)}…`;
}

/** Minimal status projection: the last or pending operation, path-free. */
export interface ApplyOperationSummary {
  readonly state: "none" | "unreadable" | ApplyJournalState;
  readonly operationId?: string;
  readonly result?: ApplyOutcomeResult;
  readonly lastPhase?: ApplyPhaseName;
  readonly updatedAt?: string;
  readonly services?: readonly { readonly id: string; readonly state: ApplyServiceState; readonly detail?: string }[];
  readonly detail?: string;
  /** The `build:failed` phase detail (step: reason), when the build failed. */
  readonly lastFailedStep?: string;
}

/** Steps whose failure happens before the marker is invalidated or the checkout moves. */
const UNTOUCHED_BUILD_STEPS = new Set(["verify-plan", "tools", "hold", "drain", "lock"]);

/**
 * How to recover from a failed in-place build. Before the marker was
 * invalidated the checkout is untouched and the update can simply run again;
 * after it, the checkout must be built by hand first, because the next update
 * materializes its runner from the checkout's attested build.
 */
export function buildFailureRecovery(failedStep: string): string {
  const step = /^([a-z-]+):/u.exec(failedStep)?.[1] ?? "";
  return UNTOUCHED_BUILD_STEPS.has(step)
    ? "Run `mono-agent update` again."
    : "Run `pnpm install --frozen-lockfile && pnpm run build` in the checkout, then `mono-agent update` again.";
}

/**
 * What a failed in-place build left behind, true per step (the `build:failed`
 * detail starts with `<step>:`). Shared by the runner's outcome and status.
 */
export function buildFailureEffect(failedStep: string): string {
  const step = /^([a-z-]+):/u.exec(failedStep)?.[1] ?? "";
  if (UNTOUCHED_BUILD_STEPS.has(step)) {
    return "Nothing was changed: the checkout and its build were not touched, and running services were not touched.";
  }
  if (step === "attest") {
    return "The checkout was not attested as the target build; running services were not touched.";
  }
  return "The checkout was left where the build stopped, with an invalid build marker; running services were not touched.";
}

export function summarizeApplyJournal(read: ApplyJournalRead): ApplyOperationSummary {
  if (read.kind === "absent") return { state: "none" };
  if (read.kind === "invalid") return { state: "unreadable", detail: read.detail };
  const journal = read.journal;
  return {
    state: journal.state,
    operationId: journal.operationId,
    ...(journal.outcome === null ? {} : { result: journal.outcome.result }),
    lastPhase: journal.phases[journal.phases.length - 1]!.name,
    updatedAt: journal.updatedAt,
    services: journal.services.map((service) => ({ id: service.id, state: service.state,
      ...(service.state === "needs-repair" && service.detail !== undefined ? { detail: service.detail } : {}) })),
    // Scrubbed again on output: a journal written by an older build may hold raw child output.
    ...(journal.outcome?.detail === undefined ? {} : { detail: scrubCredentials(journal.outcome.detail) }),
    ...((): { lastFailedStep?: string } => {
      const failed = [...journal.phases].reverse().find((phase) => phase.name === "build:failed");
      return failed?.detail === undefined ? {} : { lastFailedStep: scrubCredentials(failed.detail) };
    })(),
  };
}

/**
 * Services an earlier update stopped and did not bring back onto a build:
 * the previous operation's own retry list and every agent or console it
 * recorded as `wasRunning` that did not end `new`. The next update restarts
 * them even when they are not loaded (a failed agent restart keeps its
 * definitions; a console replacement that failed after its launch boundary
 * keeps its recorded replacement definition).
 */
export function applyRetryLabels(previous: ApplyJournalRead): readonly string[] {
  // A move's members are retried only by resuming that move (its frozen cohort), never by a generic update.
  if (previous.kind !== "valid" || previous.journal.handoff !== undefined) return [];
  const journal = previous.journal;
  const done = new Set(journal.services.filter((service) => service.state === "new" || service.state === "on-target").map((service) => service.label));
  const labels = new Set([
    ...(journal.plan?.retry ?? []),
    ...journal.services.filter((service) => service.wasRunning === true).map((service) => service.label),
  ]);
  return [...labels].filter((label) => !done.has(label)).sort();
}
