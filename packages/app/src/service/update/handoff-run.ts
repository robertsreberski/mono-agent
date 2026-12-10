import { existsSync } from "node:fs";
import { lstat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";

import { appBuildStampRefusal } from "./app-build-stamp.js";
import { abandonedBuildLockNote, APPLY_TIMEOUTS_MS, attestTarget, buildChildEnvironment, noteTail } from "./apply-build.js";
import type { BuildCommandRunner } from "./apply-build.js";
import type { CutoverResult } from "./apply-cutover.js";
import { applyPaths, boundedDetail, readApplyJournal, withApplyPhase, writeApplyJournal } from "./apply-journal.js";
import type { ApplyJournal, ApplyPhaseName } from "./apply-journal.js";
import { clearUpdateHold } from "./apply-hold.js";
import type { ApplyPlanTools } from "./apply-plan.js";
import { defaultResolveTools, pnpmPinAt } from "./apply-preflight.js";
import type { ApplyRefusal } from "./apply-preflight.js";
import type { GitRunner } from "./git.js";
import { cloneIntoScratch, HandoffStepError } from "./handoff-clone.js";
import type { HandoffStepCode } from "./handoff-clone.js";
import { MIN_FREE_HANDOFF_BYTES } from "./handoff-plan.js";
import type { HandoffPlan, HandoffProgress, HandoffRecord } from "./handoff-plan.js";
import { claimSourceContainer, createScratch, identityOf, publishScratch, removeReservation } from "./handoff-reservation.js";
import type { ReservationPaths } from "./handoff-reservation.js";
import { packageVersionAt } from "./check.js";
import { managedCloneLayoutRefusal } from "./managed-clone.js";
import { readUpdatePolicy, UPDATE_POLICY_SCHEMA, withUpdateLock, writeUpdatePolicyLocked } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/**
 * The move of an npm host's owned running services to the managed clone,
 * run by the authenticated updater (whose own closure is the npm install's
 * packaged runner). Stages, each journaled before the next begins:
 *
 * 1. reserve `source/` exclusively and clone into the operation's scratch;
 *    publish it as `repo` without replacing anything (handoff-reservation);
 * 2. build at the final path with the target's pinned pnpm on the runner's
 *    Node, attest it, and prove the candidate CLI is that build and can
 *    control services as the managed clone;
 * 3. transfer the frozen cohort, agents first and the console last, through
 *    the same cutover as an in-place update but with the clone as the
 *    candidate and the new controller (helper plists and the web record);
 * 4. commit: journal the intent, bind the policy to the clone, end.
 *
 * A failure that provably precedes every stop removes exactly the
 * reservation this operation created and ends the move without changing the
 * policy. A failure after a stop leaves the move `resumable`: only an
 * explicit resume (same pin, cohort and evidence) continues it.
 */


export interface HandoffRunDeps {
  readonly paths: UpdatePaths;
  readonly record: HandoffRecord;
  readonly git: GitRunner;
  readonly run: BuildCommandRunner;
  readonly now: () => Date;
  /** Serialized journal mutation of this running operation (operation lock). */
  readonly mutate: (change: (journal: ApplyJournal) => ApplyJournal) => Promise<ApplyJournal>;
  /** Restart the frozen cohort onto the clone; `retry` are members an earlier attempt left stopped. */
  readonly cutover: (input: { readonly retry: readonly string[] }) => Promise<CutoverResult>;
  /** Bind the policy and end the move (policy lock, then operation lock). */
  readonly commit: () => Promise<ApplyJournal | string>;
  readonly note?: (message: string) => void;
  readonly signal?: AbortSignal;
  /** The runner's Node version (`process.versions.node`). */
  readonly nodeVersion: string;
  /** The current policy's trusted set (the pinned endpoint must still be in it). */
  readonly trustedUpstreams?: readonly string[];
  readonly freeBytes?: (path: string) => Promise<{ readonly free: number }>;
  readonly resolveTools?: (checkout: string, pinned: string) => Promise<ApplyPlanTools | ApplyRefusal>;
  /** Tests: between the claim of `repo` and the rename. */
  readonly afterClaim?: () => Promise<void>;
}

export function handoffReservationPaths(plan: HandoffPlan): ReservationPaths {
  const source = dirname(plan.clone.repo);
  return { source, repo: plan.clone.repo, scratch: join(source, `.scratch-${plan.operationId}`) };
}

/** Whether any cohort member may have been stopped by this move (any attempt). */
export function handoffTouchedServices(journal: Pick<ApplyJournal, "services">): boolean {
  return journal.services.some((service) => service.wasRunning === true || service.state === "restarting" || service.state === "new");
}

/** Members an earlier attempt stopped and did not bring back on the clone. */
export function handoffRetryLabels(journal: Pick<ApplyJournal, "services">): readonly string[] {
  return journal.services.filter((service) => service.wasRunning === true && service.state !== "new").map((service) => service.label).sort();
}

const step = (code: HandoffStepCode, message: string): HandoffStepError => new HandoffStepError(code, message);

export async function runHandoff(deps: HandoffRunDeps): Promise<ApplyJournal> {
  const { plan } = deps.record;
  let progress: HandoffProgress = deps.record.progress;
  const note = (message: string): void => deps.note?.(message);
  const at = (): string => deps.now().toISOString();
  const reservation = handoffReservationPaths(plan);
  let journal: ApplyJournal | undefined;
  const save = async (next: HandoffProgress, phase?: ApplyPhaseName, detail?: string): Promise<void> => {
    progress = next;
    const stamp = at();
    journal = await deps.mutate((current) => {
      const updated: ApplyJournal = { ...current, handoff: { plan, progress: next }, updatedAt: stamp };
      return phase === undefined ? updated : withApplyPhase(updated, phase, stamp, {}, detail);
    });
  };
  const stopped = (): void => {
    if (deps.signal?.aborted === true) throw step("build-failed", "the updater was told to stop");
  };
  const free = deps.freeBytes ?? (async (path: string) => { const stats = await statfs(path); return { free: stats.bavail * stats.bsize }; });
  const diskCheck = async (): Promise<void> => {
    const measured = await free(deps.paths.directory).catch(() => undefined);
    if (measured === undefined) throw step("disk-space-low", "free disk space could not be measured");
    if (measured.free < MIN_FREE_HANDOFF_BYTES) {
      throw step("disk-space-low", `the home volume has ${gib(measured.free)} free; the move needs at least ${gib(MIN_FREE_HANDOFF_BYTES)}`);
    }
  };
  try {
    // 1. Reserve and clone (first attempt only; a resume starts after the build).
    if (progress.stage === "admitted") {
      await diskCheck();
      const source = await claimSourceContainer(reservation);
      await save({ ...progress, stage: "reserved", reservation: { source } }, "handoff:reserved");
      const scratch = await createScratch(reservation, source);
      await save({ ...progress, reservation: { source, scratch } });
      stopped();
      note("step clone-fetch");
      await cloneIntoScratch({
        git: deps.git, scratch: reservation.scratch, pins: plan.pins, nodeVersion: deps.nodeVersion,
        ...(deps.trustedUpstreams === undefined ? {} : { trustedUpstreams: deps.trustedUpstreams }),
      });
      const gitDir = identityOf(await lstat(join(reservation.scratch, ".git")));
      await save({ ...progress, reservation: { source, scratch, gitDir } });
      const repo = await publishScratch(reservation, { source, scratch }, deps.afterClaim === undefined ? {} : { afterClaim: deps.afterClaim });
      await save({ ...progress, stage: "published", reservation: { source, scratch, repo, gitDir } }, "handoff:published");
    }
    // 2. Build at the final path, before anything is stopped.
    if (progress.stage === "reserved") throw step("managed-clone-path-unsafe", "the move stopped before its checkout was published");
    if (progress.stage === "published") {
      await proveClone(deps, progress);
      await diskCheck();
      stopped();
      const pinned = await pnpmPinAt(deps.git, plan.clone.repo, plan.pins.mainCommit);
      if (pinned === undefined) throw step("tool-unavailable", "the target commit does not pin a pnpm version (root package.json packageManager)");
      const tools = await (deps.resolveTools ?? defaultResolveTools)(plan.clone.repo, pinned);
      if ("code" in tools) throw step(tools.code === "pnpm-version-mismatch" ? "pnpm-version-mismatch" : "tool-unavailable", tools.message);
      const version = await packageVersionAt(deps.git, plan.clone.repo, plan.pins.mainCommit);
      if (version === undefined) throw step("target-unresolved", "the target declares no readable @mono-agent/app version");
      await build(deps, tools.pnpm, note);
      const attested = await attestTarget(deps.git, plan.clone.repo, plan.pins.mainCommit)
        ?? candidateRefusal(plan, version);
      if (attested !== undefined) throw step("build-failed", attested);
      await save({ ...progress, stage: "built", build: { pnpm: tools.pnpm, pnpmVersion: tools.pnpmVersion, targetVersion: version } }, "handoff:built");
    }
    // 3. Transfer the frozen cohort (also every resume).
    if (progress.stage === "built" || progress.stage === "transferring") {
      if (progress.stage === "transferring") {
        await proveClone(deps, progress);
        const attested = await attestTarget(deps.git, plan.clone.repo, plan.pins.mainCommit) ?? candidateRefusal(plan, progress.build!.targetVersion);
        if (attested !== undefined) throw step("build-failed", `the managed clone is no longer the attested target: ${attested}`);
      }
      await save({ ...progress, stage: "transferring" });
      const retry = handoffRetryLabels(journal ?? { services: [] });
      const cutover = await deps.cutover({ retry }).catch((error: unknown) => ({ ok: false as const, detail: `the transfer stopped unexpectedly: ${errorText(error)}`, restarted: 0 }));
      if (!cutover.ok) return await afterFailure(deps, reservation, progress, step("build-failed", cutover.detail), "transfer");
    }
    // 4. Commit (policy lock, then operation lock).
    const committed = await deps.commit();
    if (typeof committed === "string") return await afterFailure(deps, reservation, progress, step("build-failed", committed), "commit");
    return committed;
  } catch (error) {
    const failure = error instanceof HandoffStepError ? error
      : step(isReservationError(error) ? "managed-clone-path-unsafe" : "build-failed", errorText(error));
    return await afterFailure(deps, reservation, progress, failure, "prepare");
  }
}

function isReservationError(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === "managed-clone-path-unsafe";
}

/**
 * Before any stop: remove exactly this operation's reservation and end the
 * move with the policy untouched. After one: leave the move `resumable`.
 */
async function afterFailure(
  deps: HandoffRunDeps,
  reservation: ReservationPaths,
  progress: HandoffProgress,
  failure: HandoffStepError,
  where: "prepare" | "transfer" | "commit",
): Promise<ApplyJournal> {
  const detail = boundedDetail(`${failure.code}: ${failure.message}`);
  deps.note?.(`move failed (${where}): ${detail}`);
  const at = deps.now().toISOString();
  const current = await readApplyJournal(deps.paths);
  const touched = current.kind === "valid" && handoffTouchedServices(current.journal);
  if (touched || where === "commit") {
    return await deps.mutate((journal) => withApplyPhase(
      { ...journal, handoff: { plan: deps.record.plan, progress }, state: "resumable", updater: { label: journal.updater.label } },
      "handoff:resumable", at, {}, detail,
    ));
  }
  let cleanup = "";
  if (progress.reservation !== undefined) {
    const removed = await removeReservation(reservation, progress.reservation).catch((error: unknown) => ({ kind: "foreign" as const, detail: errorText(error) }));
    cleanup = removed.kind === "foreign" ? ` ${removed.detail}.` : " The partial managed checkout was removed.";
  }
  return await deps.mutate((journal) => withApplyPhase(withApplyPhase(journal, "handoff:failed", at, {}, detail), "terminal", at, {
    state: "terminal",
    outcome: { result: "failed", at, detail: boundedDetail(`The move to the managed clone failed before any service was stopped (${detail}). Nothing was moved and the update policy is unchanged.${cleanup}`) },
  }));
}

/** The published checkout is still the one this operation created, inside the proven private layout. */
async function proveClone(deps: HandoffRunDeps, progress: HandoffProgress): Promise<void> {
  const recorded = progress.reservation;
  const repo = await lstat(deps.record.plan.clone.repo).catch(() => undefined);
  const gitDir = await lstat(join(deps.record.plan.clone.repo, ".git")).catch(() => undefined);
  if (recorded?.repo === undefined || repo === undefined || gitDir === undefined
    || identityOf(repo) !== recorded.repo || identityOf(gitDir) !== recorded.gitDir) {
    throw step("managed-clone-path-unsafe", "the managed checkout is not the one this move created");
  }
  // repo = <canonical home>/.mono-agent/updates/source/repo
  const home = dirname(dirname(dirname(dirname(deps.record.plan.clone.repo))));
  const layout = await managedCloneLayoutRefusal(home, deps.git);
  if (layout !== undefined) throw step("managed-clone-path-unsafe", `the managed checkout location cannot be verified: ${layout}`);
}

/** The candidate is exactly the attested target and carries the managed clone's controls. */
function candidateRefusal(plan: HandoffPlan, version: string): string | undefined {
  const stamp = appBuildStampRefusal(plan.clone.cliPath, { commit: plan.pins.mainCommit, version });
  if (stamp !== undefined) return `the built app ${stamp}`;
  if (!existsSync(join(plan.clone.packageRoot, "dist", "service", "update", "managed-clone-guard.js"))) {
    return "the built target cannot control services as the managed clone";
  }
  return undefined;
}

async function build(deps: HandoffRunDeps, pnpm: readonly string[], note: (message: string) => void): Promise<void> {
  const checkout = deps.record.plan.clone.repo;
  const env = buildChildEnvironment({ tools: { node: deps.record.plan.tools.node } }, deps.paths.home);
  for (const [name, argv, timeoutMs] of [
    ["install", [...pnpm, "install", "--frozen-lockfile", "--config.confirmModulesPurge=false"], APPLY_TIMEOUTS_MS.install],
    ["build", [...pnpm, "run", "build"], APPLY_TIMEOUTS_MS.build],
  ] as const) {
    const aborted = (): boolean => deps.signal?.aborted === true;
    if (aborted()) throw step("build-failed", "the updater was told to stop");
    const startedMs = Date.now();
    const result = await deps.run(argv, {
      cwd: checkout, env, timeoutMs, maxOutputBytes: 8 * 1024, tail: true, ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    noteTail(note, name, result);
    const label = name === "install" ? "pnpm install" : "pnpm run build";
    const killed = aborted() || result.timedOut;
    const lockNote = killed && name === "build" ? await abandonedBuildLockNote(checkout, startedMs, note) : "";
    if (aborted()) throw step("build-failed", `the updater was told to stop; ${label}'s process group was killed${lockNote}`);
    if (result.timedOut) throw step("build-failed", `${label} timed out (its process group was killed)${lockNote}`);
    if (result.code !== 0) throw step("build-failed", `${label} exited ${String(result.code)}`);
  }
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
    journal = withApplyPhase({ ...journal, handoff: { plan: record.plan, progress: { ...record.progress, stage: "commit-intent" } } }, "handoff:commit-intent", at);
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

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
