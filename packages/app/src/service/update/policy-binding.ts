import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import { MANAGED_CLONE_COMMAND, managedCloneBinding } from "./managed-clone.js";
import { isErrno } from "./policy.js";
import type { UpdatePolicy } from "./policy.js";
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
 * path or permission failure cannot authorize replacement.
 */
export async function incumbentPackageMissing(policy: UpdatePolicy): Promise<boolean> {
  const root = boundPackageRoot(policy);
  if (root === undefined) return false;
  let path = root;
  while (true) {
    try {
      const stats = await lstat(path);
      return path !== root && stats.isDirectory() && await realpath(path).catch(() => undefined) === path;
    } catch (error) {
      const parent = dirname(path);
      if (!isErrno(error, "ENOENT") || parent === path) return false;
      path = parent;
    }
  }
}

/** Owner-facing only. The HTTP boundary uses the fixed, path-free message. */
export async function enrolledInstallMismatch(policy: UpdatePolicy, homeDir: string): Promise<string> {
  const message = publicErrorMessage("policy_install_mismatch");
  const root = boundPackageRoot(policy);
  if (root === undefined) return message;
  try {
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) return message;
  } catch {
    return message;
  }
  const binding = await managedCloneBinding(homeDir, { kind: "valid", policy });
  if (binding !== undefined) {
    try {
      if ((await lstat(binding.paths.cliPath)).isFile()
        && await realpath(binding.paths.cliPath) === binding.paths.cliPath) {
        return `The update policy enrolls the managed clone. Use the enrolled install: run \`${MANAGED_CLONE_COMMAND}\` followed by the same command.`;
      }
    } catch { /* No proven runnable command; report the package path. */ }
  }
  return `${message} Enrolled package: ${root}.`;
}
