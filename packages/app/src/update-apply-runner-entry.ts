#!/usr/bin/env node
// mono-agent-update-runner-capabilities: isolated-runtime-1
// This declaration must stay in the emitted entrypoint: admission reads it from
// the exact bytes the runner launch proof authenticates. `isolated-runtime-1`:
// this runner verifies itself inside `runtimes/update-runner`.

// Reserved one-shot updater runner. launchd starts it from a private plist
// (see service/update/apply-updater.ts); no user-facing command routes here
// yet. It verifies its own immutable closure before any heavy import, then
// authenticates itself as the job named by exactly one pending journal entry.

import { basename } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { UPDATE_APPLY_RUNNER_ENTRY_FILE } from "./service/update/apply-runner-entry-file.js";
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
    { makeLaunchctlRunner },
    { authenticateUpdaterRunner, mutateApplyJournalLocked },
    { withApplyPhase },
  ] = await Promise.all([
    import("@mono-agent/conversation/process-incarnation"),
    import("./service/launchd/launchd.js"),
    import("./service/update/apply-updater.js"),
    import("./service/update/apply-journal.js"),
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
  // The advisory progress file names this runner attempt (its `running` phase), so a resumed move never shows the last attempt's sub-steps.
  const attempt = running.phases.length - 1;
  const progressAttempt = { phase: attempt, at: running.phases[attempt]!.at };
  if (running.handoff !== undefined) {
    return await moveRun(running.handoff, paths, homeDir, uid, note, async (change) => await mutateApplyJournalLocked(paths, args.operationId, change), progressAttempt);
  }
  if (running.plan !== undefined) {
    return await planRun(running.plan, paths, homeDir, uid, note, async (change) => await mutateApplyJournalLocked(paths, args.operationId, change), progressAttempt);
  }
  // Every operation an admission writes carries its plan; one without (written
  // by an older build) ends deliberately without touching anything.
  const at = now().toISOString();
  await mutateApplyJournalLocked(paths, args.operationId, (journal) => withApplyPhase(journal, "terminal", at, {
    state: "terminal",
    outcome: { result: "failed", at, detail: "the operation has no apply plan; nothing was changed" },
  }));
  note("refused: the operation has no apply plan; nothing was changed");
  return 1;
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
 * Build in place, restart the selected services onto the attested build, then
 * end the operation. SIGTERM/SIGINT/SIGHUP (e.g. launchd booting the updater
 * out) abort the active build child's process group, or stop the cutover
 * after the in-flight restart; the journal still ends deliberately.
 */
async function planRun(
  plan: import("./service/update/apply-plan.js").ApplyPlan,
  paths: import("./service/update/policy.js").UpdatePaths,
  homeDir: string,
  uid: number,
  note: (message: string) => void,
  mutate: (change: (journal: import("./service/update/apply-journal.js").ApplyJournal) => import("./service/update/apply-journal.js").ApplyJournal) => Promise<import("./service/update/apply-journal.js").ApplyJournal>,
  progressAttempt: import("./service/update/apply-progress.js").ApplyProgressAttempt,
): Promise<number> {
  const [
    { runPlannedApply }, { applyRosterFromInventory }, { createGitRunner, gitChildEnvironment }, { runBoundedProcess },
    { acquireFilesystemLifecycleLock }, { launchdPathsFor }, { collectUpdateInventory, createLaunchctlPrinter }, { defaultInventorySources },
    { createApplyProgressReporter },
  ] = await Promise.all([
    import("./service/update/apply-build.js"),
    import("./service/update/apply-preflight.js"),
    import("./service/update/git.js"),
    import("./service/update/bounded-process.js"),
    import("./service/launchd/launchd-lifecycle-lock.js"),
    import("./service/launchd/launchd.js"),
    import("./service/update/inventory.js"),
    import("./service/update/host-update.js"),
    import("./service/update/apply-progress.js"),
  ]);
  const stop = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    note(`received ${signal}; stopping the active step`);
    stop.abort();
  };
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  const git = createGitRunner(plan.tools.git, gitChildEnvironment({}, homeDir), stop.signal);
  // Advisory sub-steps beside the journal (the console's progress view); best-effort, never authority.
  const progress = createApplyProgressReporter(paths, plan.operationId, progressAttempt);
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
      git,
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
      cutover: async () => await cutoverRun({ plan, paths, homeDir, uid, note, signal: stop.signal, git, mutate: logged, progress }),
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
    // Advisory: drop what is pending and never wait for a write in flight (the console stops reading it once the journal ends).
    progress.close();
    for (const signal of signals) process.off(signal, onSignal);
  }
}

/**
 * The move of an npm host's services to the managed clone (see
 * service/update/handoff-run.ts). This runner is the npm install's own
 * packaged runner; the clone it builds is only the candidate.
 */
async function moveRun(
  record: import("./service/update/handoff-plan.js").HandoffRecord,
  paths: import("./service/update/policy.js").UpdatePaths,
  homeDir: string,
  uid: number,
  note: (message: string) => void,
  mutate: (change: (journal: import("./service/update/apply-journal.js").ApplyJournal) => import("./service/update/apply-journal.js").ApplyJournal) => Promise<import("./service/update/apply-journal.js").ApplyJournal>,
  progressAttempt: import("./service/update/apply-progress.js").ApplyProgressAttempt,
): Promise<number> {
  const [{ runHandoff }, { commitHandoff }, { createGitRunner, gitChildEnvironment }, { runBoundedProcess }, { handoffTransferOrder }, { readUpdatePolicy }, { createApplyProgressReporter }] = await Promise.all([
    import("./service/update/handoff-run.js"),
    import("./service/update/handoff-commit.js"),
    import("./service/update/git.js"),
    import("./service/update/bounded-process.js"),
    import("./service/update/handoff-plan.js"),
    import("./service/update/policy.js"),
    import("./service/update/apply-progress.js"),
  ]);
  const stop = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    note(`received ${signal}; stopping the active step`);
    stop.abort();
  };
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  const { plan } = record;
  const git = createGitRunner(plan.tools.git, gitChildEnvironment({}, homeDir), stop.signal);
  const logged = async (change: Parameters<typeof mutate>[0]) => {
    const next = await mutate(change);
    note(`journal ${next.state}: ${next.phases.at(-1)?.name ?? "unknown"}`);
    return next;
  };
  const policy = await readUpdatePolicy(paths);
  const progress = createApplyProgressReporter(paths, plan.operationId, progressAttempt);
  try {
    const final = await runHandoff({
      paths, record, git, now: () => new Date(), note, signal: stop.signal, mutate: logged,
      nodeVersion: process.versions.node,
      ...(policy.kind === "valid" && policy.policy.trustedUpstreams !== undefined ? { trustedUpstreams: policy.policy.trustedUpstreams } : {}),
      run: async (argv, options) => await runBoundedProcess(argv[0]!, argv.slice(1), options),
      cutover: async ({ retry }) => {
        const { readApplyJournal } = await import("./service/update/apply-journal.js");
        const read = await readApplyJournal(paths);
        const build = read.kind === "valid" ? read.journal.handoff?.progress.build : undefined;
        if (build === undefined) return { ok: false, detail: "the move has no recorded build", restarted: 0 };
        const order = handoffTransferOrder(plan);
        return await cutoverRun({
          move: {
            operationId: plan.operationId,
            plan: { cohort: order, selection: { agents: "all", console: true }, managedElsewhere: plan.managedElsewhere, notRunning: plan.notRunning, ...(retry.length === 0 ? {} : { retry }) },
            candidateCli: plan.clone.cliPath,
            incumbentCli: plan.npm.cliPath,
            expectedBuild: { version: build.targetVersion, commit: plan.pins.mainCommit },
          },
          paths, homeDir, uid, note, signal: stop.signal, git, mutate: logged, progress,
        });
      },
      commit: async () => await commitHandoff({ paths, operationId: plan.operationId, now: () => new Date(), mode: "runner" }),
    });
    note(`outcome ${final.outcome?.result ?? final.state}`);
    return final.outcome?.result === "succeeded" ? 0 : 1;
  } finally {
    // Advisory: drop what is pending and never wait for a write in flight (the console stops reading it once the journal ends).
    progress.close();
    for (const signal of signals) process.off(signal, onSignal);
  }
}

/** Declared by a build whose lifecycle commands carry the managed clone's guard (launchd-maintenance-entry.ts). */
const MANAGED_CLONE_CAPABILITY = "managed-clone-guard-1";

/** A move leaves a service that is not loaded on the npm installation; the managed clone's CLI moves it when it starts it. */
const MOVE_NOT_RUNNING_DETAIL = "not loaded; not moved — it stays on the npm installation until the managed clone's CLI starts it";

/** A move's member that needs manual repair is repaired with the managed clone's CLI (npm's is refused on it until the commit). */
const MOVE_REPAIR_HINT = "Repair it on the host: restart it once with the managed clone's CLI "
  + "(`node \"$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js\" restart` from its folder, or `… web restart` for the console), "
  + "then run `mono-agent update` again to resume the move.";

type ServedBuild = import("./service/update/apply-runner.js").ServedConsoleBuild;

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** The in-process console replacement the Apply cutover runs last. */
async function consoleReplacementDeps(input: {
  readonly paths: import("./service/update/policy.js").UpdatePaths;
  readonly operationId: string;
  readonly runner: import("./service/launchd/launchd.js").LaunchctlRunner;
  readonly uid: number;
  readonly homeDir: string;
  readonly note: (message: string) => void;
  readonly expectedBuild: ServedBuild | undefined;
  readonly currentCliPath?: string;
  readonly ensureManagedRuntime?: import("./service/web/service.js").WebReplacementApplyPolicy["ensureManagedRuntime"];
  readonly verifyUnchanged?: import("./service/update/apply-runner.js").WebReplacementDeps["verifyUnchanged"];
  readonly lifecycleLockWaitMs?: number;
  readonly progress?: import("./service/update/apply-runner.js").WebReplacementDeps["progress"];
}): Promise<import("./service/update/apply-runner.js").WebReplacementDeps> {
  const [
    { readProcessIncarnation }, { WEB_LAUNCHD_LABEL, readLaunchdPlistArguments }, { mutateApplyJournalLocked }, { fetchConsoleServedBuild, loadedDefinitionEnvironment, definitionEnvironment },
    { readWebRecordBinding }, { startWebBackground }, { managedWebPaths }, { readOwnerPrivateLaunchdPlist },
  ] = await Promise.all([
    import("@mono-agent/conversation/process-incarnation"),
    import("./service/launchd/launchd.js"),
    import("./service/update/apply-updater.js"),
    import("./service/update/apply-runner.js"),
    import("./service/update/host-update.js"),
    import("./service/web/service.js"),
    import("./service/web/web-maintenance-paths.js"),
    import("./service/launchd/plist-files.js"),
  ]);
  const silent = { write: (): void => undefined };
  return {
    paths: input.paths,
    operationId: input.operationId,
    runner: input.runner,
    uid: input.uid,
    now: () => new Date(),
    readWebBinding: async () => {
      const binding = await readWebRecordBinding(input.homeDir);
      return binding?.host === undefined || binding.port === undefined ? undefined : { host: binding.host, port: binding.port };
    },
    loadedWebEnvironment: async () => {
      const printed = await input.runner(["print", `gui/${String(input.uid)}/${WEB_LAUNCHD_LABEL}`]);
      return printed.code === 0 ? loadedDefinitionEnvironment(printed.stdout, input.homeDir) : undefined;
    },
    onDiskWebEnvironment: async () => {
      try {
        const args = readLaunchdPlistArguments((await readOwnerPrivateLaunchdPlist(managedWebPaths(input.homeDir).launchd.plistPath)).contents);
        return args === undefined ? undefined : definitionEnvironment(args, input.homeDir);
      } catch {
        return undefined;
      }
    },
    restartWeb: async (options, policy) => await startWebBackground(options, { stdout: silent, stderr: silent }, true, policy),
    isAlive: processIsAlive,
    processStartedAt: async (pid) => (await readProcessIncarnation(pid))?.processStartId,
    fetchServedBuild: fetchConsoleServedBuild,
    expectedBuild: input.expectedBuild,
    sleep: async (ms) => await new Promise((resolve) => { setTimeout(resolve, ms); }),
    note: input.note,
    mutate: async (journalPaths, operationId, change) => {
      const next = await mutateApplyJournalLocked(journalPaths, operationId, change);
      input.note(`journal ${next.state}: ${next.phases.at(-1)?.name ?? "unknown"}`);
      return next;
    },
    ...(input.currentCliPath === undefined ? {} : { currentCliPath: input.currentCliPath }),
    ...(input.ensureManagedRuntime === undefined ? {} : { ensureManagedRuntime: input.ensureManagedRuntime }),
    ...(input.verifyUnchanged === undefined ? {} : { verifyUnchanged: input.verifyUnchanged }),
    ...(input.lifecycleLockWaitMs === undefined ? {} : { lifecycleLockWaitMs: input.lifecycleLockWaitMs }),
    ...(input.progress === undefined ? {} : { progress: input.progress }),
  };
}

/**
 * Phase 3: restart the selected services onto the attested build (see
 * service/update/apply-cutover.ts). Runs inside the build's hold.
 */
/** A move to the managed clone: the frozen cohort, the clone as candidate and new controller, the npm CLI as incumbent. */
interface MoveCutover {
  readonly operationId: string;
  readonly plan: import("./service/update/apply-cutover.js").CutoverPlan;
  readonly candidateCli: string;
  readonly incumbentCli: string;
  readonly expectedBuild: { readonly version: string; readonly commit: string };
}

async function cutoverRun(input: {
  readonly plan?: import("./service/update/apply-plan.js").ApplyPlan;
  readonly move?: MoveCutover;
  readonly paths: import("./service/update/policy.js").UpdatePaths;
  readonly homeDir: string;
  readonly uid: number;
  readonly note: (message: string) => void;
  readonly signal: AbortSignal;
  readonly git: import("./service/update/git.js").GitRunner;
  readonly mutate: (change: (journal: import("./service/update/apply-journal.js").ApplyJournal) => import("./service/update/apply-journal.js").ApplyJournal) => Promise<import("./service/update/apply-journal.js").ApplyJournal>;
  readonly progress?: import("./service/update/apply-progress.js").ApplyProgressSink;
}): Promise<import("./service/update/apply-cutover.js").CutoverResult> {
  const [
    { readProcessIncarnation }, { makeLaunchctlRunner, WEB_LAUNCHD_LABEL }, { probeLaunchdLabelStrict }, { fetchConsoleServedBuild, replaceWebConsole },
    { readWebRecordBinding, defaultInventorySources }, { packageVersionAt }, { runApplyCutover },
    { agentCutoverLifecycle, CUTOVER_LIFECYCLE_LOCK_WAIT_MS, memoiseManagedRuntime, serviceOwnershipReproof },
    { defaultBackgroundDeps }, { appBuildStampRefusal },
  ] = await Promise.all([
    import("@mono-agent/conversation/process-incarnation"),
    import("./service/launchd/launchd.js"),
    import("./service/update/apply-updater.js"),
    import("./service/update/apply-runner.js"),
    import("./service/update/host-update.js"),
    import("./service/update/check.js"),
    import("./service/update/apply-cutover.js"),
    import("./service/update/apply-cutover-lifecycle.js"),
    import("./service/background/deps.js"),
    import("./service/update/app-build-stamp.js"),
  ]);
  const [{ withWebLifecycleLock }, { managedWebPaths }, { createLaunchctlPrinter }] = await Promise.all([
    import("./service/web/service.js"),
    import("./service/web/web-maintenance-paths.js"),
    import("./service/update/inventory.js"),
  ]);
  const { note, move } = input;
  const plan = input.plan;
  let candidateCli: string;
  let expectedBuild: { readonly version: string; readonly commit: string };
  if (move !== undefined) {
    candidateCli = move.candidateCli;
    expectedBuild = move.expectedBuild;
  } else {
    const version = plan!.targetVersion ?? await packageVersionAt(input.git, plan!.checkoutPath, plan!.targetCommit);
    if (version === undefined) return { ok: false, detail: "the target's package version could not be read; no service was restarted", restarted: 0 };
    // The candidate is this install's own CLI inside the attested checkout.
    candidateCli = plan!.controllerCli;
    if (!candidateCli.startsWith(`${plan!.checkoutPath}/`)) {
      return { ok: false, detail: "the install's CLI is not inside the attested checkout; no service was restarted", restarted: 0 };
    }
    expectedBuild = { version, commit: plan!.targetCommit };
  }
  const operationId = move?.operationId ?? plan!.operationId;
  // Before the first stop: the candidate itself, and every closure staged from
  // it, must report exactly the target build (version, commit, clean).
  const candidateStamp = appBuildStampRefusal(candidateCli, expectedBuild);
  if (candidateStamp !== undefined) {
    return { ok: false, detail: `the built app ${candidateStamp}; no service was restarted. Run \`pnpm run build\` in the checkout, then \`mono-agent update\` again`, restarted: 0 };
  }
  const runner = makeLaunchctlRunner();
  const processStartedAt = async (pid: number) => (await readProcessIncarnation(pid))?.processStartId;
  const background = defaultBackgroundDeps();
  const stage = memoiseManagedRuntime(async (stageInput) => {
    const staged = await background.ensureManagedRuntime(stageInput);
    const refusal = appBuildStampRefusal(staged.cliPath, expectedBuild);
    if (refusal !== undefined) throw new Error(`the staged runtime ${refusal}`);
    return staged;
  });
  const sources = defaultInventorySources(input.homeDir, {}, input.uid);
  const reproofInput = {
    homeDir: input.homeDir, uid: input.uid, launchctl: createLaunchctlPrinter(undefined, input.signal),
    webRecord: async () => await readWebRecordBinding(input.homeDir),
  };
  // Ownership after the build, by the roster's own rules against the plan's
  // controller CLI: another install may have restarted a service meanwhile.
  // A move's frozen cohort may be controlled by either recorded controller:
  // the npm install (not moved yet) or the clone (moved by an earlier attempt).
  const byClone = move === undefined ? undefined : serviceOwnershipReproof(move.candidateCli, reproofInput);
  // A move's incumbent is frozen in its plan: uninstalling or upgrading npm mid-move strands nothing.
  const byIncumbent = serviceOwnershipReproof(move?.incumbentCli ?? plan!.controllerCli, reproofInput, { frozen: move !== undefined });
  const verifyOwned: typeof byIncumbent = byClone === undefined ? byIncumbent : async (label) => {
    const moved = await byClone(label);
    return moved === undefined ? undefined : await byIncumbent(label);
  };
  const agentLifecycle = agentCutoverLifecycle({
    homeDir: input.homeDir, uid: input.uid, runner, candidateCli,
    backgroundDeps: { ...background, ensureManagedRuntime: stage },
    globalSources: async () => await sources.traceSources?.(),
    processStartedAt, note, verifyOwned,
    // A move's candidate must declare the managed clone's controls in the closure it stages.
    ...(move === undefined ? {} : { requireCapability: MANAGED_CLONE_CAPABILITY }),
  });
  // A move: the target build alone is not "on target"; the clone must also be its controller.
  const lifecycle: typeof agentLifecycle = byClone === undefined ? agentLifecycle : {
    ...agentLifecycle,
    inspectAgent: async (label) => {
      const state = await agentLifecycle.inspectAgent(label);
      if (state.state !== "running" || state.build === undefined || await byClone(label) === undefined) return state;
      const { build: _build, ...rest } = state;
      return rest;
    },
  };
  // What "the console the update planned" means: its launchd state, loaded arguments and service record.
  const consoleIdentity = async (): Promise<string> => {
    const printed = await runner(["print", `gui/${String(input.uid)}/${WEB_LAUNCHD_LABEL}`]);
    const args = printed.code === 0 ? /\targuments = \{\n([\s\S]*?)\n\t\}/u.exec(printed.stdout)?.[1] ?? "unparsed" : `exit ${String(printed.code)}`;
    return JSON.stringify([printed.code === 0, args, await readWebRecordBinding(input.homeDir) ?? null]);
  };
  let plannedConsole: string | undefined;
  const consoleDeps = await consoleReplacementDeps({
    paths: input.paths, operationId, runner, uid: input.uid, homeDir: input.homeDir, note,
    expectedBuild: { ...expectedBuild, sourceState: "clean" }, currentCliPath: candidateCli, ensureManagedRuntime: stage,
    // Immediately before the stop, under the web lifecycle lock: the same owner and the same evidence.
    verifyUnchanged: async () => {
      const owner = await verifyOwned(WEB_LAUNCHD_LABEL);
      if (owner?.kind === "unprovable") return { unprovable: owner.detail };
      return owner?.detail ?? (plannedConsole !== undefined && await consoleIdentity() === plannedConsole
        ? undefined : "its loaded definition or service record changed since the update planned it");
    },
    lifecycleLockWaitMs: CUTOVER_LIFECYCLE_LOCK_WAIT_MS,
    ...(input.progress === undefined ? {} : { progress: (step) => { input.progress!.service(WEB_LAUNCHD_LABEL, step); } }),
  });
  return await runApplyCutover({
    plan: move?.plan ?? plan!, expectedBuild, now: () => new Date(), mutate: input.mutate, note, signal: input.signal,
    ...(input.progress === undefined ? {} : { progress: input.progress }),
    ...(move === undefined ? {} : { notRunningDetail: MOVE_NOT_RUNNING_DETAIL, alwaysStage: true, repairHint: MOVE_REPAIR_HINT }),
    ...lifecycle,
    processStartedAt,
    isAlive: processIsAlive,
    // Read under the web lifecycle lock (the console's helper holds it across
    // its bootout → bootstrap); a console that still looks absent is re-read once.
    inspectConsole: async () => await withWebLifecycleLock(managedWebPaths(input.homeDir), CUTOVER_LIFECYCLE_LOCK_WAIT_MS, async () => {
      let probe = await probeLaunchdLabelStrict(runner, WEB_LAUNCHD_LABEL, input.uid);
      if (probe.state === "absent") {
        await new Promise((resolve) => { setTimeout(resolve, 1_000); });
        probe = await probeLaunchdLabelStrict(runner, WEB_LAUNCHD_LABEL, input.uid);
      }
      if (probe.state === "unknown") return { state: "unknown" as const, detail: probe.detail };
      if (probe.state === "absent") {
        // A console an earlier update left down is started again only if it is
        // still exactly this (re-proved owned at the start, under the lock).
        plannedConsole = await consoleIdentity();
        return { state: "not-running" as const };
      }
      // After the build, under the lock: still this install's console (re-proved
      // against the plan's controller CLI), then the evidence the replacement compares.
      const owner = await verifyOwned(WEB_LAUNCHD_LABEL);
      if (owner?.kind === "elsewhere") return { state: "changed" as const, detail: owner.detail };
      // Unprovable is a cutover preflight failure (nothing stopped), never "changed".
      if (owner !== undefined) return { state: "unknown" as const, detail: owner.detail };
      const binding = await readWebRecordBinding(input.homeDir);
      const served = binding?.host === undefined || binding.port === undefined || probe.pid === undefined
        ? undefined : await fetchConsoleServedBuild(binding.host, binding.port);
      plannedConsole = await consoleIdentity();
      // On target needs clean target provenance, not only the commit (and, for a move, the clone as its controller).
      const controlled = byClone === undefined || await byClone(WEB_LAUNCHD_LABEL) === undefined;
      return { state: "running" as const, onTarget: controlled && served?.commit === expectedBuild.commit && served.version === expectedBuild.version && served.sourceState === "clean" };
    }) ?? { state: "unknown", detail: "its lifecycle lock stayed held (a recovery pass or another web lifecycle command is running)" },
    replaceConsole: async (options) => await replaceWebConsole(move === undefined ? consoleDeps : { ...consoleDeps, repairHint: MOVE_REPAIR_HINT }, options),
  });
}
