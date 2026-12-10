import { dirname } from "node:path";

import { applyPaths, readApplyJournal, withApplyPhase, writeApplyJournal } from "./apply-journal.js";
import type { ApplyJournal } from "./apply-journal.js";
import { clearUpdateHold } from "./apply-hold.js";
import type { HandoffPlan } from "./handoff-plan.js";
import { reservationPaths } from "./handoff-reservation.js";
import type { ReservationPaths } from "./handoff-reservation.js";
import { readUpdatePolicy, UPDATE_POLICY_SCHEMA, withUpdateLock, writeUpdatePolicyLocked } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/**
 * The parts of the move to the managed clone that reconciliation shares with
 * the updater (kept apart from the build so admission and reconciliation do
 * not load it): the reservation paths, the stop evidence and the commit.
 */

export function handoffReservationPaths(plan: HandoffPlan): ReservationPaths {
  // repo = <canonical home>/.mono-agent/updates/source/repo
  return reservationPaths(dirname(dirname(dirname(dirname(plan.clone.repo)))));
}

/**
 * Whether this move may have stopped a member (any attempt): only stop
 * evidence (recorded under the member's lifecycle lock immediately before
 * the stop) or a member it brought up on the clone counts. A restart that
 * never got its lock stopped nothing.
 */
export function handoffTouchedServices(journal: Pick<ApplyJournal, "services">): boolean {
  return journal.services.some((service) => service.stoppedDefinition !== undefined || service.state === "new");
}

/**
 * The one classification of a move whose updater provably ended without
 * finishing: `resume` when it may have stopped something, ran more than one
 * attempt or recorded its commit intent (reconciliation turns it
 * `resumable`, or finishes the commit); otherwise `abandon`: nothing was
 * stopped, and the next admission ends it and sets its checkout aside.
 * Status (the console's offer), progress (whether recovery blocks the
 * console) and reconciliation all decide from this.
 */
export function endedMoveDisposition(journal: Pick<ApplyJournal, "services" | "handoff">): "resume" | "abandon" {
  const progress = journal.handoff?.progress;
  return handoffTouchedServices(journal) || (progress !== undefined && (progress.attempt > 1 || progress.stage === "commit-intent"))
    ? "resume" : "abandon";
}

/** Members this move provably stopped (stop evidence) and did not bring back on the clone. */
export function handoffRetryLabels(journal: Pick<ApplyJournal, "services">): readonly string[] {
  return journal.services.filter((service) => service.stoppedDefinition !== undefined && service.state !== "new").map((service) => service.label).sort();
}

/**
 * Commit, under the policy lock and then the operation lock (never the
 * reverse): journal the intent, bind the policy to the clone (preserving the
 * trusted set, registry and opt-outs), end the move. Idempotent: an
 * interrupted commit is finished by the next reconciliation, whichever side
 * of the policy write it stopped on.
 */
export async function commitHandoff(input: {
  readonly paths: UpdatePaths;
  readonly operationId: string;
  readonly now: () => Date;
  /** Runner: the journal must still be this running operation. Reconciliation: its updater is proven ended. */
  readonly mode: "runner" | "reconcile";
  readonly policyLocked?: boolean;
}): Promise<ApplyJournal | string> {
  const inner = async (): Promise<ApplyJournal | string> => await withUpdateLock(applyPaths(input.paths).operationLockPath, "The update apply operation",
    async () => await commitHandoffLocked(input));
  return input.policyLocked === true ? await inner()
    : await withUpdateLock(input.paths.policyLockPath, "The update policy", inner);
}

/** Both locks held. */
export async function commitHandoffLocked(input: {
  readonly paths: UpdatePaths;
  readonly operationId: string;
  readonly now: () => Date;
  readonly mode: "runner" | "reconcile";
}): Promise<ApplyJournal | string> {
  const read = await readApplyJournal(input.paths);
  if (read.kind !== "valid" || read.journal.operationId !== input.operationId || read.journal.handoff === undefined) {
    return "the apply journal no longer names this move";
  }
  let journal = read.journal;
  const record = journal.handoff!;
  if (input.mode === "runner" ? journal.state !== "running" : journal.state === "terminal") return "the move is not in progress";
  if (record.progress.stage !== "transferring" && record.progress.stage !== "commit-intent") return "the move has not transferred its services";
  const at = input.now().toISOString();
  if (record.progress.stage !== "commit-intent") {
    journal = withApplyPhase({ ...journal, handoff: { ...record, progress: { ...record.progress, stage: "commit-intent" } } }, "handoff:commit-intent", at);
    await writeApplyJournal(input.paths, journal);
  }
  const plan = record.plan;
  const policy = await readUpdatePolicy(input.paths);
  const bound = policy.kind === "valid" && policy.policy.sourceKind === "updater-managed-clone"
    && policy.policy.checkoutPath === plan.clone.repo && policy.policy.packageRoot === plan.clone.packageRoot;
  const incumbent = policy.kind === "valid" && policy.policy.sourceKind === "npm-install" && policy.policy.packageRoot === plan.npm.packageRoot;
  if (!bound && !incumbent) {
    return "the update policy no longer enrolls the npm install that started the move; repair it, then resume";
  }
  if (!bound && policy.kind === "valid") {
    const prior = policy.policy;
    await writeUpdatePolicyLocked(input.paths, {
      schema: UPDATE_POLICY_SCHEMA,
      sourceKind: "updater-managed-clone",
      packageRoot: plan.clone.packageRoot,
      checkoutPath: plan.clone.repo,
      channel: "nightly",
      allowConsoleApply: prior.allowConsoleApply,
      ...(prior.autoCheck === undefined ? {} : { autoCheck: prior.autoCheck }),
      ...(prior.trustedUpstreams === undefined ? {} : { trustedUpstreams: prior.trustedUpstreams }),
      ...(prior.registry === undefined ? {} : { registry: prior.registry }),
      updatedAt: at,
    });
  }
  const done = withApplyPhase(withApplyPhase(journal, "handoff:committed", at), "terminal", at, {
    state: "terminal",
    updater: { label: journal.updater.label, ...(journal.updater.pid === undefined ? {} : { pid: journal.updater.pid, processStartedAt: journal.updater.processStartedAt! }) },
    outcome: { result: "succeeded", at, detail: `Moved to the managed clone; updates now run there. Use \`node "$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js"\` for this host's services.` },
  });
  await writeApplyJournal(input.paths, done);
  await clearUpdateHold(input.paths, input.operationId).catch(() => false);
  return done;
}

