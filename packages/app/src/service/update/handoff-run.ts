import { lstat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";

import { appBuildStampRefusal } from "./app-build-stamp.js";
import { abandonedBuildLockNote, APPLY_TIMEOUTS_MS, attestTarget, buildChildEnvironment, noteTail, obtainPlannedPnpm } from "./apply-build.js";
import type { BuildCommandRunner } from "./apply-build.js";
import type { CutoverResult } from "./apply-cutover.js";
import { clearUpdateHold } from "./apply-hold.js";
import { applyPaths, boundedDetail, readApplyJournal, withApplyPhase, writeApplyJournal } from "./apply-journal.js";
import type { ApplyJournal, ApplyPhaseName } from "./apply-journal.js";
import { defaultResolveTools, pnpmPinAt } from "./apply-preflight.js";
import type { ApplyRefusal, ResolvedApplyTools } from "./apply-preflight.js";
import type { GitRunner } from "./git.js";
import { cloneInto, HandoffStepError } from "./handoff-clone.js";
import type { HandoffStepCode } from "./handoff-clone.js";
import { MIN_FREE_HANDOFF_BYTES } from "./handoff-plan.js";
import type { HandoffPlan, HandoffProgress, HandoffRecord } from "./handoff-plan.js";
import { endedMoveDisposition, handoffReservationPaths, handoffRetryLabels } from "./handoff-commit.js";
import { claimRepo, claimSourceContainer, DISCARD_SPACE_HINT, identityOf, retireReservation, verifyReservation } from "./handoff-reservation.js";
import type { ReservationPaths } from "./handoff-reservation.js";
import { packageVersionAt } from "./check.js";
import { managedCloneLayoutRefusal } from "./managed-clone.js";
import { withUpdateLock } from "./policy.js";
import type { UpdatePaths } from "./policy.js";
import { PnpmToolchainError, removePnpmLauncher, writePnpmLauncher } from "./pnpm-toolchain.js";
import type { PnpmPin } from "./pnpm-toolchain.js";

/**
 * The move of an npm host's owned running services to the managed clone,
 * run by the authenticated updater (whose own closure is the npm install's
 * packaged runner). Stages, each journaled before the next begins:
 *
 * 1. reserve `source/` and then `source/repo`, each with an exclusive mkdir
 *    recorded by identity, and clone into `repo` in place (handoff-reservation);
 * 2. build at the final path on the runner's Node with a pnpm compatible
 *    with the target's pin (a host pnpm at a fixed location, else the
 *    updater's private copy of exactly the pin, installed and verified here
 *    first), attest it, and prove the candidate CLI is that build and can
 *    control services as the managed clone;
 * 3. transfer the frozen cohort, agents first and the console last, through
 *    the same cutover as an in-place update but with the clone as the
 *    candidate and the new controller (helper plists and the web record);
 * 4. commit: journal the intent, bind the policy to the clone, end.
 *
 * A failure that the journal proves precedes every stop sets the recorded
 * checkout aside, frees `source/` and ends the move without changing the
 * policy. A
 * failure after a stop leaves the move `resumable`: only an explicit resume
 * (same pin, cohort and evidence) continues it. A durable commit intent is
 * never undone (reconciliation finishes it), and an unreadable journal never
 * authorizes cleanup.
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
  /** Read-only tool selection for the target's pin (default: defaultResolveTools). */
  readonly resolveTools?: (checkout: string, pin: PnpmPin, homeDir: string) => Promise<ResolvedApplyTools | ApplyRefusal>;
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
      const updated: ApplyJournal = { ...current, handoff: { ...current.handoff, plan, progress: next }, updatedAt: stamp };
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
      throw step("disk-space-low", `the home volume has ${gib(measured.free)} free; the move needs at least ${gib(MIN_FREE_HANDOFF_BYTES)}. ${DISCARD_SPACE_HINT}`);
    }
  };
  try {
    // 1. Reserve and clone (first attempt only; a resume starts after the build).
    if (progress.stage === "admitted") {
      await diskCheck();
      const source = await claimSourceContainer(reservation);
      await save({ ...progress, stage: "reserved", reservation: { source } }, "handoff:reserved");
      const repo = await claimRepo(reservation, source);
      await save({ ...progress, reservation: { source, repo } });
      stopped();
      note("step clone-fetch");
      await cloneInto({
        git: deps.git, checkout: reservation.repo, pins: plan.pins, nodeVersion: deps.nodeVersion,
        ...(deps.trustedUpstreams === undefined ? {} : { trustedUpstreams: deps.trustedUpstreams }),
      });
      verifyReservation(reservation, { source, repo });
      const gitDir = identityOf(await lstat(join(reservation.repo, ".git")));
      await save({ ...progress, stage: "published", reservation: { source, repo, gitDir } }, "handoff:published");
    }
    // 2. Build at the final path, before anything is stopped.
    if (progress.stage === "reserved") throw step("managed-clone-path-unsafe", "the move stopped before its checkout was published");
    if (progress.stage === "published") {
      await proveClone(deps, progress);
      await diskCheck();
      stopped();
      const pinned = await pnpmPinAt(deps.git, plan.clone.repo, plan.pins.mainCommit);
      if (pinned === undefined) throw step("tool-unavailable", "the target commit does not pin a pnpm version (root package.json packageManager)");
      const tools = await (deps.resolveTools ?? defaultResolveTools)(plan.clone.repo, pinned, deps.paths.home);
      if ("code" in tools) throw step(tools.code === "pnpm-version-mismatch" ? "pnpm-version-mismatch" : "tool-unavailable", tools.message);
      const version = await packageVersionAt(deps.git, plan.clone.repo, plan.pins.mainCommit);
      if (version === undefined) throw step("target-unresolved", "the target declares no readable @mono-agent/app version");
      stopped();
      // Before anything stops: a private pnpm is revalidated, or installed and verified, now.
      let pnpm: readonly string[];
      try {
        pnpm = await obtainPlannedPnpm(tools, {
          paths: deps.paths, homeDir: deps.paths.home, run: deps.run, note, ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        });
      } catch (error) {
        throw step("tool-unavailable", error instanceof PnpmToolchainError ? error.message : errorText(error));
      }
      await build(deps, tools.node, pnpm, note);
      const attested = await attestTarget(deps.git, plan.clone.repo, plan.pins.mainCommit)
        ?? candidateRefusal(plan, version);
      if (attested !== undefined) throw step("build-failed", attested);
      await save({ ...progress, stage: "built", build: { pnpm, pnpmVersion: pinned.version, targetVersion: version } }, "handoff:built");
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
      if (!cutover.ok) return await afterFailure(deps, reservation, step("build-failed", cutover.detail), "transfer");
    }
    // 4. Commit (policy lock, then operation lock).
    const committed = await deps.commit();
    if (typeof committed === "string") return await afterFailure(deps, reservation, step("build-failed", committed), "commit");
    return committed;
  } catch (error) {
    const failure = error instanceof HandoffStepError ? error
      : step(isReservationError(error) ? "managed-clone-path-unsafe" : "build-failed", errorText(error));
    return await afterFailure(deps, reservation, failure, "prepare");
  }
}

function isReservationError(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === "managed-clone-path-unsafe";
}

/**
 * Decided from the durable journal only (never from this attempt's memory):
 * a durable commit intent is left for reconciliation to finish; a move that
 * may have stopped a service (or whose commit failed) becomes `resumable`;
 * otherwise nothing was stopped, so the recorded checkout is set aside
 * and the move ends with the policy untouched. An unreadable journal
 * authorizes nothing: the error propagates and reconciliation decides later.
 */
async function afterFailure(
  deps: HandoffRunDeps,
  reservation: ReservationPaths,
  failure: HandoffStepError,
  where: "prepare" | "transfer" | "commit",
): Promise<ApplyJournal> {
  const detail = boundedDetail(`${failure.code}: ${failure.message}`);
  deps.note?.(`move failed (${where}): ${detail}`);
  const at = deps.now().toISOString();
  return await withUpdateLock(applyPaths(deps.paths).operationLockPath, "The update apply operation", async () => {
    const current = await readApplyJournal(deps.paths);
    if (current.kind !== "valid" || current.journal.operationId !== deps.record.plan.operationId
      || current.journal.handoff === undefined || current.journal.state !== "running") {
      throw new HandoffStepError(failure.code, `${failure.message}; the running move could not be proved, so nothing was cleaned up`);
    }
    const { journal } = current;
    const durable = journal.handoff!.progress;
    if (durable.stage === "commit-intent") {
      deps.note?.("move: the commit intent is durable; reconciliation finishes it");
      return journal;
    }
    if (endedMoveDisposition(journal) === "resume" || where === "commit") {
      const resumable = withApplyPhase({ ...journal, state: "resumable", updater: { label: journal.updater.label } },
        "handoff:resumable", at, {}, detail);
      await writeApplyJournal(deps.paths, resumable);
      return resumable;
    }
    const retired = await retireReservation(reservation, durable.reservation, journal.operationId, { prune: true });
    const cleanup = retired.kind === "left" || retired.kind === "set-aside" ? ` ${retired.detail}.` : "";
    const ended = withApplyPhase(withApplyPhase(journal, "handoff:failed", at, {}, detail), "terminal", at, {
      state: "terminal",
      // The owner's next step first: a long cause is what the bound truncates.
      outcome: { result: "failed", at, detail: boundedDetail(`The move to the managed clone failed before any service was stopped. Nothing was moved and the update policy is unchanged.${cleanup} Cause: ${detail}`) },
    });
    await writeApplyJournal(deps.paths, ended);
    await clearUpdateHold(deps.paths, journal.operationId).catch(() => false);
    return ended;
  });
}

/** The published checkout is still the one this operation created, inside the proven private layout. */
async function proveClone(deps: HandoffRunDeps, progress: HandoffProgress): Promise<void> {
  const recorded = progress.reservation;
  if (recorded?.repo === undefined || recorded.gitDir === undefined) throw step("managed-clone-path-unsafe", "the move recorded no managed checkout");
  verifyReservation(handoffReservationPaths(deps.record.plan), { source: recorded.source, repo: recorded.repo });
  const gitDir = await lstat(join(deps.record.plan.clone.repo, ".git")).catch(() => undefined);
  if (gitDir === undefined || identityOf(gitDir) !== recorded.gitDir) {
    throw step("managed-clone-path-unsafe", "the managed checkout is not the one this move created");
  }
  // repo = <canonical home>/.mono-agent/updates/source/repo
  const home = dirname(dirname(dirname(dirname(deps.record.plan.clone.repo))));
  const layout = await managedCloneLayoutRefusal(home, deps.git);
  if (layout !== undefined) throw step("managed-clone-path-unsafe", `the managed checkout location cannot be verified: ${layout}`);
}

/**
 * The candidate is exactly the attested target. Its managed-clone controls
 * are proven later, in the closure the transfer stages (its declared
 * capabilities), before anything stops.
 */
function candidateRefusal(plan: HandoffPlan, version: string): string | undefined {
  const stamp = appBuildStampRefusal(plan.clone.cliPath, { commit: plan.pins.mainCommit, version });
  return stamp === undefined ? undefined : `the built app ${stamp}`;
}

async function build(deps: HandoffRunDeps, node: string, pnpm: readonly string[], note: (message: string) => void): Promise<void> {
  const checkout = deps.record.plan.clone.repo;
  const operationId = deps.record.plan.operationId;
  // Every nested `pnpm` the build starts through PATH runs the selected pnpm too.
  const launcher = await writePnpmLauncher(deps.paths, operationId, pnpm)
    .catch((error: unknown) => { throw step("tool-unavailable", error instanceof PnpmToolchainError ? error.message : `the pnpm launcher could not be written (${errorText(error)})`); });
  try {
    await buildSteps(deps, buildChildEnvironment({ tools: { node } }, deps.paths.home, launcher), pnpm, note);
  } finally {
    await removePnpmLauncher(deps.paths, operationId);
  }
}

async function buildSteps(deps: HandoffRunDeps, env: Readonly<Record<string, string>>, pnpm: readonly string[], note: (message: string) => void): Promise<void> {
  const checkout = deps.record.plan.clone.repo;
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

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
