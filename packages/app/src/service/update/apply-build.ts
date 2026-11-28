import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

import { applyPaths, boundedDetail, withApplyPhase } from "./apply-journal.js";
import type { ApplyJournal, ApplyPhaseName } from "./apply-journal.js";
import { writeUpdateHold } from "./apply-hold.js";
import type { ApplyPlan } from "./apply-plan.js";
import { inspectCheckout } from "./apply-preflight.js";
import { acquireBuildLock, releaseBuildLock } from "./build-lock.js";
import type { BuildLockHandle } from "./build-lock.js";
import type { BoundedProcessResult } from "./bounded-process.js";
import { isAncestor } from "./check.js";
import type { GitRunner } from "./git.js";
import { readBuildAttestation } from "./install.js";
import { readUpdatePolicy, withUpdateLock } from "./policy.js";
import type { UpdatePaths } from "./policy.js";

/**
 * Phase 2: the in-place build, run by the authenticated updater BEFORE any
 * service is touched. Failure policy is deliberately simple: the journal ends
 * `failed` naming the step, the hold is cleared (by the terminal journal
 * write), the checkout stays where it stopped with an INVALID build marker
 * (so scheduled helpers keep their private closures) and running services are
 * untouched. Nothing is rolled back in git; recovery is to run apply again or
 * build manually.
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

export type ApplyBuildStep = "verify-plan" | "hold" | "drain" | "lock" | "checkout" | "install" | "build" | "attest";

export type ApplyBuildResult =
  | { readonly ok: true; readonly built: boolean }
  | { readonly ok: false; readonly step: ApplyBuildStep; readonly detail: string };

export type BuildCommandRunner = (
  argv: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number; readonly maxOutputBytes: number; readonly tail: true },
) => Promise<BoundedProcessResult>;

export interface ApplyBuildDeps {
  readonly paths: UpdatePaths;
  readonly plan: ApplyPlan;
  readonly now: () => Date;
  readonly git: GitRunner;
  readonly run: BuildCommandRunner;
  /** Take and release one cohort agent's lifecycle lock (waits while its helper runs). */
  readonly drain: (label: string, timeoutMs: number) => Promise<boolean>;
  /** Serialized journal mutation (operation lock); the terminal write clears the hold. */
  readonly mutate: (change: (journal: ApplyJournal) => ApplyJournal) => Promise<ApplyJournal>;
  readonly note?: (message: string) => void;
  /** Owner's account home: the build children's HOME (pnpm store, ~/.npmrc). */
  readonly homeDir: string;
}

/**
 * The only environment the build children get. HOME: pnpm resolves its
 * content-addressable store (~/Library/pnpm/store on macOS), its metadata
 * cache and the owner's ~/.npmrc (registry and auth stay in pnpm's own
 * hands; nothing is copied). PATH: the recorded Node's directory first so
 * lifecycle and build scripts run on the same Node, then fixed system
 * directories (pnpm prepends node_modules/.bin itself). LANG=C keeps output
 * stable. No TMPDIR (system default), no inherited NODE_OPTIONS, npm_config_*
 * or tokens.
 */
export function buildChildEnvironment(plan: ApplyPlan, homeDir: string): Readonly<Record<string, string>> {
  return { HOME: homeDir, PATH: `${dirname(plan.tools.node)}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: "C" };
}

export async function runApplyBuild(deps: ApplyBuildDeps): Promise<ApplyBuildResult> {
  const { plan } = deps;
  const checkout = plan.checkoutPath;
  const note = (message: string): void => deps.note?.(message);
  const phase = async (name: ApplyPhaseName, detail?: string): Promise<void> => {
    const at = deps.now().toISOString();
    await deps.mutate((journal) => withApplyPhase(journal, name, at, {}, detail));
  };
  let lock: BuildLockHandle | undefined;
  const fail = async (step: ApplyBuildStep, detail: string): Promise<ApplyBuildResult> => {
    if (lock !== undefined && !lock.released) {
      try { releaseBuildLock(checkout, lock); } catch { /* reported by the failure below */ }
    }
    note(`build failed at ${step}: ${detail}`);
    return { ok: false, step, detail: boundedDetail(detail) };
  };

  // 1. Re-prove the plan against the checkout as it is now.
  const reproof = await reproveApplyPlan(deps.git, deps.paths, plan);
  if (reproof !== undefined) return await fail("verify-plan", reproof);
  await phase("build:verified-plan");

  // 2. Hold, then drain: every cohort agent's lifecycle lock is taken and
  //    released once, so any helper already past its hold check has finished
  //    before the first checkout write; later helpers see the hold.
  try {
    await withUpdateLock(applyPaths(deps.paths).operationLockPath, "The update apply operation", async () => {
      await writeUpdateHold(deps.paths, { checkoutPath: checkout, operationId: plan.operationId, createdAt: deps.now().toISOString() });
    });
  } catch (error) {
    return await fail("hold", errorText(error));
  }
  for (const service of plan.cohort.filter((entry) => entry.kind === "agent")) {
    if (!await deps.drain(service.label, APPLY_TIMEOUTS_MS.drain)) {
      return await fail("drain", "a recovery helper did not finish in time; nothing in the checkout was changed");
    }
  }
  await phase("build:hold");

  if (plan.alreadyBuilt) {
    const attested = await attestTarget(checkout, plan.targetCommit);
    if (attested !== undefined) return await fail("attest", attested);
    await phase("build:attested", "already built");
    return { ok: true, built: false };
  }

  // 3. Build lock, then invalidate the marker before the first checkout write.
  try {
    lock = acquireBuildLock(checkout);
    invalidateBuildMarker(checkout);
  } catch (error) {
    return await fail("lock", errorText(error));
  }

  // 4. Move the checkout to the exact commit; never reset, clean or stash.
  const moved = plan.channel === "nightly"
    ? await deps.git(["merge", "--ff-only", "--no-stat", "--quiet", "--end-of-options", plan.targetCommit], { cwd: checkout, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 64 * 1024 })
    : await deps.git(["checkout", "--quiet", "--detach", plan.targetCommit], { cwd: checkout, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 64 * 1024 });
  if (moved.code !== 0) return await fail("checkout", `git exited ${String(moved.code)}: ${moved.stderr.slice(-300)}`);
  const head = await deps.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: checkout, timeoutMs: APPLY_TIMEOUTS_MS.git, maxOutputBytes: 1_024 });
  if (head.code !== 0 || head.stdout.trim() !== plan.targetCommit) return await fail("checkout", "HEAD is not the target commit after the move");
  await phase("build:checkout");

  // 5. Install exactly the lockfile.
  const env = buildChildEnvironment(plan, deps.homeDir);
  const install = await deps.run([...plan.tools.pnpm, "install", "--frozen-lockfile", "--config.confirmModulesPurge=false"], {
    cwd: checkout, env, timeoutMs: APPLY_TIMEOUTS_MS.install, maxOutputBytes: OUTPUT_TAIL_BYTES, tail: true,
  });
  noteTail(note, "install", install);
  if (install.code !== 0) return await fail("install", install.timedOut ? "pnpm install timed out (its process group was killed)" : `pnpm install exited ${String(install.code)}`);
  await phase("build:install");

  // 6. Root build. It takes the build lock itself, so ours is released first.
  //    Invariant for the gap: the marker is already invalid (step 3) and the
  //    root build clears it again before publishing, so the 3a helper guard
  //    keeps every helper on its private closure until step 7 re-attests.
  try {
    releaseBuildLock(checkout, lock);
  } catch (error) {
    return await fail("lock", errorText(error));
  }
  const build = await deps.run([...plan.tools.pnpm, "run", "build"], {
    cwd: checkout, env, timeoutMs: APPLY_TIMEOUTS_MS.build, maxOutputBytes: OUTPUT_TAIL_BYTES, tail: true,
  });
  noteTail(note, "build", build);
  if (build.code !== 0) return await fail("build", build.timedOut ? "the build timed out (its process group was killed)" : `pnpm run build exited ${String(build.code)}`);
  await phase("build:build");

  // 7. Attest: the marker names exactly the target, clean, and no other build runs.
  const attested = await attestTarget(checkout, plan.targetCommit);
  if (attested !== undefined) return await fail("attest", attested);
  await phase("build:attested");
  return { ok: true, built: true };
}

/** Re-prove policy, checkout state and target before the first write. Returns a reason or undefined. */
export async function reproveApplyPlan(git: GitRunner, paths: UpdatePaths, plan: ApplyPlan): Promise<string | undefined> {
  const policy = await readUpdatePolicy(paths);
  if (policy.kind !== "valid" || policy.policy.sourceKind !== "existing-checkout"
    || policy.policy.checkoutPath !== plan.checkoutPath || policy.policy.channel !== plan.channel) {
    return "the update policy changed since the preflight";
  }
  const state = await inspectCheckout(git, plan.checkoutPath);
  if (state.refusals.length > 0) return state.refusals.map((refusal) => refusal.message).join(" ");
  if (state.head !== plan.currentCommit) return "the checkout moved since the preflight";
  if ((state.branch === "main" ? "main" : null) !== plan.currentBranch) return "the checkout's branch changed since the preflight";
  const present = await git(["cat-file", "-e", `${plan.targetCommit}^{commit}`], { cwd: plan.checkoutPath, timeoutMs: APPLY_TIMEOUTS_MS.git });
  if (present.code !== 0) return "the target commit is no longer present";
  if (plan.currentCommit !== plan.targetCommit && await isAncestor(git, plan.checkoutPath, plan.currentCommit, plan.targetCommit) !== true) {
    return "the target no longer moves the checkout forward";
  }
  // An unattested marker is fine here (apply rebuilds); a present build lock is refused by the lock step.
  return undefined;
}

function noteTail(note: (message: string) => void, step: string, result: BoundedProcessResult): void {
  note(`${step} exited ${String(result.code)}${result.timedOut ? " (timed out)" : ""}${result.truncated ? " (output tail)" : ""}`);
  const tail = `${result.stdout}\n${result.stderr}`.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).slice(-12);
  for (const line of tail) note(`${step}: ${line}`);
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
 * Attest after the root build released its lock: read the marker with the app
 * reader (lock absent, exact target, clean), then take the build lock (proving
 * no other build started) and re-read the marker's identity under it.
 */
async function attestTarget(checkout: string, target: string): Promise<string | undefined> {
  const first = await readBuildAttestation(checkout);
  const attestation = first.attestation;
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
