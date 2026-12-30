import { randomBytes } from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  changeUpdatePolicy,
  defaultHostUpdateEnvironment,
  readHostUpdateStatus,
  runHostUpdateCheck,
} from "../../service/update/host-update.js";
import type { HostUpdateEnvironment } from "../../service/update/host-update.js";
import { applyRetryLabels, buildFailureEffect, buildFailureRecovery, readApplyJournal, summarizeApplyJournal } from "../../service/update/apply-journal.js";
import { defaultLiveBuildProbes } from "../../service/update/apply-live-build-probes.js";
import { scrubCredentials } from "../../service/update/diagnostic-scrub.js";
import type { ApplyJournal, ApplyOperationSummary } from "../../service/update/apply-journal.js";
import { applyHasNothingToDo, forecastServices } from "../../service/update/apply-preflight.js";
import type { ApplyPreflightInput, ApplyRefusal, ApplySelectionRequest, ForecastInput, ServiceForecast } from "../../service/update/apply-preflight.js";
import type { ReadinessOptions } from "../../service/update/readiness.js";
import { PUBLIC_BLOCKERS, refusalServices } from "../../service/update/readiness-messages.js";
import { runUpdatePreflight } from "../../service/update/handoff-preflight.js";
import type { UpdatePreflightResult } from "../../service/update/handoff-preflight.js";
import type { ApplyPlan } from "../../service/update/apply-plan.js";
import { handoffRevision } from "../../service/update/handoff-plan.js";
import type { HandoffPlan } from "../../service/update/handoff-plan.js";
import { MANAGED_CLONE_COMMAND } from "../../service/update/managed-clone.js";
import type { AdmissionResult } from "../../service/update/apply-updater.js";
import { terminateActiveProcessGroups } from "../../service/update/bounded-process.js";
import { runnerSourceRefusal } from "../../service/update/install.js";
import { SYSTEMD_APPLY_UNSUPPORTED_MESSAGE } from "../../service/update/inventory-systemd.js";
import { ensurePrivateUpdatesDirectory, readUpdatePolicy, updatePaths, UpdateLockBusyError, withUpdateLock } from "../../service/update/policy.js";
import { UPDATE_CHANNELS } from "../../service/update/types.js";
import type { HostUpdateReport, UpdateChannel, UpdateCheckError, UpdateReadinessBlocker } from "../../service/update/types.js";

export const UPDATE_USAGE = `Usage: mono-agent update [--agent <name>]... [--console] [--channel <stable|nightly>] [--json]
       mono-agent update status [--channel <stable|nightly>] [--json]

  update          Build the channel target in this checkout (if needed), then restart every
                  owned running agent and finally the web console onto it. Busy agents are
                  interrupted. --agent (repeatable) and --console restart only those services.
  update status   Check the channel (paced; at most one fetch per interval) and show the
                  install, target, availability and each service's running build.
  --channel       Select and remember the update channel first.
`;

/** Retired verbs: a clear pointer instead of an alias. */
const RETIRED: Readonly<Record<string, string>> = {
  check: "`update check` is now part of `mono-agent update status`.",
  apply: "`update apply` is now `mono-agent update`.",
  channel: "`update channel` is now `--channel <stable|nightly>` on `mono-agent update status` or `mono-agent update`.",
  "console-apply": "`update console-apply` was removed. Console-started updates are on by default (Settings → Console → Updates); set `\"allowConsoleApply\": false` in ~/.mono-agent/updates/policy.json to opt out.",
  "auto-check": "`update auto-check` was removed: opt out of background checks with `\"autoCheck\": false` in ~/.mono-agent/updates/policy.json.",
};

type UpdateInvocation =
  | { readonly action: "help" }
  | { readonly action: "status"; readonly channel?: UpdateChannel; readonly json: boolean }
  | { readonly action: "apply"; readonly channel?: UpdateChannel; readonly selection: ApplySelectionRequest; readonly json: boolean };

export function parseUpdateArgs(argv: readonly string[]): UpdateInvocation {
  const positionals: string[] = [];
  const agents: string[] = [];
  let json = false;
  let console = false;
  let channel: UpdateChannel | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") return { action: "help" };
    if (token === "--json") json = true;
    else if (token === "--console") console = true;
    else if (token === "--agent" || token === "--channel") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) throw new Error(`\`${token}\` requires a value.`);
      index += 1;
      if (token === "--agent") agents.push(value);
      else if ((UPDATE_CHANNELS as readonly string[]).includes(value)) channel = value as UpdateChannel;
      else throw new Error("`--channel` requires stable or nightly.");
    } else if (token.startsWith("-")) throw new Error(`Unsupported update argument: ${token}`);
    else positionals.push(token);
  }
  const [action, ...extra] = positionals;
  if (action !== undefined && RETIRED[action] !== undefined) throw new Error(RETIRED[action]);
  if (action !== undefined && action !== "status") throw new Error(`Unknown update subcommand \`${action}\`.`);
  if (extra.length > 0) throw new Error("Too many update arguments.");
  if (action === "status") {
    if (agents.length > 0 || console) throw new Error("`--agent` and `--console` select services to restart; they apply only to `mono-agent update`.");
    return { action: "status", ...(channel === undefined ? {} : { channel }), json };
  }
  const selection: ApplySelectionRequest = agents.length === 0 && !console ? { agents: "all", console: true } : { agents, console };
  return { action: "apply", ...(channel === undefined ? {} : { channel }), selection, json };
}

/**
 * Git children run in their own process groups (so a deadline can end the
 * whole transport), which also detaches them from the terminal's Ctrl-C.
 * Forward SIGINT/SIGTERM to those groups while a check runs; the exit sweep
 * itself is registered by bounded-process on first spawn.
 */
async function withChildGroupForwarding<T>(operation: () => Promise<T>): Promise<T> {
  const onSignal = (signal: NodeJS.Signals): void => {
    terminateActiveProcessGroups();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await operation();
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/** Test seams for the apply path; production uses the real preflight, submission and journal follow. */
export interface UpdateApplySeams {
  /** Reconcile an updater that ended without finishing (default: launchd-proven, under the operation lock). */
  readonly reconcile?: (env: HostUpdateEnvironment) => Promise<void>;
  /** Admit a first move to the managed clone, or resume an interrupted one. */
  readonly submitMove?: (env: HostUpdateEnvironment, move: MoveAdmission) => Promise<AdmissionResult>;
  /** Live running-build probes for the forecast (default: console bootstrap, agents' own registries). */
  readonly probes?: (env: HostUpdateEnvironment) => ReturnType<typeof defaultLiveBuildProbes>;
  readonly preflight?: (input: ApplyPreflightInput) => Promise<UpdatePreflightResult>;
  readonly submit?: (env: HostUpdateEnvironment, plan: ApplyPlan) => Promise<AdmissionResult>;
  readonly follow?: (env: HostUpdateEnvironment, operationId: string, write: (text: string) => void) => Promise<ApplyJournal | undefined>;
  /** `update status` readiness seams (GUI session, disk, tools). */
  readonly readiness?: ReadinessOptions;
}

export async function runUpdateCommand(
  argv: readonly string[],
  environment?: HostUpdateEnvironment,
  write: (text: string) => void = (text) => { process.stdout.write(text); },
  seams: UpdateApplySeams = {},
): Promise<number> {
  let invocation: UpdateInvocation;
  try {
    invocation = parseUpdateArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (argv.includes("--json")) write(`${JSON.stringify({ ok: false, code: "update_usage", message })}\n`);
    else write(`${message}\n${UPDATE_USAGE}`);
    return 2;
  }
  if (invocation.action === "help") {
    write(UPDATE_USAGE);
    return 0;
  }
  const env = environment ?? await defaultHostUpdateEnvironment();
  if (invocation.action === "status") return await withChildGroupForwarding(async () => await executeStatus(invocation, env, write, seams));
  // Preflight fetches (process groups); after submission the updater is independent of this process.
  return await executeApply(invocation, env, write, seams);
}

async function selectChannel(env: HostUpdateEnvironment, channel: UpdateChannel, write: (text: string) => void, json: boolean): Promise<boolean> {
  try {
    const change = await changeUpdatePolicy(env, { channel });
    if (!json && change.previousChannel !== channel) {
      write(terminalSafe(`Update channel: ${channel}${change.previousChannel === null ? "" : ` (was ${change.previousChannel})`}.\n`)
        + (change.policy.sourceKind === "npm-install" && channel === "nightly"
          ? "On nightly, `mono-agent update` moves this npm installation's running services to the managed clone at ~/.mono-agent/updates/source/repo.\n"
          : change.policy.sourceKind === "npm-install" ? "Stable is check-only for an npm installation; install stable updates with npm.\n" : ""));
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    write(json ? `${JSON.stringify({ ok: false, code: "update_policy_failed", message })}\n` : terminalSafe(`${message}\n`));
    return false;
  }
}

async function defaultReconcile(env: HostUpdateEnvironment): Promise<void> {
  if (env.platform !== "darwin") return;
  const [{ reconcileEndedUpdater }, { makeLaunchctlRunner }] = await Promise.all([
    import("../../service/update/apply-updater.js"),
    import("../../service/launchd/launchd.js"),
  ]);
  // A refusal (live or unknown updater, a hold naming another operation) is
  // left for the preflight to report; nothing else is touched.
  await reconcileEndedUpdater({ paths: updatePaths(env.homeDir), runner: makeLaunchctlRunner(), uid: env.uid, now: env.now });
}

const FORECAST_TEXT: Readonly<Record<ServiceForecast["forecast"], string>> = {
  "will-restart": "will restart",
  "on-target": "on target",
  "not-running": "not running (not started; uses the new build when next started)",
  "managed-elsewhere": "managed elsewhere (not touched)",
};

/** The read-only plan view: what `mono-agent update` would do to each service for the checked target. */
async function statusForecast(report: HostUpdateReport, env: HostUpdateEnvironment, probes: ReturnType<typeof defaultLiveBuildProbes>): Promise<readonly ServiceForecast[] | undefined> {
  const targetCommit = report.status.target?.commit;
  if (targetCommit === undefined || report.status.inventory !== "launchd") return undefined;
  const services: ForecastInput[] = report.status.services.flatMap((service) => {
    const label = report.detail.services.find((entry) => entry.id === service.id)?.label;
    return label === undefined ? [] : [{ label, kind: service.kind, ownership: service.ownership, loaded: service.loaded, runningBuild: service.runningBuild }];
  });
  const targetVersion = report.status.target?.channel === "stable" ? report.status.target.version : undefined;
  return await forecastServices({
    targetCommit, services, retry: applyRetryLabels(await readApplyJournal(updatePaths(env.homeDir))),
    ...(targetVersion === undefined ? {} : { targetVersion }),
    ...(probes.agentBuild === undefined ? {} : { agentBuild: probes.agentBuild }),
    ...(probes.consoleBuild === undefined ? {} : { consoleBuild: probes.consoleBuild }),
  });
}

function renderForecast(forecast: readonly ServiceForecast[] | undefined): string {
  if (forecast === undefined) return "";
  if (forecast.length === 0) return "If you run `mono-agent update` now: no managed services.\n";
  return ["If you run `mono-agent update` now (agents in this order, the console last):",
    ...forecast.map((entry) => `  ${displayLabel(entry.label)}: ${FORECAST_TEXT[entry.forecast]}`)].join("\n") + "\n";
}

async function executeStatus(
  invocation: Extract<UpdateInvocation, { action: "status" }>,
  env: HostUpdateEnvironment,
  write: (text: string) => void,
  seams: UpdateApplySeams,
): Promise<number> {
  if (invocation.channel !== undefined && !await selectChannel(env, invocation.channel, write, invocation.json)) return 1;
  // The status performs the (paced) check itself: inside the host-wide minimum interval nothing is fetched.
  let checkError: { readonly code: string; readonly message: string; readonly detail?: string } | null = null;
  try {
    const outcome = await runHostUpdateCheck(env, { trigger: "manual" });
    if (outcome.error !== null && outcome.error.code !== "recently_checked") {
      checkError = { code: outcome.error.code, message: outcome.error.message, ...(outcome.errorDetail === null ? {} : { detail: outcome.errorDetail }) };
    }
  } catch (error) {
    checkError = { code: "check_unavailable", message: error instanceof Error ? error.message : String(error) };
  }
  // Readiness: every blocker `mono-agent update` would refuse with, from the same read-only checks (no fetch, no write).
  const report = await readHostUpdateStatus(env, { includeUpdateGuard: true, readiness: seams.readiness ?? {} });
  // Read only: a missing or unsafe journal is reported, never created or repaired.
  const applyOperation = summarizeApplyJournal(await readApplyJournal(updatePaths(env.homeDir)));
  const forecast = await statusForecast(report, env, (seams.probes ?? defaultLiveBuildProbes)(env));
  write(invocation.json
    ? `${JSON.stringify({ ok: true, operation: "status", checkError, ...report, applyOperation, ...(forecast === undefined ? {} : { forecast }) })}\n`
    : (checkError === null ? "" : terminalSafe(`Update check failed: ${checkError.message}${checkError.detail === undefined ? "" : ` (${checkError.detail})`}\n`))
      + renderUpdateReport(report) + terminalSafe(renderForecast(forecast)) + terminalSafe(renderApplyOperation(applyOperation)));
  return 0;
}

async function executeApply(
  invocation: Extract<UpdateInvocation, { action: "apply" }>,
  env: HostUpdateEnvironment,
  write: (text: string) => void,
  seams: UpdateApplySeams,
): Promise<number> {
  const say = (text: string): void => { if (!invocation.json) write(terminalSafe(text)); };
  if (env.platform === "linux") {
    const refusal: ApplyRefusal = {
      code: "systemd-apply-unsupported",
      message: SYSTEMD_APPLY_UNSUPPORTED_MESSAGE,
    };
    if (invocation.json) write(`${JSON.stringify({ ok: false, operation: "update", refusals: [jsonRefusal(refusal)] })}\n`);
    else say(`Nothing was changed. The update cannot start:\n${renderBlockers([cliBlocker(refusal)])}`);
    return 1;
  }
  // `--channel` selects and remembers the channel; an install that was never
  // enrolled is enrolled with its default channel. A policy for another
  // install is never silently re-enrolled (the preflight refuses it).
  if (invocation.channel !== undefined) {
    if (!await selectChannel(env, invocation.channel, write, invocation.json)) return 1;
  } else if (env.platform === "darwin" && (await readUpdatePolicy(updatePaths(env.homeDir))).kind === "absent") {
    try { await changeUpdatePolicy(env, {}, { onlyIfAbsent: true }); } catch { /* the preflight reports the install */ }
  }
  // An updater that ended without finishing (launchd proves it) is reconciled
  // first, so its hold and unfinished journal do not refuse this update.
  await (seams.reconcile ?? defaultReconcile)(env).catch(() => undefined);
  // An interrupted move to the managed clone: the plain command resumes it; anything else is refused.
  const pending = await readApplyJournal(updatePaths(env.homeDir));
  if (pending.kind === "valid" && pending.journal.state === "resumable" && pending.journal.handoff !== undefined) {
    if (invocation.selection.agents !== "all" || !invocation.selection.console || invocation.channel === "stable") {
      const message = "Resume the interrupted move before starting a different update: run `mono-agent update` without --agent, --console or --channel stable.";
      if (invocation.json) write(`${JSON.stringify({ ok: false, operation: "update", refusals: [{ code: "handoff-recovery-required", message }] })}\n`);
      else say(`Nothing was changed. ${message}\n`);
      return 1;
    }
    const journal = pending.journal;
    say(`Resuming the interrupted move ${journal.operationId} to the managed clone (target origin/main ${journal.target!.commit.slice(0, 12)}).\n`);
    return await runMove(env, { kind: "resume", operationId: journal.operationId, revision: handoffRevision(journal), plan: journal.handoff!.plan }, invocation, write, seams);
  }
  const operationId = `op-${randomBytes(8).toString("hex")}`;
  const probes = (seams.probes ?? defaultLiveBuildProbes)(env);
  const preflight = await withChildGroupForwarding(async () => await (seams.preflight ?? runUpdatePreflight)({
    env, operationId, selection: invocation.selection,
    ...(probes.consoleBuild === undefined ? {} : { consoleBuild: probes.consoleBuild }),
    ...(probes.agentBuild === undefined ? {} : { agentBuild: probes.agentBuild }),
  }));
  if (preflight.kind === "refused") {
    if (invocation.json) write(`${JSON.stringify({ ok: false, operation: "update", refusals: preflight.refusals.map(jsonRefusal) })}\n`);
    else say(`Nothing was changed. The update cannot start:\n${renderBlockers(preflight.refusals.map(cliBlocker))}`);
    return 1;
  }
  if (preflight.kind === "handoff") {
    const move = preflight.plan;
    say(`Target: origin/main ${move.pins.mainCommit.slice(0, 12)} (nightly), verified against the installed release v${move.pins.installedVersion} before anything is built.\n`);
    say("First move: the updater creates and builds the managed clone at ~/.mono-agent/updates/source/repo (about 4 GiB; the fetch and build can take 10–30 minutes) before anything stops.\n");
    say(preflight.restart.length === 0 ? "Restart: none of this install's services is running; the clone becomes this host's install.\n"
      : `Then, in order (busy agents are interrupted), each moves to the clone: ${preflight.restart.map(displayLabel).join(", ")}\n`);
    say("Services that are not running, or that another install controls, are left alone. Your npm installation and PATH are not changed.\n");
    return await runMove(env, { kind: "new", plan: move }, invocation, write, seams);
  }
  const { plan } = preflight;
  const target = `${plan.channel === "stable" ? `v${plan.targetVersion ?? "?"}` : "origin/main"} ${plan.targetCommit.slice(0, 12)}`;
  if (applyHasNothingToDo(preflight)) {
    if (invocation.json) write(`${JSON.stringify({ ok: true, operation: "update", result: "nothing-to-do", target: { channel: plan.channel, commit: plan.targetCommit } })}\n`);
    else say(`Nothing to do: ${target} is built and every selected running service already runs it.\n`);
    return 0;
  }
  say(`Target: ${target}${preflight.kind === "already-built" ? " (already built)" : ` (will build in ${plan.checkoutPath})`}\n`);
  if (plan.reattachMain !== undefined) say("Branch: the managed clone moves from its detached release onto local `main` at the target.\n");
  if (preflight.pnpm !== undefined) say(PNPM_FORECAST_TEXT[preflight.pnpm.source](preflight.pnpm.version));
  say(preflight.restart.length === 0 ? "Restart: none of the selected services is running.\n"
    : `Restart, in order (busy agents are interrupted): ${preflight.restart.map(displayLabel).join(", ")}\n`);
  if (preflight.onTarget.length > 0) say(`Already on the target: ${preflight.onTarget.map(displayLabel).join(", ")}\n`);
  const submitted = await (seams.submit ?? submitUpdate)(env, plan);
  if (submitted.kind !== "submitted") {
    const detail = submitted.kind === "ambiguous" ? `the updater job may or may not have started (${submitted.detail}); check \`mono-agent update status\`` : submitted.detail;
    if (invocation.json) write(`${JSON.stringify({ ok: false, operation: "update", code: submitted.kind === "refused" ? submitted.reason : "ambiguous", message: detail })}\n`);
    else say(`The update could not be started: ${detail}\n`);
    return 1;
  }
  say(`Started update ${operationId} in the background; it continues if this command is interrupted.\n`);
  const final = await (seams.follow ?? followUpdate)(env, operationId, say);
  if (invocation.json) {
    write(`${JSON.stringify({ ok: final?.outcome?.result === "succeeded", operation: "update", operationId, applyOperation: summarizeApplyJournal(final === undefined ? { kind: "absent" } : { kind: "valid", journal: final }) })}\n`);
  }
  return final?.outcome?.result === "succeeded" ? 0 : 1;
}

/** Which pnpm the build runs; "install" is only announced here, the updater installs it. */
const PNPM_FORECAST_TEXT: Readonly<Record<"host" | "private" | "install", (version: string) => string>> = {
  host: (version) => `Build tool: pnpm ${version}, installed on this host.\n`,
  private: (version) => `Build tool: pnpm ${version}, the updater's verified private copy.\n`,
  install: (version) => `Build tool: the updater will install pnpm ${version} privately before the build (from the npm registry this account uses, checked against the target's pinned sha512).\n`,
};

function displayLabel(label: string): string {
  if (label === "com.mono-agent-web" || label.startsWith("com.mono-agent-web.")) return "web console";
  return label.replace(/^com\.mono-agent\./u, "").replace(/-[0-9a-f]{8}$/u, "");
}

export type MoveAdmission =
  | { readonly kind: "new"; readonly plan: HandoffPlan }
  | { readonly kind: "resume"; readonly operationId: string; readonly revision: string; readonly plan: HandoffPlan };

/** Admit (or resume) a move, follow it, and on success name the clone's CLI. */
async function runMove(
  env: HostUpdateEnvironment,
  move: MoveAdmission,
  invocation: Extract<UpdateInvocation, { action: "apply" }>,
  write: (text: string) => void,
  seams: UpdateApplySeams,
): Promise<number> {
  const say = (text: string): void => { if (!invocation.json) write(terminalSafe(text)); };
  const operationId = move.kind === "new" ? move.plan.operationId : move.operationId;
  const submitted = await (seams.submitMove ?? submitMove)(env, move);
  if (submitted.kind !== "submitted") {
    const detail = submitted.kind === "ambiguous" ? `the updater job may or may not have started (${submitted.detail}); check \`mono-agent update status\`` : submitted.detail;
    if (invocation.json) write(`${JSON.stringify({ ok: false, operation: "update", code: submitted.kind === "refused" ? submitted.reason : "ambiguous", message: detail })}\n`);
    else say(`The move could not be started: ${detail}\n`);
    return 1;
  }
  say(`Started move ${operationId} in the background; it continues if this command is interrupted.\n`);
  const final = await (seams.follow ?? followUpdate)(env, operationId, say);
  const ok = final?.outcome?.result === "succeeded";
  if (ok) say(`This host's services now run from the managed clone. Use \`${MANAGED_CLONE_COMMAND}\` followed by the command (for example \`update status\`); \`mono-agent\` on your PATH stays the npm installation.\n`);
  else if (final?.state === "resumable") {
    const repair = final.services.filter((service) => service.state === "needs-repair");
    for (const service of repair) say(`${displayLabel(service.label)} needs manual repair: ${scrubCredentials(service.detail ?? "its definitions changed while the move had it stopped")}\n`);
    say(repair.length > 0
      ? "The move cannot finish until the services above are repaired; then run `mono-agent update` again to resume it.\n"
      : "The move was interrupted after it began moving services. Run `mono-agent update` again to resume it.\n");
  }
  if (invocation.json) {
    write(`${JSON.stringify({ ok, operation: "update", operationId, applyOperation: summarizeApplyJournal(final === undefined ? { kind: "absent" } : { kind: "valid", journal: final }) })}\n`);
  }
  return ok ? 0 : 1;
}

/**
 * The first runner is the npm install's packaged runner (never the fetched
 * checkout); a resume relaunches that same recorded, re-verified closure.
 * Admission takes the policy lock, then the operation lock, and re-proves
 * the npm enrollment, nightly and the pinned endpoint under them.
 */
async function submitMove(env: HostUpdateEnvironment, move: MoveAdmission): Promise<AdmissionResult> {
  const [{ admitUpdaterJob }, { materializeRunnerLaunch, UpdateRunnerIncompatibleError, verifyRunnerLaunch }, { makeLaunchctlRunner }] = await Promise.all([
    import("../../service/update/apply-updater.js"),
    import("../../service/update/apply-runner-launch.js"),
    import("../../service/launchd/launchd.js"),
  ]);
  let launch: Awaited<ReturnType<typeof materializeRunnerLaunch>> | undefined;
  try {
    launch = move.kind === "new" ? await materializeRunnerLaunch({ currentCliPath: move.plan.npm.cliPath }) : undefined;
  } catch (error) {
    // Before admission: nothing is journaled or submitted.
    if (error instanceof UpdateRunnerIncompatibleError) return { kind: "refused", reason: "submission-failed", detail: error.message };
    throw error;
  }
  const paths = updatePaths(env.homeDir);
  const base = { paths, runner: makeLaunchctlRunner(), uid: env.uid, now: env.now, checkoutPath: move.plan.clone.repo, policyLocked: true };
  await ensurePrivateUpdatesDirectory(paths);
  try {
    return await withUpdateLock(paths.policyLockPath, "The update policy", async () => (move.kind === "new"
      ? await admitUpdaterJob({ ...base, launch: launch!, operationId: move.plan.operationId, handoff: move.plan })
      : await admitUpdaterJob({
        ...base, operationId: move.operationId, resume: { revision: move.revision },
        verifyRunner: async (runner) => { await verifyRunnerLaunch({ currentEntrypointPath: runner.entryPath, launchProof: runner.launchProof }); },
      })));
  } catch (error) {
    if (error instanceof UpdateLockBusyError) return { kind: "refused", reason: "busy", detail: error.message };
    throw error;
  }
}

/** Materialize the runner closure from this install's attested build and admit the one-shot updater job. */
async function submitUpdate(env: HostUpdateEnvironment, plan: ApplyPlan): Promise<AdmissionResult> {
  const refusal = await runnerSourceRefusal(plan.checkoutPath);
  if (refusal !== undefined) return { kind: "refused", reason: "submission-failed", detail: refusal.detail };
  const [{ admitUpdaterJob }, { materializeRunnerLaunch, UpdateRunnerIncompatibleError }, { makeLaunchctlRunner }] = await Promise.all([
    import("../../service/update/apply-updater.js"),
    import("../../service/update/apply-runner-launch.js"),
    import("../../service/launchd/launchd.js"),
  ]);
  const cliPath = fileURLToPath(new URL("../../cli.js", import.meta.url));
  let launch: Awaited<ReturnType<typeof materializeRunnerLaunch>>;
  try {
    launch = await materializeRunnerLaunch({ currentCliPath: cliPath });
  } catch (error) {
    // Before admission: nothing is journaled or submitted.
    if (error instanceof UpdateRunnerIncompatibleError) return { kind: "refused", reason: "submission-failed", detail: error.message };
    throw error;
  }
  return await admitUpdaterJob({
    paths: updatePaths(env.homeDir), runner: makeLaunchctlRunner(), uid: env.uid, now: env.now,
    operationId: plan.operationId, checkoutPath: plan.checkoutPath, launch, plan,
  });
}

/** Bounded by the build and restart budgets: install 15 min + build 20 min + restarts. */
const FOLLOW_LIMIT_MS = 60 * 60_000;
const FOLLOW_POLL_MS = 1_000;

/** Print journal progress until the operation is terminal; Ctrl-C only stops following. */
async function followUpdate(env: HostUpdateEnvironment, operationId: string, say: (text: string) => void): Promise<ApplyJournal | undefined> {
  const paths = updatePaths(env.homeDir);
  const seen = new Map<string, string>();
  let phases = 0;
  let detached = false;
  const onSignal = (): void => { detached = true; };
  process.once("SIGINT", onSignal);
  try {
    const deadline = Date.now() + FOLLOW_LIMIT_MS;
    let last: ApplyJournal | undefined;
    while (!detached && Date.now() < deadline) {
      const read = await readApplyJournal(paths);
      if (read.kind === "valid" && read.journal.operationId === operationId) {
        last = read.journal;
        for (const phase of last.phases.slice(phases)) say(`  ${phase.name}${phase.detail === undefined ? "" : ` — ${scrubCredentials(phase.detail)}`}\n`);
        phases = last.phases.length;
        for (const service of last.services) {
          if (seen.get(service.id) === service.state) continue;
          seen.set(service.id, service.state);
          say(`  ${displayLabel(service.label)}: ${service.state}${service.detail === undefined ? "" : ` — ${scrubCredentials(service.detail)}`}\n`);
        }
        if (last.state === "terminal") {
          say(`Update ${last.outcome?.result ?? "finished"}${last.outcome?.detail === undefined ? "" : `: ${scrubCredentials(last.outcome.detail)}`}\n`);
          return last;
        }
        // An interrupted move waits for the owner, not for this command: the caller prints how to resume.
        if (last.state === "resumable") return last;
      }
      await new Promise((resolve) => { setTimeout(resolve, FOLLOW_POLL_MS); });
    }
    say(detached ? "Stopped following; the update continues. Check `mono-agent update status`.\n"
      : "Still running; check `mono-agent update status` later.\n");
    return last;
  } finally {
    process.removeListener("SIGINT", onSignal);
  }
}

export function renderUpdateReport(report: HostUpdateReport): string {
  const { status, detail } = report;
  const lines: string[] = [];
  const channelNote = status.channelSource === "policy" ? "" : " (default for this install)";
  lines.push(`Channel: ${status.channel}${channelNote}`);
  if (detail.enrollmentDetail !== undefined) lines.push(`Policy: ${detail.enrollmentDetail}`);
  if (detail.moveBlockedBy !== undefined) {
    const { path, earlierMove } = detail.moveBlockedBy;
    lines.push(`Move blocked: ${path} is occupied${earlierMove === undefined ? "" : ` (the failed move ${earlierMove} created it)`}.`
      + " Inspect it and move it aside before moving again; nothing there is adopted or removed for you.");
  }
  if (detail.controller !== undefined) {
    lines.push(detail.controller.thisCli
      ? `Controller: the managed clone (this CLI). Run it as \`${detail.controller.command}\` followed by the command; other mono-agent CLIs are refused for the services it controls.`
      : `Controller: the managed clone. Run \`${detail.controller.command}\` followed by the same command for updates and its services.`);
  }
  if (detail.lastErrorDetail !== undefined) lines.push(`Last error detail: ${detail.lastErrorDetail}`);
  const install = status.install;
  const version = install.packageVersion === null ? "unknown version" : `@mono-agent/app ${install.packageVersion}`;
  if (install.sourceKind === "existing-checkout") {
    lines.push(`Install: source checkout ${detail.checkoutRoot ?? detail.packageRoot} (${version})`);
  } else if (install.sourceKind === "updater-managed-clone") {
    lines.push(`Install: managed clone ${detail.checkoutRoot ?? detail.packageRoot} (${version})`);
  } else if (install.sourceKind === "npm-install") {
    lines.push(`Install: npm package ${detail.packageRoot} (${version})`);
  } else {
    lines.push(`Install: unsupported (${detail.unsupportedReason ?? "unknown layout"})`);
  }
  const build = install.build;
  if (build.state === "attested") {
    lines.push(`Built: ${build.commit} (${build.sourceState}, ${build.completedAt})`);
  } else if (build.state === "unattested") {
    lines.push(build.reason === "building"
      ? "Built: unattested (a provenance build is in progress)"
      : `Built: unattested (${build.reason} build provenance marker)`);
  }

  if (detail.updateHold !== undefined) {
    const holds = {
      absent: "not present", present: "present for this checkout", "other-checkout": "present for a different checkout",
      unreadable: "unreadable or unsafe",
    };
    lines.push(`Update hold: ${holds[detail.updateHold]}`);
    if (detail.updateHold !== "absent") {
      lines.push("  Scheduled recovery stays off the checkout while held. If no apply is running, the next apply clears the hold once its updater is proven ended.");
    }
  }

  if (status.target === null) {
    lines.push(status.lastCheckedAt === null ? "Target: not checked yet." : "Target: none for this channel");
  } else {
    const target = status.target;
    const name = target.channel === "nightly" ? "origin/main" : target.ref;
    const withheld = status.availability === null ? " (last known; not compared — see stale reason)" : "";
    lines.push(`Target: ${name}${target.commit === undefined ? "" : ` ${target.commit}`}${withheld}`);
  }
  if (status.availability !== null) lines.push(`Status: ${availabilityLine(status)}`);
  const rollout = status.rollout.restart;
  if (rollout.state === "target_not_built") lines.push("Rollout: the target is not built in this install yet.");
  else if (rollout.state === "restart_pending") {
    lines.push(`Rollout: the target is built; ${String(rollout.needsRestart)} owned service${rollout.needsRestart === 1 ? "" : "s"} still run${rollout.needsRestart === 1 ? "s" : ""} a different build and need${rollout.needsRestart === 1 ? "s" : ""} a restart.`);
  } else if (rollout.state === "on_target") lines.push("Rollout: every owned running service runs the target.");
  else if (rollout.state === "unknown") lines.push(`Rollout: the target is built; ${String(rollout.unknown)} owned service build${rollout.unknown === 1 ? " is" : "s are"} unknown.`);
  const changes = status.changes;
  if (changes?.kind === "commits") {
    lines.push(`Changes (${changes.from.slice(0, 12)}..${changes.to.slice(0, 12)}, ${String(changes.total)} commit${changes.total === 1 ? "" : "s"}):`);
    for (const commit of changes.commits) lines.push(`  ${commit.commit.slice(0, 12)} ${commit.subject}`);
    if (changes.truncated) lines.push(`  … ${String(changes.total - changes.commits.length)} more not shown`);
  } else if (changes?.kind === "release-notes") {
    lines.push(`Release notes (${changes.version}, ${changes.source === "changelog-at-tag" ? "CHANGELOG.md at tag" : "GitHub release"}):`);
    for (const line of changes.text.split("\n")) lines.push(`  ${line}`);
    if (changes.truncated) lines.push("  … notes truncated");
  } else if (changes?.kind === "unavailable") {
    lines.push(`Changes: ${changes.reason}`);
  }
  lines.push(`Last checked: ${status.lastCheckedAt ?? "never"}${staleLine(status.staleReason, status.error)}`);

  lines.push(status.inventory === "unsupported"
    ? "Services: service inventory is supported for launchd (macOS) and systemd user services (Linux) only."
    : status.services.length === 0 ? "Services: none installed" : `Services${status.inventory === "systemd" ? " (systemd user units)" : ""}:`);
  for (const service of status.services) {
    const serviceDetail = detail.services.find((entry) => entry.id === service.id);
    const loaded = service.loaded === null ? "load state unknown" : service.loaded ? "loaded" : "not loaded";
    lines.push(`  ${service.displayName} [${service.ownership}${service.ownershipEvidence === "loaded" ? ", live"
      : service.ownershipEvidence === "on-disk" ? ", on disk" : ""}] ${loaded} — ${service.ownershipReason}`);
    lines.push(`      running: ${runningLine(service.runningBuild)}${service.needsRestart ? " — needs restart" : ""}`);
    if (serviceDetail?.controllerCliPath !== undefined) lines.push(`      controller: ${serviceDetail.controllerCliPath}`);
  }
  lines.push(...readinessLines(status, detail));
  lines.push(`Console-started updates: ${consoleApplySummary(status.apply)}`);
  lines.push(`Background checks: ${status.autoCheck ? "enabled (managed console, about every 6 hours)" : "disabled"}`);
  lines.push(status.inventory === "systemd"
    ? "Update: `mono-agent update` is not supported on systemd hosts yet; pull and build the checkout, then run `mono-agent restart` in each agent's folder and `mono-agent web restart`."
    : "Update: run `mono-agent update` to build the target and restart every owned running service (`--agent <name>`, `--console` select).");
  return terminalSafe(`${lines.join("\n")}\n`);
}

/** Reasons that make console Apply inapplicable as a whole (the host lists nothing else with them). */
const WHOLE_SURFACE_REASONS = new Set([
  "update_in_progress", "move_repair_required", "console_apply_disabled", "apply_unsupported", "policy_unusable", "policy_legacy_binding", "npm_stable_check_only",
]);

/** The Apply summary line: the actual whole-surface reason ("turned off" only when the policy turned it off), else the reasons. */
function consoleApplySummary(apply: HostUpdateReport["status"]["apply"]): string {
  if (apply.available) return "available in Settings → Console → Updates";
  const whole = apply.reasons.find((reason) => WHOLE_SURFACE_REASONS.has(reason.code));
  if (whole?.code === "console_apply_disabled") return "turned off in the host's update policy";
  if (whole !== undefined) return whole.message;
  return apply.reasons.length > 1 ? "unavailable until the reasons above are resolved" : apply.reasons[0]?.message ?? "unavailable on this host";
}

/** A preflight refusal as the CLI shows it: its own detail, the fixed next step and the services it names with their reasons. */
function cliBlocker(refusal: ApplyRefusal): UpdateReadinessBlocker {
  const services = refusalServices(refusal);
  return { code: refusal.code, message: refusal.message, remedy: PUBLIC_BLOCKERS[refusal.code].remedy, ...(services.length === 0 ? {} : { services }) };
}

/** `--json` refusals: the refusal plus its next step and named services (labels, display names, reasons). */
function jsonRefusal(refusal: ApplyRefusal): ApplyRefusal & { readonly remedy: string; readonly serviceDetails?: UpdateReadinessBlocker["services"] } {
  const blocker = cliBlocker(refusal);
  return { ...refusal, remedy: blocker.remedy, ...(blocker.services === undefined ? {} : { serviceDetails: blocker.services }) };
}

/** Every blocker with its services (name, label, reason) and the next step. */
function renderBlockers(blockers: readonly UpdateReadinessBlocker[]): string {
  const lines: string[] = [];
  for (const blocker of blockers) {
    lines.push(`  - ${blocker.message}`);
    for (const service of blocker.services ?? []) {
      lines.push(`      ${service.displayName} (${service.label})${service.reason.length === 0 ? "" : `: ${service.reason}`}`);
    }
    lines.push(`      Next: ${blocker.remedy}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** The readiness block of `update status`: every blocker, or ready / candidate with what stays unverified. */
function readinessLines(status: HostUpdateReport["status"], detail: HostUpdateReport["detail"]): string[] {
  const readiness = detail.readiness;
  if (readiness === undefined || readiness.state === "not-assessed") return [];
  const firstMove = status.install.sourceKind === "npm-install";
  const what = firstMove ? "the first move to the managed clone" : "`mono-agent update`";
  const lines: string[] = [];
  if (readiness.state === "blocked") {
    lines.push(`Readiness: ${String(readiness.blockers.length)} blocker${readiness.blockers.length === 1 ? "" : "s"} would refuse ${what}:`);
    lines.push(renderBlockers(readiness.blockers).replace(/\n$/u, ""));
  } else if (readiness.state === "candidate") {
    lines.push("Readiness: the move is a candidate — the host checks passed; it is not verified until it runs. Checked only after the clone exists:");
  } else {
    lines.push(`Readiness: no blocker found for ${what}; it re-checks everything when it runs.`);
  }
  if (!firstMove && readiness.unverified !== undefined) lines.push("  Checked only when the update runs:");
  for (const item of readiness.unverified ?? []) lines.push(`  · ${item}`);
  if (readiness.buildTool !== undefined) lines.push(PNPM_FORECAST_TEXT[readiness.buildTool.source](readiness.buildTool.version).replace(/\n$/u, ""));
  if (firstMove && readiness.state === "candidate") {
    lines.push("  If preparing the clone fails, nothing is moved and its location is freed, so the move can simply be retried.");
  }
  if (readiness.checkedAt !== undefined) lines.push(`  Assessed at ${readiness.checkedAt}; the assessment is read-only (no fetch, write, lock or build-tool run).`);
  lines.push("  Readiness cannot prove future registry access, build success or a change on the host after this check.");
  return lines;
}

/** One additive block: the last or pending apply operation recorded in the journal. */
export function renderApplyOperation(summary: ApplyOperationSummary): string {
  if (summary.state === "none") return "Last apply operation: none\n";
  if (summary.state === "unreadable") {
    return `Last apply operation: unreadable — ${summary.detail ?? "the apply journal could not be read"}\n`;
  }
  const lines = [
    `${summary.state === "terminal" ? "Last" : "Pending"} apply operation: ${summary.operationId ?? "unknown"}`
      + ` — ${summary.state === "terminal" ? summary.result ?? "finished" : summary.state}`
      + ` (last phase ${summary.lastPhase ?? "unknown"} at ${summary.updatedAt ?? "unknown"})`,
  ];
  for (const service of summary.services ?? []) lines.push(`  ${service.id}: ${service.state}${service.detail === undefined ? "" : ` — ${service.detail}`}`);
  if (summary.state === "terminal" && summary.detail !== undefined) lines.push(`  detail: ${summary.detail}`);
  if (summary.state === "terminal" && summary.result === "failed" && summary.lastFailedStep !== undefined) {
    lines.push(`  ${buildFailureEffect(summary.lastFailedStep)}`);
    lines.push(`  ${buildFailureRecovery(summary.lastFailedStep)}`);
  }
  if (summary.state === "resumable") {
    lines.push("  The move to the managed clone stopped after it began moving services; run `mono-agent update` to resume it.");
  }
  if (summary.state === "submitting" || summary.state === "resumable" || (summary.state === "terminal" && summary.result === "failed")) {
    lines.push("  runner log: ~/.mono-agent/updates/apply-runner.log");
  }
  return `${lines.join("\n")}\n`;
}

/** Strip terminal controls (except newlines) and bidi overrides from anything printed. */
function terminalSafe(text: string): string {
  return text
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/gu, "")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
}

function runningLine(build: HostUpdateReport["status"]["services"][number]["runningBuild"]): string {
  if (build.state === "unknown") {
    return build.reason === "not_running" ? "not running" : build.reason === "no_live_source" ? "unknown (no live trace source for this process)"
      : build.reason === "ambiguous_source" ? "unknown (several trace sources claim this process)" : "unknown";
  }
  const identity = [build.version, build.commit?.slice(0, 12), build.sourceState === "dirty" ? "modified" : undefined]
    .filter((part) => part !== undefined).join(" · ");
  const compared = build.matchesTarget === true ? "on target" : build.matchesInstall === true ? "matches this install"
    : build.matchesInstall === false ? "differs from this install" : "not comparable";
  return `${identity} (${compared})`;
}

function availabilityLine(status: HostUpdateReport["status"]): string {
  const availability = status.availability!;
  switch (availability.state) {
    case "up-to-date":
      return "up to date";
    case "available": {
      const changes = status.changes;
      return changes?.kind === "commits"
        ? `update available — ${String(changes.total)} commit${changes.total === 1 ? "" : "s"} behind`
        : `update available — ${status.target?.version ?? status.target?.ref ?? "newer build"}`;
    }
    default:
      return `${availability.state === "unknown" ? "cannot compare" : "no update offered"} — ${availability.message}`;
  }
}

function staleLine(reason: HostUpdateReport["status"]["staleReason"], error: UpdateCheckError | null): string {
  if (reason === null) return "";
  if (reason === "check_failed") return ` (stale: last check failed at ${error?.at ?? "unknown time"}: ${error?.message ?? "unknown error"})`;
  if (reason === "install_changed") return " (stale: this install was rebuilt since the last check)";
  if (reason === "inputs_changed") return " (stale: channel, upstream or registry changed since the last check)";
  if (reason === "policy_unusable") return " (stale: the update policy does not enroll this install)";
  return "";
}
