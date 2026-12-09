import { randomBytes } from "node:crypto";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  changeUpdatePolicy,
  defaultHostUpdateEnvironment,
  readHostUpdateStatus,
  readWebRecordBinding,
  runHostUpdateCheck,
} from "../../service/update/host-update.js";
import type { HostUpdateEnvironment } from "../../service/update/host-update.js";
import { applyRetryLabels, buildFailureEffect, buildFailureRecovery, readApplyJournal, summarizeApplyJournal } from "../../service/update/apply-journal.js";
import { scrubCredentials } from "../../service/update/diagnostic-scrub.js";
import type { ApplyJournal, ApplyOperationSummary } from "../../service/update/apply-journal.js";
import { applyHasNothingToDo, forecastServices, runApplyPreflight } from "../../service/update/apply-preflight.js";
import type {
  ApplyPreflightInput, ApplyPreflightResult, ApplySelectionRequest, ForecastInput, RunningBuildEvidence, ServiceForecast,
} from "../../service/update/apply-preflight.js";
import type { ApplyPlan } from "../../service/update/apply-plan.js";
import type { AdmissionResult } from "../../service/update/apply-updater.js";
import { terminateActiveProcessGroups } from "../../service/update/bounded-process.js";
import { readUpdatePolicy, updatePaths } from "../../service/update/policy.js";
import { UPDATE_CHANNELS } from "../../service/update/types.js";
import type { BuildAttestation, HostUpdateReport, UpdateChannel, UpdateCheckError } from "../../service/update/types.js";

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
  "console-apply": "`update console-apply` was removed. The console cannot start updates in this version (run `mono-agent update`); `\"allowConsoleApply\": false` in ~/.mono-agent/updates/policy.json is kept as the opt-out for when it can.",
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
  /** Live running-build probes for the forecast (default: console bootstrap, agents' own registries). */
  readonly probes?: (env: HostUpdateEnvironment) => LiveBuildProbes;
  readonly preflight?: (input: ApplyPreflightInput) => Promise<ApplyPreflightResult>;
  readonly submit?: (env: HostUpdateEnvironment, plan: ApplyPlan) => Promise<AdmissionResult>;
  readonly follow?: (env: HostUpdateEnvironment, operationId: string, write: (text: string) => void) => Promise<ApplyJournal | undefined>;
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
        + (change.policy.sourceKind === "npm-install" && channel === "nightly" ? "Nightly requires a source checkout (coming with managed clone support).\n" : ""));
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    write(json ? `${JSON.stringify({ ok: false, code: "update_policy_failed", message })}\n` : terminalSafe(`${message}\n`));
    return false;
  }
}

interface LiveBuildProbes {
  readonly consoleBuild?: () => Promise<RunningBuildEvidence | undefined>;
  readonly agentBuild?: (label: string) => Promise<RunningBuildEvidence | undefined>;
}

/**
 * Read-only running-build evidence the inventory lacks: the console's served
 * build (its `/api/v1/bootstrap`, with source provenance) and, for agents
 * with a private trace registry, the manifest in that registry.
 */
function defaultLiveBuildProbes(env: HostUpdateEnvironment): LiveBuildProbes {
  if (env.platform !== "darwin") return {};
  return {
    consoleBuild: async () => {
      const binding = await readWebRecordBinding(env.homeDir);
      if (binding?.host === undefined || binding.port === undefined) return undefined;
      const { fetchConsoleServedBuild } = await import("../../service/update/apply-runner.js");
      return await fetchConsoleServedBuild(binding.host, binding.port);
    },
    agentBuild: async (label) => {
      const [{ agentRunningState }, { makeLaunchctlRunner }] = await Promise.all([
        import("../../service/update/apply-cutover-lifecycle.js"),
        import("../../service/launchd/launchd.js"),
      ]);
      const state = await agentRunningState({
        runner: makeLaunchctlRunner(), uid: env.uid, homeDir: env.homeDir,
        globalSources: async () => await env.inventory?.traceSources?.(),
      }, label);
      return state.state === "running" ? state.build : undefined;
    },
  };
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
async function statusForecast(report: HostUpdateReport, env: HostUpdateEnvironment, probes: LiveBuildProbes): Promise<readonly ServiceForecast[] | undefined> {
  const targetCommit = report.status.target?.commit;
  if (targetCommit === undefined || report.status.inventory === "unsupported") return undefined;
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
  const report = await readHostUpdateStatus(env, { includeUpdateGuard: true });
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
  // `--channel` selects and remembers the channel; an install that was never
  // enrolled is enrolled with its default channel. A policy for another
  // install is never silently re-enrolled (the preflight refuses it).
  if (invocation.channel !== undefined) {
    if (!await selectChannel(env, invocation.channel, write, invocation.json)) return 1;
  } else if (env.platform === "darwin" && (await readUpdatePolicy(updatePaths(env.homeDir))).kind === "absent") {
    try { await changeUpdatePolicy(env, {}); } catch { /* the preflight reports the install */ }
  }
  // An updater that ended without finishing (launchd proves it) is reconciled
  // first, so its hold and unfinished journal do not refuse this update.
  await (seams.reconcile ?? defaultReconcile)(env).catch(() => undefined);
  const operationId = `op-${randomBytes(8).toString("hex")}`;
  const probes = (seams.probes ?? defaultLiveBuildProbes)(env);
  const preflight = await withChildGroupForwarding(async () => await (seams.preflight ?? runApplyPreflight)({
    env, operationId, selection: invocation.selection,
    ...(probes.consoleBuild === undefined ? {} : { consoleBuild: probes.consoleBuild }),
    ...(probes.agentBuild === undefined ? {} : { agentBuild: probes.agentBuild }),
  }));
  if (preflight.kind === "refused") {
    if (invocation.json) write(`${JSON.stringify({ ok: false, operation: "update", refusals: preflight.refusals })}\n`);
    else {
      say("Nothing was changed. The update cannot start:\n");
      for (const refusal of preflight.refusals) {
        say(`  - ${refusal.message}${refusal.services === undefined ? "" : ` (${refusal.services.join(", ")})`}\n`);
      }
    }
    return 1;
  }
  const { plan } = preflight;
  const target = `${plan.channel === "stable" ? `v${plan.targetVersion ?? "?"}` : "origin/main"} ${plan.targetCommit.slice(0, 12)}`;
  if (applyHasNothingToDo(preflight)) {
    if (invocation.json) write(`${JSON.stringify({ ok: true, operation: "update", result: "nothing-to-do", target: { channel: plan.channel, commit: plan.targetCommit } })}\n`);
    else say(`Nothing to do: ${target} is built and every selected running service already runs it.\n`);
    return 0;
  }
  say(`Target: ${target}${preflight.kind === "already-built" ? " (already built)" : ` (will build in ${plan.checkoutPath})`}\n`);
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

function displayLabel(label: string): string {
  if (label === "com.mono-agent-web" || label.startsWith("com.mono-agent-web.")) return "web console";
  return label.replace(/^com\.mono-agent\./u, "").replace(/-[0-9a-f]{8}$/u, "");
}

/**
 * The runner closure is materialized from the checkout's current build, so
 * that build must be attested: after a failed build (invalid marker, a
 * possibly half-written `dist`) an update refuses with the recovery
 * instruction instead of running an updater built from it.
 */
export function runnerSourceRefusal(attestation: BuildAttestation, checkout: string): string | undefined {
  if (attestation.state === "attested") return undefined;
  const why = attestation.state === "unattested" && attestation.reason === "building"
    ? "a build is running in the checkout" : "the checkout's build is not attested (a build or an earlier update did not finish)";
  return `${why}; the updater is built from it. Run \`pnpm install --frozen-lockfile && pnpm run build\` in ${checkout}, then \`mono-agent update\` again.`;
}

/** Materialize the runner closure from this install's attested build and admit the one-shot updater job. */
async function submitUpdate(env: HostUpdateEnvironment, plan: ApplyPlan): Promise<AdmissionResult> {
  const { readBuildAttestation } = await import("../../service/update/install.js");
  const refusal = runnerSourceRefusal((await readBuildAttestation(plan.checkoutPath)).attestation, plan.checkoutPath);
  if (refusal !== undefined) return { kind: "refused", reason: "submission-failed", detail: refusal };
  const [{ admitUpdaterJob }, { materializeRunnerLaunch }, { ensureManagedBackgroundRuntime }, { makeLaunchctlRunner }] = await Promise.all([
    import("../../service/update/apply-updater.js"),
    import("../../service/update/apply-runner-launch.js"),
    import("../../service/managed-runtime/background-runtime.js"),
    import("../../service/launchd/launchd.js"),
  ]);
  const cliPath = fileURLToPath(new URL("../../cli.js", import.meta.url));
  const launch = await materializeRunnerLaunch({
    ensureRuntime: async () => await ensureManagedBackgroundRuntime({ currentCliPath: cliPath, nodePath: process.execPath }),
  });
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
  if (detail.lastErrorDetail !== undefined) lines.push(`Last error detail: ${detail.lastErrorDetail}`);
  const install = status.install;
  const version = install.packageVersion === null ? "unknown version" : `@mono-agent/app ${install.packageVersion}`;
  if (install.sourceKind === "existing-checkout") {
    lines.push(`Install: source checkout ${detail.checkoutRoot ?? detail.packageRoot} (${version})`);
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
    ? "Services: service inventory is supported on macOS launchd only."
    : status.services.length === 0 ? "Services: none installed" : "Services:");
  for (const service of status.services) {
    const serviceDetail = detail.services.find((entry) => entry.id === service.id);
    const loaded = service.loaded === null ? "load state unknown" : service.loaded ? "loaded" : "not loaded";
    lines.push(`  ${service.displayName} [${service.ownership}${service.ownershipEvidence === "loaded" ? ", live"
      : service.ownershipEvidence === "on-disk" ? ", on disk" : ""}] ${loaded} — ${service.ownershipReason}`);
    lines.push(`      running: ${runningLine(service.runningBuild)}${service.needsRestart ? " — needs restart" : ""}`);
    if (serviceDetail?.controllerCliPath !== undefined) lines.push(`      controller: ${serviceDetail.controllerCliPath}`);
  }
  lines.push(`Console-started updates: not offered by this version${status.allowConsoleApply ? "" : " (and turned off in the update policy)"}`);
  lines.push(`Background checks: ${status.autoCheck ? "enabled (managed console, about every 6 hours)" : "disabled"}`);
  lines.push("Update: run `mono-agent update` to build the target and restart every owned running service (`--agent <name>`, `--console` select).");
  return terminalSafe(`${lines.join("\n")}\n`);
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
  for (const service of summary.services ?? []) lines.push(`  ${service.id}: ${service.state}`);
  if (summary.state === "terminal" && summary.detail !== undefined) lines.push(`  detail: ${summary.detail}`);
  if (summary.state === "terminal" && summary.result === "failed" && summary.lastFailedStep !== undefined) {
    lines.push(`  ${buildFailureEffect(summary.lastFailedStep)}`);
    lines.push(`  ${buildFailureRecovery(summary.lastFailedStep)}`);
  }
  if (summary.state === "submitting" || (summary.state === "terminal" && summary.result === "failed")) {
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
