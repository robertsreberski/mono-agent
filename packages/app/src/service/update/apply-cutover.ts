import { boundedDetail, withApplyPhase, withApplyService } from "./apply-journal.js";
import type { ApplyJournal, ApplyServiceEntry } from "./apply-journal.js";
import { selectedApplyRetryLabels, selectedCutoverServices } from "./apply-plan.js";
import type { ApplyPlan, ApplyPlanService } from "./apply-plan.js";
import { NO_APPLY_PROGRESS } from "./apply-progress.js";
import type { ApplyProgressSink, ApplyServiceStep } from "./apply-progress.js";
import type { WebReplacementOutcome } from "./apply-runner.js";

/**
 * Phase 3 of `mono-agent update`: after the in-place build is attested, the
 * same updater run restarts the selected owned services onto that build —
 * agents first (sorted by label), the web console last — with a durable
 * per-service journal. The hold stays until the caller ends the operation.
 *
 * Owner decision (replaces the earlier when-idle design): every selected
 * running agent is restarted, busy or not. A busy agent is interrupted by
 * the same graceful stop `mono-agent restart` performs; no activity is
 * sampled and nothing is deferred. An owned agent that is not loaded is never
 * started: it is journaled `not-running` and adopts the new build when next
 * started.
 *
 * Order of work:
 * 1. Inspect every selected service; services already on the target build
 *    (a re-run) are `on-target` and untouched; not-loaded ones `not-running`.
 * 2. Whole-cohort preflight BEFORE the first stop: every agent that will be
 *    restarted is reconstructed and validated exactly as its recovery helper
 *    would (environment, startability, snapshot), and the candidate closure
 *    is staged once. Any failure ends the operation with nothing restarted.
 * 3. Restart one service at a time. The first failure stops the sequence:
 *    later services stay `pending` and the console is not touched. Nothing
 *    already restarted is rolled back (it runs the attested target build).
 * 4. A stop signal lets the in-flight restart finish (the lifecycle defers
 *    signals until its commit or rollback), then stops the sequence the same
 *    way.
 */

/** Build identity every restarted service must report. */
export interface CutoverExpectedBuild {
  readonly version: string;
  readonly commit: string;
}

/** A selected agent as launchd and its trace manifest describe it right now. */
export type CutoverAgentState =
  | { readonly state: "not-running" }
  | {
    readonly state: "running";
    /** The worker process (launcher child, or the service PID for a legacy job). */
    readonly pid?: number;
    /** Process-incarnation start id of `pid`, when readable. */
    readonly startId?: string;
    /** The verified running build (trace manifest bound to this PID and config). */
    readonly build?: { readonly version?: string; readonly commit?: string; readonly sourceState?: string };
  }
  | { readonly state: "unknown"; readonly detail: string };

/** Opaque per-agent restart input reconstructed during the cohort preflight. */
export interface PreparedAgentRestart {
  readonly label: string;
}

/**
 * The agent is no longer the one the update planned: re-proved under its
 * lifecycle lock after the build, another install took it over (its recovery
 * helper names another controller CLI) or its ownership can no longer be
 * proven. It is left untouched (`skipped-changed`).
 */
export interface ChangedAgent {
  readonly changed: string;
}

/**
 * A member this operation stopped whose definitions now match neither
 * recorded digest: never started, never skipped, and the cutover fails (an
 * operation is never finished with it down).
 */
export interface RepairAgent {
  readonly repair: string;
}

/** How the owner repairs a member left in `needs-repair` (an in-place update's default). */
export const DEFAULT_REPAIR_HINT = "Repair it on the host: restart it once from its folder with the CLI that controls it (`mono-agent restart`), then run `mono-agent update` again.";

/** Evidence from the existing lifecycle: the ready trace source it returned. */
export type AgentRestartResult =
  | {
    readonly ok: true;
    readonly source: {
      readonly pid: number;
      readonly startedAtMs: number;
      readonly build?: { readonly version?: string; readonly commit?: string; readonly sourceState?: string };
    };
  }
  | { readonly ok: false; readonly detail: string; readonly skipped?: true };

/** What the cutover reads of a plan (an in-place plan, or a move's frozen cohort). */
export type CutoverPlan = Pick<ApplyPlan, "cohort" | "selection" | "managedElsewhere" | "notRunning" | "retry">;

export interface ApplyCutoverDeps {
  readonly plan: CutoverPlan;
  readonly expectedBuild: CutoverExpectedBuild;
  readonly now: () => Date;
  readonly mutate: (change: (journal: ApplyJournal) => ApplyJournal) => Promise<ApplyJournal>;
  readonly note?: (message: string) => void;
  /**
   * Journal text for a selected service that is not loaded. Default: it uses
   * the new build when next started (an in-place update). A move leaves it
   * on the npm installation instead.
   */
  readonly notRunningDetail?: string;
  /**
   * Stage the candidate even when nothing needs a restart (a move: the
   * staged closure must prove the clone's controls before the policy can
   * bind it, also on a host whose services are all stopped).
   */
  readonly alwaysStage?: boolean;
  /** Aborted on SIGTERM/SIGINT/SIGHUP: no new restart starts after it. */
  readonly signal?: AbortSignal;
  readonly inspectAgent: (label: string) => Promise<CutoverAgentState>;
  /**
   * Reconstruct and validate one agent against the candidate; never stops
   * anything. `stopped`: the agent is not loaded because an earlier failed
   * update left it stopped (its on-disk definition is used). Returns a reason
   * on refusal (the cutover fails before any stop), or `{ changed }` when the
   * agent changed owner since the plan (it alone is skipped, untouched).
   */
  readonly prepareAgent: (label: string, options: {
    readonly stopped: boolean;
    /**
     * The definitions an earlier attempt of this operation stopped and the
     * replacement it wrote: a stopped definition must still be exactly one of them.
     */
    readonly definitions?: readonly string[];
  }) => Promise<PreparedAgentRestart | ChangedAgent | RepairAgent | string>;
  /** Appended to a `needs-repair` detail: how to repair it (a move names the managed clone's CLI). */
  readonly repairHint?: string;
  /**
   * Stage the candidate closure once for every prepared agent and the console.
   * Returns a reason on failure. `progress` is advisory and never throws.
   */
  readonly stageCandidate: (agents: readonly PreparedAgentRestart[], progress?: StageProgress) => Promise<string | undefined>;
  /**
   * The existing `mono-agent restart` lifecycle with the candidate CLI
   * (graceful stop, rewrite, start, wait ready). `beforeStop` runs under the
   * agent's lifecycle lock immediately before the first launchd change, with
   * the digest of the definitions being stopped; if it throws, nothing is
   * stopped. `replaced` runs immediately before the replacement definitions
   * are written, with their digest; if it throws, nothing is written.
   */
  readonly restartAgent: (agent: PreparedAgentRestart, hooks?: {
    readonly beforeStop?: (definition: string) => Promise<void>;
    readonly replaced?: (definition: string) => Promise<void>;
    /** Advisory sub-steps of the restart (staging or verifying the runtime, replacing, waiting for ready). */
    readonly onStep?: (step: Extract<ApplyServiceStep, "verifying-runtime" | "replacing" | "waiting-ready">) => void;
  }) => Promise<AgentRestartResult>;
  /** Current launchd worker PID of a label (after the restart). */
  readonly workerPid: (label: string) => Promise<number | undefined>;
  readonly processStartedAt: (pid: number) => Promise<string | undefined>;
  readonly isAlive: (pid: number) => boolean;
  /**
   * The console, read under its lifecycle lock: whether launchd has it loaded,
   * whether it already serves the target build, or `changed` when it is no
   * longer owned by this install (another install took it over after the plan).
   */
  readonly inspectConsole: () => Promise<
    | { readonly state: "not-running" }
    | { readonly state: "running"; readonly onTarget: boolean }
    | { readonly state: "changed"; readonly detail: string }
    | { readonly state: "unknown"; readonly detail: string }>;
  /**
   * The Apply console replacement (records its own `web:*` phases and service
   * entry). `stopped`: an earlier update's replacement failed after its launch
   * boundary and left the console down; it is started from its recorded,
   * still-owned replacement definition (no previous worker to stop).
   */
  readonly replaceConsole: (options: { readonly stopped: boolean }) => Promise<WebReplacementOutcome>;
  /**
   * Advisory progress for the console (what the runner is doing now). It is
   * never the record of what happened: the journal is, and a sink that fails
   * changes nothing.
   */
  readonly progress?: ApplyProgressSink;
  /** Monotonic milliseconds for the preflight timing notes. */
  readonly clock?: () => number;
}

/** Advisory staging progress: which closure of how many, and its runtime phase. */
export interface StageProgress {
  readonly closure: (index: number, total: number) => void;
  readonly runtime: (phase: string, completed: number, total?: number) => void;
}

export type CutoverResult =
  | { readonly ok: true; readonly restarted: number; readonly notRunning: number; readonly onTarget: number; readonly skipped?: number }
  | { readonly ok: false; readonly service?: string; readonly detail: string; readonly restarted: number };

const CONSOLE_ID = "web";

function entryFor(service: ApplyPlanService, state: ApplyServiceEntry["state"], at: string, extra: Partial<ApplyServiceEntry> = {}): ApplyServiceEntry {
  return service.kind === "web-console"
    ? { id: CONSOLE_ID, kind: "web", label: service.label, state, updatedAt: at, ...extra }
    : { id: service.label, kind: "agent", label: service.label, state, updatedAt: at, ...extra };
}

/** True when a reported build is the target: same commit, clean source and (when given) version. */
export function isTargetBuild(build: { readonly version?: string; readonly commit?: string; readonly sourceState?: string } | undefined, expected: CutoverExpectedBuild): boolean {
  return build?.commit === expected.commit && build.sourceState === "clean" && build.version === expected.version;
}

export async function runApplyCutover(deps: ApplyCutoverDeps): Promise<CutoverResult> {
  const note = (message: string): void => deps.note?.(message);
  const progress = guardedProgress(deps.progress ?? NO_APPLY_PROGRESS);
  const clock = deps.clock ?? (() => performance.now());
  /** Advisory: a clock that throws or returns nonsense only drops a timing note. */
  const readClock = (): number | undefined => {
    try { const value = clock(); return Number.isFinite(value) ? value : undefined; } catch { return undefined; }
  };
  /**
   * `timing <what> <ms>ms`: which part of the preflight is slow, in the runner
   * log. Observation only: the clock reads and the note are guarded apart from
   * the measured work, so they can neither fail it nor replace its error.
   */
  const timed = async <T>(what: string, body: () => Promise<T>): Promise<T> => {
    const started = readClock();
    try { return await body(); } finally {
      const ended = started === undefined ? undefined : readClock();
      if (started !== undefined && ended !== undefined) {
        try { note(`timing ${what} ${String(Math.round(ended - started))}ms`); } catch { /* advisory */ }
      }
    }
  };
  const notRunningDetail = deps.notRunningDetail ?? "not loaded; it uses the new build when it is next started";
  const at = (): string => deps.now().toISOString();
  const selected = (label: string): boolean => deps.plan.selection.agents === "all" || deps.plan.selection.agents.includes(label);
  const cohortServices = selectedCutoverServices(deps.plan);
  const retry = new Set(selectedApplyRetryLabels(deps.plan));
  const retryOnly: ApplyPlanService[] = [...retry].filter((label) => !cohortServices.some((service) => service.label === label))
    .map((label) => ({ id: label, kind: "agent", label, helperSourceGuard: null }));
  const services: readonly ApplyPlanService[] = [
    ...[...cohortServices.filter((service) => service.kind === "agent"), ...retryOnly]
      .sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0)),
    ...cohortServices.filter((service) => service.kind === "web-console"),
  ];
  const wasRunning = (label: string): { readonly wasRunning?: true } => (retry.has(label) ? { wasRunning: true } : {});
  const elsewhere = deps.plan.managedElsewhere;
  const selectedNotRunning = deps.plan.notRunning.filter((label) => selected(label) && !retry.has(label));

  // 0. Every selected service is listed `pending` before anything happens
  //    (keeping any stop evidence an earlier attempt of this operation recorded).
  const stoppedDefinitions = new Map<string, readonly string[]>();
  {
    const start = at();
    await deps.mutate((journal) => {
      for (const entry of journal.services) {
        const evidence = [entry.stoppedDefinition, entry.replacementDefinition].filter((digest): digest is string => digest !== undefined);
        if (evidence.length > 0) stoppedDefinitions.set(entry.label, evidence);
      }
      let next = withApplyPhase(journal, "cutover:preflight", start);
      for (const service of services) next = withApplyService(next, entryFor(service, "pending", start, wasRunning(service.label)));
      for (const label of selectedNotRunning) {
        next = withApplyService(next, { id: label, kind: "agent", label, state: "not-running", updatedAt: start,
          detail: notRunningDetail });
      }
      for (const label of elsewhere) {
        next = withApplyService(next, { id: label, kind: label.startsWith("com.mono-agent.") ? "agent" : "web", label,
          state: "skipped-managed-elsewhere", updatedAt: start, detail: "managed by another install; never touched" });
      }
      return next;
    });
  }

  // 1. Inspect: which selected services actually need a restart.
  const toRestart: { readonly service: ApplyPlanService; readonly previousPid?: number; readonly previousStartId?: string; readonly stopped?: true }[] = [];
  let notRunning = selectedNotRunning.length;
  let onTarget = 0;
  let skipped = 0;
  progress.step("inspecting", 0, services.length);
  let inspected = 0;
  for (const service of services) {
    if (inspected > 0) progress.count(inspected, services.length);
    inspected += 1;
    if (service.kind === "web-console") {
      const consoleState = await timed("inspect console", async () => await deps.inspectConsole());
      if (consoleState.state === "unknown") return await preflightFailure(deps, service, wasRunning(service.label), `the console could not be inspected: ${consoleState.detail}`);
      if (consoleState.state === "changed") {
        skipped += 1;
        await setState(deps, service, "skipped-changed", { detail: boundedDetail(`left untouched: ${consoleState.detail}`) });
        note(`console: skipped (${consoleState.detail})`);
      } else if (consoleState.state === "not-running" && retry.has(service.label)) {
        toRestart.push({ service, stopped: true });
      } else if (consoleState.state === "not-running") {
        notRunning += 1;
        await setState(deps, service, "not-running", { detail: notRunningDetail });
      } else if (consoleState.onTarget) {
        onTarget += 1;
        await setState(deps, service, "on-target", { detail: "already serves the target build" });
      } else {
        toRestart.push({ service });
      }
      continue;
    }
    const agent = await timed(`inspect ${service.label}`, async () => await deps.inspectAgent(service.label));
    if (agent.state === "unknown") return await preflightFailure(deps, service, wasRunning(service.label), `its launchd state could not be read: ${agent.detail}`);
    if (agent.state === "not-running" && retry.has(service.label)) {
      toRestart.push({ service, stopped: true });
    } else if (agent.state === "not-running") {
      notRunning += 1;
      await setState(deps, service, "not-running", { detail: notRunningDetail });
    } else if (isTargetBuild(agent.build, deps.expectedBuild)) {
      onTarget += 1;
      await setState(deps, service, "on-target", { detail: "already runs the target build", ...(agent.pid === undefined ? {} : { previousPid: agent.pid }) });
    } else {
      toRestart.push({ service, ...(agent.pid === undefined ? {} : { previousPid: agent.pid }), ...(agent.startId === undefined ? {} : { previousStartId: agent.startId }) });
    }
  }

  // 2. Whole-cohort preflight before the first stop, then stage once. Each
  //    agent is re-proved owned by this install under its lifecycle lock: one
  //    another install took over during the build is skipped, untouched.
  const prepared = new Map<string, PreparedAgentRestart>();
  const changed = new Set<string>();
  const toPrepare = toRestart.filter(({ service }) => service.kind === "agent").length;
  progress.step("validating", 0, toPrepare);
  let validated = 0;
  for (const { service, stopped, previousPid } of toRestart) {
    if (service.kind !== "agent") continue;
    if (validated > 0) progress.count(validated, toPrepare);
    validated += 1;
    let result: PreparedAgentRestart | ChangedAgent | RepairAgent | string;
    try {
      const evidence = stopped === true ? stoppedDefinitions.get(service.label) : undefined;
      result = await timed(`prepare ${service.label}`, async () =>
        await deps.prepareAgent(service.label, { stopped: stopped === true, ...(evidence === undefined ? {} : { definitions: evidence }) }));
    } catch (error) {
      result = errorText(error);
    }
    if (typeof result === "string") return await preflightFailure(deps, service, wasRunning(service.label), result);
    if ("repair" in result) {
      // Fail closed: left untouched, named for manual repair, and nothing else restarts this attempt.
      const detail = `${result.repair}. ${deps.repairHint ?? DEFAULT_REPAIR_HINT}`;
      await setState(deps, service, "needs-repair", { wasRunning: true, detail: boundedDetail(detail) });
      note(`${service.label}: needs manual repair (${result.repair})`);
      return await preflightFailure(deps, undefined, {}, `${service.label} needs manual repair: ${detail}`);
    }
    if ("changed" in result) {
      changed.add(service.label);
      skipped += 1;
      await setState(deps, service, "skipped-changed", { ...(previousPid === undefined ? {} : { previousPid }),
        ...(stopped === true ? { wasRunning: true as const } : {}), detail: boundedDetail(`left untouched: ${result.changed}`) });
      note(`${service.label}: skipped (${result.changed})`);
      continue;
    }
    prepared.set(service.label, result);
  }
  const restartable = toRestart.filter(({ service }) => !changed.has(service.label));
  if (restartable.length > 0 || deps.alwaysStage === true) {
    let staged: string | undefined;
    progress.step("staging");
    try {
      staged = await timed("stage", async () => await deps.stageCandidate([...prepared.values()], {
        closure: (index, total) => { progress.count(index, total); },
        runtime: (phase, completed, total) => { progress.runtime(phase, completed, total); },
      }));
    } catch (error) {
      staged = errorText(error);
    }
    if (staged !== undefined) return await preflightFailure(deps, undefined, {}, `the target build could not be staged: ${staged}`);
  }
  await deps.mutate((journal) => withApplyPhase(journal, "cutover:ready", at(), {}, `${String(restartable.length)} to restart`));

  // 3. One service at a time; the first failure stops the sequence.
  let restarted = 0;
  const agentTotal = restartable.filter(({ service }) => service.kind === "agent").length;
  let agentsDone = 0;
  if (agentTotal > 0) progress.step("restarting-agents", 0, agentTotal);
  for (const { service, previousPid, previousStartId, stopped } of restartable) {
    if (deps.signal?.aborted === true) {
      return await sequenceFailure(deps, undefined, "the updater was told to stop; the remaining services were not restarted", restarted);
    }
    if (service.kind === "web-console") {
      note(stopped === true ? "console: starting the replacement an earlier update left down" : "console: replacing");
      progress.step("replacing-console");
      const outcome = await deps.replaceConsole({ stopped: stopped === true });
      progress.service(service.label, undefined);
      if (outcome.skipped === true) { skipped += 1; continue; }
      if (!outcome.ok) return await sequenceFailure(deps, service, `the console: ${outcome.detail}`, restarted, false);
      restarted += 1;
      continue;
    }
    // From here the service was running (or an earlier update left it stopped): a failure says so.
    const before = { ...(previousPid === undefined ? {} : { previousPid }), wasRunning: true as const };
    await setState(deps, service, "restarting", before);
    const stopStartedMs = deps.now().getTime();
    note(`${service.label}: restarting`);
    let result: AgentRestartResult;
    try {
      result = await deps.restartAgent(prepared.get(service.label)!, {
        // Under the agent's lifecycle lock, immediately before the stop: the durable stop evidence.
        beforeStop: async (definition) => { await setState(deps, service, "restarting", { ...before, stoppedDefinition: definition }); },
        replaced: async (definition) => { await setState(deps, service, "restarting", { ...before, replacementDefinition: definition }); },
        onStep: (step) => { progress.service(service.label, step); },
      });
    } catch (error) {
      result = { ok: false, detail: errorText(error) };
    }
    if (result.ok) progress.service(service.label, "verifying");
    if (!result.ok && result.skipped === true) {
      // Re-proved under its lifecycle lock: it changed owner, state or definition. Never touched.
      progress.service(service.label, undefined);
      agentsDone += 1;
      progress.count(agentsDone, agentTotal);
      skipped += 1;
      await setState(deps, service, "skipped-changed", { ...(previousPid === undefined ? {} : { previousPid }),
        ...(stopped === true ? { wasRunning: true as const } : {}), detail: boundedDetail(`left untouched: ${result.detail}`) });
      note(`${service.label}: skipped (${result.detail})`);
      continue;
    }
    const verified = result.ok
      ? await verifyAgent(deps, service.label, result.source, stopStartedMs, previousPid, previousStartId)
      : { ok: false as const, detail: `the restart failed: ${result.detail}` };
    progress.service(service.label, undefined);
    agentsDone += 1;
    progress.count(agentsDone, agentTotal);
    if (!verified.ok) {
      await setState(deps, service, "failed", {
        ...before,
        ...("newPid" in verified && verified.newPid !== undefined ? { newPid: verified.newPid } : {}),
        detail: boundedDetail(verified.detail),
      });
      return await sequenceFailure(deps, service,
        `${service.label}: ${verified.detail} (it was running; its definitions and recovery helper were kept, and the next update retries it)`, restarted, false);
    }
    restarted += 1;
    await setState(deps, service, "new", {
      ...before,
      newPid: verified.newPid,
      ...(verified.startId === undefined ? {} : { newProcessStartedAt: verified.startId }),
    });
    note(`${service.label}: new (pid ${String(verified.newPid)})`);
  }
  return { ok: true, restarted, notRunning, onTarget, ...(skipped === 0 ? {} : { skipped }) };
}

type Verification =
  | { readonly ok: true; readonly newPid: number; readonly startId?: string }
  | { readonly ok: false; readonly detail: string; readonly newPid?: number };

/**
 * Proof that THIS run put the agent on the target: the previous incarnation
 * is gone; launchd's worker PID is the one whose ready manifest the lifecycle
 * returned; that manifest started after the stop began and reports exactly
 * the target build; and the same incarnation is still the worker after the
 * build check (no restart by someone else in between).
 */
async function verifyAgent(
  deps: ApplyCutoverDeps,
  label: string,
  source: Extract<AgentRestartResult, { ok: true }>["source"],
  stopStartedMs: number,
  previousPid: number | undefined,
  previousStartId: string | undefined,
): Promise<Verification> {
  if (previousPid !== undefined && deps.isAlive(previousPid)) {
    const startId = await deps.processStartedAt(previousPid);
    if (startId === undefined || startId === previousStartId) {
      return { ok: false, detail: "the previous worker process is still alive after the restart" };
    }
  }
  const pid = await deps.workerPid(label);
  if (pid === undefined) return { ok: false, detail: "launchd does not report a worker PID after the restart" };
  if (pid !== source.pid) return { ok: false, detail: "launchd's worker is not the process that reported ready", newPid: pid };
  const startId = await deps.processStartedAt(pid);
  if (previousPid === pid && startId !== undefined && startId === previousStartId) {
    return { ok: false, detail: "the worker is still the previous incarnation", newPid: pid };
  }
  if (source.startedAtMs < stopStartedMs) return { ok: false, detail: "the ready worker started before this restart", newPid: pid };
  if (!isTargetBuild(source.build, deps.expectedBuild)) {
    const reported = source.build?.commit === undefined ? "no build identity" : `${source.build.version ?? "?"} @ ${source.build.commit.slice(0, 12)}`;
    return { ok: false, detail: `the new worker reports ${reported}, not the target build`, newPid: pid };
  }
  if (await deps.workerPid(label) !== pid || (startId !== undefined && await deps.processStartedAt(pid) !== startId)) {
    return { ok: false, detail: "the worker was replaced again during verification", newPid: pid };
  }
  return { ok: true, newPid: pid, ...(startId === undefined ? {} : { startId }) };
}

/** Advisory progress never reaches the decision: a sink that throws is ignored. */
function guardedProgress(sink: ApplyProgressSink): ApplyProgressSink {
  const quiet = (body: () => void): void => { try { body(); } catch { /* advisory */ } };
  return {
    step: (...args) => { quiet(() => { sink.step(...args); }); },
    count: (...args) => { quiet(() => { sink.count(...args); }); },
    runtime: (...args) => { quiet(() => { sink.runtime(...args); }); },
    service: (...args) => { quiet(() => { sink.service(...args); }); },
  };
}

async function setState(deps: ApplyCutoverDeps, service: ApplyPlanService, state: ApplyServiceEntry["state"], extra: Partial<ApplyServiceEntry> = {}): Promise<void> {
  const stamp = deps.now().toISOString();
  await deps.mutate((journal) => withApplyService(journal, entryFor(service, state, stamp, extra)));
}

/** Nothing has been stopped: every selected service is left exactly as it was. */
async function preflightFailure(
  deps: ApplyCutoverDeps, service: ApplyPlanService | undefined, extra: Partial<ApplyServiceEntry>, detail: string,
): Promise<CutoverResult> {
  const named = service === undefined ? detail : `${service.kind === "web-console" ? "the console" : service.label}: ${detail}`;
  // A service an earlier update left stopped keeps its `wasRunning` mark: the next update retries it.
  if (service !== undefined) await setState(deps, service, "failed", { ...extra, detail: boundedDetail(detail) });
  const stamp = deps.now().toISOString();
  await deps.mutate((journal) => withApplyPhase(journal, "cutover:failed", stamp, {}, `preflight: ${named}`));
  return { ok: false, ...(service === undefined ? {} : { service: service.label }), detail: `cutover preflight: ${named}. No service was restarted.`, restarted: 0 };
}

async function sequenceFailure(
  deps: ApplyCutoverDeps,
  service: ApplyPlanService | undefined,
  detail: string,
  restarted: number,
  markFailed = true,
): Promise<CutoverResult> {
  if (service !== undefined && markFailed) await setState(deps, service, "failed", { detail: boundedDetail(detail) });
  const stamp = deps.now().toISOString();
  await deps.mutate((journal) => withApplyPhase(journal, "cutover:failed", stamp, {}, detail));
  const kept = restarted === 0 ? "No service was restarted." : `${String(restarted)} service${restarted === 1 ? " was" : "s were"} restarted onto the new build and keep${restarted === 1 ? "s" : ""} running it.`;
  return { ok: false, ...(service === undefined ? {} : { service: service.label }), detail: `${detail}. Later services were not restarted. ${kept}`, restarted };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
