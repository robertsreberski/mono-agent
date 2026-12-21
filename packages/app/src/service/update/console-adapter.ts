import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import process from "node:process";

import type { BuildIdentity } from "@mono-agent/contracts";
import type {
  WebHostUpdate,
  WebHostUpdateAdapter,
  WebHostUpdateApplyDecision,
  WebHostUpdateError,
  WebHostUpdateOperation,
  WebHostUpdateStatus,
} from "@mono-agent/web";

import { APPLY_IN_PROGRESS, applyFromConsole, CONSOLE_APPLY_UNSUPPORTED, createCachedUpdaterProbe, readConsoleApplyOperation, UPDATE_NOT_READY } from "./console-apply.js";
import {
  defaultHostUpdateEnvironment,
  fixtureConsoleHostUpdateAllowed,
  hostUpdateAutoCheckEnabled,
  MIN_CHECK_INTERVAL_MS,
  READINESS_PENDING_MESSAGE,
  readHostUpdateStatus,
  readWebRecordBinding,
  runHostUpdateCheck,
} from "./host-update.js";
import type { HostUpdateCheckTrigger, HostUpdateEnvironment } from "./host-update.js";
import { detectInstall } from "./install.js";
import { servingConsoleMatchesRecord } from "./inventory.js";
import { servingSystemdConsole } from "./inventory-systemd.js";
import type { ReadinessRequest, ReadinessSnapshot } from "./readiness.js";
import type {
  HostUpdateStatus,
  InstallSummary,
  UpdateChanges,
  UpdateCheckError,
  UpdateRunningBuild,
  UpdateServiceEntry,
} from "./types.js";

/**
 * The managed console's host-update adapter.
 *
 * Install: the console runs from a managed runtime closure, so the install it
 * reports on is the controller CLI named by the owner-private web service
 * record, accepted only when the loaded managed definition is this very
 * process and matches that record exactly (never request input).
 *
 * Startup: construction is synchronous and I/O-free, so the console binds
 * its listener first. `start()` then verifies the serving console and builds
 * the first snapshot in the background; transient failures retry with capped
 * backoff, a definite mismatch stays `controller_unverified`. Until a
 * snapshot exists, reads and checks throw `HostUpdateNotReady` (the server's
 * fixed, retryable 503).
 *
 * Reads: `status()` serves an adapter-owned in-memory snapshot, replaced
 * after each check and refreshed in the background at most once per TTL
 * (stale-while-revalidate, single-flight). A refresh that overlapped a check
 * never publishes. No git or launchctl process runs for status reads, except
 * once after an operation ends: the first progress read that sees an
 * operation this console serves ended (per journal write) marks every
 * snapshot whose read started earlier as outdated, because the operation
 * commits (a move binds the policy to the managed clone) before its journal
 * ends. The next status read waits for a snapshot read after that point. A
 * move's replacement console builds its first snapshot before the commit,
 * and would otherwise keep reporting the pre-commit install.
 * Apply re-proves this console before admission; progress reads the updater's
 * durable journal, not the cached status snapshot. Concurrent progress reads
 * share one read and briefly reuse the updater probe for an unchanged journal.
 *
 * Background checks: once shortly after start, then about every 6 hours with
 * jitter, single-flight with manual checks (never under the fixture account
 * home). The engine re-reads `autoCheck`
 * under the check lock. `stop()` closes the adapter first, then aborts every
 * lock wait, git child and metadata fetch; nothing is published afterwards.
 */

export interface ConsoleHostUpdate extends WebHostUpdateAdapter {
  /** Verify, build the first snapshot and start the schedule, all in the background (idempotent). */
  start(): void;
  stop(): void;
}

/** Under the fixture account home, the console never starts an ordinary (in-place) update. */
export const FIXTURE_APPLY_REFUSED: WebHostUpdateApplyDecision = {
  result: "refused", code: "console_apply_unsupported",
  message: "Under the internal fixture account home, the console only starts or resumes a move to the managed clone.",
};

type UnsupportedReason = "controller_unrecorded" | "controller_unverified" | "not_managed";

export type ConsoleHostUpdateEnvironment =
  | { readonly kind: "ready"; readonly env: HostUpdateEnvironment }
  /** Definite: the record is missing or does not describe this process. */
  | { readonly kind: "unsupported"; readonly reason: UnsupportedReason }
  /** Transient: launchd or the filesystem could not be read yet; retried with backoff. */
  | { readonly kind: "retry" };

export interface ConsoleHostUpdateOptions {
  readonly homeDir?: string;
  /**
   * The internal fixture account home is active. The view then exists only
   * for the npm-handoff consoles (`fixtureConsoleHostUpdateAllowed`); any
   * other install is `not_managed` (decided once the install is known, at
   * initialize). A fixture console never schedules a check: only an explicit
   * one (the scenario's own) contacts the fixture upstream, so the paced
   * check's minimum interval never hides a newer fixture candidate.
   */
  readonly fixture?: boolean;
  /** Tests: the fixture decision (default: `fixtureConsoleHostUpdateAllowed`). */
  readonly fixtureAllowed?: (env: HostUpdateEnvironment) => Promise<boolean>;
  readonly consoleProcess: { readonly pid: number; readonly build: BuildIdentity | undefined };
  /** Test seam: the resolved environment (given the adapter's abort signal), or an unsupported reason. */
  readonly environment?: (signal: AbortSignal) => Promise<ConsoleHostUpdateEnvironment>;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly jitterMs?: number;
  readonly initialJitterMs?: number;
  readonly random?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => { cancel(): void };
  /** Defers background refreshes out of the request path. */
  readonly defer?: (callback: () => void) => void;
  readonly statusTtlMs?: number;
  /**
   * How long one readiness assessment serves ordinary snapshots (never below
   * the host's minimum check interval). An explicit check and an ended
   * operation assess again at once.
   */
  readonly readinessIntervalMs?: number;
  readonly clock?: () => number;
  /** Backoff for transient verification/snapshot failures; the last delay repeats. */
  readonly retryDelaysMs?: readonly number[];
  /** Test seams for the engine entry points. */
  readonly applyEngine?: Parameters<typeof applyFromConsole>[2];
  readonly engine?: {
    readonly read: typeof readHostUpdateStatus;
    readonly check: typeof runHostUpdateCheck;
  };
}

const INITIAL_DELAY_MS = 2 * 60_000;
const INTERVAL_MS = 6 * 60 * 60_000;
const JITTER_MS = 30 * 60_000;
const INITIAL_JITTER_MS = 30_000;
const STATUS_TTL_MS = 15_000;
const READINESS_INTERVAL_MS = 5 * 60_000;
const INIT_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000] as const;

/** Derive the install from the record, verified against the loaded definition of this process. */
export async function consoleHostUpdateEnvironment(
  homeDir: string | undefined,
  consoleProcess: ConsoleHostUpdateOptions["consoleProcess"],
  signal: AbortSignal,
): Promise<ConsoleHostUpdateEnvironment> {
  const base = await defaultHostUpdateEnvironment(signal);
  const home = homeDir ?? base.homeDir;
  if (base.platform === "linux") return await systemdConsoleEnvironment(base, home, consoleProcess);
  const record = await readWebRecordBinding(home);
  if (record?.controllerCli === undefined || record.runtimeCli === undefined || record.runtimeNode === undefined) {
    return { kind: "unsupported", reason: "controller_unrecorded" };
  }
  const serving = await servingConsoleMatchesRecord({
    launchctl: base.launchctl,
    uid: base.uid,
    homeDir: home,

    record,
    self: { pid: consoleProcess.pid, node: process.execPath, cli: process.argv[1] },
  });
  if (serving === "unavailable") return { kind: "retry" };
  if (serving === "mismatch") return { kind: "unsupported", reason: "controller_unverified" };
  let cli: string;
  try {
    cli = await realpath(record.controllerCli);
  } catch {
    return { kind: "retry" };
  }
  if (basename(cli) !== "cli.js" || basename(dirname(cli)) !== "dist") return { kind: "unsupported", reason: "controller_unverified" };
  return {
    kind: "ready",
    env: {
      ...base,
      homeDir: home,
      packageRoot: dirname(dirname(cli)),
      inventory: { ...base.inventory, consoleProcess },
    },
  };
}

/**
 * Linux: the owned systemd web unit is the record. Its main process must be
 * this process, running exactly the node and CLI the unit records; that CLI
 * (run straight from its install) is the controller this console reports on.
 */
export async function systemdConsoleEnvironment(
  base: HostUpdateEnvironment,
  home: string,
  consoleProcess: ConsoleHostUpdateOptions["consoleProcess"],
  serving: typeof servingSystemdConsole = servingSystemdConsole,
): Promise<ConsoleHostUpdateEnvironment> {
  const systemctl = base.inventory?.systemctl;
  if (systemctl === undefined) return { kind: "unsupported", reason: "not_managed" };
  const verified = await serving({
    homeDir: home,
    ...(base.inventory?.systemdConfigDir === undefined ? {} : { configDir: base.inventory.systemdConfigDir }),
    systemctl,
    self: { pid: consoleProcess.pid, node: process.execPath, cli: process.argv[1] },
  });
  if (verified.kind === "unavailable") return { kind: "retry" };
  if (verified.kind === "unrecorded") return { kind: "unsupported", reason: "controller_unrecorded" };
  if (verified.kind !== "match" || basename(verified.cli) !== "cli.js" || basename(dirname(verified.cli)) !== "dist") {
    return { kind: "unsupported", reason: "controller_unverified" };
  }
  return {
    kind: "ready",
    env: { ...base, homeDir: home, packageRoot: dirname(dirname(verified.cli)), inventory: { ...base.inventory, consoleProcess } },
  };
}

type WebHostUpdateBuild = WebHostUpdateStatus["install"]["build"];
type WebHostUpdateChanges = NonNullable<WebHostUpdateStatus["changes"]>;
type WebHostUpdateService = WebHostUpdateStatus["services"][number];
type WebHostUpdateRunningBuild = WebHostUpdateService["runningBuild"];

interface CheckReply {
  readonly update: WebHostUpdate;
  readonly checkError: WebHostUpdateError | null;
}

/** Thrown by reads and checks until the first snapshot exists (the server answers its fixed, retryable 503). */
export class HostUpdateNotReady extends Error {
  constructor() {
    super("The host update view is still loading.");
    this.name = "HostUpdateNotReady";
  }
}

/**
 * Synchronous and I/O-free: the console binds its listener first, then
 * `start()` verifies the serving console and builds the first snapshot in the
 * background under the adapter's abort signal.
 */
export function createConsoleHostUpdate(options: ConsoleHostUpdateOptions): ConsoleHostUpdate {
  const controller = new AbortController();
  const resolve = options.environment
    ?? ((signal: AbortSignal) => consoleHostUpdateEnvironment(options.homeDir, options.consoleProcess, signal));
  const engine = options.engine ?? { read: readHostUpdateStatus, check: runHostUpdateCheck };
  const clock = options.clock ?? Date.now;
  const updaterEnded = createCachedUpdaterProbe(clock);
  const random = options.random ?? Math.random;
  const ttl = options.statusTtlMs ?? STATUS_TTL_MS;
  const readinessInterval = Math.max(options.readinessIntervalMs ?? READINESS_INTERVAL_MS, MIN_CHECK_INTERVAL_MS);
  const retryDelays = options.retryDelaysMs ?? INIT_RETRY_DELAYS_MS;
  const defer = options.defer ?? ((callback: () => void) => { setImmediate(callback); });
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });

  let env: HostUpdateEnvironment | undefined;
  let unsupported: WebHostUpdate | undefined;
  /** `ended`: the value of `endedSeen` when the snapshot's read started. */
  let snapshot: { readonly at: number; readonly update: WebHostUpdate; readonly ended: number } | undefined;
  /** Bumped when progress first sees an ended operation (per journal write); `lastEnded` is its key. */
  let endedSeen = 0;
  let lastEnded: string | undefined;
  /** Bumped when a check starts or finishes: a refresh that overlapped one never publishes. */
  let checkEpoch = 0;
  /** Start order of checks, and the latest-started check that has published. */
  let checkStarts = 0;
  let publishedCheck = 0;
  let refreshing: Promise<boolean> | undefined;
  /**
   * Readiness (strict roster, helper probes, checkout and toolchain reads) is
   * its own cache: ordinary snapshots reuse the last assessment, with its
   * time; only the single-flight refresh or a check assesses, and admission
   * never uses it.
   */
  let readiness: { readonly at: number; readonly snapshot: ReadinessSnapshot; readonly generation: number } | undefined;
  /**
   * Invalidation generation: bumped by every check, every ended operation and
   * every change of target or inputs (a rejected reuse). An assessment
   * publishes only while its generation is current, so a slow one that
   * started before can never clear a newer need or overwrite a newer result.
   */
  let readinessGeneration = 0;
  /** The generation whose assessment is in flight (single-flight per generation). */
  let assessing: number | undefined;
  /** The target or inputs changed since the cached assessment: offers are withheld and the view reports checking until it is assessed again. */
  let readinessPending = false;
  const invalidateReadiness = (): void => { readinessGeneration += 1; };
  /**
   * Ordinary snapshots reuse the current generation's assessment until it
   * ages out; otherwise they assess, once per generation. While that
   * generation's assessment is in flight elsewhere, a snapshot without one
   * withholds the offer (`pending`) instead of assessing twice.
   */
  const readinessFor = (fresh: boolean): {
    readonly request: ReadinessRequest; readonly generation: number; readonly assessed: boolean; readonly outcome: { rejected: boolean };
  } => {
    const generation = readinessGeneration;
    const current = readiness !== undefined && readiness.generation === generation && clock() - readiness.at < readinessInterval;
    const assess = fresh || (!current && assessing !== generation);
    const outcome = { rejected: false };
    if (assess) assessing = generation;
    else if (readiness === undefined) {
      readinessPending = true;
      return { request: { pending: true }, generation, assessed: false, outcome };
    }
    const observe = (seen: ReadinessSnapshot | undefined, rejected: boolean): void => {
      // A stale callback (its generation was superseded while it ran) changes nothing, pending state included.
      if (generation !== readinessGeneration) return;
      if (rejected) {
        // Another process changed the target or inputs: assess again before anything is offered.
        outcome.rejected = true;
        invalidateReadiness();
        readinessPending = true;
        return;
      }
      // Only the current generation's own assessment publishes.
      if (!assess) return;
      readinessPending = false;
      if (seen !== undefined) readiness = { at: clock(), snapshot: seen, generation };
    };
    return {
      request: { ...(assess || readiness === undefined ? {} : { reuse: readiness.snapshot }), observe },
      generation, assessed: assess, outcome,
    };
  };
  /** The in-flight mark of a finished (or failed) assessment. */
  const settleReadiness = (asked: { readonly generation: number; readonly assessed: boolean }): void => {
    if (asked.assessed && assessing === asked.generation) assessing = undefined;
  };
  const checkRuns = new Map<HostUpdateCheckTrigger, Promise<CheckReply>>();
  let refreshQueued = false;
  let timer: { cancel(): void } | undefined;
  let started = false;
  let applying = false;
  let operationRead: ReturnType<typeof readConsoleApplyOperation> | undefined;
  let closed = false;

  const toUpdate = (status: HostUpdateStatus): WebHostUpdate => ({ state: "ready", status: toWebHostUpdateStatus(status) });
  /** The status with its (stale) readiness removed and the offer withheld until the host has assessed again. */
  const withheldReadiness = (status: HostUpdateStatus): HostUpdateStatus => ({
    ...status,
    apply: {
      available: false,
      reasons: [{ code: "readiness_pending", message: READINESS_PENDING_MESSAGE }],
      ...(status.apply.mode === undefined ? {} : { mode: status.apply.mode }),
    },
  });

  const refresh = (): Promise<boolean> => {
    const ready = env;
    if (ready === undefined || closed) return Promise.resolve(false);
    // A running check publishes a newer snapshot.
    if (checkRuns.size > 0) return Promise.resolve(false);
    refreshing ??= (async () => {
      const epoch = checkEpoch;
      const ended = endedSeen;
      // The console's view includes readiness: every blocker admission would refuse with.
      const asked = readinessFor(false);
      let again = false;
      try {
        const status = (await engine.read(ready, { readiness: asked.request })).status;
        if (closed || epoch !== checkEpoch) return false;
        // Its readiness went stale while it ran (a check or an ended operation): never published; read again.
        // (Its own rejection also moves the generation on; that withheld snapshot is published.)
        if (asked.generation !== readinessGeneration && !asked.outcome.rejected) {
          again = true;
          return false;
        }
        // A changed target or inputs: publish the withheld offer (reported as checking), then assess.
        again = asked.outcome.rejected;
        snapshot = { at: clock(), update: toUpdate(status), ended };
        return true;
      } catch {
        // Keep serving the last snapshot; the next expired read queues another refresh.
        return false;
      } finally {
        settleReadiness(asked);
        refreshing = undefined;
        if (again && !closed) queueRefresh();
      }
    })();
    return refreshing;
  };

  const queueRefresh = (): void => {
    if (refreshQueued || refreshing !== undefined || checkRuns.size > 0 || closed || env === undefined) return;
    refreshQueued = true;
    defer(() => {
      refreshQueued = false;
      void refresh();
    });
  };

  // One promise per trigger: a manual check never inherits a scheduled run that
  // skipped under the lock. The engine's check lock serializes the two.
  const runCheck = (trigger: HostUpdateCheckTrigger): Promise<CheckReply> => {
    if (unsupported !== undefined) return Promise.resolve({ update: unsupported, checkError: null });
    const ready = env;
    if (closed) return Promise.reject(new Error("The console host-update adapter is closed."));
    if (ready === undefined || snapshot === undefined) return Promise.reject(new HostUpdateNotReady());
    const existing = checkRuns.get(trigger);
    if (existing !== undefined) return existing;
    let requeue = false;
    const run = (async (): Promise<CheckReply> => {
      checkEpoch += 1;
      // A check always assesses readiness, as a newer generation than anything in flight.
      invalidateReadiness();
      const started = ++checkStarts;
      const ended = endedSeen;
      try {
        const asked = readinessFor(true);
        const outcome = await engine.check(ready, { trigger, readiness: asked.request }).finally(() => { settleReadiness(asked); });
        if (closed) throw new Error("The console host-update adapter is closed.");
        // Its assessment was invalidated while it ran (an operation ended, another check started):
        // neither its readiness nor its offer is returned or published; a fresh assessment follows.
        const stale = asked.generation !== readinessGeneration;
        // A later check assesses the current generation itself; otherwise one is queued.
        if (stale && checkStarts === started) {
          readinessPending = true;
          requeue = true;
        }
        const update = toUpdate(stale ? withheldReadiness(outcome.report.status) : outcome.report.status);
        // A late report from an earlier-started check never replaces the
        // snapshot of a check that started later; the caller still gets its own.
        if (started > publishedCheck) {
          publishedCheck = started;
          snapshot = { at: clock(), update, ended };
        }
        return { update, checkError: outcome.error === null ? null : toWebError(outcome.error) };
      } finally {
        checkEpoch += 1;
        checkRuns.delete(trigger);
        if (requeue && !closed) queueRefresh();
      }
    })();
    checkRuns.set(trigger, run);
    return run;
  };

  const schedule = (base: number, jitter: number): void => {
    if (closed || env === undefined) return;
    const ready = env;
    const delay = Math.max(0, base + Math.round((random() * 2 - 1) * jitter));
    timer = setTimer(() => {
      void (async () => {
        try {
          if (closed || checkRuns.size > 0) return;
          const enabled = await hostUpdateAutoCheckEnabled(ready);
          // Re-checked after every await: a tick never starts work after stop().
          if (closed || !enabled) return;
          await runCheck("scheduled");
        } catch {
          // The cache records failures as stale; never crash the console.
        } finally {
          schedule(options.intervalMs ?? INTERVAL_MS, options.jitterMs ?? JITTER_MS);
        }
      })();
    }, delay);
  };

  /** Progress saw this operation ended: snapshots read before now may predate its commit. */
  const noteEnded = (read: WebHostUpdateOperation | "unreadable" | null): void => {
    if (read === null || read === "unreadable" || read.result === "active") return;
    const key = `${read.operationId}\n${read.updatedAt}`;
    if (key === lastEnded) return;
    lastEnded = key;
    endedSeen += 1;
    invalidateReadiness();
    queueRefresh();
  };

  /**
   * Wait for a snapshot read after the last observed end. Bounded: a running
   * check, then a refresh that started before the end, then a fresh one. A
   * failed read keeps the last snapshot; the next status read tries again.
   */
  const catchUpWithEnd = async (): Promise<void> => {
    for (let attempt = 0; attempt < 3 && !closed && snapshot !== undefined && snapshot.ended < endedSeen; attempt += 1) {
      const running = [...checkRuns.values()];
      if (running.length > 0) await Promise.allSettled(running);
      else await refresh();
    }
  };

  /** Verification and the first snapshot; transient failures retry with capped backoff. */
  const initialize = async (attempt: number): Promise<void> => {
    if (closed) return;
    let retry = false;
    try {
      const resolved = await resolve(controller.signal);
      if (closed) return;
      if (resolved.kind === "unsupported") {
        unsupported = { state: "unsupported", reason: resolved.reason };
        return;
      }
      if (resolved.kind === "retry") {
        retry = true;
      } else if (options.fixture === true && !await (options.fixtureAllowed ?? fixtureConsoleHostUpdateAllowed)(resolved.env)) {
        if (closed) return;
        unsupported = { state: "unsupported", reason: "not_managed" };
        return;
      } else {
        env = { ...resolved.env, signal: controller.signal };
        retry = !(await refresh());
        // The first check's jitter is small: the 30-minute interval jitter would often make it immediate.
        // Under the fixture only explicit checks run (see `fixture`).
        if (!retry && options.fixture !== true) schedule(options.initialDelayMs ?? INITIAL_DELAY_MS, options.initialJitterMs ?? INITIAL_JITTER_MS);
      }
    } catch {
      retry = true;
    }
    if (retry && !closed) {
      const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)]!;
      timer = setTimer(() => { void initialize(attempt + 1); }, delay);
    }
  };

  return {
    async status() {
      if (unsupported !== undefined) return unsupported;
      if (snapshot === undefined) throw new HostUpdateNotReady();
      if (snapshot.ended < endedSeen) await catchUpWithEnd();
      if (clock() - snapshot.at >= ttl) queueRefresh();
      return snapshot.update;
    },
    check: async () => await runCheck("manual"),
    // Also while readiness is assessed again for a changed target: nothing is offered meanwhile.
    checking: () => checkRuns.size > 0 || readinessPending,
    async apply(input) {
      if (unsupported !== undefined) return CONSOLE_APPLY_UNSUPPORTED;
      if (closed || env === undefined || snapshot === undefined) return UPDATE_NOT_READY;
      if (applying) return APPLY_IN_PROGRESS;
      applying = true;
      try {
        // Under the fixture only a move may be started or resumed here: the
        // npm install's first move, or a resume. An ordinary update (the
        // managed clone's console after the move) is refused before preflight.
        if (options.fixture === true && !("resume" in input)
          && (await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir })).kind !== "npm-install") {
          return FIXTURE_APPLY_REFUSED;
        }
        return await applyFromConsole(async () => {
          controller.signal.throwIfAborted();
          const verified = await resolve(controller.signal);
          controller.signal.throwIfAborted();
          if (verified.kind === "retry") throw new HostUpdateNotReady();
          return verified.kind === "ready" ? verified.env : undefined;
        }, input, options.applyEngine);
      } finally {
        applying = false;
        queueRefresh();
      }
    },
    async operation() {
      if (unsupported !== undefined) return null;
      if (closed || env === undefined) throw new HostUpdateNotReady();
      operationRead ??= readConsoleApplyOperation(env, updaterEnded)
        .then((read) => { noteEnded(read); return read; })
        .finally(() => { operationRead = undefined; });
      return await operationRead;
    },
    start() {
      if (started || closed) return;
      started = true;
      void initialize(0);
    },
    stop() {
      closed = true;
      timer?.cancel();
      timer = undefined;
      controller.abort();
    },
  };
}

function toWebError(error: UpdateCheckError): WebHostUpdateError {
  return { code: error.code, message: error.message, at: error.at };
}

function toWebBuild(build: InstallSummary["build"]): WebHostUpdateBuild {
  switch (build.state) {
    case "attested":
      return { state: "attested", commit: build.commit, sourceState: build.sourceState, completedAt: build.completedAt };
    case "unattested":
      return { state: "unattested", reason: build.reason };
    case "not-applicable":
      return { state: "not-applicable" };
  }
}

function toWebChanges(changes: UpdateChanges): WebHostUpdateChanges {
  switch (changes.kind) {
    case "none":
      return { kind: "none" };
    case "commits":
      return {
        kind: "commits",
        from: changes.from,
        to: changes.to,
        total: changes.total,
        commits: changes.commits.map((entry) => ({ commit: entry.commit, subject: entry.subject })),
        truncated: changes.truncated,
      };
    case "release-notes":
      return { kind: "release-notes", version: changes.version, source: changes.source, text: changes.text, truncated: changes.truncated };
    case "unavailable":
      return { kind: "unavailable", code: changes.code, reason: changes.reason };
  }
}

function toWebRunningBuild(running: UpdateRunningBuild): WebHostUpdateRunningBuild {
  if (running.state === "unknown") return { state: "unknown", reason: running.reason };
  return {
    state: "known",
    version: running.version,
    ...(running.commit === undefined ? {} : { commit: running.commit }),
    ...(running.sourceState === undefined ? {} : { sourceState: running.sourceState }),
    matchesInstall: running.matchesInstall,
    matchesTarget: running.matchesTarget,
  };
}

function toWebService(service: UpdateServiceEntry): WebHostUpdateService {
  return {
    id: service.id,
    kind: service.kind,
    displayName: service.displayName,
    ownership: service.ownership,
    ownershipEvidence: service.ownershipEvidence,
    ownershipReason: service.ownershipReason,
    loaded: service.loaded,
    runningBuild: toWebRunningBuild(service.runningBuild),
    needsRestart: service.needsRestart,
  };
}

/** Explicit field allowlist at every level of the HTTP-safe projection. */
export function toWebHostUpdateStatus(status: HostUpdateStatus): WebHostUpdateStatus {
  const availability = status.availability;
  const target = status.target;
  const restart = status.rollout.restart;
  return {
    channel: status.channel,
    channelSource: status.channelSource,
    enrollment: status.enrollment,
    install: { sourceKind: status.install.sourceKind, packageVersion: status.install.packageVersion, build: toWebBuild(status.install.build) },
    target: target === null ? null : {
      channel: target.channel,
      ref: target.ref,
      ...(target.commit === undefined ? {} : { commit: target.commit }),
      ...(target.version === undefined ? {} : { version: target.version }),
    },
    relation: status.relation,
    availability: availability === null ? null
      : availability.state === "up-to-date" || availability.state === "available" ? { state: availability.state }
        : { state: availability.state, reason: availability.reason, message: availability.message },
    changes: status.changes === null ? null : toWebChanges(status.changes),
    ...(status.behind === undefined ? {} : { behind: {
      ...(status.behind.commits === undefined ? {} : { commits: status.behind.commits }),
      ...(status.behind.releases === undefined ? {} : { releases: status.behind.releases }),
    } }),
    ...(status.highlights === undefined ? {} : { highlights: {
      releases: status.highlights.releases.map((release) => ({ version: release.version, entries: [...release.entries] })),
      truncated: status.highlights.truncated,
    } }),
    rollout: {
      targetBuilt: status.rollout.targetBuilt,
      restart: {
        state: restart.state,
        ownedRunning: restart.ownedRunning,
        onTarget: restart.onTarget,
        needsRestart: restart.needsRestart,
        unknown: restart.unknown,
      },
    },
    inventory: status.inventory,
    services: status.services.map(toWebService),
    lastCheckedAt: status.lastCheckedAt,
    lastAttemptAt: status.lastAttemptAt,
    stale: status.stale,
    staleReason: status.staleReason,
    error: status.error === null ? null : toWebError(status.error),
    autoCheck: status.autoCheck,
    allowConsoleApply: status.allowConsoleApply,
    apply: {
      available: status.apply.available,
      reasons: status.apply.reasons.map((reason) => ({
        code: reason.code, message: reason.message,
        ...(reason.remedy === undefined ? {} : { remedy: reason.remedy }),
        ...(reason.services === undefined ? {} : {
          services: reason.services.map((service) => ({ id: service.id, displayName: service.displayName, reason: service.reason })),
        }),
      })),
      ...(status.apply.unverified === undefined ? {} : { unverified: [...status.apply.unverified] }),
      ...(status.apply.buildTool === undefined ? {} : { buildTool: { source: status.apply.buildTool.source, version: status.apply.buildTool.version } }),
      ...(status.apply.readinessCheckedAt === undefined ? {} : { readinessCheckedAt: status.apply.readinessCheckedAt }),
      ...(status.apply.mode === undefined ? {} : { mode: status.apply.mode }),
      ...(status.apply.resumeTarget === undefined ? {} : { resumeTarget: {
        operationId: status.apply.resumeTarget.operationId, commit: status.apply.resumeTarget.commit, revision: status.apply.resumeTarget.revision,
      } }),
    },
  };
}
