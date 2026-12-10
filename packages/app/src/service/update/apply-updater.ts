import { realpath, rm } from "node:fs/promises";

import { activeFixtureAccountScope, fixtureScopeEnvironment, scopedFixedServiceLabel } from "../../host/fixture-account-home.js";
import { buildEnvironmentArguments, escapeXml } from "../launchd/launchd.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import { readOwnerPrivateLaunchdPlist, writeOwnerPrivateLaunchdFile } from "../launchd/plist-files.js";
import {
  APPLY_JOURNAL_SCHEMA,
  applyPaths,
  boundedDetail,
  isApplyOperationId,
  readApplyJournal,
  withApplyPhase,
  writeApplyJournal,
} from "./apply-journal.js";
import type { ApplyJournal } from "./apply-journal.js";
import { clearUpdateHold, readUpdateHoldRecord } from "./apply-hold.js";
import type { ApplyPlan } from "./apply-plan.js";
import { HANDOFF_MAX_ATTEMPTS, handoffRevision } from "./handoff-plan.js";
import type { HandoffPlan } from "./handoff-plan.js";
import { handoffEndpoint } from "./handoff-tips.js";
import { ensurePrivateUpdatesDirectory, isErrno, readUpdatePolicy, UpdateLockBusyError, withUpdateLock } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/**
 * One-shot launchd updater job. Deliberately outside the `com.mono-agent.*`
 * agent namespace. RunAtLoad, no KeepAlive, no calendar: it runs exactly once
 * per bootstrap. Its plist lives in the private update state directory, never
 * in the LaunchAgents autoload directory, so it cannot relaunch at login.
 */
export const PRODUCTION_UPDATER_LAUNCHD_LABEL = "com.mono-agent-update";
export const UPDATER_LAUNCHD_LABEL: string = scopedFixedServiceLabel(
  PRODUCTION_UPDATER_LAUNCHD_LABEL,
  activeFixtureAccountScope(),
);
/** Reserved runner entrypoint shipped in the app distribution (`dist/`). */
export { UPDATE_APPLY_RUNNER_ENTRY_FILE } from "./apply-runner-entry-file.js";
const OPERATION_LOCK_WAIT_MS = 15_000;

export interface UpdaterRunnerLaunch {
  /** Node executable recorded by the immutable managed runtime. */
  readonly nodePath: string;
  /** `dist/update-apply-runner-entry.js` inside the verified immutable closure. */
  readonly entryPath: string;
  /** Path-free runner launch proof (see apply-runner-launch.ts). */
  readonly launchProof: string;
}

export interface UpdaterPlistInput extends UpdaterRunnerLaunch {
  readonly label: string;
  readonly operationId: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
}

/** Fixed, secret-free updater environment; carries the fixture scope only under a fixture. */
export function updaterEnvironment(): Readonly<Record<string, string>> {
  return { PATH: "/usr/bin:/bin", ...fixtureScopeEnvironment() };
}

export function updaterPlistInput(paths: UpdatePaths, operationId: string, launch: UpdaterRunnerLaunch): UpdaterPlistInput {
  return {
    ...launch,
    label: UPDATER_LAUNCHD_LABEL,
    operationId,
    cwd: paths.directory,
    environment: updaterEnvironment(),
  };
}

function assertPlainArgument(value: string, name: string): void {
  if (value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`Updater ${name} is not a safe launchd argument.`);
}

export function buildUpdaterProgramArguments(input: UpdaterPlistInput): readonly string[] {
  if (!isApplyOperationId(input.operationId)) throw new Error("Updater operation id is invalid.");
  const args = [
    "/usr/bin/env",
    "-i",
    ...buildEnvironmentArguments(input.environment),
    input.nodePath,
    input.entryPath,
    "--operation",
    input.operationId,
    "--expected-runner-launch",
    input.launchProof,
  ];
  for (const argument of args) assertPlainArgument(argument, "program argument");
  return args;
}

export function buildUpdaterPlistXml(input: UpdaterPlistInput): string {
  assertPlainArgument(input.label, "label");
  assertPlainArgument(input.cwd, "working directory");
  const argsXml = buildUpdaterProgramArguments(input).map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(input.cwd)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>/dev/null</string>
  <key>ProcessType</key>
  <string>Standard</string>
</dict>
</plist>
`;
}

export type StrictLabelProbe =
  | { readonly state: "loaded"; readonly pid?: number; readonly output: string }
  | { readonly state: "absent" }
  | { readonly state: "unknown"; readonly detail: string };

/**
 * Unlike `launchdServiceInfo`, a nonzero `launchctl print` is NOT absence:
 * only launchd's explicit "could not find service" answer (exit 113) is.
 */
export async function probeLaunchdLabelStrict(runner: LaunchctlRunner, label: string, uid: number): Promise<StrictLabelProbe> {
  let result;
  try {
    result = await runner(["print", `gui/${String(uid)}/${label}`]);
  } catch (error) {
    return { state: "unknown", detail: boundedDetail(error instanceof Error ? error.message : String(error)) };
  }
  if (result.code === 0) {
    const pids = [...result.stdout.matchAll(/^\tpid = (\d+)$/gmu)];
    if (pids.length > 1) return { state: "unknown", detail: "launchctl reported more than one pid" };
    const pid = pids[0]?.[1] === undefined ? undefined : Number(pids[0][1]);
    return pid === undefined ? { state: "loaded", output: result.stdout } : { state: "loaded", pid, output: result.stdout };
  }
  if (result.code === 113 && /could not find service/iu.test(`${result.stdout}\n${result.stderr}`)) return { state: "absent" };
  return { state: "unknown", detail: `launchctl print exited ${String(result.code)}` };
}

export interface AdmissionInput {
  readonly paths: UpdatePaths;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly now: () => Date;
  readonly operationId: string;
  readonly checkoutPath: string;
  /** The runner to launch: required for an update and a first move; a resume relaunches the move's recorded runner instead. */
  readonly launch?: UpdaterRunnerLaunch;
  /**
   * A resume re-verifies the move's recorded runner closure with this
   * (`verifyRunnerLaunch`, injected to keep the launch proof out of this
   * module's imports). Required for a resume.
   */
  readonly verifyRunner?: (launch: UpdaterRunnerLaunch) => Promise<void>;
  readonly writePrivateFile?: (path: string, contents: string) => Promise<void>;
  readonly lockWaitMs?: number;
  /**
   * What is admitted: the preflight's exact in-place plan, a first move to
   * the managed clone, or a resume of the unfinished move named by its
   * operation id and the journal revision (`handoffRevision`) the owner confirmed.
   */
  readonly plan?: ApplyPlan;
  readonly handoff?: HandoffPlan;
  readonly resume?: { readonly revision: string };
  /**
   * The caller holds the policy lock, so an interrupted move's commit can be
   * finished here. Required for a move or a resume: the policy must still
   * enroll the move's npm install on nightly, trusting its pinned endpoint,
   * and it cannot change until the journal is written.
   */
  readonly policyLocked?: boolean;
}

export type AdmissionResult =
  | { readonly kind: "submitted"; readonly reconciled: boolean }
  | { readonly kind: "refused"; readonly reason: "pending-operation" | "journal-unreadable" | "live-job" | "job-state-unknown" | "busy" | "bootstrap-refused" | "submission-failed" | "hold-foreign" | "handoff-recovery-required" | "resume-stale" | "policy-changed" | "managed-clone-path-unsafe"; readonly detail: string }
  | { readonly kind: "ambiguous"; readonly detail: string };

/**
 * Admit exactly one updater job. Under the operation lock: refuse a pending
 * journal or any non-absent label (a terminal operation's provably ended job
 * is cleaned up first), write the journal (`submitting`) and the private plist
 * BEFORE bootstrap, and after a failed bootstrap reconcile from the label
 * instead of submitting again.
 */
export async function admitUpdaterJob(input: AdmissionInput): Promise<AdmissionResult> {
  const { paths } = input;
  const kinds = [input.plan, input.handoff, input.resume].filter((entry) => entry !== undefined).length;
  if (kinds !== 1) throw new Error("An admission names exactly one plan, move or resume.");
  if ((input.plan !== undefined && (input.plan.operationId !== input.operationId || input.plan.checkoutPath !== input.checkoutPath))
    || (input.handoff !== undefined && (input.handoff.operationId !== input.operationId || input.handoff.clone.repo !== input.checkoutPath))) {
    throw new Error("The apply plan does not belong to this admission.");
  }
  if ((input.handoff !== undefined || input.resume !== undefined) && input.policyLocked !== true) {
    throw new Error("A move to the managed clone is admitted under the policy lock.");
  }
  if (input.resume === undefined && input.launch === undefined) throw new Error("An update or a first move needs its runner launch.");
  if (input.resume !== undefined && input.verifyRunner === undefined) throw new Error("A resume re-verifies the move's recorded runner.");
  const apply = applyPaths(paths);
  await ensurePrivateUpdatesDirectory(paths);
  try {
    return await withUpdateLock(apply.operationLockPath, "The update apply operation", async () => {
      // Before reconciliation: a resume confirmed from an ended attempt (journal
      // still `running`) names that revision; reconciliation re-proves it ended.
      const before = await readApplyJournal(paths);
      const reconciled = await reconcileEndedUpdaterLocked(input);
      if (reconciled.kind === "refused") return reconciled;
      const { probe } = reconciled;
      if (probe.state === "loaded") return { kind: "refused", reason: "live-job", detail: "an updater job is already loaded; it is never replaced" };
      if (probe.state === "unknown") return { kind: "refused", reason: "job-state-unknown", detail: probe.detail };
      const at = input.now().toISOString();
      const current = await readApplyJournal(paths);
      const resumable = current.kind === "valid" && current.journal.state === "resumable" ? current.journal : undefined;
      let journal: ApplyJournal;
      let launch = input.launch;
      if (input.resume !== undefined) {
        // Exactly the move the owner confirmed: same operation, and the journal
        // revision it saw (or that of the attempt this reconciliation just ended).
        const endedHere = before.kind === "valid" && (before.journal.state === "running" || before.journal.state === "submitting")
          && before.journal.operationId === input.operationId && handoffRevision(before.journal) === input.resume.revision;
        if (resumable === undefined || resumable.operationId !== input.operationId || resumable.checkoutPath !== input.checkoutPath
          || (handoffRevision(resumable) !== input.resume.revision && !endedHere)) {
          const finished = current.kind === "valid" && current.journal.operationId === input.operationId && current.journal.outcome?.result === "succeeded";
          return { kind: "refused", reason: "resume-stale", detail: finished ? "the move already finished"
            : "the interrupted move changed or is no longer resumable; check its status and confirm again" };
        }
        const record = resumable.handoff!;
        if (record.progress.attempt >= HANDOFF_MAX_ATTEMPTS) {
          return { kind: "refused", reason: "submission-failed", detail: "the move was resumed too many times; inspect `mono-agent update status`" };
        }
        const policy = await handoffPolicyRefusal(paths, record.plan);
        if (policy !== undefined) return policy;
        // The first attempt's verified runner closure, re-verified: never the npm install as it is now.
        if (record.runner === undefined) {
          return { kind: "refused", reason: "submission-failed", detail: "the move recorded no runner to resume it with; inspect `mono-agent update status`" };
        }
        try {
          await input.verifyRunner!(record.runner);
        } catch (error) {
          return { kind: "refused", reason: "submission-failed",
            detail: boundedDetail(`the move's runner closure is no longer intact (${error instanceof Error ? error.message : String(error)})`) };
        }
        launch = record.runner;
        journal = withApplyPhase({
          ...resumable,
          handoff: { ...record, progress: { ...record.progress, attempt: record.progress.attempt + 1 } },
          state: "submitting",
          updater: { label: UPDATER_LAUNCHD_LABEL },
        }, "handoff:resumed", at);
      } else {
        if (resumable !== undefined) {
          return { kind: "refused", reason: "handoff-recovery-required", detail: `the move ${resumable.operationId} to the managed clone must be resumed first` };
        }
        if (input.handoff !== undefined) {
          const policy = await handoffPolicyRefusal(paths, input.handoff);
          if (policy !== undefined) return policy;
          const { prepareSourceLocation, reservationPaths } = await import("./handoff-reservation.js");
          try {
            const reservation = reservationPaths(await realpath(paths.home));
            if (reservation.repo !== input.handoff.clone.repo) throw new Error("the managed checkout path changed");
            await prepareSourceLocation(reservation);
          } catch (error) {
            return { kind: "refused", reason: "managed-clone-path-unsafe", detail: boundedDetail(error instanceof Error ? error.message : String(error)) };
          }
        }
        const target = input.plan !== undefined
          ? { channel: input.plan.channel, commit: input.plan.targetCommit, ...(input.plan.targetVersion === undefined ? {} : { version: input.plan.targetVersion }) }
          : { channel: "nightly" as const, commit: input.handoff!.pins.mainCommit };
        journal = {
          schema: APPLY_JOURNAL_SCHEMA,
          operationId: input.operationId,
          checkoutPath: input.checkoutPath,
          target,
          ...(input.plan === undefined ? {} : { plan: input.plan }),
          ...(input.handoff === undefined ? {} : { handoff: { plan: input.handoff, progress: { stage: "admitted" as const, attempt: 1 }, runner: input.launch! } }),
          state: "submitting",
          createdAt: at,
          updatedAt: at,
          phases: [{ name: "submitting", at }],
          services: [],
          updater: { label: UPDATER_LAUNCHD_LABEL },
          outcome: null,
        };
      }
      await writeApplyJournal(paths, journal);
      try {
        const plist = buildUpdaterPlistXml(updaterPlistInput(paths, input.operationId, launch!));
        await (input.writePrivateFile ?? writeOwnerPrivateLaunchdFile)(apply.updaterPlistPath, plist);
      } catch (error) {
        // Bootstrap was never attempted, so nothing can be running: the
        // operation is terminal, not ambiguous. Best effort if the journal
        // itself has become unwritable.
        const failedAt = input.now().toISOString();
        const detail = boundedDetail(`the updater definition could not be written: ${error instanceof Error ? error.message : String(error)}`);
        await writeApplyJournal(paths, notLaunched(journal, failedAt, detail)).catch(() => undefined);
        return { kind: "refused", reason: "submission-failed", detail };
      }
      let bootstrapCode: number;
      try {
        bootstrapCode = (await input.runner(["bootstrap", `gui/${String(input.uid)}`, apply.updaterPlistPath])).code;
      } catch {
        bootstrapCode = -1;
      }
      if (bootstrapCode === 0) return { kind: "submitted", reconciled: false };
      const after = await probeLaunchdLabelStrict(input.runner, UPDATER_LAUNCHD_LABEL, input.uid);
      if (after.state === "loaded") return { kind: "submitted", reconciled: true };
      if (after.state === "absent") {
        const failedAt = input.now().toISOString();
        await writeApplyJournal(paths, notLaunched(journal, failedAt, `launchd refused the updater job (exit ${String(bootstrapCode)})`));
        return { kind: "refused", reason: "bootstrap-refused", detail: `launchctl bootstrap exited ${String(bootstrapCode)}` };
      }
      // Neither proven loaded nor proven absent: keep `submitting`, never resubmit.
      return { kind: "ambiguous", detail: `bootstrap exited ${String(bootstrapCode)} and ${after.detail}` };
    }, input.lockWaitMs ?? OPERATION_LOCK_WAIT_MS);
  } catch (error) {
    if (error instanceof UpdateLockBusyError) return { kind: "refused", reason: "busy", detail: error.message };
    throw error;
  }
}

/**
 * Under the policy lock (held by the caller): the policy must still enroll
 * the move's npm install on nightly with the pinned endpoint first in its
 * trusted set. Otherwise the move is not admitted.
 */
async function handoffPolicyRefusal(paths: UpdatePaths, plan: HandoffPlan): Promise<Extract<AdmissionResult, { kind: "refused" }> | undefined> {
  const read = await readUpdatePolicy(paths);
  const refused = (detail: string): Extract<AdmissionResult, { kind: "refused" }> => ({ kind: "refused", reason: "policy-changed", detail });
  if (read.kind !== "valid") return refused("the update policy no longer enrolls this npm installation");
  const policy = read.policy;
  if (policy.sourceKind !== "npm-install" || policy.packageRoot !== plan.npm.packageRoot) return refused("the update policy no longer enrolls this npm installation");
  if (policy.channel !== "nightly") return refused("the update policy is no longer on nightly");
  if (handoffEndpoint(policy.trustedUpstreams)?.url !== plan.pins.endpoint) return refused("the update policy no longer trusts the upstream the move pinned");
  return undefined;
}

/**
 * No updater process ran for this attempt. An in-place update or a new move
 * ends `failed`; a resumed move goes back to `resumable` (its earlier
 * attempts may have stopped services, so it is never ended here).
 */
function notLaunched(journal: ApplyJournal, at: string, detail: string): ApplyJournal {
  if (journal.handoff !== undefined && journal.handoff.progress.attempt > 1) {
    return withApplyPhase({ ...journal, state: "resumable", updater: { label: journal.updater.label } }, "handoff:resumable", at, {}, detail);
  }
  return withApplyPhase(journal, "terminal", at, { state: "terminal", outcome: { result: "failed", at, detail } });
}

type ReconcileRefusal = Extract<AdmissionResult, { kind: "refused" }>;

/**
 * Under the operation lock: an unfinished journal whose updater launchd
 * proves ended (absent, or listed with exit or signal evidence and no PID)
 * is recorded `abandoned`; a terminal operation's leftover hold (same
 * operation id) is cleared; a terminal operation's provably ended job is
 * removed. A live or unknown job, an unreadable journal and a hold naming
 * another operation are refusals; nothing else is touched.
 */
async function reconcileEndedUpdaterLocked(input: {
  readonly paths: UpdatePaths;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly now: () => Date;
  readonly policyLocked?: boolean;
}): Promise<{ readonly kind: "ok"; readonly probe: StrictLabelProbe } | ReconcileRefusal> {
  const { paths } = input;
  const apply = applyPaths(paths);
  let current = await readApplyJournal(paths);
  if (current.kind === "invalid") return { kind: "refused", reason: "journal-unreadable", detail: current.detail };
  let probe = await probeLaunchdLabelStrict(input.runner, UPDATER_LAUNCHD_LABEL, input.uid);
  if (current.kind === "valid" && current.journal.handoff !== undefined
    && (current.journal.state === "submitting" || current.journal.state === "running")) {
    // Only the handoff reconciler ends a move, and only after launchd proves its attempt ended.
    const ended = probe.state === "absent" || (probe.state === "loaded" && isProvenEnded(probe));
    if (!ended) {
      return { kind: "refused", reason: "pending-operation", detail: `operation ${current.journal.operationId} is ${current.journal.state}` };
    }
    const reconciled = await reconcileEndedHandoffLocked(paths, current.journal, input.now, input.policyLocked === true);
    if (typeof reconciled === "string") return { kind: "refused", reason: "pending-operation", detail: reconciled };
    current = { kind: "valid", journal: reconciled };
  }
  if (current.kind === "valid" && current.journal.state !== "terminal" && current.journal.state !== "resumable") {
    // A dead updater (job absent, or listed but provably ended) leaves an
    // unfinished journal and maybe a hold: record it abandoned and clear
    // only that operation's hold. A live or unknown job is never touched.
    const ended = probe.state === "absent" || (probe.state === "loaded" && isProvenEnded(probe));
    if (!ended) {
      return { kind: "refused", reason: "pending-operation", detail: `operation ${current.journal.operationId} is ${current.journal.state}` };
    }
    // Validate the hold BEFORE recording anything: a refusal leaves the
    // unfinished operation exactly as it was.
    const refusal = await holdRefusal(paths, current.journal.operationId);
    if (refusal !== undefined) return refusal;
    const abandonedAt = input.now().toISOString();
    const abandoned = withApplyPhase(current.journal, "terminal", abandonedAt, {
      state: "terminal",
      outcome: { result: "abandoned", at: abandonedAt, detail: "the updater ended without finishing; reconciled by the next update" },
    });
    await writeApplyJournal(paths, abandoned);
    current = { kind: "valid", journal: abandoned };
  }
  if (current.kind === "valid" && current.journal.handoff === undefined) {
    const refusal = await holdRefusal(paths, current.journal.operationId);
    if (refusal !== undefined) return refusal;
    if ((await readUpdateHoldRecord(paths)).kind === "valid") await clearUpdateHold(paths, current.journal.operationId);
  }
  if (probe.state === "loaded" && current.kind === "valid" && isProvenEnded(probe)) {
    // A previous terminal operation's job that launchd still lists but that
    // provably ended is removed; anything else is never replaced.
    const cleaned = await removeEndedUpdaterJobLocked(input.runner, input.uid, apply.updaterPlistPath);
    if (cleaned.kind === "refused") return { kind: "refused", reason: "job-state-unknown", detail: cleaned.detail };
    probe = { state: "absent" };
  }
  if (probe.state === "unknown") return { kind: "refused", reason: "job-state-unknown", detail: probe.detail };
  return { kind: "ok", probe };
}

/**
 * A move whose attempt launchd proves ended: finish an interrupted commit
 * (needs the policy lock), keep a move that may have stopped a service
 * `resumable`, and end one that provably stopped nothing after setting its
 * own recorded checkout aside. Returns a reason when it cannot decide.
 */
async function reconcileEndedHandoffLocked(
  paths: UpdatePaths,
  journal: ApplyJournal,
  now: () => Date,
  policyLocked: boolean,
): Promise<ApplyJournal | string> {
  const { commitHandoffLocked, endedMoveDisposition, handoffReservationPaths } = await import("./handoff-commit.js");
  const record = journal.handoff!;
  const at = now().toISOString();
  if (record.progress.stage === "commit-intent") {
    if (!policyLocked) return `the move ${journal.operationId} must finish binding the update policy; run \`mono-agent update\``;
    return await commitHandoffLocked({ paths, operationId: journal.operationId, now, mode: "reconcile" });
  }
  if (endedMoveDisposition(journal) === "resume") {
    const resumable = withApplyPhase({ ...journal, state: "resumable", updater: { label: journal.updater.label } }, "handoff:resumable", at, {},
      "the updater ended during the move; resume it to finish");
    await writeApplyJournal(paths, resumable);
    return resumable;
  }
  const { retireReservation } = await import("./handoff-reservation.js");
  const retired = await retireReservation(handoffReservationPaths(record.plan), record.progress.reservation, journal.operationId);
  const cleanup = retired.kind === "left" || retired.kind === "set-aside" ? ` ${retired.detail}.` : "";
  const ended = withApplyPhase(journal, "terminal", at, {
    state: "terminal",
    outcome: { result: "abandoned", at, detail: boundedDetail(`The updater ended before the move stopped any service; nothing was moved and the update policy is unchanged.${cleanup}`) },
  });
  await writeApplyJournal(paths, ended);
  return ended;
}

/** A hold that is unreadable or names another operation refuses reconciliation. */
async function holdRefusal(paths: UpdatePaths, operationId: string): Promise<ReconcileRefusal | undefined> {
  const hold = await readUpdateHoldRecord(paths);
  if (hold.kind === "unreadable") return { kind: "refused", reason: "hold-foreign", detail: "the update apply hold is unreadable" };
  if (hold.kind === "valid" && hold.hold.operationId !== operationId) {
    return { kind: "refused", reason: "hold-foreign", detail: "the update apply hold names another operation" };
  }
  return undefined;
}

/**
 * Reconcile an updater that ended without finishing, before a new update's
 * preflight reads the hold and journal (`mono-agent update`). Same rules as
 * admission; a live or unknown job keeps the operation pending.
 */
export async function reconcileEndedUpdater(input: {
  readonly paths: UpdatePaths;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly now: () => Date;
  readonly lockWaitMs?: number;
}): Promise<{ readonly kind: "ok" } | ReconcileRefusal> {
  await ensurePrivateUpdatesDirectory(input.paths);
  try {
    // Policy lock, then the operation lock (the order every admission keeps):
    // an interrupted move's commit binds the policy here.
    return await withUpdateLock(input.paths.policyLockPath, "The update policy", async () =>
      await withUpdateLock(applyPaths(input.paths).operationLockPath, "The update apply operation", async () => {
        const reconciled = await reconcileEndedUpdaterLocked({ ...input, policyLocked: true });
        return reconciled.kind === "ok" ? { kind: "ok" as const } : reconciled;
      }, input.lockWaitMs ?? OPERATION_LOCK_WAIT_MS), input.lockWaitMs ?? OPERATION_LOCK_WAIT_MS);
  } catch (error) {
    if (error instanceof UpdateLockBusyError) return { kind: "refused", reason: "busy", detail: error.message };
    throw error;
  }
}

type CleanupResult =
  | { readonly kind: "cleaned" }
  | { readonly kind: "refused"; readonly detail: string };

/**
 * Ended means launchd says `not running`, shows no pid AND records a numeric
 * exit code or terminating signal. A newly bootstrapped job that has not run
 * yet has neither; `(never exited)` alone is not termination evidence.
 */
export function isProvenEnded(probe: Extract<StrictLabelProbe, { state: "loaded" }>): boolean {
  return probe.pid === undefined
    && /^\tstate = not running$/mu.test(probe.output)
    && (/^\tlast exit code = -?\d+(?:: .*)?$/mu.test(probe.output)
      || /^\tlast terminating signal = [^\r\n]+: [1-9]\d*$/mu.test(probe.output));
}

/** Caller holds the operation lock and has proven the journal terminal. */
async function removeEndedUpdaterJobLocked(runner: LaunchctlRunner, uid: number, plistPath: string): Promise<CleanupResult> {
  let probe = await probeLaunchdLabelStrict(runner, UPDATER_LAUNCHD_LABEL, uid);
  if (probe.state === "unknown") return { kind: "refused", detail: probe.detail };
  if (probe.state === "loaded") {
    if (!isProvenEnded(probe)) return { kind: "refused", detail: "the updater job is still running" };
    await runner(["bootout", `gui/${String(uid)}/${UPDATER_LAUNCHD_LABEL}`]);
    probe = await probeLaunchdLabelStrict(runner, UPDATER_LAUNCHD_LABEL, uid);
    if (probe.state !== "absent") return { kind: "refused", detail: "the ended updater job could not be proven removed" };
  }
  await rm(plistPath, { force: true });
  return { kind: "cleaned" };
}

export interface RunnerAuthenticationInput {
  readonly paths: UpdatePaths;
  readonly runner: LaunchctlRunner;
  readonly uid: number;
  readonly pid: number;
  readonly operationId: string;
  readonly launch: UpdaterRunnerLaunch;
  readonly now: () => Date;
  /** OS process start identity for `pid`. */
  readonly processStartedAt: (pid: number) => Promise<string>;
  readonly lockWaitMs?: number;
}

export class UpdaterAuthenticationError extends Error {
  constructor(detail: string) {
    super(`The updater refused to run: ${detail}.`);
    this.name = "UpdaterAuthenticationError";
  }
}

function argumentsBlock(output: string): readonly string[] | undefined {
  const lines = output.split("\n");
  const starts = lines.flatMap((line, index) => (line === "\targuments = {" ? [index] : []));
  if (starts.length !== 1) return undefined;
  const end = lines.indexOf("\t}", starts[0]! + 1);
  if (end < 0) return undefined;
  const args = lines.slice(starts[0]! + 1, end);
  return args.every((line) => line.startsWith("\t\t")) ? args.map((line) => line.slice(2)) : undefined;
}

/**
 * The runner authenticates itself before doing anything: the loaded definition
 * for the exact label matches the private plist it expects, its own PID is the
 * job's PID, and exactly one pending journal operation names it. On success
 * the journal moves to `running` with the updater's identity.
 */
export async function authenticateUpdaterRunner(input: RunnerAuthenticationInput): Promise<ApplyJournal> {
  const apply = applyPaths(input.paths);
  const expected = updaterPlistInput(input.paths, input.operationId, input.launch);
  return await withUpdateLock(apply.operationLockPath, "The update apply operation", async () => {
    const probe = await probeLaunchdLabelStrict(input.runner, UPDATER_LAUNCHD_LABEL, input.uid);
    if (probe.state !== "loaded") throw new UpdaterAuthenticationError("its launchd job is not provably loaded");
    if (probe.pid !== input.pid) throw new UpdaterAuthenticationError("its PID is not the job's PID");
    const paths = [...probe.output.matchAll(/^\tpath = (.+)$/gmu)].map((match) => match[1]);
    if (paths.length !== 1 || paths[0] !== apply.updaterPlistPath) {
      throw new UpdaterAuthenticationError("the loaded job was not bootstrapped from the private updater plist");
    }
    const loadedArgs = argumentsBlock(probe.output);
    const expectedArgs = buildUpdaterProgramArguments(expected);
    if (loadedArgs === undefined || loadedArgs.length !== expectedArgs.length
      || loadedArgs.some((arg, index) => arg !== expectedArgs[index])) {
      throw new UpdaterAuthenticationError("the loaded job definition does not match the expected updater");
    }
    let onDisk: string | undefined;
    try {
      onDisk = (await readOwnerPrivateLaunchdPlist(apply.updaterPlistPath)).contents;
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw new UpdaterAuthenticationError("the private updater plist is unsafe");
    }
    if (onDisk !== buildUpdaterPlistXml(expected)) {
      throw new UpdaterAuthenticationError("the private updater plist does not match the expected definition");
    }
    const read = await readApplyJournal(input.paths);
    if (read.kind !== "valid") throw new UpdaterAuthenticationError("no readable apply journal names it");
    const journal = read.journal;
    if (journal.state !== "submitting" || journal.operationId !== input.operationId
      || journal.updater.label !== UPDATER_LAUNCHD_LABEL || journal.updater.pid !== undefined) {
      throw new UpdaterAuthenticationError("no pending apply operation names this updater");
    }
    const at = input.now().toISOString();
    const running = withApplyPhase(journal, "running", at, {
      state: "running",
      updater: { label: UPDATER_LAUNCHD_LABEL, pid: input.pid, processStartedAt: boundedDetail(await input.processStartedAt(input.pid)).slice(0, 64) },
    });
    await writeApplyJournal(input.paths, running);
    return running;
  }, input.lockWaitMs ?? OPERATION_LOCK_WAIT_MS);
}

/** Serialize one runner journal mutation with admission and cleanup. */
export async function mutateApplyJournalLocked(
  paths: UpdatePaths,
  operationId: string,
  change: (journal: ApplyJournal) => ApplyJournal,
  lockWaitMs = OPERATION_LOCK_WAIT_MS,
): Promise<ApplyJournal> {
  return await withUpdateLock(applyPaths(paths).operationLockPath, "The update apply operation", async () => {
    const read = await readApplyJournal(paths);
    if (read.kind !== "valid" || read.journal.operationId !== operationId || read.journal.state !== "running") {
      throw new Error("The apply journal no longer names this running operation.");
    }
    const next = change(read.journal);
    await writeApplyJournal(paths, next);
    // The hold never outlives a terminal journal of its operation. If this
    // clear fails, the next admission clears it (same operation, terminal).
    if (next.state === "terminal") await clearUpdateHold(paths, operationId).catch(() => false);
    return next;
  }, lockWaitMs);
}
