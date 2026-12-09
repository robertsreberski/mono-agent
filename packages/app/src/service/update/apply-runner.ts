import { WEB_LAUNCHD_LABEL } from "../launchd/launchd.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import type { WebReplacementApplyPolicy, WebReplacementStep } from "../web/service.js";
import type { RunWebCommandOptions } from "../web/types.js";
import { boundedDetail, withApplyPhase, withApplyService } from "./apply-journal.js";
import type { ApplyJournal, ApplyServiceEntry } from "./apply-journal.js";
import { mutateApplyJournalLocked, probeLaunchdLabelStrict } from "./apply-updater.js";
import type { UpdatePaths } from "./policy.js";

/** The served console's build identity as reported by `/api/v1/bootstrap`. */
export interface ServedConsoleBuild {
  readonly version?: string;
  readonly commit?: string;
  /** The console's display name; must equal the recorded name when one is recorded. */
  readonly displayName?: string;
}

export interface WebReplacementDeps {
  readonly paths: UpdatePaths;
  readonly operationId: string;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly now: () => Date;
  /** The current web record's bind and presentation (owner-private state). */
  readonly readWebBinding: () => Promise<{ readonly host: string; readonly port: number; readonly theme?: string; readonly name?: string } | undefined>;
  /** Environment of the loaded web definition (not the updater's own environment). */
  readonly loadedWebEnvironment: () => Promise<Record<string, string> | undefined>;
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
  readonly mutate?: typeof mutateApplyJournalLocked;
  /** Path-free runner log line (step timings). */
  readonly note?: (message: string) => void;
  /** Monotonic milliseconds for step timings. */
  readonly clock?: () => number;
  /** Apply: the candidate CLI the replacement stages (default: the runner's own closure). */
  readonly currentCliPath?: string;
  /** Apply: the updater's memoised runtime stager. */
  readonly ensureManagedRuntime?: WebReplacementApplyPolicy["ensureManagedRuntime"];
}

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

function webEntry(at: string, state: ApplyServiceEntry["state"], extra: Partial<ApplyServiceEntry> = {}): ApplyServiceEntry {
  return { id: WEB_SERVICE_ID, kind: "web", label: WEB_LAUNCHD_LABEL, state, updatedAt: at, ...extra };
}

export interface WebReplacementOutcome {
  readonly ok: boolean;
  readonly detail: string;
}

/**
 * Phase-1 runner action (the harness path): replace the console and end the
 * operation (`terminal`).
 */
export async function runWebReplacement(deps: WebReplacementDeps): Promise<ApplyJournal> {
  const mutate = deps.mutate ?? mutateApplyJournalLocked;
  const outcome = await replaceWebConsole(deps);
  const at = deps.now().toISOString();
  return await mutate(deps.paths, deps.operationId, (journal) => withApplyPhase(journal, "terminal", at, {
    state: "terminal",
    outcome: { result: outcome.ok ? "succeeded" : "failed", at, ...(outcome.ok ? {} : { detail: boundedDetail(outcome.detail) }) },
  }));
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
export async function replaceWebConsole(deps: WebReplacementDeps): Promise<WebReplacementOutcome> {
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
  const before = await probeLaunchdLabelStrict(deps.runner, WEB_LAUNCHD_LABEL, deps.uid);
  const binding = await deps.readWebBinding();
  if (before.state !== "loaded" || before.pid === undefined || binding === undefined) {
    return await finish(false, "the managed web console is not running with a readable record; nothing was changed");
  }
  const previousPid = before.pid;
  const environment = await deps.loadedWebEnvironment();
  if (environment === undefined) {
    return await finish(false, "the loaded web definition environment could not be read; nothing was changed");
  }
  mark("web-inspected");
  const startedAt = deps.now().toISOString();
  await record((journal) => withApplyPhase(
    withApplyService(journal, webEntry(startedAt, "restarting", { previousPid })),
    "web:restarting",
    startedAt,
  ));

  let launchBoundary = false;
  const code = await deps.restartWeb({
    positionals: [],
    env: environment,
    host: binding.host,
    port: binding.port,
    ...(binding.theme === undefined ? {} : { theme: binding.theme }),
    ...(binding.name === undefined ? {} : { name: binding.name }),
  }, {
    suppressRestoreAfterMainLaunch: true,
    ...(deps.currentCliPath === undefined ? {} : { currentCliPath: deps.currentCliPath }),
    ...(deps.ensureManagedRuntime === undefined ? {} : { ensureManagedRuntime: deps.ensureManagedRuntime }),
    onStep: (step: WebReplacementStep) => { mark(`web-lifecycle:${step}`); },
    onMainLaunchBoundary: async () => {
      const at = deps.now().toISOString();
      await record((journal) => withApplyPhase(journal, "web:launch-boundary", at));
      launchBoundary = true;
    },
  });
  mark("web-lifecycle-returned");
  if (code !== 0) {
    return await finish(false, launchBoundary
      ? `the web lifecycle failed after the replacement may have started (exit ${String(code)}); the previous worker was not restored`
      : `the web lifecycle failed before the replacement launch (exit ${String(code)}); its own rollback applied`);
  }
  if (deps.isAlive(previousPid)) {
    return await finish(false, "the previous web worker PID is still alive after the replacement");
  }
  const after = await probeLaunchdLabelStrict(deps.runner, WEB_LAUNCHD_LABEL, deps.uid);
  if (after.state !== "loaded" || after.pid === undefined || after.pid === previousPid) {
    return await finish(false, "launchd does not own a new web worker PID");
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
  const deadline = Date.now() + (deps.readinessTimeoutMs ?? 20_000);
  let served: ServedConsoleBuild | undefined;
  while (served === undefined && Date.now() < deadline) {
    served = await deps.fetchServedBuild(binding.host, binding.port);
    if (served === undefined) await deps.sleep(250);
  }
  mark("served-build-probed");
  if (served === undefined) return await finish(false, "the replacement console did not serve /api/v1/bootstrap", launched);
  if (binding.name !== undefined && served.displayName !== binding.name) {
    return await finish(false, "the answering console is not this scope's console", launched);
  }
  if (deps.expectedBuild === undefined || served.commit !== deps.expectedBuild.commit || served.version !== deps.expectedBuild.version) {
    return await finish(false, "the replacement console serves an unexpected build identity", launched);
  }
  if (!await sameIncarnation()) {
    return await finish(false, "the console that answered is not the incarnation this run launched (it was restarted during verification)", launched);
  }
  return await finish(true, "replaced", launched);
}

/** Extract `env -i` assignments from a loaded launchctl definition's arguments. */
export function loadedDefinitionEnvironment(printOutput: string): Record<string, string> | undefined {
  const lines = printOutput.split("\n");
  const starts = lines.flatMap((line, index) => (line === "\targuments = {" ? [index] : []));
  if (starts.length !== 1) return undefined;
  const end = lines.indexOf("\t}", starts[0]! + 1);
  if (end < 0) return undefined;
  const args = lines.slice(starts[0]! + 1, end).map((line) => (line.startsWith("\t\t") ? line.slice(2) : ""));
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
    const response = await fetch(`http://${host.includes(":") ? `[${host}]` : host}:${String(port)}/api/v1/bootstrap`, {
      signal: AbortSignal.timeout(3_000),
      redirect: "error",
    });
    if (!response.ok) return undefined;
    const body = await response.json() as { console?: { displayName?: unknown; build?: { version?: unknown; commit?: unknown } } };
    const served = body.console?.build;
    return {
      ...(typeof served?.version === "string" ? { version: served.version } : {}),
      ...(typeof served?.commit === "string" ? { commit: served.commit } : {}),
      ...(typeof body.console?.displayName === "string" ? { displayName: body.console.displayName } : {}),
    };
  } catch {
    return undefined;
  }
}
