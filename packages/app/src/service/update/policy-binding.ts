import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { installerGenerationAtRoot, verifiedInstallerGeneration } from "./install.js";
import type { DetectedInstall } from "./install.js";
import { MANAGED_CLONE_COMMAND, managedCloneBinding } from "./managed-clone.js";
import { isErrno } from "./policy.js";
import type { UpdatePaths, UpdatePolicy } from "./policy.js";
import { publicErrorMessage } from "./public-messages.js";

/** A recorded binding, not a path inferred from an unrelated legacy record. */
function boundPackageRoot(policy: UpdatePolicy): string | undefined {
  const root = policy.packageRoot;
  if (root === undefined || resolve(root) !== root) return undefined;
  if (policy.sourceKind === "npm-install") {
    return root.endsWith(`${sep}${join("node_modules", "@mono-agent", "app")}`) ? root : undefined;
  }
  return policy.checkoutPath !== undefined && resolve(policy.checkoutPath) === policy.checkoutPath
    && join(policy.checkoutPath, "packages", "app") === root ? root : undefined;
}

/**
 * A missing entry beneath a canonical directory proves absence. ENOENT on the
 * whole path alone does not: it can also mean an intermediate dangling symlink.
 * Walk back to the first existing entry; a symlink, non-directory, unresolved
 * path or permission failure cannot authorize replacement. The first existing
 * ancestor must be within the canonical account home and on the same device as
 * the state directory: a missing external mount is not proof of removal.
 */
async function incumbentPackageMissing(policy: UpdatePolicy, paths: UpdatePaths): Promise<boolean> {
  const root = boundPackageRoot(policy);
  if (root === undefined) return false;
  const home = await realpath(paths.home).catch(() => undefined);
  if (home === undefined) return false;
  let path = root;
  while (withinHome(home, path)) {
    try {
      const stats = await lstat(path);
      if (path === root || !stats.isDirectory() || await realpath(path).catch(() => undefined) !== path) return false;
      const state = await lstat(paths.directory).catch(() => undefined);
      return state?.isDirectory() === true && stats.dev === state.dev;
    } catch (error) {
      const parent = dirname(path);
      if (!isErrno(error, "ENOENT") || parent === path) return false;
      path = parent;
    }
  }
  return false;
}

function withinHome(home: string, path: string): boolean {
  const fromHome = relative(home, path);
  return !isAbsolute(fromHome) && fromHome !== ".." && !fromHome.startsWith(`..${sep}`);
}

type IncumbentBinding =
  | { readonly kind: "different" | "missing" }
  | { readonly kind: "same-installer"; readonly incumbentMissing: boolean; readonly newer: boolean };

/** Classify a mismatched binding for owner writes and local guidance only. */
export async function assessIncumbentBinding(policy: UpdatePolicy, install: DetectedInstall, paths: UpdatePaths): Promise<IncumbentBinding> {
  if (install.kind === "unsupported") return { kind: "different" };
  const missing = await incumbentPackageMissing(policy, paths);
  if (policy.sourceKind === "npm-install" && install.kind === "npm-install" && policy.packageRoot !== undefined) {
    const current = await verifiedInstallerGeneration(install.packageRoot);
    if (current !== undefined) {
      // A pruned generation cannot provide its manifest. Only after proving
      // absence may we rely on its recorded layout and surviving root.
      const prior = await (missing ? installerGenerationAtRoot : verifiedInstallerGeneration)(policy.packageRoot);
      if (prior?.root === current.root) {
        const newer = current.createdAt > prior.createdAt;
        if (newer || missing) return { kind: "same-installer", incumbentMissing: missing, newer };
      }
    }
  }
  return { kind: missing ? "missing" : "different" };
}

const MANUAL_POLICY_RECOVERY = "First confirm that no other install controls the services, "
  + "then remove `~/.mono-agent/updates/policy.json` by hand and retry.";

async function readableCanonicalDirectory(path: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) return false;
    await access(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Owner-facing only. The HTTP boundary uses fixed, path-free messages. */
export async function enrolledInstallMismatch(
  policy: UpdatePolicy,
  install: DetectedInstall,
  paths: UpdatePaths,
  binding?: IncumbentBinding,
): Promise<string> {
  if (policy.packageRoot === undefined) {
    const checkout = policy.checkoutPath;
    if (checkout !== undefined && await readableCanonicalDirectory(checkout)) {
      return `The legacy update policy names the checkout at ${checkout}. Use that checkout to run the command.`;
    }
    return `The update policy does not record a usable install binding. ${MANUAL_POLICY_RECOVERY}`;
  }
  const assessed = binding ?? await assessIncumbentBinding(policy, install, paths);
  const selectChannel = "Run `mono-agent update status --channel <stable|nightly>` from this install";
  if (assessed.kind === "same-installer") {
    const absent = assessed.incumbentMissing ? "The enrolled copy no longer exists. " : "";
    return `${absent}This is ${assessed.newer ? "a newer" : "another"} copy of the same installer. ${selectChannel} to rebind it and keep its settings.`;
  }
  if (assessed.kind === "missing") return `The enrolled install no longer exists. ${selectChannel} to take over.`;
  const root = boundPackageRoot(policy);
  if (root === undefined || !await readableCanonicalDirectory(root)) {
    return `Could not find or read the enrolled package at ${policy.packageRoot}. ${MANUAL_POLICY_RECOVERY}`;
  }
  const message = publicErrorMessage("policy_install_mismatch");
  const clone = await managedCloneBinding(paths.home, { kind: "valid", policy });
  if (clone !== undefined) {
    try {
      if ((await lstat(clone.paths.cliPath)).isFile()
        && await realpath(clone.paths.cliPath) === clone.paths.cliPath) {
        return `The update policy enrolls the managed clone. Use the enrolled install: run \`${MANAGED_CLONE_COMMAND}\` followed by the same command.`;
      }
    } catch { /* No proven runnable command; report the package path. */ }
  }
  return `${message} Enrolled package: ${root}.`;
}
