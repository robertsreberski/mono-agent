import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { WEB_LAUNCHD_LABEL } from "../launchd/launchd.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import type { WebReplacementApplyPolicy, WebReplacementStep } from "../web/service.js";
import type { RunWebCommandOptions } from "../web/types.js";
import { consoleProbeOrigin } from "../web/inspection.js";
import { managedWebPaths } from "../web/web-maintenance-paths.js";
import { decodeLaunchdWebWorker } from "../web/web-service-definition.js";
import { boundedDetail, withApplyPhase, withApplyService } from "./apply-journal.js";
import type { ApplyJournal, ApplyServiceEntry } from "./apply-journal.js";
import type { ApplyServiceStep } from "./apply-progress.js";
import { mutateApplyJournalLocked, probeLaunchdLabelStrict } from "./apply-updater.js";
import type { UpdatePaths } from "./policy.js";

/** The served console's build identity as reported by `/api/v1/bootstrap`. */
export interface ServedConsoleBuild {
  readonly version?: string;
  readonly commit?: string;
  /** `clean` or `dirty` when the served build carries source provenance. */
  readonly sourceState?: string;
}

export interface WebReplacementDeps {
  readonly paths: UpdatePaths;
  readonly operationId: string;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly now: () => Date;
  /** The current web record's bind address (owner-private state). Appearance is never passed on. */
  readonly readWebBinding: () => Promise<{ readonly host: string; readonly port: number } | undefined>;
  /** Environment of the loaded web definition (not the updater's own environment). */
  readonly loadedWebEnvironment: () => Promise<Record<string, string> | undefined>;
  /**
   * Environment of the web definition on disk: a console an earlier update's
   * replacement left down (main bootstrap refused after the launch boundary)
   * is started again from exactly that recorded replacement definition.
   */
  readonly onDiskWebEnvironment?: () => Promise<Record<string, string> | undefined>;
  /**
   * The console's definition identity: a digest of the exact bytes of its
   * service record and both plists (worker and helper), read under the web
   * lifecycle lock. Default: the owner-private files of `paths.home`.
   */
  readonly definitionIdentity?: () => Promise<string>;
  /** Appended to a `needs-repair` detail (a move names the managed clone's CLI). */
  readonly repairHint?: string;
  /** The existing in-process web lifecycle (`startWebBackground(..., true, policy)`). */
  readonly restartWeb: (options: RunWebCommandOptions, policy: WebReplacementApplyPolicy) => Promise<number>;
  readonly isAlive: (pid: number) => boolean;
  /** Start identity of a live PID (process incarnation); undefined when it cannot be read. */
  readonly processStartedAt?: (pid: number) => Promise<string | undefined>;
  /** GET `/api/v1/bootstrap` on the bound port; `undefined` when not ready. */
  readonly fetchServedBuild: (host: string, port: number) => Promise<ServedConsoleBuild | undefined>;
  /** Build identity the replacement must serve (the runner's attested closure build). */
  readonly expectedBuild: ServedConsoleBuild | undefined;
  readonly sleep: (ms: number) => Promise<void>;
  readonly readinessTimeoutMs?: number;
  /** The lifecycle's own readiness budget for the replacement (default `APPLY_WEB_READY_TIMEOUT_MS`). */
  readonly webReadyTimeoutMs?: number;
  readonly mutate?: typeof mutateApplyJournalLocked;
  /** Path-free runner log line (step timings). */
  readonly note?: (message: string) => void;
  /** Monotonic milliseconds for step timings. */
  readonly clock?: () => number;
  /** Apply: the candidate CLI the replacement stages (default: the runner's own closure). */
  readonly currentCliPath?: string;
  /** Apply: the updater's memoised runtime stager. */
  readonly ensureManagedRuntime?: WebReplacementApplyPolicy["ensureManagedRuntime"];
  /**
   * Apply: re-proof under the web lifecycle lock that the console is still the
   * planned one. A reason means it changed (skipped, untouched); `unprovable`
   * means it could not be re-proved (the replacement fails, nothing touched).
   */
  readonly verifyUnchanged?: () => Promise<string | undefined | { readonly unprovable: string }>;
  /** Wait for the web lifecycle lock (a helper pass) instead of refusing at once. */
  readonly lifecycleLockWaitMs?: number;
  /** Advisory: what the replacement is doing now, for the console's progress view. Never throws into it. */
  readonly progress?: (step: ApplyServiceStep) => void;
}

/**
 * The lifecycle milestone just passed → what the replacement does next. Keyed
 * by name so a milestone this build does not know (or one an older lifecycle
 * never emits) is simply not shown.
 */
const CONSOLE_STEP_AFTER: Readonly<Record<string, ApplyServiceStep>> = {
  "runtime-ready": "stopping",
  "previous-stopped": "publishing",
  published: "launching",
  "helper-bootstrapped": "launching",
  "main-bootstrapped": "waiting-ready",
  "waiting-ready": "waiting-ready",
  ready: "verifying",
};

/** `step <name> +<ms since previous step>ms (<ms since start>ms)`; path-free by construction. */
export function stepTimer(note: ((message: string) => void) | undefined, clock: () => number = () => performance.now()): (step: string) => void {
  const start = clock();
  let previous = start;
  return (step) => {
    const now = clock();
    note?.(`step ${step} +${String(Math.round(now - previous))}ms (${String(Math.round(now - start))}ms)`);
    previous = now;
  };
}

const WEB_SERVICE_ID = "web";

/**
 * How long an update waits for the replacement console to become healthy.
 * Opening a large owner state can take well over the ordinary restart's 15 s;
 * a replacement that exits, is respawned or unloads still fails at once.
 */
export const APPLY_WEB_READY_TIMEOUT_MS = 180_000;

function webEntry(at: string, state: ApplyServiceEntry["state"], extra: Partial<ApplyServiceEntry> = {}): ApplyServiceEntry {
  return { id: WEB_SERVICE_ID, kind: "web", label: WEB_LAUNCHD_LABEL, state, updatedAt: at, ...extra };
}

export interface WebReplacementOutcome {
  readonly ok: boolean;
  readonly detail: string;
  /** The console changed owner, state or definition since it was planned; nothing was touched. */
  readonly skipped?: true;
}

/**
 * Replace the scope's managed web console in-process through the existing
 * lifecycle, recording `web:restarting → [web:launch-boundary] → web:new |
 * web:failed` and the console's service entry; the caller ends the
 * operation. Verification is independent of the lifecycle exit code: the old
 * PID is gone, launchd owns a new PID, `/api/v1/bootstrap` serves the
 * expected build, and the answering process is the incarnation this run
 * launched.
 */
export async function replaceWebConsole(deps: WebReplacementDeps, options: { readonly stopped?: boolean } = {}): Promise<WebReplacementOutcome> {
  const mutate = deps.mutate ?? mutateApplyJournalLocked;
  const record = async (change: (journal: ApplyJournal) => ApplyJournal): Promise<ApplyJournal> =>
    await mutate(deps.paths, deps.operationId, change);
  const finish = async (ok: boolean, detail: string, extra: Partial<ApplyServiceEntry> = {}): Promise<WebReplacementOutcome> => {
    const at = deps.now().toISOString();
    await record((journal) => {
      const withService = withApplyService(journal, webEntry(at, ok ? "new" : "failed", {
        ...(journal.services.find((service) => service.id === WEB_SERVICE_ID)?.previousPid === undefined ? {}
          : { previousPid: journal.services.find((service) => service.id === WEB_SERVICE_ID)!.previousPid! }),
        ...extra,
        ...(ok ? {} : { detail: boundedDetail(detail) }),
      }));
      return withApplyPhase(withService, ok ? "web:new" : "web:failed", at, {}, ok ? undefined : detail);
    });
    return { ok, detail };
  };

  const mark = stepTimer(deps.note, deps.clock);
  const report = (step: ApplyServiceStep | undefined): void => {
    if (step === undefined) return;
    try { deps.progress?.(step); } catch { /* advisory */ }
  };
  const stopped = options.stopped === true;
  const before = await probeLaunchdLabelStrict(deps.runner, WEB_LAUNCHD_LABEL, deps.uid);
  const binding = await deps.readWebBinding();
  // A recovery start keeps the earlier operation's mark: it was running before that update.
  const carried = stopped ? { wasRunning: true as const } : {};
  if (stopped) {
    if (before.state !== "absent" || binding === undefined) {
      return await finish(false, "the console an earlier update left down is no longer down, or its record is unreadable; nothing was changed", carried);
    }
  } else if (before.state !== "loaded" || before.pid === undefined || binding === undefined) {
    return await finish(false, "the managed web console is not running with a readable record; nothing was changed");
  }
  const previousPid = stopped ? undefined : (before as { readonly pid: number }).pid;
  const environment = stopped ? await deps.onDiskWebEnvironment?.() : await deps.loadedWebEnvironment();
  if (environment === undefined) {
    return await finish(false, `the ${stopped ? "recorded" : "loaded"} web definition environment could not be read; nothing was changed`, carried);
  }
  const identity = deps.definitionIdentity ?? (async () => await webDefinitionIdentity(deps.paths.home));
  // Left down by an earlier attempt of this operation: it starts only from
  // exactly what that attempt stopped or published (compared under the lock).
  // Only this operation writes its evidence, so it is read once here.
  const entry = stopped ? (await record((journal) => journal)).services.find((service) => service.id === WEB_SERVICE_ID) : undefined;
  const recorded = [entry?.stoppedDefinition, entry?.replacementDefinition].filter((digest): digest is string => digest !== undefined);
  mark("web-inspected");
  const startedAt = deps.now().toISOString();
  // From here the console was running (or an earlier update left it down mid-replacement):
  // until it ends `new`, the next update retries it even when it is not loaded.
  const ran = { ...(previousPid === undefined ? {} : { previousPid }), wasRunning: true as const };
  await record((journal) => withApplyPhase(
    withApplyService(journal, webEntry(startedAt, "restarting", ran)),
    "web:restarting",
    startedAt,
  ));
  report("staging");

  let launchBoundary = false;
  let superseded: string | undefined;
  let unprovable: string | undefined;
  let repair: string | undefined;
  // Bind only: theme and name are never passed, so the lifecycle keeps the
  // recorded values and the console's saved (Settings-made) appearance.
  const code = await deps.restartWeb({
    positionals: [],
    env: environment,
    host: binding.host,
    port: binding.port,
  }, {
    suppressRestoreAfterMainLaunch: true,
    readyTimeoutMs: deps.webReadyTimeoutMs ?? APPLY_WEB_READY_TIMEOUT_MS,
    ...(deps.currentCliPath === undefined ? {} : { currentCliPath: deps.currentCliPath }),
    ...(deps.ensureManagedRuntime === undefined ? {} : { ensureManagedRuntime: deps.ensureManagedRuntime }),
    ...(deps.lifecycleLockWaitMs === undefined ? {} : { lifecycleLockWaitMs: deps.lifecycleLockWaitMs }),
    // Under the web lifecycle lock, before anything is staged or stopped: re-prove the console unchanged.
    verifyUnchanged: async () => {
      const verdict = await deps.verifyUnchanged?.();
      if (typeof verdict === "object") {
        unprovable = verdict.unprovable;
        return unprovable;
      }
      if (verdict !== undefined) {
        superseded = verdict;
        return superseded;
      }
      if (recorded.length > 0 && !recorded.includes(await identity())) {
        repair = "its service record or definitions match neither what this update stopped nor the replacement it published (a write was interrupted); it was left untouched";
        return repair;
      }
      return undefined;
    },
    // Still under the lock, at the stop itself (after staging): the durable stop
    // evidence, the definition being stopped. If it cannot be recorded, nothing is stopped.
    beforeStop: async () => {
      try {
        const at = deps.now().toISOString();
        const stoppedDefinition = await identity();
        await record((journal) => withApplyService(journal, webEntry(at, "restarting", { ...ran, stoppedDefinition })));
      } catch (error) {
        unprovable = `its stop could not be recorded (${error instanceof Error ? error.message : String(error)})`;
        throw error;
      }
    },
    onStep: (step: WebReplacementStep) => { mark(`web-lifecycle:${step}`); report(CONSOLE_STEP_AFTER[step]); },
    onMainLaunchBoundary: async () => {
      const at = deps.now().toISOString();
      // The replacement just published (record and definition): kept if its launch fails, so a retry accepts it.
      const replacementDefinition = await identity();
      await record((journal) => withApplyPhase(withApplyService(journal, webEntry(at, "restarting", { ...ran, replacementDefinition })), "web:launch-boundary", at));
      launchBoundary = true;
    },
  });
  mark("web-lifecycle-returned");
  if (code !== 0 && repair !== undefined) {
    // Fail closed: never started, never skipped; the operation cannot finish until the owner repairs it.
    const at = deps.now().toISOString();
    const detail = `${repair}. ${deps.repairHint ?? "Repair it on the host: restart it once with the CLI that controls it (`mono-agent web restart`), then run `mono-agent update` again."}`;
    await record((journal) => withApplyPhase(withApplyService(journal, webEntry(at, "needs-repair", { ...carried, detail: boundedDetail(detail) })), "web:failed", at, {}, detail));
    return { ok: false, detail: `the console needs manual repair: ${detail}` };
  }
  if (code !== 0 && unprovable !== undefined) {
    // Not "changed": the console was not touched, and the failure says why and how to recover.
    return await finish(false, `${unprovable}; the console was not touched${stopped ? " and is still down" : ""}. Run \`mono-agent update\` again, or \`mono-agent web restart\``, carried);
  }
  if (code !== 0 && superseded !== undefined) {
    const at = deps.now().toISOString();
    await record((journal) => withApplyService(journal, webEntry(at, "skipped-changed", {
      ...(previousPid === undefined ? {} : { previousPid }), ...carried, detail: boundedDetail(`left untouched: ${superseded!}`),
    })));
    return { ok: false, skipped: true, detail: superseded };
  }
  if (code !== 0) {
    // After the launch boundary the replacement may have migrated owner state:
    // the previous console is never restored. The console may be down; the
    // next update starts its recorded replacement again (`wasRunning`).
    return await finish(false, launchBoundary
      ? `the web lifecycle failed after the replacement may have started (exit ${String(code)}); the previous console was deliberately not restored and the console may be down. Run \`mono-agent update\` again to start it on the new build, or \`mono-agent web restart\``
      : `the web lifecycle failed before the replacement launch (exit ${String(code)}); its own rollback applied`, ran);
  }
  if (previousPid !== undefined && deps.isAlive(previousPid)) {
    return await finish(false, "the previous web worker PID is still alive after the replacement", ran);
  }
  const after = await probeLaunchdLabelStrict(deps.runner, WEB_LAUNCHD_LABEL, deps.uid);
  if (after.state !== "loaded" || after.pid === undefined || after.pid === previousPid) {
    return await finish(false, "launchd does not own a new web worker PID; run `mono-agent update` again, or `mono-agent web restart`", ran);
  }
  // The exact incarnation this run launched: PID plus its start identity.
  // Everything below verifies THAT process, not "some different PID answers".
  const launchedPid = after.pid;
  const launchedStart = await deps.processStartedAt?.(launchedPid);
  const launched = { newPid: launchedPid, ...(launchedStart === undefined ? {} : { newProcessStartedAt: launchedStart }) };
  const sameIncarnation = async (): Promise<boolean> => {
    const now = await probeLaunchdLabelStrict(deps.runner, WEB_LAUNCHD_LABEL, deps.uid);
    if (now.state !== "loaded" || now.pid !== launchedPid) return false;
    return deps.processStartedAt === undefined || (launchedStart !== undefined && await deps.processStartedAt(launchedPid) === launchedStart);
  };
  report("verifying");
  const deadline = Date.now() + (deps.readinessTimeoutMs ?? 20_000);
  let served: ServedConsoleBuild | undefined;
  while (served === undefined && Date.now() < deadline) {
    served = await deps.fetchServedBuild(binding.host, binding.port);
    if (served === undefined) await deps.sleep(250);
  }
  mark("served-build-probed");
  if (served === undefined) return await finish(false, "the replacement console did not serve /api/v1/bootstrap", { ...ran, ...launched });
  // Identity is the launched incarnation (PID + start id, re-proved below) on the recorded bind address, never the display name.
  if (deps.expectedBuild === undefined || served.commit !== deps.expectedBuild.commit || served.version !== deps.expectedBuild.version
    || (deps.expectedBuild.sourceState !== undefined && served.sourceState !== deps.expectedBuild.sourceState)) {
    return await finish(false, "the replacement console serves an unexpected build identity", { ...ran, ...launched });
  }
  if (!await sameIncarnation()) {
    return await finish(false, "the console that answered is not the incarnation this run launched (it was restarted during verification)", { ...ran, ...launched });
  }
  return await finish(true, "replaced", { ...ran, ...launched });
}

/**
 * Extract the `env -i` assignments of a loaded managed web definition. A
 * launcher-prefixed definition (the signed macOS launcher before `env -i`) is
 * accepted only when the launcher-aware decoder recognizes it as this
 * account's installed console launcher.
 */
export function loadedDefinitionEnvironment(printOutput: string, home: string): Record<string, string> | undefined {
  const lines = printOutput.split("\n");
  const starts = lines.flatMap((line, index) => (line === "\targuments = {" ? [index] : []));
  if (starts.length !== 1) return undefined;
  const end = lines.indexOf("\t}", starts[0]! + 1);
  if (end < 0) return undefined;
  return definitionEnvironment(lines.slice(starts[0]! + 1, end).map((line) => (line.startsWith("\t\t") ? line.slice(2) : "")), home);
}

/** The same, from a definition's program arguments (e.g. the owner-private plist on disk). */
export function definitionEnvironment(loaded: readonly string[], home: string): Record<string, string> | undefined {
  let args = loaded;
  if (loaded[0] !== "/usr/bin/env") {
    if (decodeLaunchdWebWorker(loaded, home)?.launcherPath !== loaded[0]) return undefined;
    args = loaded.slice(1);
  }
  if (args[0] !== "/usr/bin/env" || args[1] !== "-i") return undefined;
  const env: Record<string, string> = {};
  for (const arg of args.slice(2)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(arg);
    if (match === null) break;
    if (Object.hasOwn(env, match[1]!)) return undefined;
    env[match[1]!] = match[2]!;
  }
  // The lifecycle re-adds its own managed-worker marker.
  delete env.MONO_AGENT_MANAGED_WEB_WORKER;
  return env;
}

/** GET `/api/v1/bootstrap` of the console on its recorded bind address; bounded, never follows redirects. */
export async function fetchConsoleServedBuild(host: string, port: number): Promise<ServedConsoleBuild | undefined> {
  try {
    // The same probe address as the lifecycle's readiness check (wildcards → loopback, IPv6 bracketed once).
    const response = await fetch(`${consoleProbeOrigin(host, port)}/api/v1/bootstrap`, {
      signal: AbortSignal.timeout(3_000),
      redirect: "error",
    });
    if (!response.ok) return undefined;
    const body = await response.json() as { console?: { build?: { version?: unknown; commit?: unknown; sourceState?: unknown } } };
    const served = body.console?.build;
    return {
      ...(typeof served?.version === "string" ? { version: served.version } : {}),
      ...(typeof served?.commit === "string" ? { commit: served.commit } : {}),
      ...(served?.sourceState === "clean" || served?.sourceState === "dirty" ? { sourceState: served.sourceState } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Digest of the console's exact service record and plist bytes (`absent` for a missing file). */
export async function webDefinitionIdentity(homeDir: string): Promise<string> {
  const paths = managedWebPaths(homeDir);
  const bytes = async (path: string): Promise<string> => {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      return (error as { code?: unknown }).code === "ENOENT" ? "absent" : `unreadable:${(error as Error).message}`;
    }
  };
  const files = await Promise.all([paths.recordPath, paths.launchd.plistPath, paths.maintenancePlistPath].map(bytes));
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}
