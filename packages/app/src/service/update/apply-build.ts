import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { appBuildStampRefusal } from "./app-build-stamp.js";
import { childErrorCodes, scrubCredentials } from "./diagnostic-scrub.js";
import { applyPaths, boundedDetail, buildFailureEffect, buildFailureRecovery, withApplyPhase } from "./apply-journal.js";
import type { ApplyJournal, ApplyPhaseName } from "./apply-journal.js";
import { writeUpdateHold } from "./apply-hold.js";
import type { ApplyPlan } from "./apply-plan.js";
import { inspectCheckout, MAIN_REF, pnpmPinAt, reattachVersionRefusal } from "./apply-preflight.js";
import type { ApplyRoster } from "./apply-preflight.js";
import { acquireBuildLock, reclaimAbandonedBuildLock, releaseBuildLock } from "./build-lock.js";
import type { BuildLockHandle } from "./build-lock.js";
import type { BoundedProcessResult } from "./bounded-process.js";
import type { CutoverResult } from "./apply-cutover.js";
import { isAncestor, packageVersionAt } from "./check.js";
import type { GitRunner } from "./git.js";
import { readBuildAttestation } from "./install.js";
import { managedCloneLayoutRefusal, managedClonePaths, managedCloneWorktreeRefusal } from "./managed-clone.js";
import { readUpdatePolicy, withUpdateLock } from "./policy.js";
import type { UpdatePaths } from "./policy.js";
import { ensurePrivatePnpm, namesPrivateTools, PnpmToolchainError, privatePnpmPinFromArgv, removePnpmLauncher, writePnpmLauncher } from "./pnpm-toolchain.js";
import type { ToolchainCommandRunner } from "./pnpm-toolchain.js";

/**
 * Phase 2: the in-place build, run by the authenticated updater BEFORE any
 * service is touched. Every path after authentication ends deliberately: a
 * returned failure or an exception both end the journal `failed` naming the
 * active step; the hold is cleared by that terminal write; a build lock this
 * run owns is always released. What the checkout is left as is true per step
 * (`buildFailureEffect`): untouched before the marker is invalidated, at the
 * reached commit with an invalid marker after. Nothing is rolled back in git;
 * recovery is to build manually (`buildFailureRecovery`) and update again.
 *
 * Outside the contract (documented, not defended): an owner who changes the
 * checkout by hand while an update they started is building. The re-proofs
 * below detect it at each boundary; they cannot exclude it in between.
 */

/** Proposed from a measured warm install (~4 s no-op, cold store is network-bound) and a ~36 s root build on this host. */
export const APPLY_TIMEOUTS_MS = {
  git: 120_000,
  install: 15 * 60_000,
  build: 20 * 60_000,
  drain: 120_000,
} as const;
/** Bounded diagnostic tail of each child's output kept for the runner log. */
const OUTPUT_TAIL_BYTES = 8 * 1024;
const BUILD_MARKER_FILENAME = ".mono-agent-build.json";
/** Mutations never run owner-configured autostash or submodule recursion. */
const MUTATION_CONFIG = ["-c", "merge.autostash=false", "-c", "submodule.recurse=false"] as const;

export type ApplyBuildStep = "verify-plan" | "tools" | "hold" | "drain" | "lock" | "checkout" | "install" | "build" | "attest";

export type ApplyBuildResult =
  | { readonly ok: true; readonly built: boolean }
  | { readonly ok: false; readonly step: ApplyBuildStep; readonly detail: string };

export type BuildCommandRunner = (
  argv: readonly string[],
  options: {
    readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number;
    readonly maxOutputBytes: number; readonly tail: true; readonly signal?: AbortSignal;
  },
) => Promise<BoundedProcessResult>;

export interface ApplyBuildDeps {
  readonly paths: UpdatePaths;
  readonly plan: ApplyPlan;
  readonly now: () => Date;
  readonly git: GitRunner;
  readonly run: BuildCommandRunner;
  /** Take and release one cohort agent's lifecycle lock (waits while its helper runs). */
  readonly drain: (label: string, timeoutMs: number) => Promise<boolean>;
  /** Re-collect the strict roster at the hold (a change since the plan fails verify-plan). */
  readonly roster?: () => Promise<ApplyRoster | string>;
  /** Serialized journal mutation (operation lock); the terminal write clears the hold. */
  readonly mutate: (change: (journal: ApplyJournal) => ApplyJournal) => Promise<ApplyJournal>;
  readonly note?: (message: string) => void;
  /** Owner's account home: the build children's HOME (pnpm store, ~/.npmrc). */
  readonly homeDir: string;
  /** Aborted when the updater is told to stop (SIGTERM/SIGINT/SIGHUP): the active child group is killed. */
  readonly signal?: AbortSignal;
  /**
   * Phase 3: restart the selected services onto the attested build. Runs only
   * after `build:attested`, under the same hold; the terminal write (which
   * clears the hold) follows it.
   */
  readonly cutover?: () => Promise<CutoverResult>;
}

/**
 * The only environment the build children get. HOME: pnpm resolves its
 * content-addressable store (~/Library/pnpm/store on macOS), its metadata
 * cache and the owner's ~/.npmrc (registry and auth stay in pnpm's own
 * hands; nothing is copied). PATH: first the private launcher directory
 * holding only the selected `pnpm` (so every nested `pnpm` a build script
 * starts runs the same tool; MONO_AGENT_PNPM_LAUNCHER names it so the root
 * build keeps it ahead of Node's directory), then the recorded Node's directory so
 * lifecycle and build scripts run on the same Node, then fixed system
 * directories (pnpm prepends node_modules/.bin itself). LANG=C keeps output
 * stable. No TMPDIR (system default), no inherited NODE_OPTIONS, npm_config_*
 * or tokens, and never the owner's own PATH.
 */
/** Must equal scripts/build-with-provenance.mjs `PNPM_LAUNCHER_ENV` (pinned by test). */
export const PNPM_LAUNCHER_ENV = "MONO_AGENT_PNPM_LAUNCHER";

export function buildChildEnvironment(
  plan: Pick<ApplyPlan, "tools"> | { readonly tools: { readonly node: string } },
  homeDir: string,
  pnpmLauncher: string,
): Readonly<Record<string, string>> {
  return {
    HOME: homeDir, PATH: `${pnpmLauncher}:${dirname(plan.tools.node)}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: "C",
    [PNPM_LAUNCHER_ENV]: pnpmLauncher,
  };
}

/**
 * The argv of the pnpm a build plan runs: the admitted host pnpm, or the
 * updater's private copy of exactly the pin (revalidated, or installed and
 * verified against the pinned SHA-512 now). Runner only.
 */
export async function obtainPlannedPnpm(
  tools: ApplyPlan["tools"],
  context: { readonly paths: UpdatePaths; readonly homeDir: string; readonly run: ToolchainCommandRunner; readonly signal?: AbortSignal; readonly note?: (message: string) => void },
): Promise<readonly string[]> {
  const pin = privatePnpmPinFromArgv(context.paths, tools.pnpm, tools.pnpmVersion);
  if (pin === undefined) {
    if (namesPrivateTools(context.paths, tools.pnpm)) {
      throw new PnpmToolchainError("tool-unavailable", "The plan names a private pnpm that is not this account's copy of the pinned version.");
    }
    return tools.pnpm;
  }
  if (tools.pnpm[0] !== tools.node) throw new PnpmToolchainError("tool-unavailable", "The plan's private pnpm does not run on the plan's Node.");
  return await ensurePrivatePnpm(pin, {
    node: tools.node, paths: context.paths, homeDir: context.homeDir, run: context.run,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(context.note === undefined ? {} : { note: context.note }),
  });
}

class StepFailure extends Error {
  constructor(readonly step: ApplyBuildStep, message: string) { super(message); }
}

export async function runApplyBuild(deps: ApplyBuildDeps): Promise<ApplyBuildResult> {
  const { plan } = deps;
  const checkout = plan.checkoutPath;
  const note = (message: string): void => deps.note?.(message);
  let active: ApplyBuildStep = "verify-plan";
  let lock: BuildLockHandle | undefined;
  const phase = async (name: ApplyPhaseName, detail?: string): Promise<void> => {
    const at = deps.now().toISOString();
    await deps.mutate((journal) => withApplyPhase(journal, name, at, {}, detail));
  };
  const step = (next: ApplyBuildStep): void => {
    if (deps.signal?.aborted === true) throw new StepFailure(active, "the updater was told to stop");
    active = next;
  };
  const gitOptions = { cwd: checkout, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 64 * 1024 };
  let pnpm: readonly string[] | undefined;
  let launcher: string | undefined;
  const child = async (name: "install" | "build", args: readonly string[], timeoutMs: number): Promise<void> => {
    const startedMs = Date.now();
    const result = await deps.run([...pnpm!, ...args], {
      cwd: checkout, env: buildChildEnvironment(plan, deps.homeDir, launcher!), timeoutMs, maxOutputBytes: OUTPUT_TAIL_BYTES, tail: true,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });
    noteChildResult(note, name, result);
    const label = name === "install" ? "pnpm install" : "pnpm run build";
    // A timeout or a stop is a failure whatever the exit code says.
    const killed = deps.signal?.aborted === true || result.timedOut;
    // The killed root build cannot release the build lock it took; reclaim exactly that lock.
    const lockNote = killed && name === "build" ? await abandonedBuildLockNote(checkout, startedMs, note) : "";
    if (deps.signal?.aborted === true) throw new StepFailure(name, `the updater was told to stop; ${label}'s process group was killed${lockNote}`);
    if (result.timedOut) throw new StepFailure(name, `${label} timed out (its process group was killed)${lockNote}`);
    if (result.code !== 0) throw new StepFailure(name, `${label} exited ${String(result.code)}`);
  };

  try {
    // 1. Re-prove the plan against the checkout as it is now.
    const reproof = await reproveApplyPlan(deps.git, deps.paths, plan);
    if (reproof !== undefined) throw new StepFailure("verify-plan", reproof);
    await phase("build:verified-plan");

    // 1a. The pnpm this build runs, before anything is held or touched: a
    //     private copy is revalidated, or installed and verified, now.
    if (!plan.alreadyBuilt) {
      step("tools");
      try {
        pnpm = await obtainPlannedPnpm(plan.tools, { paths: deps.paths, homeDir: deps.homeDir, run: deps.run, ...(deps.signal === undefined ? {} : { signal: deps.signal }), note });
        launcher = await writePnpmLauncher(deps.paths, plan.operationId, pnpm);
      } catch (error) {
        throw new StepFailure("tools", error instanceof PnpmToolchainError ? error.message : `the pnpm launcher could not be written (${errorText(error)})`);
      }
    }

    // 2. Hold; re-check the roster at the hold; then drain: every cohort
    //    agent's lifecycle lock is taken and released once, so any helper
    //    already past its hold check has finished before the first checkout
    //    write; later helpers see the hold.
    step("hold");
    await withUpdateLock(applyPaths(deps.paths).operationLockPath, "The update apply operation", async () => {
      await writeUpdateHold(deps.paths, { checkoutPath: checkout, operationId: plan.operationId, createdAt: deps.now().toISOString() });
    });
    if (deps.roster !== undefined) {
      step("verify-plan");
      const roster = await deps.roster();
      const changed = typeof roster === "string" ? roster : rosterChange(plan, roster);
      if (changed !== undefined) throw new StepFailure("verify-plan", changed);
    }
    step("drain");
    for (const service of plan.cohort.filter((entry) => entry.kind === "agent")) {
      if (!await deps.drain(service.label, APPLY_TIMEOUTS_MS.drain)) {
        throw new StepFailure("drain", "a recovery helper did not finish in time; nothing in the checkout was changed");
      }
    }
    await phase("build:hold");

    if (plan.alreadyBuilt) {
      if (plan.reattachMain !== undefined) {
        // Branch-only move at the same SHA (managed clone): the tree and the
        // attested build stay exactly as they are; only `main` and HEAD move.
        step("lock");
        lock = acquireBuildLock(checkout);
        const exact = await reproveCheckoutUnderLock(deps.git, deps.paths, plan);
        if (exact !== undefined) throw new StepFailure("verify-plan", exact);
        step("checkout");
        await reattachMainAtTarget(deps.git, plan, gitOptions);
        await phase("build:checkout", "attached to main at the target");
        releaseBuildLock(checkout, lock);
      }
      step("attest");
      const attested = await attestTarget(deps.git, checkout, plan.targetCommit) ?? candidateStampRefusal(plan);
      if (attested !== undefined) throw new StepFailure("attest", attested);
      await phase("build:attested", "already built");
      return { ok: true, built: false };
    }

    // 3. Build lock; then, after the drain and under the lock, re-prove the
    //    exact checkout immediately before its first write.
    step("lock");
    lock = acquireBuildLock(checkout);
    const exact = await reproveCheckoutUnderLock(deps.git, deps.paths, plan);
    if (exact !== undefined) throw new StepFailure("verify-plan", exact);

    // 4. Invalidate the marker, then move the checkout to the exact commit;
    //    never reset, clean or stash, and never overwrite an ignored file.
    step("checkout");
    invalidateBuildMarker(checkout);
    if (plan.reattachMain !== undefined) {
      await reattachMainAtTarget(deps.git, plan, gitOptions);
    } else {
      const moved = plan.channel === "nightly"
        ? await deps.git([...MUTATION_CONFIG, "merge", "--ff-only", "--no-overwrite-ignore", "--no-stat", "--quiet", "--end-of-options", plan.targetCommit], gitOptions)
        : await deps.git([...MUTATION_CONFIG, "checkout", "--quiet", "--no-overwrite-ignore", "--detach", plan.targetCommit], gitOptions);
      if (moved.timedOut) throw new StepFailure("checkout", "git timed out moving the checkout");
      if (moved.code !== 0) throw new StepFailure("checkout", `git exited ${String(moved.code)}${lastLine(moved.stderr)}`);
    }
    const landed = await checkoutAt(deps.git, checkout, plan.targetCommit, plan.channel === "nightly" ? MAIN_REF : "detached");
    if (landed !== undefined) throw new StepFailure("checkout", landed);
    await phase("build:checkout");

    // 5. Install exactly the lockfile.
    step("install");
    await child("install", ["install", "--frozen-lockfile", "--config.confirmModulesPurge=false"], APPLY_TIMEOUTS_MS.install);
    await phase("build:install");

    // 6. Root build. It takes the build lock itself, so ours is released first.
    //    Invariant for the gap: the marker is already invalid (step 4) and the
    //    root build clears it again before publishing, so the 3a helper guard
    //    keeps every helper on its private closure until step 7 re-attests.
    step("build");
    const before = await checkoutAt(deps.git, checkout, plan.targetCommit, undefined, true);
    if (before !== undefined) throw new StepFailure("build", before);
    releaseBuildLock(checkout, lock);
    await child("build", ["run", "build"], APPLY_TIMEOUTS_MS.build);
    await phase("build:build");

    // 7. Attest: HEAD is the target and clean, the marker names exactly it, and no other build runs.
    step("attest");
    const attested = await attestTarget(deps.git, checkout, plan.targetCommit) ?? candidateStampRefusal(plan);
    if (attested !== undefined) throw new StepFailure("attest", attested);
    await phase("build:attested");
    return { ok: true, built: true };
  } catch (error) {
    const failed = error instanceof StepFailure ? error.step : active;
    const detail = errorText(error);
    note(`build failed at ${failed}: ${detail}`);
    return { ok: false, step: failed, detail: boundedDetail(detail) };
  } finally {
    if (lock !== undefined && !lock.released) {
      try { releaseBuildLock(checkout, lock); } catch (error) { note(`could not release the build lock: ${errorText(error)}`); }
    }
    if (launcher !== undefined) await removePnpmLauncher(deps.paths, plan.operationId);
  }
}

/**
 * The whole planned operation: build, then restart the selected services
 * onto the attested build, then end the journal deliberately. An exception
 * from the terminal write itself is the only path left to reconciliation
 * (the next admission records the operation abandoned).
 */
export async function runPlannedApply(deps: ApplyBuildDeps): Promise<ApplyJournal> {
  const result = await runApplyBuild(deps);
  let cutover: CutoverResult | undefined;
  if (result.ok && deps.cutover !== undefined) {
    try {
      cutover = await deps.cutover();
    } catch (error) {
      cutover = { ok: false, detail: `the cutover stopped unexpectedly: ${errorText(error)}`, restarted: 0 };
      deps.note?.(`cutover failed: ${errorText(error)}`);
    }
  }
  const at = deps.now().toISOString();
  const built = result.ok && result.built ? "Built in place" : "Already built";
  return await deps.mutate((journal) => {
    const failedStep = result.ok ? undefined : `${result.step}: ${result.detail}`;
    const phased = failedStep === undefined ? journal : withApplyPhase(journal, "build:failed", at, {}, failedStep);
    return withApplyPhase(phased, "terminal", at, {
      state: "terminal",
      outcome: !result.ok
        ? { result: "failed", at, detail: boundedDetail(`the ${result.step} step failed: ${result.detail}. ${buildFailureEffect(failedStep!)} ${buildFailureRecovery(failedStep!)}`) }
        : cutover === undefined
          ? { result: "succeeded", at, detail: `${built}; no service restart was requested.` }
          : cutover.ok
            ? { result: "succeeded", at, detail: boundedDetail(`${built}; ${cutoverSummary(cutover)}.`) }
            : { result: "failed", at, detail: boundedDetail(`${built}, but the restart failed — ${cutover.detail} Run the update again to restart the rest.`) },
    });
  });
}

function cutoverSummary(cutover: Extract<CutoverResult, { ok: true }>): string {
  const parts = [`${String(cutover.restarted)} restarted onto the new build`];
  if (cutover.onTarget > 0) parts.push(`${String(cutover.onTarget)} already on it`);
  if (cutover.notRunning > 0) parts.push(`${String(cutover.notRunning)} not running (they use the new build when started)`);
  if ((cutover.skipped ?? 0) > 0) parts.push(`${String(cutover.skipped)} left untouched because they changed since the update planned them`);
  return parts.join(", ");
}

/** The candidate app (this install's CLI in the checkout) must itself report the target, clean. */
function candidateStampRefusal(plan: ApplyPlan): string | undefined {
  const refusal = appBuildStampRefusal(plan.controllerCli, { commit: plan.targetCommit, ...(plan.targetVersion === undefined ? {} : { version: plan.targetVersion }) });
  return refusal === undefined ? undefined : `the built app ${refusal}`;
}

function rosterChange(plan: ApplyPlan, roster: ApplyRoster): string | undefined {
  const same = (left: readonly unknown[], right: readonly unknown[]): boolean => JSON.stringify(left) === JSON.stringify(right);
  if (!same(plan.cohort, roster.cohort)) return "the services to update changed since the preflight (an agent or its helper started, stopped or changed)";
  if (!same(plan.managedElsewhere, roster.managedElsewhere) || !same(plan.notRunning, roster.notRunning)) {
    return "the services to update changed since the preflight";
  }
  return undefined;
}

/**
 * Managed clone, detached release -> nightly, under the build lock and
 * after {@link reproveCheckoutUnderLock} proved `main` absent or a plain
 * branch still at the journaled `from`, and the clone its only worktree:
 * one `checkout -B main <pin>` moves the ref, HEAD and the tree together.
 * The clone is updater-owned; concurrent git commands inside it are
 * unsupported. Interrupted after this step, the clone is simply on `main`
 * at the pin: an ordinary nightly checkout.
 */
async function reattachMainAtTarget(
  git: GitRunner,
  plan: ApplyPlan,
  gitOptions: { readonly cwd: string; readonly timeoutMs: number; readonly maxOutputBytes: number },
): Promise<void> {
  const attached = await git([...MUTATION_CONFIG, "checkout", "--quiet", "--no-overwrite-ignore", "-B", "main", plan.targetCommit], gitOptions);
  if (attached.timedOut) throw new StepFailure("checkout", "git timed out attaching the checkout to main");
  if (attached.code !== 0) throw new StepFailure("checkout", `git exited ${String(attached.code)}${lastLine(attached.stderr)}`);
  const landed = await checkoutAt(git, plan.checkoutPath, plan.targetCommit, MAIN_REF);
  if (landed !== undefined) throw new StepFailure("checkout", landed);
}

/** Re-prove policy, checkout state and target before the hold. Returns a reason or undefined. */
export async function reproveApplyPlan(git: GitRunner, paths: UpdatePaths, plan: ApplyPlan): Promise<string | undefined> {
  const policy = await readUpdatePolicy(paths);
  const kind = plan.sourceKind ?? "existing-checkout";
  if (policy.kind !== "valid" || policy.policy.sourceKind !== kind
    || policy.policy.checkoutPath !== plan.checkoutPath || policy.policy.channel !== plan.channel
    || (kind === "updater-managed-clone" && policy.policy.packageRoot !== dirname(dirname(plan.controllerCli)))) {
    return "the update policy changed since the preflight";
  }
  const checkout = await reproveCheckoutUnderLock(git, paths, plan);
  if (checkout !== undefined) return checkout;
  const present = await git(["cat-file", "-e", `${plan.targetCommit}^{commit}`], { cwd: plan.checkoutPath, timeoutMs: APPLY_TIMEOUTS_MS.git });
  if (present.code !== 0) return "the target commit is no longer present";
  if (plan.currentCommit !== plan.targetCommit && await isAncestor(git, plan.checkoutPath, plan.currentCommit, plan.targetCommit) !== true) {
    return "the target no longer moves the checkout forward";
  }
  // The pinned SHA must still declare the pinned release (stable) and the pinned pnpm.
  // A tag that moved upstream after admission does not invalidate the pin: the runner has no network.
  if (plan.targetVersion !== undefined && await packageVersionAt(git, plan.checkoutPath, plan.targetCommit) !== plan.targetVersion) {
    return "the target commit does not declare the pinned release version";
  }
  // Reattach never lowers the app version: compared on the pinned commits themselves.
  if (plan.reattachMain !== undefined) {
    const versions = reattachVersionRefusal(
      await packageVersionAt(git, plan.checkoutPath, plan.currentCommit), await packageVersionAt(git, plan.checkoutPath, plan.targetCommit));
    if (versions !== undefined) return versions.message;
  }
  // A restart-only plan runs no build (its pnpm is a placeholder that is never executed).
  if (!plan.alreadyBuilt) {
    const pin = await pnpmPinAt(git, plan.checkoutPath, plan.targetCommit);
    if (pin?.version !== plan.tools.pnpmVersion) return "the target commit pins a different pnpm version than the plan";
    const privateCopy = privatePnpmPinFromArgv(paths, plan.tools.pnpm, plan.tools.pnpmVersion);
    if (privateCopy !== undefined && pin.sha512 !== privateCopy.sha512) return "the target commit pins a different pnpm hash than the plan";
  }
  // An unattested marker is fine here (apply rebuilds); a present build lock is refused by the lock step.
  return undefined;
}

/**
 * The exact checkout the plan admitted: same directory and git directory
 * (dev+ino), same full symbolic ref (refs/heads/main, or detached for a
 * stable start), same old SHA, clean including untracked files. For the
 * managed clone also its fixed path, private directory chain and own
 * (common) git directory, re-proven here, under the build lock, right
 * before the first write: a `.git/commondir` redirected during the drain
 * keeps both inodes but is refused.
 */
async function reproveCheckoutUnderLock(git: GitRunner, paths: UpdatePaths, plan: ApplyPlan): Promise<string | undefined> {
  if (plan.sourceKind === "updater-managed-clone") {
    let home: string;
    try { home = await realpath(paths.home); } catch { return "the account home could not be resolved"; }
    if (managedClonePaths(home).repo !== plan.checkoutPath) return "the plan's checkout is not the managed clone";
    const layout = await managedCloneLayoutRefusal(home, git);
    if (layout !== undefined) return `the managed checkout location cannot be verified: ${layout}`;
  }
  const state = await inspectCheckout(git, plan.checkoutPath);
  if (state.refusals.length > 0) return state.refusals.map((refusal) => refusal.message).join(" ");
  if (state.identity === undefined || state.identity.root !== plan.checkoutIdentity.root || state.identity.gitDir !== plan.checkoutIdentity.gitDir) {
    return "the checkout directory was replaced since the preflight";
  }
  if (state.head !== plan.currentCommit) return "the checkout moved since the preflight";
  const expected = plan.currentBranch === "main" ? MAIN_REF : "detached";
  const actual = state.ref === undefined ? "unknown" : state.ref.kind === "branch" ? state.ref.ref : "detached";
  if (actual !== expected) return "the checkout's branch changed since the preflight";
  if (plan.reattachMain !== undefined) {
    const symbolic = await git(["symbolic-ref", "--quiet", MAIN_REF], { cwd: plan.checkoutPath, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 1_024 });
    if (symbolic.code !== 1 || symbolic.timedOut) return "local main is a symbolic ref or could not be read";
    const local = await git(["rev-parse", "--verify", "--quiet", `${MAIN_REF}^{commit}`], { cwd: plan.checkoutPath, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 1_024 });
    const now = local.code === 0 ? local.stdout.trim() : local.code === 1 && !local.timedOut ? null : undefined;
    if (now !== plan.reattachMain.from) return "local main moved since the preflight";
    const worktrees = await managedCloneWorktreeRefusal(git, plan.checkoutPath);
    if (worktrees !== undefined) return worktrees;
  }
  return undefined;
}

/** HEAD is exactly `commit` (and, when given, on `ref`), optionally with a clean tree. */
async function checkoutAt(git: GitRunner, checkout: string, commit: string, ref?: string, clean = false): Promise<string | undefined> {
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: checkout, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 1_024 });
  if (head.code !== 0 || head.stdout.trim() !== commit) {
    const short = head.code === 0 ? head.stdout.trim().slice(0, 12) : "an unknown commit";
    return `the checkout was changed during the update; HEAD is ${short}, not the target`;
  }
  if (ref !== undefined) {
    const symbolic = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: checkout, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 1_024 });
    const actual = symbolic.code === 0 ? symbolic.stdout.trim() : symbolic.code === 1 ? "detached" : "unknown";
    if (actual !== ref) return "the checkout is not on the expected branch after the move";
  }
  if (clean) {
    const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], { cwd: checkout, timeoutMs: 60_000, maxOutputBytes: 64 * 1024 });
    if (status.code !== 0 || status.truncated) return "the checkout's status could not be read";
    if (status.stdout.trim().length > 0) return "the checkout was changed during the update; it has uncommitted or untracked changes";
  }
  return undefined;
}

/** After killing the root build: remove the lock it left, or name the stale lock in the failure. */
export async function abandonedBuildLockNote(checkout: string, startedMs: number, note: (message: string) => void): Promise<string> {
  const reclaimed = await reclaimAbandonedBuildLock(checkout, { createdAtOrAfterMs: startedMs });
  note(`build lock after the killed build: ${reclaimed.state}${reclaimed.state === "kept" ? ` (${reclaimed.detail})` : ""}`);
  if (reclaimed.state === "reclaimed") return "; the build lock it left was removed";
  if (reclaimed.state === "absent") return "";
  return `; a stale build lock remains (${reclaimed.detail}): once no build is running, remove .mono-agent-build.lock from the checkout`;
}

/** The last non-empty stderr line, credential-scrubbed and bounded (owner-facing context for a git refusal). */
function lastLine(stderr: string): string {
  const line = stderr.split("\n").map((text) => text.trim()).filter((text) => text.length > 0).at(-1);
  return line === undefined ? "" : `: ${scrubCredentials(line).slice(0, 200)}`;
}

/**
 * What a pnpm child leaves in the private runner log: its step, exit and
 * the error codes it printed (`ERR_PNPM_*`, npm's `code E*`). Its output is
 * never persisted: it can carry a credential no scrubber recognizes.
 */
export function noteChildResult(note: (message: string) => void, step: string, result: BoundedProcessResult): void {
  note(`step=${step} exit=${String(result.code)} timedOut=${String(result.timedOut)} truncated=${String(result.truncated)}`);
  // A truncated tail starts mid-line: that partial first line could hold only part of a code.
  const whole = (output: string): string => (result.truncated ? output.split("\n").slice(1).join("\n") : output);
  const codes = childErrorCodes(`${whole(result.stdout)}\n${whole(result.stderr)}`);
  if (codes.length > 0) note(`step=${step} codes=${codes.join(",")}`);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Unlink the marker (if any) and sync the directory: from here the checkout is unattested. */
export function invalidateBuildMarker(checkout: string): void {
  try {
    unlinkSync(join(checkout, BUILD_MARKER_FILENAME));
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ENOENT") throw error;
  }
  const fd = openSync(checkout, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Attest after the root build released its lock: HEAD is the target and the
 * tree is clean; the marker (app reader: lock absent, exact target, clean);
 * then take the build lock (proving no other build started) and re-read the
 * marker's identity under it. A marker that truthfully attests ANOTHER
 * complete clean build is left in place (the same state as the owner
 * building another commit by hand, which the helper guard accepts by design)
 * and the failure says so.
 */
export async function attestTarget(git: GitRunner, checkout: string, target: string): Promise<string | undefined> {
  const first = await readBuildAttestation(checkout);
  const attestation = first.attestation;
  const source = await checkoutAt(git, checkout, target, undefined, true);
  if (source !== undefined) {
    return attestation.state === "attested" && attestation.commit !== target && attestation.sourceState === "clean"
      ? `the checkout was changed during the update; it now holds a complete build of ${attestation.commit.slice(0, 12)}`
      : source;
  }
  if (attestation.state !== "attested" || first.fingerprint === undefined) {
    return attestation.state === "unattested" ? `the build marker is ${attestation.reason}` : "the build marker is not applicable";
  }
  if (attestation.commit !== target) return "the build marker attests a different commit";
  if (attestation.sourceState !== "clean") return "the build marker attests a dirty tree";
  let lock: BuildLockHandle;
  try {
    lock = acquireBuildLock(checkout);
  } catch (error) {
    return `another build started during attestation: ${errorText(error)}`;
  }
  try {
    if (markerFingerprint(checkout) !== first.fingerprint) return "the build marker changed during attestation";
  } finally {
    releaseBuildLock(checkout, lock);
  }
  return undefined;
}

/** Same identity+bytes fingerprint as `readBuildAttestation`, read while we hold the build lock. */
function markerFingerprint(checkout: string): string | undefined {
  const path = join(checkout, BUILD_MARKER_FILENAME);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size > 4_096n) return undefined;
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) return undefined;
      offset += read;
    }
    const named = lstatSync(path, { bigint: true });
    if (named.ino !== before.ino || named.dev !== before.dev) return undefined;
    return createHash("sha256").update(`${before.dev}:${before.ino}:${before.mtimeNs}:${before.ctimeNs}:`).update(bytes).digest("hex");
  } finally {
    closeSync(fd);
  }
}
