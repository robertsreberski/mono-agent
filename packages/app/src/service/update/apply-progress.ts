import { readBoundedOwnerOnlyFile, writeJsonAtomicAdvisory } from "../../durable-state/private-files.js";
import { applyPaths, isApplyOperationId } from "./apply-journal.js";
import type { ApplyJournal } from "./apply-journal.js";
import { verifyUpdateStateChain } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/**
 * Advisory progress of the running `update apply` operation, written by the
 * updater runner beside its journal. The journal stays the only authority for
 * what happened (phases, service states, outcome); this file only says what
 * the runner is doing right now, so the console can show sub-steps the journal
 * deliberately does not record. It has its own schema so older strict journal
 * parsers never see it. Writes are best-effort, throttled and not durable
 * (atomic, owner-only, no fsync), and a reader trusts the file only when its
 * operation id and runner attempt match the journal's.
 */
export const APPLY_PROGRESS_SCHEMA = "mono-agent.update-apply-progress.v1";
const MAX_PROGRESS_BYTES = 64 * 1024;
const MAX_SERVICES = 257;
/** At most two writes a second after the first: every change waits for the next slot, coalesced. */
export const APPLY_PROGRESS_MIN_INTERVAL_MS = 500;

/** What the runner is doing now (the operation's current step). */
export const APPLY_PROGRESS_STEPS = [
  /** Cutover preflight: reading each selected service's launchd state. */
  "inspecting",
  /** Cutover preflight: re-proving ownership and validating each agent's folder. */
  "validating",
  /** Cutover preflight: staging the target build's runtime closure(s). */
  "staging",
  /** Restarting agents, one at a time. */
  "restarting-agents",
  /** Replacing the web console. */
  "replacing-console",
] as const;
export type ApplyProgressStepCode = (typeof APPLY_PROGRESS_STEPS)[number];

/**
 * Sub-steps of one service's restart. Agents: `verifying-runtime` →
 * `replacing` → `waiting-ready` → `verifying`. The console: `staging` →
 * `stopping` → `publishing` → `launching` → `waiting-ready` → `verifying`.
 */
export const APPLY_SERVICE_STEPS = [
  "verifying-runtime", "replacing", "staging", "stopping", "publishing", "launching", "waiting-ready", "verifying",
] as const;
export type ApplyServiceStep = (typeof APPLY_SERVICE_STEPS)[number];

/** The managed-runtime staging phases the progress file may name (mirrors `ManagedRuntimePreparationPhase`). */
const RUNTIME_PHASES = [
  "reuse", "source", "source-verification", "copy", "staged-verification", "promotion", "proof-publication",
  "final-verification", "waiting", "cleanup", "ready",
] as const;
export type ApplyRuntimePhase = (typeof RUNTIME_PHASES)[number];

export interface ApplyProgressStep {
  readonly code: ApplyProgressStepCode;
  readonly since: string;
  readonly completed?: number;
  readonly total?: number;
  /** Staging only: the active closure's runtime phase and its own work count. */
  readonly runtime?: { readonly phase: ApplyRuntimePhase; readonly completed: number; readonly total?: number };
}

export interface ApplyProgressService {
  readonly step: ApplyServiceStep;
  readonly since: string;
}

/**
 * The runner attempt a snapshot belongs to: the journal's latest `running`
 * phase (its index and time) when the runner authenticated. A resumed move
 * keeps its operation id, so the id alone cannot tell one attempt's sub-steps
 * from the next one's.
 */
export interface ApplyProgressAttempt {
  readonly phase: number;
  readonly at: string;
}

/** The current runner attempt of a journal: its latest `running` phase; undefined before the runner authenticated. */
export function applyRunnerAttempt(journal: Pick<ApplyJournal, "phases">): ApplyProgressAttempt | undefined {
  for (let index = journal.phases.length - 1; index >= 0; index -= 1) {
    const phase = journal.phases[index]!;
    if (phase.name === "running") return { phase: index, at: phase.at };
  }
  return undefined;
}

export interface ApplyProgress {
  readonly schema: typeof APPLY_PROGRESS_SCHEMA;
  readonly operationId: string;
  readonly attempt: ApplyProgressAttempt;
  readonly updatedAt: string;
  readonly step?: ApplyProgressStep;
  /** Keyed by launchd label; only services with an active sub-step. */
  readonly services: Readonly<Record<string, ApplyProgressService>>;
}

/** Write side, as the cutover and lifecycle see it. Every method is synchronous and never throws. */
export interface ApplyProgressSink {
  /** Enter a step. */
  step(code: ApplyProgressStepCode, completed?: number, total?: number): void;
  /** Count work inside the current step. */
  count(completed: number, total?: number): void;
  /** The staged runtime's own phase inside `staging`. */
  runtime(phase: string, completed: number, total?: number): void;
  /** A service's sub-step; `undefined` clears it. */
  service(label: string, step: ApplyServiceStep | undefined): void;
}

export interface ApplyProgressReporter extends ApplyProgressSink {
  /** Tests: write any pending change now and wait for the writes (never rejects). */
  flush(): Promise<void>;
  /**
   * Teardown: drop any pending change and stop writing. Synchronous; it never
   * waits for a write already in flight (advisory I/O never holds the runner).
   */
  close(): void;
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40
  && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const includes = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const boundedCount = (value: number): number => Math.max(0, Math.min(1_000_000_000, Math.trunc(value)));

/**
 * A best-effort reporter for one runner attempt. Writes are atomic, owner-only
 * and serialized; a failed write is dropped (the next one carries the latest
 * state), and nothing ever throws into the update. The first change is
 * written at once; every later one waits for the next slot (at most one write
 * per `minIntervalMs`), and changes in between are coalesced into it.
 */
export function createApplyProgressReporter(
  paths: UpdatePaths,
  operationId: string,
  attempt: ApplyProgressAttempt,
  options: {
    readonly now?: () => Date;
    readonly clock?: () => number;
    /** Tests: replace the atomic write. */
    readonly write?: (value: ApplyProgress) => Promise<void>;
    readonly minIntervalMs?: number;
    readonly setTimer?: (callback: () => void, ms: number) => { readonly cancel: () => void };
  } = {},
): ApplyProgressReporter {
  const now = options.now ?? (() => new Date());
  const clock = options.clock ?? (() => performance.now());
  const interval = options.minIntervalMs ?? APPLY_PROGRESS_MIN_INTERVAL_MS;
  const setTimer = options.setTimer ?? ((callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return { cancel: () => { clearTimeout(timer); } };
  });
  const write = options.write ?? (async (value: ApplyProgress) => {
    await verifyUpdateStateChain(paths);
    await writeJsonAtomicAdvisory(applyPaths(paths).progressPath, value, MAX_PROGRESS_BYTES);
  });
  let step: ApplyProgressStep | undefined;
  const services = new Map<string, ApplyProgressService>();
  let lastWriteAt = Number.NEGATIVE_INFINITY;
  let timer: { readonly cancel: () => void } | undefined;
  let chain: Promise<void> = Promise.resolve();
  let queued = false;
  let closed = false;

  const snapshot = (): ApplyProgress => ({
    schema: APPLY_PROGRESS_SCHEMA, operationId, attempt, updatedAt: now().toISOString(),
    ...(step === undefined ? {} : { step }),
    services: Object.fromEntries([...services].slice(0, MAX_SERVICES)),
  });
  const flushNow = (): void => {
    timer?.cancel();
    timer = undefined;
    // Coalesce: one queued write always carries the state at the time it runs.
    if (queued || closed) return;
    queued = true;
    lastWriteAt = clock();
    chain = chain.then(async () => {
      queued = false;
      if (closed) return;
      try { await write(snapshot()); } catch { /* advisory: the journal stays the authority */ }
    });
  };
  const schedule = (): void => {
    try {
      if (closed) return;
      const elapsed = clock() - lastWriteAt;
      if (!(elapsed < interval)) { flushNow(); return; }
      timer ??= setTimer(() => { timer = undefined; flushNow(); }, Math.max(0, interval - elapsed));
    } catch { /* never into the update */ }
  };
  const guard = (body: () => void): void => {
    if (closed) return;
    try { body(); } catch { /* never into the update */ }
  };
  return {
    step: (code, completed, total) => guard(() => {
      step = { code, since: now().toISOString(),
        ...(completed === undefined ? {} : { completed: boundedCount(completed) }),
        ...(total === undefined ? {} : { total: boundedCount(total) }) };
      schedule();
    }),
    count: (completed, total) => guard(() => {
      if (step === undefined) return;
      const { runtime: _runtime, ...rest } = step;
      step = { ...rest, completed: boundedCount(completed), ...(total === undefined ? {} : { total: boundedCount(total) }) };
      schedule();
    }),
    runtime: (phase, completed, total) => guard(() => {
      if (step === undefined || !includes(RUNTIME_PHASES, phase)) return;
      step = { ...step, runtime: { phase, completed: boundedCount(completed), ...(total === undefined ? {} : { total: boundedCount(total) }) } };
      schedule();
    }),
    service: (label, next) => guard(() => {
      if (!LABEL.test(label)) return;
      if (next === undefined) {
        if (!services.delete(label)) return;
      } else {
        if (services.get(label)?.step === next) return;
        services.set(label, { step: next, since: now().toISOString() });
      }
      schedule();
    }),
    flush: async () => {
      if (timer !== undefined) flushNow();
      await chain.catch(() => undefined);
    },
    close: () => {
      closed = true;
      try { timer?.cancel(); } catch { /* advisory */ }
      timer = undefined;
    },
  };
}

/** A sink that records nothing (callers without a progress file). */
export const NO_APPLY_PROGRESS: ApplyProgressSink = { step() {}, count() {}, runtime() {}, service() {} };

/**
 * Structural parser. A malformed file is refused as a whole; a step or
 * service code this build does not know is dropped on its own.
 */
export function parseApplyProgress(value: unknown): ApplyProgress | undefined {
  if (!isObject(value) || value.schema !== APPLY_PROGRESS_SCHEMA || !isApplyOperationId(value.operationId)
    || !isObject(value.attempt) || !isCount(value.attempt.phase) || !isIso(value.attempt.at)
    || !isIso(value.updatedAt) || !isObject(value.services)) return undefined;
  const attempt = { phase: value.attempt.phase, at: value.attempt.at };
  let step: ApplyProgressStep | undefined;
  if (value.step !== undefined) {
    const raw = value.step;
    if (!isObject(raw) || typeof raw.code !== "string" || !isIso(raw.since)
      || (raw.completed !== undefined && !isCount(raw.completed)) || (raw.total !== undefined && !isCount(raw.total))) return undefined;
    const runtime = isObject(raw.runtime) && includes(RUNTIME_PHASES, raw.runtime.phase) && isCount(raw.runtime.completed)
      && (raw.runtime.total === undefined || isCount(raw.runtime.total))
      ? { phase: raw.runtime.phase, completed: raw.runtime.completed, ...(raw.runtime.total === undefined ? {} : { total: raw.runtime.total }) }
      : undefined;
    if (includes(APPLY_PROGRESS_STEPS, raw.code)) {
      step = { code: raw.code, since: raw.since,
        ...(raw.completed === undefined ? {} : { completed: raw.completed }),
        ...(raw.total === undefined ? {} : { total: raw.total }),
        ...(runtime === undefined ? {} : { runtime }) };
    }
  }
  const entries = Object.entries(value.services);
  if (entries.length > MAX_SERVICES) return undefined;
  const services: Record<string, ApplyProgressService> = {};
  for (const [label, entry] of entries) {
    if (!LABEL.test(label) || !isObject(entry) || typeof entry.step !== "string" || !isIso(entry.since)) return undefined;
    if (includes(APPLY_SERVICE_STEPS, entry.step)) services[label] = { step: entry.step, since: entry.since };
  }
  return { schema: APPLY_PROGRESS_SCHEMA, operationId: value.operationId, attempt, updatedAt: value.updatedAt, ...(step === undefined ? {} : { step }), services };
}

/**
 * Read only. Returns the progress of exactly this operation's current runner
 * attempt (see {@link applyRunnerAttempt}), or undefined when the file is
 * absent, unsafe, malformed, names another operation or an earlier attempt.
 */
export async function readApplyProgress(paths: UpdatePaths, journal: Pick<ApplyJournal, "operationId" | "phases">): Promise<ApplyProgress | undefined> {
  const attempt = applyRunnerAttempt(journal);
  if (attempt === undefined) return undefined;
  let text: string;
  try {
    await verifyUpdateStateChain(paths);
    text = await readBoundedOwnerOnlyFile(applyPaths(paths).progressPath, MAX_PROGRESS_BYTES, "Update apply progress");
  } catch {
    // Absent, unsafe or unreadable: the journal-only view.
    return undefined;
  }
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch { return undefined; }
  const parsed = parseApplyProgress(value);
  return parsed?.operationId === journal.operationId && parsed.attempt.phase === attempt.phase && parsed.attempt.at === attempt.at
    ? parsed : undefined;
}
