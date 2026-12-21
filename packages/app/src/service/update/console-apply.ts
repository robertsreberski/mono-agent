import { randomBytes } from "node:crypto";
import { join } from "node:path";

import type {
  WebHostUpdateApplyDecision, WebHostUpdateApplyRequest, WebHostUpdateOperation, WebHostUpdateProgress, WebHostUpdateSegment,
  WebHostUpdateServiceProgress,
} from "@mono-agent/web";

import { applyRetryLabels, readApplyJournal } from "./apply-journal.js";
import type { ApplyJournal, ApplyPhaseName } from "./apply-journal.js";
import { applyRunnerAttempt, readApplyProgress } from "./apply-progress.js";
import type { ApplyProgress } from "./apply-progress.js";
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
import { SYSTEMD_APPLY_UNSUPPORTED_MESSAGE, SYSTEMD_APPLY_UNSUPPORTED_REMEDY } from "./inventory-systemd.js";
import { readUpdatePolicy, updatePaths, UpdateLockBusyError, withUpdateLock } from "./policy.js";
import { publicErrorMessage } from "./public-messages.js";
import type { UpdateApplyReason } from "./types.js";

const refused = (code: Extract<WebHostUpdateApplyDecision, { result: "refused" }>["code"], message: string): WebHostUpdateApplyDecision =>
  ({ result: "refused", code, message });
export const CONSOLE_APPLY_UNSUPPORTED = refused("console_apply_unsupported", "This console is not managed by an updateable install.");
/** A verified Linux console: Apply is refused before any policy, lock or preflight (see inventory-systemd.ts). */
export const SYSTEMD_APPLY_UNSUPPORTED = refused("console_apply_unsupported", `${SYSTEMD_APPLY_UNSUPPORTED_MESSAGE} ${SYSTEMD_APPLY_UNSUPPORTED_REMEDY}`);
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
  if (env?.platform === "linux") return SYSTEMD_APPLY_UNSUPPORTED;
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
  const prepared = await runnerOrRefusal(async () => await (seams.materialize ?? materialize)(env, plan));
  if ("refusal" in prepared) return prepared.refusal;
  const { launch } = prepared;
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
  const prepared = move.kind === "new" ? await runnerOrRefusal(async () => await (seams.materializeMove ?? materializeMove)(env, move.plan)) : undefined;
  if (prepared !== undefined && "refusal" in prepared) return prepared.refusal;
  const launch = prepared?.launch;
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

/** A runner this console cannot admit (it predates its isolated runtime) is a fixed refusal before admission. */
async function runnerOrRefusal<T>(prepare: () => Promise<T>): Promise<{ readonly launch: T } | { readonly refusal: WebHostUpdateApplyDecision }> {
  const { UpdateRunnerIncompatibleError } = await import("./apply-runner-launch.js");
  try {
    return { launch: await prepare() };
  } catch (error) {
    if (error instanceof UpdateRunnerIncompatibleError) return { refusal: refused("update_preflight_refused", error.message) };
    throw error;
  }
}

async function materializeMove(env: HostUpdateEnvironment, plan: HandoffPlan) {
  const { materializeRunnerLaunch } = await import("./apply-runner-launch.js");
  return await materializeRunnerLaunch({ currentCliPath: plan.npm.cliPath, homeDir: env.homeDir });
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
  const { materializeRunnerLaunch } = await import("./apply-runner-launch.js");
  return await materializeRunnerLaunch({ currentCliPath: plan.controllerCli, homeDir: env.homeDir });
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
  // Advisory sub-steps of a running operation's current runner attempt only; an absent, foreign, earlier or malformed file is the journal-only view.
  const detail = async (current: ApplyJournal) => (current.state === "running" ? await readApplyProgress(paths, current) : undefined);
  const waitingForBootstrap = journal.state === "submitting" && env.now().getTime() - Date.parse(journal.updatedAt) < SUBMISSION_GRACE_MS;
  if (journal.state !== "terminal" && journal.state !== "resumable" && !waitingForBootstrap && await updaterEnded(env, journal)) {
    // Do not mistake a terminal write or replacement operation for a crash.
    const latest = await read();
    if (latest === undefined) return null;
    if (latest === "unreadable") return latest;
    const ended = latest.operationId === journal.operationId && latest.updatedAt === journal.updatedAt;
    return projectOperation(latest, ended, ended ? undefined : await detail(latest));
  }
  return projectOperation(journal, false, await detail(journal));
}

function projectOperation(journal: ApplyJournal, ended: boolean, detail?: ApplyProgress): WebHostUpdateOperation | null {
  const { target } = journal;
  const move = journal.handoff?.plan;
  // A move transfers its frozen cohort: every owned running service, the console last.
  const plan = journal.plan ?? (move === undefined ? undefined : {
    cohort: move.cohort, selection: { agents: "all" as const, console: true }, notRunning: move.notRunning, managedElsewhere: move.managedElsewhere,
  });
  if (target === null || plan === undefined) return null;
  const services = new Map<string, WebHostUpdateServiceProgress>();
  // A resumed move keeps the rows of its earlier runner attempt until this attempt's preflight rewrites them.
  // This attempt began at its `running` phase, or at a resume still waiting for its runner.
  const run = applyRunnerAttempt(journal);
  const resume = journal.phases.map((phase) => phase.name).lastIndexOf("handoff:resumed");
  const attemptAt = resume > (run?.phase ?? -1) ? journal.phases[resume]!.at : run?.at;
  const attemptMs = attemptAt === undefined ? undefined : Date.parse(attemptAt);
  const live = (journal.state === "running" || journal.state === "submitting") && !ended;
  const add = (label: string, kind: WebHostUpdateServiceProgress["kind"], recorded: WebHostUpdateServiceProgress["state"], updatedAt?: string): void => {
    const id = serviceId(label);
    const displayName = kind === "web-console" ? "Web console" : label.replace(/^com\.mono-agent\./u, "").replace(/-[0-9a-f]{8}$/u, "").slice(0, 80) || "Agent";
    // A restart an earlier attempt left mid-way is history while this attempt runs: waiting for this attempt, never its current step.
    const earlier = recorded === "restarting" && live && updatedAt !== undefined && attemptMs !== undefined && Date.parse(updatedAt) < attemptMs;
    const state = earlier ? "pending" : recorded;
    // The sub-step only while it restarts, and only from this operation's own progress.
    const sub = state === "restarting" ? detail?.services[label] : undefined;
    const since = sub?.since ?? (updatedAt !== undefined && state !== "pending" ? updatedAt : undefined);
    services.set(id, { id, kind, displayName, state, ...(since === undefined ? {} : { since }), ...(sub === undefined ? {} : { step: sub.step }) });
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
    if (all || services.has(serviceId(entry.label))) add(entry.label, entry.kind === "web" ? "web-console" : "agent", entry.state, entry.updatedAt);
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
  const rows = [...services.values()];
  return {
    ...(retryServiceIds.length === 0 ? {} : { retryServiceIds }),
    ...(move === undefined ? {} : { kind: "move" as const, revision: handoffRevision(journal) }),
    operationId: journal.operationId, updatedAt: journal.updatedAt, stage, result,
    startedAt: journal.createdAt,
    progress: projectProgress(journal, rows, result !== "active", detail),
    // An ended move that stopped nothing blocks nothing: the console offers the first move again and its admission ends it.
    ...(result === "interrupted" ? { recoveryRequired: journal.state !== "terminal"
      && !(move !== undefined && journal.state !== "resumable" && endedMoveDisposition(journal) === "abandon") } : {}),
    services: [...services.values()],
    target: { channel: target.channel, commit: target.commit, ...(target.version === undefined ? {} : { version: target.version }) },
    ...(failure === undefined ? {} : { failure: { code: failure.code, message: failure.message, remedy: failure.remedy } }),
  };
}

/** In-place build steps, in the order the journal records their completion. */
const BUILD_PHASES: readonly ApplyPhaseName[] = ["build:verified-plan", "build:hold", "build:checkout", "build:install", "build:build", "build:attested"];
/** What the build does after each recorded step (index = steps completed). */
const BUILD_STEP_CODES = ["verifying-plan", "holding", "checking-out", "installing", "building", "attesting"] as const;
/** The console's restart sub-steps, in order (the advisory progress names them). */
const CONSOLE_STEPS = ["staging", "stopping", "publishing", "launching", "waiting-ready", "verifying"] as const;
/** Rows a restart works through; the rest (not running, on target, elsewhere) are never restarted. */
const RESTARTED: ReadonlySet<WebHostUpdateServiceProgress["state"]> = new Set(["pending", "restarting", "new", "failed", "needs-repair"]);
const PREFLIGHT_UNITS = 1_000;

/**
 * Segmented progress from the journal (the authority), refined by the
 * runner's advisory sub-steps when they belong to this operation's current
 * runner attempt. Counts are steps, never time: the browser draws a
 * determinate bar without an estimate. Cutover and console phases count from
 * the current attempt only (a resumed move re-runs them). Once the operation
 * ended, nothing is active: a part that started and did not finish failed,
 * the parts it never reached stay pending.
 */
function projectProgress(
  journal: ApplyJournal, rows: readonly WebHostUpdateServiceProgress[], finished: boolean, detail: ApplyProgress | undefined,
): WebHostUpdateProgress {
  const phases = journal.phases;
  type Mark = { readonly index: number; readonly at: string; readonly detail?: string };
  const latest = (name: ApplyPhaseName, from = 0): Mark | undefined => {
    for (let index = phases.length - 1; index >= from; index -= 1) {
      const phase = phases[index]!;
      if (phase.name === name) return { index, at: phase.at, ...(phase.detail === undefined ? {} : { detail: phase.detail }) };
    }
    return undefined;
  };
  // The current runner attempt: the latest `running`, unless a resume after it still waits for its runner.
  const resumed = latest("handoff:resumed");
  const latestRun = applyRunnerAttempt(journal);
  const attempt = latestRun !== undefined && (resumed === undefined || latestRun.phase > resumed.index) ? latestRun : undefined;
  const bound = attempt?.phase ?? resumed?.index;
  /** The latest such phase of the current runner attempt (after its `running`, or after a resume still waiting for one). */
  const current = (name: ApplyPhaseName): Mark | undefined => (bound === undefined ? undefined : latest(name, bound + 1));
  const after = (later: { readonly index: number } | undefined, earlier: { readonly index: number } | undefined): boolean =>
    later !== undefined && (earlier === undefined || later.index > earlier.index);
  const move = journal.handoff !== undefined;
  const running = attempt === undefined ? undefined : { index: attempt.phase, at: attempt.at };
  const segments: WebHostUpdateSegment[] = [];
  const segment = (id: WebHostUpdateSegment["id"], state: WebHostUpdateSegment["state"], completed: number, total: number | null,
    startedAt?: string, endedAt?: string): WebHostUpdateSegment =>
    ({ id, state, completed, total, ...(startedAt === undefined ? {} : { startedAt }), ...(endedAt === undefined ? {} : { endedAt }) });

  const firstRunning = phases.find((phase) => phase.name === "running");
  // This attempt's start: the operation's, or a resume's.
  const prepareSince = resumed?.at ?? journal.createdAt;
  segments.push(segment("prepare", running !== undefined ? "done" : "active", running === undefined ? 0 : 1, 1, prepareSince, running?.at));

  let buildStep: NonNullable<WebHostUpdateProgress["step"]> | undefined;
  /** Where the build ended (its last phase), when it did. */
  let built: Mark | undefined;
  if (move) {
    const published = latest("handoff:published");
    built = latest("handoff:built");
    const failedMove = current("handoff:failed");
    const cloneState = published !== undefined ? "done" : failedMove !== undefined ? "failed" : running !== undefined ? "active" : "pending";
    segments.push(segment("clone", cloneState, published === undefined ? 0 : 1, 1, latest("handoff:reserved")?.at ?? running?.at, published?.at));
    const buildState = built !== undefined ? "done" : published === undefined ? "pending" : failedMove !== undefined ? "failed" : "active";
    segments.push(segment("build", buildState, built === undefined ? 0 : 1, 1, published?.at, built?.at));
    if (cloneState === "active") buildStep = { code: "creating-clone", since: latest("handoff:reserved")?.at ?? running!.at };
    else if (buildState === "active") buildStep = { code: "building", since: published!.at };
  } else {
    built = latest("build:attested");
    const completed = BUILD_PHASES.filter((name) => latest(name) !== undefined).length;
    const failedBuild = latest("build:failed");
    const state = built !== undefined ? "done" : failedBuild !== undefined ? "failed" : running !== undefined ? "active" : "pending";
    const last = [...phases].reverse().find((phase) => (BUILD_PHASES as readonly string[]).includes(phase.name));
    segments.push(segment("build", state, built === undefined ? completed : BUILD_PHASES.length, BUILD_PHASES.length, firstRunning?.at, built?.at));
    if (state === "active") {
      buildStep = { code: BUILD_STEP_CODES[Math.min(completed, BUILD_STEP_CODES.length - 1)]!, since: last?.at ?? running!.at,
        completed, total: BUILD_PHASES.length };
    }
  }

  // The current cutover attempt: its last preflight, and what followed it.
  const preflight = current("cutover:preflight");
  const ready = after(current("cutover:ready"), preflight) ? current("cutover:ready") : undefined;
  const cutoverFailed = after(current("cutover:failed"), preflight) ? current("cutover:failed") : undefined;
  // Built, and this attempt has not begun its preflight yet: it is proving what it built (a resumed move re-proves its clone).
  const proving = preflight === undefined && built !== undefined && running !== undefined && !finished;
  const provingSince = proving ? (built!.index > running!.index ? built!.at : running!.at) : undefined;
  const preflightState = ready !== undefined ? "done" : proving ? "active" : preflight === undefined ? "pending" : cutoverFailed !== undefined ? "failed" : "active";
  const sub = detail?.step;
  const fraction = preflightState !== "active" || sub === undefined || preflight === undefined ? undefined : preflightFraction(sub);
  segments.push(segment("preflight", preflightState,
    preflightState === "done" ? PREFLIGHT_UNITS : fraction === undefined ? 0 : Math.round(fraction * PREFLIGHT_UNITS),
    preflightState === "done" || fraction !== undefined ? PREFLIGHT_UNITS : null, preflight?.at ?? provingSince, ready?.at ?? cutoverFailed?.at));

  // Agents and the console: the services this attempt restarts (its cohort).
  const cohort = restartCohort(rows, ready);
  const agents = rows.filter((row) => row.kind === "agent" && cohort.has(row));
  const doneRow = (row: WebHostUpdateServiceProgress): boolean => row.state === "new" || row.state === "skipped-changed";
  const agentsDone = agents.filter(doneRow).length;
  const agentsFailed = agents.some((row) => row.state === "failed" || row.state === "needs-repair");
  const webRestart = after(current("web:restarting"), ready) ? current("web:restarting") : undefined;
  const agentsEnd = agents.length > 0 && agentsDone === agents.length
    ? agents.map((row) => row.since ?? "").sort().at(-1) || webRestart?.at : undefined;
  const agentsState = preflightState !== "done" ? "pending"
    : agents.length === 0 ? "skipped" : agentsFailed ? "failed" : agentsDone === agents.length ? "done" : "active";
  segments.push(segment("agents", agentsState, agentsDone, agents.length, ready?.at, agentsState === "done" ? agentsEnd : undefined));

  const consoleRow = rows.find((row) => row.kind === "web-console" && cohort.has(row));
  const consoleEnd = after(current("web:new"), webRestart) ? current("web:new") : after(current("web:failed"), webRestart) ? current("web:failed") : undefined;
  let consoleState: WebHostUpdateSegment["state"];
  if (preflightState !== "done") consoleState = "pending";
  else if (consoleRow === undefined) consoleState = "skipped";
  else if (doneRow(consoleRow)) consoleState = "done";
  else if (consoleRow.state === "failed" || consoleRow.state === "needs-repair") consoleState = "failed";
  else if (consoleRow.state === "restarting") consoleState = "active";
  else consoleState = "pending";
  const consoleSub = consoleRow?.step === undefined ? -1 : (CONSOLE_STEPS as readonly string[]).indexOf(consoleRow.step);
  const boundary = after(current("web:launch-boundary"), webRestart);
  const [consoleCompleted, consoleTotal] = consoleState === "done" ? [CONSOLE_STEPS.length, CONSOLE_STEPS.length]
    : consoleSub >= 0 ? [consoleSub, CONSOLE_STEPS.length] : consoleState === "active" ? [boundary ? 1 : 0, 2] : [0, CONSOLE_STEPS.length];
  segments.push(segment("console", consoleState, consoleCompleted, consoleTotal, webRestart?.at, consoleEnd?.at));

  // Ended: a part that started and did not finish failed (it is never still running); the rest were not reached.
  const settled = finished ? segments.map((entry) => (entry.state === "active" ? { ...entry, state: "failed" as const } : entry)) : segments;
  const now = finished ? undefined : settled.find((entry) => entry.state === "active");
  const phase: WebHostUpdateProgress["phase"] = finished ? "done" : now?.id ?? "finishing";
  let step: WebHostUpdateProgress["step"];
  switch (phase) {
    case "prepare": step = { code: "preparing", since: prepareSince }; break;
    case "clone": case "build": step = buildStep; break;
    case "preflight":
      step = preflight !== undefined && sub !== undefined && (sub.code === "inspecting" || sub.code === "validating" || sub.code === "staging")
        ? { code: sub.code, since: sub.since, ...(sub.completed === undefined ? {} : { completed: sub.completed }), ...(sub.total === undefined ? {} : { total: sub.total }) }
        : { code: "checking-services", since: preflight?.at ?? provingSince! };
      break;
    case "agents": step = { code: "restarting-agents", since: ready!.at, completed: agentsDone, total: agents.length }; break;
    case "console": step = { code: "replacing-console", since: webRestart?.at ?? journal.updatedAt }; break;
    case "finishing": step = { code: "finishing", since: phases.at(-1)!.at }; break;
    default: step = undefined;
  }
  return { phase, segments: settled, ...(step === undefined ? {} : { step }), detailed: !finished && detail !== undefined };
}

/**
 * The services the current attempt restarts: every row still in (or through)
 * the restart sequence, plus the ones it left untouched because they changed
 * *during* the restarts (they count as done). A row skipped as changed in the
 * preflight was never in the sequence. The journal does not order a skip
 * against the ready point other than by time, so a skip stamped in the same
 * millisecond is ambiguous: the ready phase's own count (`N to restart`)
 * decides it when it can, and otherwise it is left out (a conservative total,
 * never a restart claimed done).
 */
function restartCohort(
  rows: readonly WebHostUpdateServiceProgress[], ready: { readonly at: string; readonly detail?: string } | undefined,
): ReadonlySet<WebHostUpdateServiceProgress> {
  const cohort = new Set(rows.filter((row) => RESTARTED.has(row.state)));
  if (ready === undefined) return cohort;
  const readyMs = Date.parse(ready.at);
  const skipped = rows.filter((row) => row.state === "skipped-changed");
  const ambiguous: WebHostUpdateServiceProgress[] = [];
  for (const row of skipped) {
    const since = row.since === undefined ? Number.NaN : Date.parse(row.since);
    if (since > readyMs) cohort.add(row);
    else if (!(since < readyMs)) ambiguous.push(row);
  }
  const counted = /^(\d{1,4}) to restart$/u.exec(ready.detail ?? "")?.[1];
  if (ambiguous.length > 0 && counted !== undefined && Number(counted) - cohort.size === ambiguous.length) {
    for (const row of ambiguous) cohort.add(row);
  }
  return cohort;
}

/** How far the cutover preflight is (0–1): inspecting, validating and staging each take a third. */
function preflightFraction(step: NonNullable<ApplyProgress["step"]>): number | undefined {
  const part = (completed: number | undefined, total: number | undefined): number =>
    total === undefined || total <= 0 ? 0 : Math.min(1, Math.max(0, (completed ?? 0) / total));
  switch (step.code) {
    case "inspecting": return part(step.completed, step.total) / 3;
    case "validating": return (1 + part(step.completed, step.total)) / 3;
    case "staging": {
      const closures = step.total ?? 0;
      const runtime = step.runtime === undefined ? 0 : Math.min(0.99, part(step.runtime.completed, step.runtime.total));
      const staged = closures <= 0 ? runtime : Math.min(1, ((step.completed ?? 0) + runtime) / closures);
      return (2 + staged) / 3;
    }
    default: return undefined;
  }
}
