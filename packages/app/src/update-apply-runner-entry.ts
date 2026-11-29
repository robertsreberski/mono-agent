#!/usr/bin/env node

// Reserved one-shot updater runner. launchd starts it from a private plist
// (see service/update/apply-updater.ts); no user-facing command routes here
// yet. It verifies its own immutable closure before any heavy import, then
// authenticates itself as the job named by exactly one pending journal entry.

import { basename } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { UPDATE_APPLY_RUNNER_ENTRY_FILE } from "./service/update/apply-updater.js";
import { verifyRunnerLaunch } from "./service/update/apply-runner-launch.js";

export interface RunnerArguments {
  readonly operationId: string;
  readonly launchProof: string;
}

export function parseRunnerArguments(argv: readonly string[]): RunnerArguments {
  if (argv.length !== 4 || argv[0] !== "--operation" || argv[2] !== "--expected-runner-launch") {
    throw new Error("Usage: update-apply-runner-entry --operation <id> --expected-runner-launch <proof>");
  }
  return { operationId: argv[1]!, launchProof: argv[3]! };
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseRunnerArguments(argv);
  // Light imports only: the private log must exist before any refusal.
  const [{ accountHomeDirectory }, { updatePaths }, { openApplyRunnerLog }] = await Promise.all([
    import("./host/account-home.js"),
    import("./service/update/policy.js"),
    import("./service/update/apply-runner-log.js"),
  ]);
  const homeDir = accountHomeDirectory();
  const paths = updatePaths(homeDir);
  const log = await openApplyRunnerLog(paths, args.operationId);
  const note = (message: string): void => log?.write(message);
  note(`runner started (pid ${String(process.pid)})`);
  const started = performance.now();
  const elapsed = (): string => `${String(Math.round(performance.now() - started))}ms`;
  try {
    try {
      await verifyRunnerLaunch({ currentEntrypointPath: fileURLToPath(import.meta.url), launchProof: args.launchProof });
    } catch (error) {
      note(`refused before authentication: runner closure verification failed: ${errorText(error)}`);
      throw error;
    }
    note(`step runner-closure-verified (${elapsed()})`);
    return await authenticatedRun(args, paths, homeDir, note);
  } finally {
    log?.close();
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function authenticatedRun(
  args: RunnerArguments,
  paths: import("./service/update/policy.js").UpdatePaths,
  homeDir: string,
  note: (message: string) => void,
): Promise<number> {
  const [
    { readProcessIncarnation },
    { makeLaunchctlRunner, WEB_LAUNCHD_LABEL },
    { authenticateUpdaterRunner, mutateApplyJournalLocked },
    { loadedDefinitionEnvironment, runWebReplacement },
    { readWebRecordBinding },
    { startWebBackground },
    { processBuildIdentity },
  ] = await Promise.all([
    import("@mono-agent/conversation/process-incarnation"),
    import("./service/launchd/launchd.js"),
    import("./service/update/apply-updater.js"),
    import("./service/update/apply-runner.js"),
    import("./service/update/host-update.js"),
    import("./service/web/service.js"),
    import("./provenance/build-identity.js"),
  ]);
  if (typeof process.getuid !== "function") throw new Error("The updater runner requires a POSIX user id.");
  const uid = process.getuid();
  const runner = makeLaunchctlRunner();
  const now = (): Date => new Date();
  let running: import("./service/update/apply-journal.js").ApplyJournal;
  try {
    running = await authenticateUpdaterRunner({
      paths,
      runner,
      uid,
      pid: process.pid,
      operationId: args.operationId,
      launch: { nodePath: process.execPath, entryPath: fileURLToPath(import.meta.url), launchProof: args.launchProof },
      now,
      processStartedAt: async (pid) => (await readProcessIncarnation(pid))?.processStartId ?? "unknown",
    });
  } catch (error) {
    note(`refused before authentication: ${errorText(error)}`);
    throw error;
  }
  note("authenticated; journal running");
  if (running.plan !== undefined) {
    return await planRun(running.plan, paths, homeDir, uid, note, async (change) => await mutateApplyJournalLocked(paths, args.operationId, change));
  }
  // PHASE-1 HARNESS PATH ONLY (target: null): replace the web console from the
  // runner's own closure. By the end of 3b the runner has no harness-only branch.
  const buildStarted = performance.now();
  // Inside a managed closure this verifies the whole closure (re-hashes every
  // installed file); its duration is logged because it precedes web:restarting.
  const build = await processBuildIdentity();
  note(`step build-identity-verified +${String(Math.round(performance.now() - buildStarted))}ms`);
  const silent = { write: (): void => undefined };
  const journal = await runWebReplacement({
    paths,
    operationId: args.operationId,
    runner,
    uid,
    now,
    readWebBinding: async () => {
      const binding = await readWebRecordBinding(homeDir);
      if (binding?.host === undefined || binding.port === undefined) return undefined;
      return {
        host: binding.host,
        port: binding.port,
        ...(binding.theme === undefined ? {} : { theme: binding.theme }),
        ...(binding.name === undefined ? {} : { name: binding.name }),
      };
    },
    loadedWebEnvironment: async () => {
      const printed = await runner(["print", `gui/${String(uid)}/${WEB_LAUNCHD_LABEL}`]);
      return printed.code === 0 ? loadedDefinitionEnvironment(printed.stdout) : undefined;
    },
    restartWeb: async (options, policy) => await startWebBackground(options, { stdout: silent, stderr: silent }, true, policy),
    isAlive: (pid) => {
      try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    },
    processStartedAt: async (pid) => (await readProcessIncarnation(pid))?.processStartId,
    fetchServedBuild: async (host, port) => {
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
    },
    expectedBuild: build === undefined ? undefined : {
      version: build.version,
      ...(build.commit === undefined ? {} : { commit: build.commit }),
    },
    sleep: async (ms) => await new Promise((resolve) => { setTimeout(resolve, ms); }),
    note,
    mutate: async (journalPaths, operationId, change) => {
      const next = await mutateApplyJournalLocked(journalPaths, operationId, change);
      note(`journal ${next.state}: ${next.phases.at(-1)?.name ?? "unknown"}`);
      return next;
    },
  });
  note(`outcome ${journal.outcome?.result ?? "none"}${journal.outcome?.detail === undefined ? "" : `: ${journal.outcome.detail}`}`);
  return journal.outcome?.result === "succeeded" ? 0 : 1;
}

if (process.argv[1] !== undefined && basename(process.argv[1]) === UPDATE_APPLY_RUNNER_ENTRY_FILE) {
  main(process.argv.slice(2))
    .then((code) => { if (code !== 0) process.exitCode = code; })
    .catch((error: unknown) => {
      process.stderr.write(`[error] Updater runner refused or failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}

/**
 * Phase 2: build in place, then end the operation (service cutover arrives in
 * phase 3). SIGTERM/SIGINT/SIGHUP (e.g. launchd booting the updater out)
 * abort the active child's process group; the step then fails and the journal
 * still ends deliberately.
 */
async function planRun(
  plan: import("./service/update/apply-plan.js").ApplyPlan,
  paths: import("./service/update/policy.js").UpdatePaths,
  homeDir: string,
  uid: number,
  note: (message: string) => void,
  mutate: (change: (journal: import("./service/update/apply-journal.js").ApplyJournal) => import("./service/update/apply-journal.js").ApplyJournal) => Promise<import("./service/update/apply-journal.js").ApplyJournal>,
): Promise<number> {
  const [
    { runPlannedApply }, { applyRosterFromInventory }, { createGitRunner, gitChildEnvironment }, { runBoundedProcess },
    { acquireFilesystemLifecycleLock }, { launchdPathsFor }, { collectUpdateInventory, createLaunchctlPrinter }, { defaultInventorySources },
  ] = await Promise.all([
    import("./service/update/apply-build.js"),
    import("./service/update/apply-preflight.js"),
    import("./service/update/git.js"),
    import("./service/update/bounded-process.js"),
    import("./service/launchd/launchd-lifecycle-lock.js"),
    import("./service/launchd/launchd.js"),
    import("./service/update/inventory.js"),
    import("./service/update/host-update.js"),
  ]);
  const stop = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    note(`received ${signal}; stopping the active step`);
    stop.abort();
  };
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  try {
    const logged = async (change: Parameters<typeof mutate>[0]) => {
      const next = await mutate(change);
      note(`journal ${next.state}: ${next.phases.at(-1)?.name ?? "unknown"}`);
      return next;
    };
    const final = await runPlannedApply({
      paths,
      plan,
      now: () => new Date(),
      homeDir,
      note,
      mutate: logged,
      signal: stop.signal,
      git: createGitRunner(plan.tools.git, gitChildEnvironment({}, homeDir), stop.signal),
      run: async (argv, options) => await runBoundedProcess(argv[0]!, argv.slice(1), options),
      roster: async () => {
        try {
          const inventory = await collectUpdateInventory(plan.controllerCli, {
            ...defaultInventorySources(homeDir, {}, uid),
            platform: process.platform, homeDir, uid, launchctl: createLaunchctlPrinter(undefined, stop.signal),
            includeHelperCapabilities: true, strict: true, signal: stop.signal,
          });
          const assessed = applyRosterFromInventory(inventory);
          return assessed.refusals.length > 0 ? assessed.refusals.map((refusal) => refusal.message).join(" ") : assessed.roster;
        } catch (error) {
          return `the service roster could not be re-read completely: ${errorText(error)}`;
        }
      },
      drain: async (label, timeoutMs) => {
        const release = await acquireFilesystemLifecycleLock({ label, paths: launchdPathsFor(label, homeDir) }, { purpose: "lifecycle", waitTimeoutMs: timeoutMs });
        if (release === undefined) return false;
        await release();
        return true;
      },
    });
    note(`outcome ${final.outcome?.result ?? "none"}`);
    return final.outcome?.result === "succeeded" ? 0 : 1;
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}
