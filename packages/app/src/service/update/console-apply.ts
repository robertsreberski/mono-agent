import { randomBytes } from "node:crypto";
import { join } from "node:path";
import process from "node:process";

import type {
  WebHostUpdateApplyDecision, WebHostUpdateApplyRequest, WebHostUpdateOperation, WebHostUpdateServiceProgress,
} from "@mono-agent/web";

import { applyRetryLabels, readApplyJournal } from "./apply-journal.js";
import type { ApplyJournal } from "./apply-journal.js";
import { defaultLiveBuildProbes } from "./apply-live-build-probes.js";
import { selectedApplyRetryLabels, selectedCutoverServices } from "./apply-plan.js";
import type { ApplyPlan } from "./apply-plan.js";
import { applyHasNothingToDo, runApplyPreflight } from "./apply-preflight.js";
import { endedMoveDisposition } from "./handoff-commit.js";
import { handoffRevision } from "./handoff-plan.js";
import type { HandoffPlan } from "./handoff-plan.js";
import { HANDOFF_REFUSAL_TEXT, runUpdatePreflight } from "./handoff-preflight.js";
import { operationFailureReason, PUBLIC_BLOCKERS } from "./readiness-messages.js";
import type { ApplyRefusalCode } from "./apply-preflight.js";
import { isProvenEnded, probeLaunchdLabelStrict, reconcileEndedUpdater, UPDATER_LAUNCHD_LABEL } from "./apply-updater.js";
import { changeUpdatePolicy, isFreshApplyCheck, readHostUpdateStatus } from "./host-update.js";
import type { HostUpdateEnvironment } from "./host-update.js";
import { isSourceCheckoutKind, runnerSourceRefusal } from "./install.js";
import { serviceId } from "./inventory.js";
import { readUpdatePolicy, updatePaths, UpdateLockBusyError, withUpdateLock } from "./policy.js";
import { publicErrorMessage } from "./public-messages.js";
import type { UpdateApplyReason } from "./types.js";

const refused = (code: Extract<WebHostUpdateApplyDecision, { result: "refused" }>["code"], message: string): WebHostUpdateApplyDecision =>
  ({ result: "refused", code, message });
export const CONSOLE_APPLY_UNSUPPORTED = refused("console_apply_unsupported", "This console is not managed by an updateable install.");
export const APPLY_IN_PROGRESS = refused("update_in_progress", "Another update is active or its state could not be verified. Check progress before applying again.");
export const UPDATE_NOT_READY = refused("update_not_started", "The update did not start. The console is still verifying the host. Try again shortly.");
const POLICY_BUSY = refused("update_in_progress", "The host update policy is busy. Try again shortly.");
const POLICY_UNAVAILABLE = refused("update_preflight_refused", "The host update policy changed or is unusable. Review it on the host, then try again.");
const POLICY_MISMATCH = refused("update_preflight_refused", publicErrorMessage("policy_install_mismatch"));
const POLICY_LEGACY_BINDING = refused("update_preflight_refused", publicErrorMessage("policy_legacy_binding"));
const POLICY_INVALID = refused("update_preflight_refused", publicErrorMessage("policy_invalid"));
const DISABLED = refused("console_apply_disabled", "Console-triggered updates are turned off in the host's update policy.");
const CHANGED = refused("update_target_changed", "The confirmed target changed or expired. Check now, then confirm the current target.");

// Preflight and admission's diagnostics may include paths, raw tool output,
// or the owner's upstream URL. Only allowlisted codes influence public text.
const REFUSALS: Partial<Record<ApplyRefusalCode, string>> = Object.fromEntries(
  Object.entries(PUBLIC_BLOCKERS).map(([code, text]) => [code, `${text.message} ${text.remedy}`]),
);

/**
 * Apply is unavailable in the host's own fresh status (something changed
 * since the confirmation was shown): its fixed public reasons, never local
 * detail, so the owner sees what blocks it now.
 */
function unavailableRefusal(lead: string, reasons: readonly UpdateApplyReason[]): WebHostUpdateApplyDecision {
  const texts = [...new Set(reasons.map((reason) => (reason.remedy === undefined ? reason.message : `${reason.message} ${reason.remedy}`)))];
  return refused("update_preflight_refused", [lead, ...texts, "Check the update status and try again."].join(" "));
}

interface ConsoleApplyEngine {
  readonly read?: typeof readHostUpdateStatus;
  readonly preflight?: typeof runApplyPreflight;
  readonly reconcile?: typeof reconcile;
  readonly runnerSourceRefusal?: typeof runnerSourceRefusal;
  readonly materialize?: typeof materialize;
  readonly admit?: typeof admit;
  readonly policyLock?: typeof withUpdateLock;
  readonly preflightMove?: typeof runUpdatePreflight;
  readonly materializeMove?: typeof materializeMove;
  readonly admitMove?: typeof admitMove;
}

/** Console-specific authorization and confirmation around the same CLI preflight and updater. */
export async function applyFromConsole(
  reverify: () => Promise<HostUpdateEnvironment | undefined>,
  input: WebHostUpdateApplyRequest,
  seams: ConsoleApplyEngine = {},
): Promise<WebHostUpdateApplyDecision> {
  const env = await reverify();
  if (env === undefined || env.platform !== "darwin") return CONSOLE_APPLY_UNSUPPORTED;
  const paths = updatePaths(env.homeDir);
  let policy = await readUpdatePolicy(paths);
  if (policy.kind === "invalid") return POLICY_INVALID;
  const { status, detail } = await (seams.read ?? readHostUpdateStatus)(env);
  // The pending move is the only exception: its replacement console may be
  // serving before the verified handoff commits the new policy binding.
  if (status.enrollment === "mismatch" && !("resume" in input && status.apply.mode === "resume")) {
    return status.apply.reasons.some(({ code }) => code === "policy_legacy_binding") ? POLICY_LEGACY_BINDING : POLICY_MISMATCH;
  }
  if (status.enrollment === "invalid") return POLICY_INVALID;
  if (policy.kind === "valid" && !policy.policy.allowConsoleApply) return DISABLED;
  // A move: started by the npm install, or resumed by either participant (the clone's console may be serving already).
  if ((status.install.sourceKind === "npm-install" || ("resume" in input && status.apply.mode === "resume")) && status.inventory === "launchd") {
    return await moveFromConsole(env, reverify, input, status, policy, seams);
  }
  if (!("expectedTarget" in input)) return CHANGED;
  if (!isSourceCheckoutKind(status.install.sourceKind) || status.inventory !== "launchd") return CONSOLE_APPLY_UNSUPPORTED;
  if (status.enrollment === "enrolled" && !status.allowConsoleApply) return DISABLED;
  const expected = input.expectedTarget;
  if (status.lastCheckedAt !== expected.checkedAt || !isFreshApplyCheck(expected.checkedAt, env.now())
    || status.target?.channel !== expected.channel || status.target.commit !== expected.commit
    || status.target.version !== (expected.channel === "stable" ? expected.version : undefined)) return CHANGED;
  if (!status.apply.available) return unavailableRefusal("The host cannot apply this target.", status.apply.reasons);

  const selection = "all" in input.selection ? { agents: "all" as const, console: true } : {
    agents: input.selection.agents.flatMap((id) => {
      const service = status.services.find((row) => row.id === id && row.kind === "agent" && row.ownership === "owned");
      const local = service === undefined ? undefined : detail.services.find((row) => row.id === service.id);
      return local === undefined ? [] : [local.label];
    }),
    console: input.selection.console,
  };
  if (!("all" in input.selection) && selection.agents.length !== input.selection.agents.length) {
    return refused("update_preflight_refused", REFUSALS["selection-invalid"]!);
  }
  // Match CLI default enrollment, but never overwrite an owner policy that
  // appeared since the read, and never enroll from a request-supplied target.
  if (policy.kind === "absent" && status.enrollment === "default") {
    try {
      policy = { kind: "valid", policy: (await changeUpdatePolicy(env, {}, { onlyIfAbsent: true })).policy };
    } catch (error) {
      if (error instanceof UpdateLockBusyError) return POLICY_BUSY;
      const latest = await readUpdatePolicy(paths);
      if (latest.kind === "valid" && !latest.policy.allowConsoleApply) return DISABLED;
      if (latest.kind === "invalid") return POLICY_INVALID;
      if (latest.kind === "valid") return POLICY_UNAVAILABLE;
      throw error;
    }
  }
  if (policy.kind !== "valid") return POLICY_UNAVAILABLE;

  // Same operation-lock and hold validation as the CLI. This is a confirmed
  // POST, not a side effect of progress reads or of an unauthorized request.
  env.signal?.throwIfAborted();
  const previous = await (seams.reconcile ?? reconcile)(env);
  if (previous.kind === "refused") {
    if (previous.reason === "pending-operation" || previous.reason === "job-state-unknown" || previous.reason === "busy") return APPLY_IN_PROGRESS;
    return refused("update_preflight_refused", "The previous update could not be reconciled safely. Run mono-agent update status on the host for details.");
  }
  const probes = defaultLiveBuildProbes(env);
  const preflight = await (seams.preflight ?? runApplyPreflight)({
    env, operationId: `op-${randomBytes(8).toString("hex")}`, selection, ...probes,
    consoleBuild: async () => env.inventory?.consoleProcess?.build ?? await probes.consoleBuild?.(),
  });
  if (preflight.kind === "refused") {
    if (preflight.refusals.some(({ code }) => code === "apply-operation-pending")) return APPLY_IN_PROGRESS;
    if (preflight.refusals.some(({ code }) => code === "policy-mismatch")) return POLICY_MISMATCH;
    if (preflight.refusals.some(({ code }) => code === "policy-not-enrolled")) return POLICY_UNAVAILABLE;
    // De-duplicate fixed messages; never project the refusal's message or labels.
    const reasons = [...new Set(preflight.refusals.flatMap(({ code }) => REFUSALS[code] ?? []))];
    return refused("update_preflight_refused", `The host did not pass update preflight. ${[...reasons, "Run mono-agent update status on the host for details."].join(" ")}`);
  }
  const plan = preflight.plan;
  if (plan.controllerCli !== detail.cliPath) return CONSOLE_APPLY_UNSUPPORTED;
  if (plan.channel !== expected.channel || plan.targetCommit !== expected.commit
    || plan.targetVersion !== (expected.channel === "stable" ? expected.version : undefined)) return CHANGED;
  if (applyHasNothingToDo(preflight)) return { result: "nothing-to-do" };

  const source = await (seams.runnerSourceRefusal ?? runnerSourceRefusal)(plan.checkoutPath);
  if (source !== undefined) {
    return refused("update_preflight_refused", source.reason === "building"
      ? "A build is running on the host, or an interrupted build left its lock. Wait for it to finish, then try again; if it persists, run mono-agent update on the host for recovery steps."
      : "The host's current build could not be verified. Run mono-agent update status on the host for details.");
  }
  const launch = await (seams.materialize ?? materialize)(env, plan);
  // Serialize with policy commands until admission finishes. Recheck ownership
  // and policy after materialization, which can run longer than the preflight.
  let decision: WebHostUpdateApplyDecision | undefined;
  try {
    return await (seams.policyLock ?? withUpdateLock)(paths.policyLockPath, "The update policy", async () => {
      const verified = await reverify();
      if (verified?.packageRoot !== env.packageRoot || verified.homeDir !== env.homeDir) return CONSOLE_APPLY_UNSUPPORTED;
      const current = await readUpdatePolicy(paths);
      if (current.kind === "valid" && !current.policy.allowConsoleApply) return DISABLED;
      if (JSON.stringify(current) !== JSON.stringify(policy)) return POLICY_UNAVAILABLE;
      if (!isFreshApplyCheck(expected.checkedAt, env.now())) return CHANGED;
      env.signal?.throwIfAborted();
      try {
        const result = await (seams.admit ?? admit)(env, plan, launch);
        if (result.kind === "submitted" || result.kind === "ambiguous") {
          // Both have a journal. Only it can confirm what happened next.
          decision = { result: "accepted", operationId: plan.operationId };
        } else if (result.reason === "pending-operation" || result.reason === "live-job" || result.reason === "busy") {
          decision = APPLY_IN_PROGRESS;
        } else {
          decision = refused("update_preflight_refused", "The host could not admit the updater. Check update progress or run mono-agent update status on the host.");
        }
      } catch (diagnostic) {
        decision = { result: "uncertain", diagnostic };
      }
      return decision;
    }, undefined, env.signal);
  } catch (error) {
    // Unlock can fail after admission. Never turn its known outcome into a
    // claim that no job started, or replace a more useful admission diagnostic.
    if (decision !== undefined) return { ...decision, diagnostic: decision.diagnostic ?? error };
    if (error instanceof UpdateLockBusyError) return POLICY_BUSY;
    throw error;
  }
}

const MOVE_REQUIRES_ALL = refused("update_preflight_refused", HANDOFF_REFUSAL_TEXT["handoff-requires-all"]!);
const MOVE_STABLE = refused("update_preflight_refused", HANDOFF_REFUSAL_TEXT["npm-stable-check-only"]!);

/**
 * An npm host: the first move to the managed clone, or the resume of an
 * interrupted one. Update all only; the host chooses the channel (nightly,
 * from its policy), the path and the upstream; the browser only confirms.
 */
async function moveFromConsole(
  env: HostUpdateEnvironment,
  reverify: () => Promise<HostUpdateEnvironment | undefined>,
  input: WebHostUpdateApplyRequest,
  status: Awaited<ReturnType<typeof readHostUpdateStatus>>["status"],
  policy: Awaited<ReturnType<typeof readUpdatePolicy>>,
  seams: ConsoleApplyEngine,
): Promise<WebHostUpdateApplyDecision> {
  const paths = updatePaths(env.homeDir);
  if (!("all" in input.selection)) return MOVE_REQUIRES_ALL;
  const resume = "resume" in input ? input.resume : undefined;
  if (resume === undefined) {
    if (policy.kind !== "valid") return POLICY_UNAVAILABLE;
    if (policy.policy.channel === "stable") return MOVE_STABLE;
    if (status.apply.mode === "resume") return refused("update_in_progress", HANDOFF_REFUSAL_TEXT["handoff-recovery-required"]!);
    const expected = (input as Extract<WebHostUpdateApplyRequest, { expectedTarget: unknown }>).expectedTarget;
    if (expected.channel !== "nightly" || status.lastCheckedAt !== expected.checkedAt || !isFreshApplyCheck(expected.checkedAt, env.now())
      || status.target?.channel !== "nightly" || status.target.commit !== expected.commit) return CHANGED;
    if (!status.apply.available || status.apply.mode !== "first-move") return unavailableRefusal("The host cannot start the move.", status.apply.reasons);
  } else if (status.apply.mode !== "resume" || !status.apply.available || status.apply.resumeTarget === undefined
    || status.apply.resumeTarget.operationId !== resume.operationId || status.apply.resumeTarget.commit !== resume.commit
    || status.apply.resumeTarget.revision !== resume.revision) {
    // A stale or replayed confirmation never resumes anything.
    return CHANGED;
  }
  env.signal?.throwIfAborted();
  let move: { readonly plan: HandoffPlan; readonly kind: "new" | "resume" };
  if (resume === undefined) {
    const previous = await (seams.reconcile ?? reconcile)(env);
    if (previous.kind === "refused") return APPLY_IN_PROGRESS;
    const preflight = await (seams.preflightMove ?? runUpdatePreflight)({ env, operationId: `op-${randomBytes(8).toString("hex")}`, selection: { agents: "all", console: true } });
    if (preflight.kind === "refused") {
      if (preflight.refusals.some(({ code }) => code === "apply-operation-pending" || code === "handoff-recovery-required")) return APPLY_IN_PROGRESS;
      if (preflight.refusals.some(({ code }) => code === "policy-mismatch")) return POLICY_MISMATCH;
      const reasons = [...new Set(preflight.refusals.flatMap(({ code }) => REFUSALS[code] ?? []))];
      return refused("update_preflight_refused", `The host did not pass the move's preflight. ${[...reasons, "Run mono-agent update status on the host for details."].join(" ")}`);
    }
    if (preflight.kind !== "handoff") return CONSOLE_APPLY_UNSUPPORTED;
    if (preflight.plan.pins.mainCommit !== (input as Extract<WebHostUpdateApplyRequest, { expectedTarget: unknown }>).expectedTarget.commit) return CHANGED;
    move = { plan: preflight.plan, kind: "new" };
  } else {
    const journal = await readApplyJournal(paths);
    if (journal.kind !== "valid" || journal.journal.handoff === undefined || journal.journal.operationId !== resume.operationId) return CHANGED;
    move = { plan: journal.journal.handoff.plan, kind: "resume" };
  }
  // A first move's runner is the npm install's packaged runner; a resume relaunches the move's recorded, re-verified one.
  const launch = move.kind === "new" ? await (seams.materializeMove ?? materializeMove)(env, move.plan) : undefined;
  let decision: WebHostUpdateApplyDecision | undefined;
  try {
    return await (seams.policyLock ?? withUpdateLock)(paths.policyLockPath, "The update policy", async () => {
      const verified = await reverify();
      if (verified?.packageRoot !== env.packageRoot || verified.homeDir !== env.homeDir) return CONSOLE_APPLY_UNSUPPORTED;
      const current = await readUpdatePolicy(paths);
      if (current.kind === "valid" && !current.policy.allowConsoleApply) return DISABLED;
      if (JSON.stringify(current) !== JSON.stringify(policy)) return POLICY_UNAVAILABLE;
      env.signal?.throwIfAborted();
      try {
        const result = await (seams.admitMove ?? admitMove)(env, move, launch, resume?.revision);
        if (result.kind === "submitted" || result.kind === "ambiguous") decision = { result: "accepted", operationId: move.plan.operationId };
        else if (result.reason === "resume-stale") decision = CHANGED;
        else if (result.reason === "policy-changed") decision = POLICY_UNAVAILABLE;
        else if (result.reason === "pending-operation" || result.reason === "live-job" || result.reason === "busy" || result.reason === "handoff-recovery-required") {
          decision = APPLY_IN_PROGRESS;
        } else decision = refused("update_preflight_refused", "The host could not admit the updater. Check update progress or run mono-agent update status on the host.");
      } catch (diagnostic) {
        decision = { result: "uncertain", diagnostic };
      }
      return decision;
    }, undefined, env.signal);
  } catch (error) {
    if (decision !== undefined) return { ...decision, diagnostic: decision.diagnostic ?? error };
    if (error instanceof UpdateLockBusyError) return POLICY_BUSY;
    throw error;
  }
}

async function materializeMove(env: HostUpdateEnvironment, plan: HandoffPlan) {
  const [{ materializeRunnerLaunch }, { ensureManagedBackgroundRuntime }] = await Promise.all([
    import("./apply-runner-launch.js"), import("../managed-runtime/background-runtime.js"),
  ]);
  return await materializeRunnerLaunch({
    homeDir: env.homeDir,
    ensureRuntime: async () => await ensureManagedBackgroundRuntime({ currentCliPath: plan.npm.cliPath, nodePath: process.execPath, homeDir: env.homeDir }),
  });
}

async function admitMove(
  env: HostUpdateEnvironment,
  move: { readonly plan: HandoffPlan; readonly kind: "new" | "resume" },
  launch: Awaited<ReturnType<typeof materializeMove>> | undefined,
  revision: string | undefined,
) {
  const [{ admitUpdaterJob }, { makeLaunchctlRunner }, { verifyRunnerLaunch }] = await Promise.all([
    import("./apply-updater.js"), import("../launchd/launchd.js"), import("./apply-runner-launch.js"),
  ]);
  const base = {
    paths: updatePaths(env.homeDir), runner: makeLaunchctlRunner(), uid: env.uid, now: env.now,
    operationId: move.plan.operationId, checkoutPath: move.plan.clone.repo, policyLocked: true,
  };
  return move.kind === "new" ? await admitUpdaterJob({ ...base, launch: launch!, handoff: move.plan }) : await admitUpdaterJob({
    ...base, resume: { revision: revision! },
    verifyRunner: async (runner) => { await verifyRunnerLaunch({ currentEntrypointPath: runner.entryPath, launchProof: runner.launchProof, homeDir: env.homeDir }); },
  });
}

async function reconcile(env: HostUpdateEnvironment) {
  const { makeLaunchctlRunner } = await import("../launchd/launchd.js");
  return await reconcileEndedUpdater({ paths: updatePaths(env.homeDir), runner: makeLaunchctlRunner(), uid: env.uid, now: env.now });
}

async function materialize(env: HostUpdateEnvironment, plan: ApplyPlan) {
  const [{ materializeRunnerLaunch }, { ensureManagedBackgroundRuntime }] = await Promise.all([
    import("./apply-runner-launch.js"), import("../managed-runtime/background-runtime.js"),
  ]);
  return await materializeRunnerLaunch({
    homeDir: env.homeDir,
    ensureRuntime: async () => await ensureManagedBackgroundRuntime({
      currentCliPath: plan.controllerCli, nodePath: process.execPath, homeDir: env.homeDir,
    }),
  });
}

async function admit(env: HostUpdateEnvironment, plan: ApplyPlan, launch: Awaited<ReturnType<typeof materialize>>) {
  const [{ admitUpdaterJob }, { makeLaunchctlRunner }] = await Promise.all([
    import("./apply-updater.js"), import("../launchd/launchd.js"),
  ]);
  return await admitUpdaterJob({
    paths: updatePaths(env.homeDir), runner: makeLaunchctlRunner(), uid: env.uid, now: env.now,
    operationId: plan.operationId, checkoutPath: plan.checkoutPath, launch, plan,
  });
}

const SUBMISSION_GRACE_MS = 2 * 60_000;

const UPDATER_PROBE_TTL_MS = 1_500;
type UpdaterProbeKey = Pick<ApplyJournal, "operationId" | "updatedAt">;
type UpdaterEndedProbe = (env: HostUpdateEnvironment, journal: UpdaterProbeKey) => Promise<boolean>;

async function probeUpdaterEnded(env: HostUpdateEnvironment): Promise<boolean> {
  const probe = await probeLaunchdLabelStrict(env.launchctl, UPDATER_LAUNCHD_LABEL, env.uid);
  return probe.state === "absent" || (probe.state === "loaded" && isProvenEnded(probe));
}

/** A short-lived probe result for one adapter; the journal itself is still read every poll. */
export function createCachedUpdaterProbe(clock: () => number): UpdaterEndedProbe {
  let cached: (UpdaterProbeKey & { readonly at: number; readonly ended: boolean }) | undefined;
  return async (env, journal) => {
    const now = clock();
    if (cached?.operationId === journal.operationId && cached.updatedAt === journal.updatedAt
      && now >= cached.at && now - cached.at < UPDATER_PROBE_TTL_MS) return cached.ended;
    const ended = await probeUpdaterEnded(env);
    cached = { operationId: journal.operationId, updatedAt: journal.updatedAt, at: clock(), ended };
    return ended;
  };
}

/** Read only: a dead updater can be reported as interrupted, never repaired here. */
export async function readConsoleApplyOperation(
  env: HostUpdateEnvironment,
  updaterEnded: UpdaterEndedProbe = probeUpdaterEnded,
): Promise<WebHostUpdateOperation | "unreadable" | null> {
  const paths = updatePaths(env.homeDir);
  const cli = join(env.packageRoot, "dist", "cli.js");
  const read = async (): Promise<ApplyJournal | "unreadable" | undefined> => {
    const journal = await readApplyJournal(paths);
    if (journal.kind === "invalid") return "unreadable";
    if (journal.kind !== "valid") return undefined;
    // A move is read by either verified console participant: the npm console before its replacement, the clone's after.
    const move = journal.journal.handoff?.plan;
    if (move !== undefined) return move.npm.cliPath === cli || move.clone.cliPath === cli ? journal.journal : undefined;
    return journal.journal.plan?.controllerCli === cli ? journal.journal : undefined;
  };
  const journal = await read();
  if (journal === undefined) return null;
  if (journal === "unreadable") return journal;
  const waitingForBootstrap = journal.state === "submitting" && env.now().getTime() - Date.parse(journal.updatedAt) < SUBMISSION_GRACE_MS;
  if (journal.state !== "terminal" && journal.state !== "resumable" && !waitingForBootstrap && await updaterEnded(env, journal)) {
    // Do not mistake a terminal write or replacement operation for a crash.
    const latest = await read();
    if (latest === undefined) return null;
    if (latest === "unreadable") return latest;
    return projectOperation(latest, latest.operationId === journal.operationId && latest.updatedAt === journal.updatedAt);
  }
  return projectOperation(journal, false);
}

function projectOperation(journal: ApplyJournal, ended: boolean): WebHostUpdateOperation | null {
  const { target } = journal;
  const move = journal.handoff?.plan;
  // A move transfers its frozen cohort: every owned running service, the console last.
  const plan = journal.plan ?? (move === undefined ? undefined : {
    cohort: move.cohort, selection: { agents: "all" as const, console: true }, notRunning: move.notRunning, managedElsewhere: move.managedElsewhere,
  });
  if (target === null || plan === undefined) return null;
  const services = new Map<string, WebHostUpdateServiceProgress>();
  const add = (label: string, kind: WebHostUpdateServiceProgress["kind"], state: WebHostUpdateServiceProgress["state"]): void => {
    const id = serviceId(label);
    const displayName = kind === "web-console" ? "Web console" : label.replace(/^com\.mono-agent\./u, "").replace(/-[0-9a-f]{8}$/u, "").slice(0, 80) || "Agent";
    services.set(id, { id, kind, displayName, state });
  };
  const cutover = selectedCutoverServices(plan);
  const retries = new Set(selectedApplyRetryLabels(plan));
  const agents = new Set([...cutover.filter((service) => service.kind === "agent").map((service) => service.label),
    ...[...retries].filter((label) => !cutover.some((service) => service.label === label))]);
  for (const label of [...agents].sort()) add(label, "agent", "pending");
  for (const service of cutover) if (service.kind === "web-console") add(service.label, service.kind, "pending");
  for (const label of plan.notRunning) {
    if (!retries.has(label) && (plan.selection.agents === "all" || plan.selection.agents.includes(label))) add(label, "agent", "not-running");
  }
  const all = plan.selection.agents === "all" && plan.selection.console;
  if (all) {
    for (const label of plan.managedElsewhere) add(label, label.startsWith("com.mono-agent.") ? "agent" : "web-console", "skipped-managed-elsewhere");
  }
  for (const entry of journal.services) {
    if (all || services.has(serviceId(entry.label))) add(entry.label, entry.kind === "web" ? "web-console" : "agent", entry.state);
  }

  const phase = journal.phases.at(-1)?.name;
  const moveStage = move === undefined ? undefined : journal.handoff!.progress.stage;
  const stage = [...services.values()].some((row) => row.kind === "web-console" && row.state === "restarting") ? "restarting-console"
    : phase?.startsWith("cutover:") || phase?.startsWith("web:") || moveStage === "transferring" || moveStage === "commit-intent" ? "restarting-services"
      : phase?.startsWith("build:") || moveStage === "published" || moveStage === "built" ? "building"
        : moveStage === "reserved" || (moveStage === "admitted" && journal.state === "running") ? "creating-clone" : "preparing";
  const result = journal.outcome?.result === "abandoned" || journal.state === "resumable" || (journal.outcome === null && ended) ? "interrupted"
    : journal.outcome?.result ?? "active";
  const retryServiceIds = journal.state === "terminal" ? applyRetryLabels({ kind: "valid", journal }).map(serviceId) : [];
  // Fixed text by the recorded code, never the journal's detail; an attempt launchd proves ended reads as abandoned.
  const failure = result === "active" || result === "succeeded" ? undefined
    : operationFailureReason(journal.state === "terminal" || journal.state === "resumable" ? journal
      : { ...journal, state: "terminal", outcome: { result: "abandoned", at: journal.updatedAt } });
  return {
    ...(retryServiceIds.length === 0 ? {} : { retryServiceIds }),
    ...(move === undefined ? {} : { kind: "move" as const, revision: handoffRevision(journal) }),
    operationId: journal.operationId, updatedAt: journal.updatedAt, stage, result,
    // An ended move that stopped nothing blocks nothing: the console offers the first move again and its admission ends it.
    ...(result === "interrupted" ? { recoveryRequired: journal.state !== "terminal"
      && !(move !== undefined && journal.state !== "resumable" && endedMoveDisposition(journal) === "abandon") } : {}),
    services: [...services.values()],
    target: { channel: target.channel, commit: target.commit, ...(target.version === undefined ? {} : { version: target.version }) },
    ...(failure === undefined ? {} : { failure: { code: failure.code, message: failure.message, remedy: failure.remedy } }),
  };
}
