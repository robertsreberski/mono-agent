import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import process from "node:process";

import type { BuildIdentity } from "@mono-agent/contracts";
import type { WebHostUpdate, WebHostUpdateAdapter, WebHostUpdateError, WebHostUpdateStatus } from "@mono-agent/web";

import {
  defaultHostUpdateEnvironment,
  hostUpdateAutoCheckEnabled,
  readHostUpdateStatus,
  readWebRecordBinding,
  runHostUpdateCheck,
} from "./host-update.js";
import type { HostUpdateCheckTrigger, HostUpdateEnvironment } from "./host-update.js";
import { servingConsoleMatchesRecord } from "./inventory.js";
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
 * Reads: `status()` serves an adapter-owned in-memory snapshot. It is built
 * at adapter start, replaced after each check, and refreshed in the
 * background at most once per TTL (stale-while-revalidate, single-flight).
 * A generation counter keeps an older refresh from replacing a newer result.
 * No git or launchctl process ever runs in the request path.
 *
 * Background checks: once shortly after start, then about every 6 hours with
 * jitter, single-flight with manual checks. The engine re-reads `autoCheck`
 * under the check lock. `stop()` closes the adapter first, then aborts every
 * lock wait, git child and metadata fetch; nothing is published afterwards.
 */

export interface ConsoleHostUpdate extends WebHostUpdateAdapter {
  /** Start the background schedule (idempotent). */
  start(): void;
  stop(): void;
}

type UnsupportedReason = "controller_unrecorded" | "controller_unverified";

export type ConsoleHostUpdateEnvironment =
  | { readonly kind: "ready"; readonly env: HostUpdateEnvironment }
  | { readonly kind: "unsupported"; readonly reason: UnsupportedReason };

export interface ConsoleHostUpdateOptions {
  readonly homeDir?: string;
  readonly consoleProcess: { readonly pid: number; readonly build: BuildIdentity | undefined };
  /** Test seam: the resolved environment (given the adapter's abort signal), or an unsupported reason. */
  readonly environment?: (signal: AbortSignal) => Promise<ConsoleHostUpdateEnvironment>;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly jitterMs?: number;
  readonly random?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => { cancel(): void };
  /** Defers background refreshes out of the request path. */
  readonly defer?: (callback: () => void) => void;
  readonly statusTtlMs?: number;
  readonly clock?: () => number;
  /** Test seam for the engine entry points. */
  readonly engine?: {
    readonly read: typeof readHostUpdateStatus;
    readonly check: typeof runHostUpdateCheck;
  };
}

const INITIAL_DELAY_MS = 2 * 60_000;
const INTERVAL_MS = 6 * 60 * 60_000;
const JITTER_MS = 30 * 60_000;
const STATUS_TTL_MS = 15_000;

/** Derive the install from the record, verified against the loaded definition of this process. */
export async function consoleHostUpdateEnvironment(
  homeDir: string | undefined,
  consoleProcess: ConsoleHostUpdateOptions["consoleProcess"],
  signal: AbortSignal,
): Promise<ConsoleHostUpdateEnvironment> {
  const base = await defaultHostUpdateEnvironment(signal);
  const home = homeDir ?? base.homeDir;
  const record = await readWebRecordBinding(home);
  if (record?.controllerCli === undefined || record.runtimeCli === undefined || record.runtimeNode === undefined) {
    return { kind: "unsupported", reason: "controller_unrecorded" };
  }
  const serving = await servingConsoleMatchesRecord({
    launchctl: base.launchctl,
    uid: base.uid,
    record,
    self: { pid: consoleProcess.pid, node: process.execPath, cli: process.argv[1] },
  });
  if (!serving) return { kind: "unsupported", reason: "controller_unverified" };
  let cli: string;
  try {
    cli = await realpath(record.controllerCli);
  } catch {
    return { kind: "unsupported", reason: "controller_unverified" };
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

type WebHostUpdateBuild = WebHostUpdateStatus["install"]["build"];
type WebHostUpdateChanges = NonNullable<WebHostUpdateStatus["changes"]>;
type WebHostUpdateService = WebHostUpdateStatus["services"][number];
type WebHostUpdateRunningBuild = WebHostUpdateService["runningBuild"];

interface CheckReply {
  readonly update: WebHostUpdate;
  readonly checkError: WebHostUpdateError | null;
}

export async function createConsoleHostUpdate(options: ConsoleHostUpdateOptions): Promise<ConsoleHostUpdate> {
  const controller = new AbortController();
  const resolved = await (options.environment
    ?? ((signal: AbortSignal) => consoleHostUpdateEnvironment(options.homeDir, options.consoleProcess, signal)))(controller.signal);
  const env = resolved.kind === "ready" ? { ...resolved.env, signal: controller.signal } : undefined;
  const unsupported: WebHostUpdate | undefined = resolved.kind === "unsupported"
    ? { state: "unsupported", reason: resolved.reason }
    : undefined;
  const engine = options.engine ?? { read: readHostUpdateStatus, check: runHostUpdateCheck };
  const clock = options.clock ?? Date.now;
  const random = options.random ?? Math.random;
  const ttl = options.statusTtlMs ?? STATUS_TTL_MS;
  const defer = options.defer ?? ((callback: () => void) => { setImmediate(callback); });
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });

  let snapshot: { readonly at: number; readonly update: WebHostUpdate } | undefined;
  let generation = 0;
  let refreshing: Promise<void> | undefined;
  let checkRun: Promise<CheckReply> | undefined;
  let refreshQueued = false;
  let timer: { cancel(): void } | undefined;
  let closed = false;

  const publish = (issued: number, status: HostUpdateStatus): WebHostUpdate | undefined => {
    if (closed || issued !== generation) return undefined;
    const update: WebHostUpdate = { state: "ready", status: toWebHostUpdateStatus(status) };
    snapshot = { at: clock(), update };
    return update;
  };

  const refresh = (): Promise<void> => {
    if (env === undefined || closed) return Promise.resolve();
    // A running check publishes a newer snapshot; an in-flight refresh is shared.
    if (checkRun !== undefined) return checkRun.then(() => undefined, () => undefined);
    refreshing ??= (async () => {
      const issued = ++generation;
      try {
        publish(issued, (await engine.read(env)).status);
      } catch {
        // Keep serving the last snapshot; the next read schedules another refresh.
      } finally {
        refreshing = undefined;
      }
    })();
    return refreshing;
  };

  const queueRefresh = (): void => {
    if (refreshQueued || refreshing !== undefined || checkRun !== undefined || closed) return;
    refreshQueued = true;
    defer(() => {
      refreshQueued = false;
      void refresh();
    });
  };

  const runCheck = (trigger: HostUpdateCheckTrigger): Promise<CheckReply> => {
    if (env === undefined) return Promise.resolve({ update: unsupported!, checkError: null });
    if (closed) return Promise.reject(new Error("The console host-update adapter is closed."));
    checkRun ??= (async () => {
      // Supersedes any refresh that started earlier.
      const issued = ++generation;
      try {
        const outcome = await engine.check(env, { trigger });
        const update = publish(issued, outcome.report.status);
        if (update === undefined) throw new Error("The console host-update adapter is closed.");
        return { update, checkError: outcome.error === null ? null : toWebError(outcome.error) };
      } finally {
        checkRun = undefined;
      }
    })();
    return checkRun;
  };

  // Built at adapter start: reads never wait on (or spawn) git or launchctl.
  await refresh();

  const schedule = (base: number): void => {
    if (closed || env === undefined) return;
    const delay = Math.max(0, base + Math.round((random() * 2 - 1) * (options.jitterMs ?? JITTER_MS)));
    timer = setTimer(() => {
      void (async () => {
        try {
          if (closed || checkRun !== undefined) return;
          const enabled = await hostUpdateAutoCheckEnabled(env);
          // Re-checked after every await: a tick never starts work after stop().
          if (closed || !enabled) return;
          await runCheck("scheduled");
        } catch {
          // The cache records failures as stale; never crash the console.
        } finally {
          schedule(options.intervalMs ?? INTERVAL_MS);
        }
      })();
    }, delay);
  };

  return {
    async status() {
      if (unsupported !== undefined) return unsupported;
      if (snapshot === undefined) {
        queueRefresh();
        throw new Error("The host update snapshot is not available yet.");
      }
      if (clock() - snapshot.at >= ttl) queueRefresh();
      return snapshot.update;
    },
    check: async () => await runCheck("manual"),
    checking: () => checkRun !== undefined,
    start() {
      if (timer !== undefined || closed) return;
      schedule(options.initialDelayMs ?? INITIAL_DELAY_MS);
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
    apply: { available: false, reasons: status.apply.reasons.map((reason) => ({ code: reason.code, message: reason.message })) },
  };
}
