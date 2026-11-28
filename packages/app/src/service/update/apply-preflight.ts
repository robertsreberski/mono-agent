import { constants as fsConstants } from "node:fs";
import { access, lstat, open, readFile, realpath, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";

import { readApplyJournal } from "./apply-journal.js";
import type { ApplyRestartMode } from "./apply-journal.js";
import { readUpdateHoldRecord } from "./apply-hold.js";
import type { ApplyPlan, ApplyPlanService, ApplyPlanTools } from "./apply-plan.js";
import { describeBuildLock, inspectBuildLock } from "./build-lock.js";
import {
  fetchPrivateRef,
  isAncestor,
  packageVersionAt,
  resolveApprovedUpstream,
  resolveCommit,
  UPDATE_PRIVATE_REF_PREFIX,
  UpdateCheckFailure,
} from "./check.js";
import type { UpstreamResolution } from "./check.js";
import type { GitRunner } from "./git.js";
import type { HostUpdateEnvironment } from "./host-update.js";
import { detectInstall, readBuildAttestation } from "./install.js";
import { collectUpdateInventory, StrictInventoryRefusal } from "./inventory.js";
import { readUpdatePolicy, updatePaths } from "./policy.js";
import { compareSemver, isExactSemver } from "./semver.js";
import { APP_PACKAGE_NAME, DEFAULT_NPM_REGISTRY, DEFAULT_TRUSTED_UPSTREAMS } from "./upstream.js";

/**
 * Read-only `update apply` admission preflight: either an exact plan or every
 * refusal that applies, each with an owner-readable reason. Its only writes
 * are the private apply refs the target fetch needs (the same kind of write
 * `update check` makes); HEAD, branches, tags, the index and the worktree are
 * never touched.
 */

export const APPLY_MAIN_REF = `${UPDATE_PRIVATE_REF_PREFIX}apply/main`;
export const APPLY_STABLE_REF = `${UPDATE_PRIVATE_REF_PREFIX}apply/stable`;

export type ApplyRefusalCode =
  | "unsupported-platform"
  | "no-gui-domain"
  | "not-a-source-checkout"
  | "policy-not-enrolled"
  | "policy-mismatch"
  | "inventory-incomplete"
  | "helper-not-guard-capable"
  | "helper-capability-unknown"
  | "git-unavailable"
  | "checkout-shallow"
  | "git-operation-in-progress"
  | "checkout-dirty"
  | "checkout-not-on-main"
  | "checkout-not-at-release"
  | "build-lock-present"
  | "apply-hold-present"
  | "apply-operation-pending"
  | "apply-journal-unreadable"
  | "tool-unavailable"
  | "pnpm-version-mismatch"
  | "disk-space-low"
  | "upstream-untrusted"
  | "target-unresolved"
  | "not-fast-forward"
  | "stable-tag-not-on-main"
  | "stable-tag-version-mismatch"
  | "stable-downgrade";

export interface ApplyRefusal {
  readonly code: ApplyRefusalCode;
  readonly message: string;
  /** Services the owner must act on (labels), when the refusal names any. */
  readonly services?: readonly string[];
}

export type ApplyPreflightResult =
  | { readonly kind: "plan"; readonly plan: ApplyPlan }
  | { readonly kind: "already-built"; readonly plan: ApplyPlan }
  | { readonly kind: "refused"; readonly refusals: readonly ApplyRefusal[] };

/** Measured: node_modules ≈ 0.5 GB, build output ≈ 55 MB, one runtime closure ≈ 0.45 GB (see RESULT). */
export const MIN_FREE_CHECKOUT_BYTES = 2 * 1024 ** 3;
export const MIN_FREE_STATE_BYTES = 1.5 * 1024 ** 3;

const LOCAL_TIMEOUT_MS = 15_000;
const IN_PROGRESS_MARKERS: readonly [string, string][] = [
  ["MERGE_HEAD", "a merge"],
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase or am"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["BISECT_LOG", "a bisect"],
];

export interface ApplyPreflightInput {
  readonly env: HostUpdateEnvironment;
  readonly operationId: string;
  readonly restartMode: ApplyRestartMode;
  /** Tests: a fixed approved endpoint (otherwise resolved from the checkout's origin). */
  readonly upstream?: UpstreamResolution;
  readonly resolveTools?: (checkout: string) => Promise<ApplyPlanTools | ApplyRefusal>;
  readonly freeBytes?: (path: string) => Promise<{ readonly device: string; readonly free: number }>;
  readonly guiDomain?: () => Promise<boolean>;
}

const refusal = (code: ApplyRefusalCode, message: string, services?: readonly string[]): ApplyRefusal =>
  ({ code, message, ...(services === undefined || services.length === 0 ? {} : { services }) });

/**
 * Collect every refusal (never stop at the first) or return the exact plan.
 * @coreScanRetained
 */
export async function runApplyPreflight(input: ApplyPreflightInput): Promise<ApplyPreflightResult> {
  const { env } = input;
  const refusals: ApplyRefusal[] = [];
  if (env.platform !== "darwin") {
    return { kind: "refused", refusals: [refusal("unsupported-platform", "Applying updates is supported only for macOS launchd installs.")] };
  }
  if (!await (input.guiDomain ?? defaultGuiDomain)()) {
    refusals.push(refusal("no-gui-domain", "Run apply from your logged-in macOS session (the launchd GUI domain is not available)."));
  }
  const git = env.git;
  if (git === undefined) refusals.push(refusal("git-unavailable", "No trusted git executable was found."));
  const install = await detectInstall(env.packageRoot, git);
  if (install.kind !== "existing-checkout" || install.checkoutRoot === undefined) {
    refusals.push(refusal("not-a-source-checkout", install.kind === "npm-install"
      ? "This is an npm installation; applying updates in place requires a source checkout."
      : `This install cannot be updated in place: ${install.unsupportedReason ?? "unsupported layout"}.`));
    return { kind: "refused", refusals };
  }
  const checkout = install.checkoutRoot;
  const paths = updatePaths(env.homeDir);
  const policyRead = await readUpdatePolicy(paths);
  const policy = policyRead.kind === "valid" ? policyRead.policy : undefined;
  if (policy === undefined) {
    refusals.push(refusal("policy-not-enrolled", policyRead.kind === "invalid"
      ? `The update policy is invalid (${policyRead.detail}); fix it with \`mono-agent update channel <stable|nightly>\`.`
      : "This install is not enrolled; choose a channel with `mono-agent update channel <stable|nightly>` first."));
  } else if (policy.sourceKind !== "existing-checkout" || policy.checkoutPath !== checkout
    || (policy.packageRoot !== undefined && policy.packageRoot !== install.packageRoot)) {
    refusals.push(refusal("policy-mismatch", "The update policy names a different install; re-enroll with `mono-agent update channel <stable|nightly>`."));
  }
  const channel = policy?.channel ?? "stable";

  // Apply state: an existing hold or unfinished operation blocks a new one.
  const hold = await readUpdateHoldRecord(paths);
  if (hold.kind !== "absent") {
    refusals.push(refusal("apply-hold-present", hold.kind === "unreadable"
      ? "An update apply hold is present but unreadable; inspect ~/.mono-agent/updates/apply-hold.json."
      : "An earlier update apply still holds the checkout; check `mono-agent update status` (a stuck hold is cleared by the next apply once its updater is proven ended)."));
  }
  const journal = await readApplyJournal(paths);
  if (journal.kind === "invalid") refusals.push(refusal("apply-journal-unreadable", `The apply journal is unreadable (${journal.detail}).`));
  else if (journal.kind === "valid" && journal.journal.state !== "terminal") {
    refusals.push(refusal("apply-operation-pending", `Update apply operation ${journal.journal.operationId} has not finished; check \`mono-agent update status\`.`));
  }

  // Build lock and marker.
  const lock = inspectBuildLock(checkout);
  if (lock.state !== "absent") refusals.push(refusal("build-lock-present", describeBuildLock(lock)));
  const attestation = (await readBuildAttestation(checkout)).attestation;

  // Strict cohort.
  const cohort: ApplyPlanService[] = [];
  const managedElsewhere: string[] = [];
  try {
    const inventory = await collectUpdateInventory(install.cliPath, {
      ...env.inventory,
      platform: env.platform,
      homeDir: env.homeDir,
      uid: env.uid,
      launchctl: env.launchctl,
      includeHelperCapabilities: true,
      strict: true,
      ...(env.signal === undefined ? {} : { signal: env.signal }),
    });
    const notCapable: string[] = [];
    const capabilityUnknown: string[] = [];
    inventory.services.forEach((service, index) => {
      const detail = inventory.details[index]!;
      if (service.ownership === "managed-elsewhere") { managedElsewhere.push(detail.label); return; }
      const guard = service.kind === "agent" ? detail.helperSourceGuard ?? null : null;
      if (service.kind === "agent" && guard === false) notCapable.push(detail.label);
      if (service.kind === "agent" && guard === null) capabilityUnknown.push(detail.label);
      cohort.push({ id: service.id, kind: service.kind, label: detail.label, helperSourceGuard: guard });
    });
    if (notCapable.length > 0) {
      refusals.push(refusal("helper-not-guard-capable",
        "These agents' recovery helpers predate the build guard; restart each once with `mono-agent restart` (from its folder), then retry.", notCapable));
    }
    if (capabilityUnknown.length > 0) {
      refusals.push(refusal("helper-capability-unknown",
        "The recovery helper of these agents could not be verified (not loaded or not readable in time); restart each once, then retry.", capabilityUnknown));
    }
  } catch (error) {
    if (error instanceof StrictInventoryRefusal) {
      refusals.push(refusal("inventory-incomplete", `${error.message} Apply needs a complete roster.`, error.services.map((service) => service.label)));
    } else {
      refusals.push(refusal("inventory-incomplete", "The launchd roster could not be read completely; retry shortly."));
    }
  }

  // Tools.
  const tools = await (input.resolveTools ?? defaultResolveTools)(checkout);
  if ("code" in tools) refusals.push(tools);

  // Disk space.
  const free = input.freeBytes ?? defaultFreeBytes;
  try {
    const [checkoutVolume, stateVolume] = await Promise.all([free(checkout), free(paths.home)]);
    const sameVolume = checkoutVolume.device === stateVolume.device;
    const needCheckout = MIN_FREE_CHECKOUT_BYTES + (sameVolume ? MIN_FREE_STATE_BYTES : 0);
    if (checkoutVolume.free < needCheckout) {
      refusals.push(refusal("disk-space-low", `The checkout volume has ${gib(checkoutVolume.free)} free; apply needs at least ${gib(needCheckout)}.`));
    }
    if (!sameVolume && stateVolume.free < MIN_FREE_STATE_BYTES) {
      refusals.push(refusal("disk-space-low", `The home volume has ${gib(stateVolume.free)} free; apply needs at least ${gib(MIN_FREE_STATE_BYTES)}.`));
    }
  } catch {
    refusals.push(refusal("disk-space-low", "Free disk space could not be measured."));
  }

  if (git === undefined) return { kind: "refused", refusals };
  // Checkout state (read-only: GIT_OPTIONAL_LOCKS=0 keeps status from refreshing the index).
  const state = await inspectCheckout(git, checkout);
  refusals.push(...state.refusals);
  if (state.head === undefined) return { kind: "refused", refusals };
  if (channel === "nightly" && state.branch !== "main") {
    refusals.push(refusal("checkout-not-on-main", "Nightly applies fast-forward local `main`; check out `main` first."));
  }

  // Target.
  const target = await resolveTarget(input, git, checkout, channel, policy?.trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS,
    policy?.registry ?? DEFAULT_NPM_REGISTRY, state);
  if ("refusals" in target) refusals.push(...target.refusals);
  if (refusals.length > 0 || "refusals" in target || "code" in tools) return { kind: "refused", refusals };

  const alreadyBuilt = state.head === target.commit && attestation.state === "attested"
    && attestation.commit === target.commit && attestation.sourceState === "clean";
  const plan: ApplyPlan = {
    schema: "mono-agent.update-apply-plan.v1",
    operationId: input.operationId,
    checkoutPath: checkout,
    channel,
    targetCommit: target.commit,
    ...(target.version === undefined ? {} : { targetVersion: target.version }),
    currentCommit: state.head,
    currentBranch: state.branch === "main" ? "main" : null,
    alreadyBuilt,
    tools,
    cohort,
    managedElsewhere,
    restartMode: input.restartMode,
  };
  return alreadyBuilt ? { kind: "already-built", plan } : { kind: "plan", plan };
}

interface CheckoutState {
  readonly refusals: ApplyRefusal[];
  readonly head?: string;
  readonly branch?: string | null;
  readonly releaseTags: readonly string[];
}

async function isShallow(git: GitRunner, root: string): Promise<boolean> {
  const answer = await git(["rev-parse", "--is-shallow-repository"], { cwd: root, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 64 });
  // Anything but a definitive "false" is treated as incomplete history.
  return answer.code !== 0 || answer.stdout.trim() !== "false";
}

/** Read-only checkout inspection shared by the preflight and the runner's re-proof. */
export async function inspectCheckout(git: GitRunner, checkout: string): Promise<CheckoutState> {
  const refusals: ApplyRefusal[] = [];
  if (await isShallow(git, checkout)) {
    refusals.push(refusal("checkout-shallow", "The checkout's history is shallow; fetch its full history (`git fetch --unshallow`) first."));
  }
  const gitDir = await git(["rev-parse", "--absolute-git-dir"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 4_096 });
  const dir = gitDir.code === 0 ? gitDir.stdout.trim() : "";
  if (!isAbsolute(dir)) {
    refusals.push(refusal("git-operation-in-progress", "The checkout's git directory could not be resolved."));
  } else {
    for (const [name, description] of IN_PROGRESS_MARKERS) {
      if (await present(join(dir, name))) {
        refusals.push(refusal("git-operation-in-progress", `The checkout has ${description} in progress; finish or abort it first.`));
      }
    }
  }
  const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], {
    cwd: checkout, timeoutMs: 60_000, maxOutputBytes: 64 * 1024,
  });
  if (status.code !== 0 || status.truncated) {
    refusals.push(refusal("checkout-dirty", "The checkout's status could not be read."));
  } else if (status.stdout.trim().length > 0) {
    refusals.push(refusal("checkout-dirty", "The checkout has uncommitted or untracked changes; commit, stash or remove them first (ignored files are fine)."));
  }
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  const headCommit = head.code === 0 && /^[0-9a-f]{40,64}$/u.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
  if (headCommit === undefined) refusals.push(refusal("target-unresolved", "The checkout's HEAD does not resolve to a commit."));
  const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  const tags = await git(["tag", "--points-at", "HEAD", "--list", "v*"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 16 * 1024 });
  return {
    refusals,
    ...(headCommit === undefined ? {} : { head: headCommit }),
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    releaseTags: tags.code === 0 ? tags.stdout.split("\n").map((tag) => tag.trim()).filter((tag) => /^v\d+\.\d+\.\d+$/u.test(tag)) : [],
  };
}

type TargetResult = { readonly commit: string; readonly version?: string } | { readonly refusals: ApplyRefusal[] };

async function resolveTarget(
  input: ApplyPreflightInput,
  git: GitRunner,
  checkout: string,
  channel: "stable" | "nightly",
  trusted: readonly string[],
  registry: string,
  state: CheckoutState,
): Promise<TargetResult> {
  const head = state.head!;
  const upstream = input.upstream ?? await resolveApprovedUpstream(git, checkout, trusted);
  if (upstream.kind === "refused") return { refusals: [refusal("upstream-untrusted", `${upstream.detail} Nothing was fetched.`)] };
  try {
    await fetchPrivateRef(git, checkout, upstream.endpoint, "refs/heads/main", APPLY_MAIN_REF, "origin/main");
    const mainCommit = await resolveCommit(git, checkout, APPLY_MAIN_REF, "origin/main");
    if (channel === "nightly") {
      const forward = head === mainCommit ? true : await isAncestor(git, checkout, head, mainCommit);
      if (forward !== true) {
        return { refusals: [refusal(forward === false ? "not-fast-forward" : "target-unresolved", forward === false
          ? "Local `main` is not an ancestor of the upstream `main` (it has local commits or diverged); nightly applies only fast-forward."
          : "Could not prove that upstream `main` fast-forwards the checkout.")] };
      }
      return { commit: mainCommit };
    }
    if (state.branch !== "main" && !state.releaseTags.some((tag) => /^v/u.test(tag))) {
      return { refusals: [refusal("checkout-not-at-release", "Stable applies start from `main` or a detached release tag (vX.Y.Z); check one out first.")] };
    }
    let version: unknown;
    try {
      version = await input.env.metadata.latestVersion({ registry, packageName: APP_PACKAGE_NAME });
    } catch {
      return { refusals: [refusal("target-unresolved", "The npm registry could not be read for the latest stable version.")] };
    }
    if (!isExactSemver(version)) return { refusals: [refusal("target-unresolved", "The npm registry returned no valid `latest` version.")] };
    const tag = `v${version}`;
    await fetchPrivateRef(git, checkout, upstream.endpoint, `refs/tags/${tag}`, APPLY_STABLE_REF, tag);
    const tagCommit = await resolveCommit(git, checkout, APPLY_STABLE_REF, tag);
    const refusals: ApplyRefusal[] = [];
    const onMain = await isAncestor(git, checkout, tagCommit, mainCommit);
    if (onMain !== true) {
      refusals.push(refusal(onMain === false ? "stable-tag-not-on-main" : "target-unresolved",
        onMain === false ? `The upstream tag ${tag} is not on the trusted main history; refusing it.` : `Could not prove that ${tag} is on the trusted main history.`));
    }
    const tagVersion = await packageVersionAt(git, checkout, APPLY_STABLE_REF);
    if (tagVersion !== version) {
      refusals.push(refusal("stable-tag-version-mismatch", `The upstream tag ${tag} does not declare @mono-agent/app ${version}.`));
    }
    const forward = head === tagCommit ? true : await isAncestor(git, checkout, head, tagCommit);
    const headVersion = await packageVersionAt(git, checkout, head);
    if (forward !== true || headVersion === undefined || compareSemver(version, headVersion) < 0) {
      refusals.push(refusal(forward === undefined || headVersion === undefined ? "target-unresolved" : "stable-downgrade",
        forward === undefined || headVersion === undefined
          ? `Could not prove that ${tag} moves the checkout forward.`
          : `${tag} is not ahead of the checkout (that would be a downgrade or a sideways move); nothing to apply.`));
    }
    return refusals.length > 0 ? { refusals } : { commit: tagCommit, version };
  } catch (error) {
    if (error instanceof UpdateCheckFailure) return { refusals: [refusal("target-unresolved", error.message)] };
    throw error;
  }
}

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { return (error as { code?: unknown }).code !== "ENOENT"; }
}

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

/** Read-only: `launchctl managername` answers "Aqua" inside a logged-in GUI session. */
async function defaultGuiDomain(): Promise<boolean> {
  const { runBoundedProcess } = await import("./bounded-process.js");
  const printed = await runBoundedProcess("/bin/launchctl", ["managername"], {
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, timeoutMs: 5_000, maxOutputBytes: 256,
  });
  return printed.code === 0 && printed.stdout.trim() === "Aqua";
}

async function defaultFreeBytes(path: string): Promise<{ readonly device: string; readonly free: number }> {
  const [stats, details] = await Promise.all([statfs(path), lstat(path)]);
  return { device: String(details.dev), free: stats.bavail * stats.bsize };
}

/**
 * The tools the build children run: this process's Node (the same binary
 * services were installed with), the checkout's pinned pnpm (`packageManager`)
 * found next to that Node or in fixed system locations (never PATH), and the
 * trusted git. JS entrypoints run through the recorded Node, so no `env node`
 * lookup happens.
 */
export async function defaultResolveTools(checkout: string): Promise<ApplyPlanTools | ApplyRefusal> {
  const node = await realpath(process.execPath).catch(() => undefined);
  const { resolveGitExecutable } = await import("./git.js");
  const gitCandidate = await resolveGitExecutable();
  const git = gitCandidate === undefined ? undefined : await realpath(gitCandidate).catch(() => undefined);
  if (node === undefined || git === undefined) return refusal("tool-unavailable", "Node or git could not be resolved to a trusted absolute path.");
  let pinned: string | undefined;
  try {
    const manifest = JSON.parse(await readFile(join(checkout, "package.json"), "utf8")) as { packageManager?: unknown };
    pinned = typeof manifest.packageManager === "string" ? /^pnpm@(\d+\.\d+\.\d+)(?:\+.*)?$/u.exec(manifest.packageManager)?.[1] : undefined;
  } catch {
    pinned = undefined;
  }
  if (pinned === undefined) return refusal("tool-unavailable", "The checkout does not pin a pnpm version (packageManager).");
  for (const candidate of [join(dirname(process.execPath), "pnpm"), "/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"]) {
    const resolved = await realpath(candidate).catch(() => undefined);
    if (resolved === undefined || !await trustedExecutable(resolved)) continue;
    const argv = await isNodeScript(resolved) ? [node, resolved] : [resolved];
    const version = await pnpmVersion(argv, node);
    if (version === undefined) continue;
    if (version !== pinned) return refusal("pnpm-version-mismatch", `pnpm ${version} is installed but the checkout pins pnpm ${pinned}; install that version first.`);
    return { node, pnpm: argv, pnpmVersion: version, git };
  }
  return refusal("tool-unavailable", "pnpm was not found next to this Node or in /opt/homebrew/bin or /usr/local/bin.");
}

async function trustedExecutable(path: string): Promise<boolean> {
  try {
    const details = await lstat(path);
    if (!details.isFile() || (details.mode & 0o022) !== 0) return false;
    if (typeof process.getuid === "function" && details.uid !== 0 && details.uid !== process.getuid()) return false;
    await access(path, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function isNodeScript(path: string): Promise<boolean> {
  if (/\.(?:c|m)?js$/u.test(path)) return true;
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => undefined);
  if (handle === undefined) return false;
  try {
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, 64, 0);
    return /^#!.*\bnode\b/u.test(buffer.subarray(0, bytesRead).toString("utf8").split("\n")[0] ?? "");
  } finally {
    await handle.close();
  }
}

async function pnpmVersion(argv: readonly string[], node: string): Promise<string | undefined> {
  const { runBoundedProcess } = await import("./bounded-process.js");
  const result = await runBoundedProcess(argv[0]!, [...argv.slice(1), "--version"], {
    env: { PATH: `${dirname(node)}:/usr/bin:/bin`, HOME: process.env.HOME ?? "/", LANG: "C" },
    timeoutMs: 15_000,
    maxOutputBytes: 1_024,
  });
  const version = result.stdout.trim();
  return result.code === 0 && /^\d+\.\d+\.\d+$/u.test(version) ? version : undefined;
}
