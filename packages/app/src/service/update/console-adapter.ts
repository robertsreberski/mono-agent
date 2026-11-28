import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";

import type { BuildIdentity } from "@mono-agent/contracts";
import type { WebHostUpdate, WebHostUpdateAdapter, WebHostUpdateError, WebHostUpdateStatus } from "@mono-agent/web";

import { readServiceRecord } from "../web/record.js";
import { managedWebPaths } from "../web/web-maintenance-paths.js";
import {
  defaultHostUpdateEnvironment,
  hostUpdateAutoCheckEnabled,
  readHostUpdateStatus,
  runHostUpdateCheck,
} from "./host-update.js";
import type { HostUpdateEnvironment } from "./host-update.js";
import type { HostUpdateStatus, UpdateCheckError } from "./types.js";

/**
 * The managed console's host-update adapter. The console runs from a managed
 * runtime closure, so the install it reports on is the controller CLI that
 * the owner-private web service record names (written by `web start` /
 * `web restart`), never request input. Only the HTTP-safe `.status`
 * projection crosses into the web package.
 *
 * Background refresh: once shortly after start, then about every 6 hours with
 * jitter, single-flight with manual checks, gated by the policy's
 * `autoCheck` (read fresh each time). A failure only marks the cached result
 * stale. Dashboard reads never trigger a check.
 */

export interface ConsoleHostUpdate extends WebHostUpdateAdapter {
  /** Start the background schedule (idempotent). */
  start(): void;
  stop(): void;
}

export interface ConsoleHostUpdateOptions {
  readonly homeDir?: string;
  readonly consoleProcess: { readonly pid: number; readonly build: BuildIdentity | undefined };
  /** Test seam: the resolved environment, or undefined for an unrecorded controller. */
  readonly environment?: HostUpdateEnvironment | undefined;
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly jitterMs?: number;
  readonly random?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => { cancel(): void };
  readonly statusTtlMs?: number;
  readonly clock?: () => number;
}

const INITIAL_DELAY_MS = 2 * 60_000;
const INTERVAL_MS = 6 * 60 * 60_000;
const JITTER_MS = 30 * 60_000;
const STATUS_TTL_MS = 10_000;

/** Derive the install from the record's canonical `<package>/dist/cli.js`. */
export async function consoleHostUpdateEnvironment(
  homeDir: string | undefined,
  consoleProcess: ConsoleHostUpdateOptions["consoleProcess"],
): Promise<HostUpdateEnvironment | undefined> {
  const base = await defaultHostUpdateEnvironment();
  const home = homeDir ?? base.homeDir;
  const read = await readServiceRecord(managedWebPaths(home).recordPath);
  const recorded = read.kind === "valid" ? read.record.controllerCli : undefined;
  if (recorded === undefined) return undefined;
  let cli: string;
  try {
    cli = await realpath(recorded);
  } catch {
    return undefined;
  }
  if (basename(cli) !== "cli.js" || basename(dirname(cli)) !== "dist") return undefined;
  return {
    ...base,
    homeDir: home,
    packageRoot: dirname(dirname(cli)),
    inventory: { ...base.inventory, consoleProcess },
  };
}

export async function createConsoleHostUpdate(options: ConsoleHostUpdateOptions): Promise<ConsoleHostUpdate> {
  const env = "environment" in options
    ? options.environment
    : await consoleHostUpdateEnvironment(options.homeDir, options.consoleProcess);
  const clock = options.clock ?? Date.now;
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });
  let inflight: Promise<{ readonly update: WebHostUpdate; readonly checkError: WebHostUpdateError | null }> | undefined;
  let cached: { readonly at: number; readonly update: WebHostUpdate } | undefined;
  let timer: { cancel(): void } | undefined;
  let stopped = false;

  const unrecorded: WebHostUpdate = { state: "unsupported", reason: "controller_unrecorded" };

  const status = async (): Promise<WebHostUpdate> => {
    if (env === undefined) return unrecorded;
    if (cached !== undefined && clock() - cached.at < (options.statusTtlMs ?? STATUS_TTL_MS)) return cached.update;
    const update: WebHostUpdate = { state: "ready", status: toWebHostUpdateStatus((await readHostUpdateStatus(env)).status) };
    cached = { at: clock(), update };
    return update;
  };

  const check = async () => {
    if (env === undefined) return { update: unrecorded, checkError: null };
    inflight ??= (async () => {
      try {
        const outcome = await runHostUpdateCheck(env);
        const update: WebHostUpdate = { state: "ready", status: toWebHostUpdateStatus(outcome.report.status) };
        cached = { at: clock(), update };
        return { update, checkError: outcome.error === null ? null : toWebError(outcome.error) };
      } finally {
        inflight = undefined;
      }
    })();
    return await inflight;
  };

  const schedule = (base: number): void => {
    if (stopped || env === undefined) return;
    const delay = Math.max(0, base + Math.round((random() * 2 - 1) * (options.jitterMs ?? JITTER_MS)));
    timer = setTimer(() => {
      void (async () => {
        try {
          if (inflight === undefined && await hostUpdateAutoCheckEnabled(env)) await check();
        } catch {
          // The cache already records failures as stale; never crash the console.
        } finally {
          schedule(options.intervalMs ?? INTERVAL_MS);
        }
      })();
    }, delay);
  };

  return {
    status,
    check,
    checking: () => inflight !== undefined,
    start() {
      if (timer !== undefined || stopped) return;
      schedule(options.initialDelayMs ?? INITIAL_DELAY_MS);
    },
    stop() {
      stopped = true;
      timer?.cancel();
      timer = undefined;
    },
  };
}

function toWebError(error: UpdateCheckError): WebHostUpdateError {
  return { code: error.code, message: error.message, at: error.at };
}

/** Field-by-field copy of the HTTP-safe projection onto the wire DTO. */
export function toWebHostUpdateStatus(status: HostUpdateStatus): WebHostUpdateStatus {
  return {
    channel: status.channel,
    channelSource: status.channelSource,
    enrollment: status.enrollment,
    install: { sourceKind: status.install.sourceKind, packageVersion: status.install.packageVersion, build: { ...status.install.build } },
    target: status.target === null ? null : { ...status.target },
    relation: status.relation,
    availability: status.availability === null ? null : { ...status.availability },
    changes: status.changes === null ? null
      : status.changes.kind === "commits" ? { ...status.changes, commits: status.changes.commits.map((commit) => ({ ...commit })) }
        : { ...status.changes },
    rollout: { targetBuilt: status.rollout.targetBuilt, restart: { ...status.rollout.restart } },
    inventory: status.inventory,
    services: status.services.map((service) => ({
      id: service.id,
      kind: service.kind,
      displayName: service.displayName,
      ownership: service.ownership,
      ownershipEvidence: service.ownershipEvidence,
      ownershipReason: service.ownershipReason,
      loaded: service.loaded,
      runningBuild: { ...service.runningBuild },
      needsRestart: service.needsRestart,
    })),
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
