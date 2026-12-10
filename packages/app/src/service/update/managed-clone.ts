import { lstat, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import process from "node:process";

import type { GitRunner } from "./git.js";
import { updatePaths, verifyUpdateStateChain } from "./policy.js";
import type { UpdatePolicyRead } from "./policy.js";

/**
 * The updater-managed clone: one private source checkout at a FIXED path,
 * `~/.mono-agent/updates/source/repo`. `source` is its owner-only
 * reservation container. The clone is recognized only from that real layout
 * (no symlinked component, owned by this user, the container owner-only),
 * as the canonical root of its own git repository (not a linked worktree
 * or a separated git directory). Anything else that resolves into the
 * reservation is refused, never treated as an ordinary checkout.
 */

/** The exact shell command that runs the managed clone's CLI (printed to owners; never executed). */
export const MANAGED_CLONE_COMMAND = "node \"$HOME/.mono-agent/updates/source/repo/packages/app/dist/cli.js\"";

/** Fixed refusal for a lifecycle command from another CLI on a clone-controlled service. No override. */
export const MANAGED_CLONE_LIFECYCLE_REFUSAL = `This service is controlled by the managed clone. Use \`${MANAGED_CLONE_COMMAND}\` followed by the same command.`;

export interface ManagedClonePaths {
  /** `~/.mono-agent/updates/source`: the owner-only reservation container. */
  readonly container: string;
  /** `~/.mono-agent/updates/source/repo`: the checkout root. */
  readonly repo: string;
  readonly packageRoot: string;
  readonly cliPath: string;
}

/** Lexical paths under the given home (pass a canonical home to compare with canonical roots). */
export function managedClonePaths(home: string): ManagedClonePaths {
  const container = join(updatePaths(home).directory, "source");
  const repo = join(container, "repo");
  const packageRoot = join(repo, "packages", "app");
  return { container, repo, packageRoot, cliPath: join(packageRoot, "dist", "cli.js") };
}

export type ManagedCloneLocation =
  /** Not inside the reservation: an ordinary checkout, unaffected. */
  | { readonly kind: "outside" }
  | { readonly kind: "clone"; readonly paths: ManagedClonePaths }
  /**
   * Inside the reservation, but not the clone: another directory there
   * (`atFixedPath` false), or the fixed path with a layout that fails its proof.
   */
  | { readonly kind: "refused"; readonly reason: string; readonly atFixedPath: boolean };

const GIT_TIMEOUT_MS = 10_000;

/**
 * Classify a canonical workspace root (realpath) against the reservation of
 * this home. Read-only: lstat, realpath and two `git rev-parse` probes.
 */
export async function classifyManagedCloneRoot(
  homeDir: string,
  canonicalRoot: string,
  git: GitRunner | undefined,
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): Promise<ManagedCloneLocation> {
  let home: string;
  try {
    home = await realpath(homeDir);
  } catch {
    return { kind: "outside" };
  }
  const paths = managedClonePaths(home);
  if (canonicalRoot !== paths.repo && canonicalRoot !== paths.container && !canonicalRoot.startsWith(`${paths.container}${sep}`)) {
    return { kind: "outside" };
  }
  if (canonicalRoot !== paths.repo) {
    return { kind: "refused", reason: "the checkout is inside the managed clone reservation but is not the managed clone", atFixedPath: false };
  }
  const reason = await managedCloneLayoutRefusal(home, git, uid);
  return reason === undefined ? { kind: "clone", paths } : { kind: "refused", reason, atFixedPath: true };
}

/**
 * Re-provable layout proof of the clone under a canonical home: the state
 * chain is private, `source` is a real owner-only directory, `repo` a real
 * directory of this user that only it can write, and `.git` a real directory
 * that git reports as both the git and the common directory.
 */
export async function managedCloneLayoutRefusal(
  canonicalHome: string,
  git: GitRunner | undefined,
  uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined,
): Promise<string | undefined> {
  const paths = managedClonePaths(canonicalHome);
  try {
    await verifyUpdateStateChain(updatePaths(canonicalHome));
  } catch {
    return "the update state directory is not a private directory chain owned by this user";
  }
  const realDirectory = async (path: string): Promise<Stats | undefined> => {
    try {
      const details = await lstat(path);
      return details.isDirectory() && !details.isSymbolicLink() && (uid === undefined || details.uid === uid) ? details : undefined;
    } catch {
      return undefined;
    }
  };
  const container = await realDirectory(paths.container);
  if (container === undefined || (container.mode & 0o077) !== 0) {
    return "the reservation directory is not a real owner-only directory of this user";
  }
  const repo = await realDirectory(paths.repo);
  if (repo === undefined || (repo.mode & 0o022) !== 0) {
    return "the checkout is not a real directory that only this user can write";
  }
  const dotGit = join(paths.repo, ".git");
  if (await realDirectory(dotGit) === undefined) {
    return "the checkout's .git is not a real directory (a linked worktree or separated git directory is not a managed clone)";
  }
  if (git === undefined) return "no trusted git executable was found to verify the checkout";
  for (const flag of ["--absolute-git-dir", "--git-common-dir"] as const) {
    const printed = await git(["rev-parse", flag], { cwd: paths.repo, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 4_096 });
    const raw = printed.code === 0 ? printed.stdout.replace(/\n$/u, "") : "";
    const absolute = raw.length === 0 ? "" : isAbsolute(raw) ? raw : join(paths.repo, raw);
    let canonical: string | undefined;
    try {
      canonical = absolute.length === 0 ? undefined : await realpath(absolute);
    } catch {
      canonical = undefined;
    }
    if (canonical !== dotGit) return "the checkout's git directory is not its own .git";
  }
  return undefined;
}

/**
 * Reattach moves local `main`, HEAD and the tree together; a linked worktree
 * of the clone (which could hold `main`) is unsupported, so the clone must be
 * its only worktree. Returns a refusal reason or undefined.
 */
export async function managedCloneWorktreeRefusal(git: GitRunner, repo: string): Promise<string | undefined> {
  const listed = await git(["worktree", "list", "--porcelain"], { cwd: repo, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: 64 * 1024 });
  if (listed.timedOut || listed.code !== 0 || listed.truncated) return "the managed clone's worktrees could not be listed";
  const worktrees = listed.stdout.split("\n").filter((line) => line.startsWith("worktree "));
  return worktrees.length === 1 ? undefined
    : "the managed clone has another worktree; remove it (`git worktree remove`, then `git worktree prune`) so only the clone itself remains";
}

/**
 * The managed clone a policy enrolls, only when it binds exactly the fixed
 * paths under the canonical home. The lifecycle guard and `update status`
 * share this binding, so status never names a controller the guard ignores.
 */
export async function managedCloneBinding(
  homeDir: string,
  read: UpdatePolicyRead,
): Promise<{ readonly home: string; readonly paths: ManagedClonePaths } | undefined> {
  if (read.kind !== "valid" || read.policy.sourceKind !== "updater-managed-clone") return undefined;
  let home: string;
  try { home = await realpath(homeDir); } catch { return undefined; }
  const paths = managedClonePaths(home);
  return read.policy.checkoutPath === paths.repo && read.policy.packageRoot === paths.packageRoot ? { home, paths } : undefined;
}
