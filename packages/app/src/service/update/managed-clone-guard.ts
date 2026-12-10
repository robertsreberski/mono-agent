import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import { readWebRecordBinding } from "./host-update.js";
import { assessServiceOwnership, createLaunchctlPrinter } from "./inventory.js";
import type { UpdateInventoryDeps } from "./inventory.js";
import { MANAGED_CLONE_LIFECYCLE_REFUSAL, managedClonePaths } from "./managed-clone.js";
import { ensurePrivateUpdatesDirectory, isErrno, readUpdatePolicy, updatePaths, verifyUpdateStateChain, withUpdateLock } from "./policy.js";

/**
 * Keeps another mono-agent CLI (typically the npm one on PATH) from silently
 * taking back services the managed clone controls. It is a no-op unless the
 * update policy enrolls the managed clone; under such a policy it refuses a
 * lifecycle mutation from any other CLI on a label that is proven
 * clone-controlled (the same loaded/on-disk controller proof the update
 * inventory uses) or that the clone stopped and retained. A label proven
 * controlled by another install is never claimed. Read-only commands and
 * foreground runs never come here.
 */

export type ManagedCloneLifecycleCommand = "start" | "restart" | "stop" | "reset";

export type ManagedCloneLifecycleDecision =
  /** No managed-clone policy: nothing to guard (ordinary checkout and npm hosts). */
  | { readonly kind: "not-applicable" }
  /** Another CLI, and the label is not the clone's. */
  | { readonly kind: "allowed" }
  | { readonly kind: "refused"; readonly message: string }
  /** The clone's own CLI: allowed; `ownedBefore` is set for `stop` only. */
  | { readonly kind: "clone-caller"; readonly cloneCli: string; readonly ownedBefore?: boolean };

export interface ManagedCloneGuardInput {
  readonly homeDir: string;
  /** The CLI running this lifecycle command (or the CLI a replacement records as controller). */
  readonly callerCli: string;
  readonly label: string;
  readonly command: ManagedCloneLifecycleCommand;
  readonly uid: number;
  /** Seams for tests; production reads launchd and the owner-private files. */
  readonly ownership?: Partial<Pick<UpdateInventoryDeps, "launchctl" | "readPlist" | "canonicalPath" | "webRecord">>;
}

const STOPPED_SCHEMA = "mono-agent.managed-clone-stopped.v1";
const MAX_STOPPED_BYTES = 64 * 1024;
const MAX_STOPPED_LABELS = 256;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;

export function managedCloneStoppedPath(homeDir: string): { readonly file: string; readonly lock: string } {
  const directory = updatePaths(homeDir).directory;
  return { file: join(directory, "managed-clone-stopped.json"), lock: join(directory, ".managed-clone-stopped.lock") };
}

/** The clone CLI a valid managed-clone policy binds to the fixed path, or undefined (no guard). */
export async function managedClonePolicyCli(homeDir: string): Promise<string | undefined> {
  const read = await readUpdatePolicy(updatePaths(homeDir));
  if (read.kind !== "valid" || read.policy.sourceKind !== "updater-managed-clone") return undefined;
  let home: string;
  try { home = await realpath(homeDir); } catch { return undefined; }
  const fixed = managedClonePaths(home);
  if (read.policy.checkoutPath !== fixed.repo || read.policy.packageRoot !== fixed.packageRoot) return undefined;
  return fixed.cliPath;
}

async function canonicalOr(path: string): Promise<string> {
  try { return await realpath(path); } catch { return path; }
}

export async function managedCloneLifecycleGuard(input: ManagedCloneGuardInput): Promise<ManagedCloneLifecycleDecision> {
  const cloneCli = await managedClonePolicyCli(input.homeDir);
  if (cloneCli === undefined) return { kind: "not-applicable" };
  const assess = async () => (await assessServiceOwnership(cloneCli, {
    homeDir: input.homeDir,
    uid: input.uid,
    launchctl: input.ownership?.launchctl ?? createLaunchctlPrinter(),
    webRecord: input.ownership?.webRecord ?? (async () => await readWebRecordBinding(input.homeDir)),
    ...(input.ownership?.readPlist === undefined ? {} : { readPlist: input.ownership.readPlist }),
    ...(input.ownership?.canonicalPath === undefined ? {} : { canonicalPath: input.ownership.canonicalPath }),
  }, input.label)).ownership;
  if (await canonicalOr(input.callerCli) === await canonicalOr(cloneCli)) {
    return { kind: "clone-caller", cloneCli, ...(input.command === "stop" ? { ownedBefore: await assess() === "owned" } : {}) };
  }
  const ownership = await assess();
  if (ownership === "owned") return { kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL };
  // Proven controlled by another install: a retained binding never claims it.
  if (ownership === "managed-elsewhere") return { kind: "allowed" };
  const stopped = await readManagedCloneStopped(input.homeDir);
  // An unreadable record cannot prove the clone does NOT hold the label.
  if (stopped === "unreadable" || stopped.includes(input.label)) return { kind: "refused", message: MANAGED_CLONE_LIFECYCLE_REFUSAL };
  return { kind: "allowed" };
}

/**
 * After a successful command by the clone's own CLI: a clone-controlled label
 * it stopped (which removes the definitions, and with them the proof) is
 * retained; a label it started or restarted is proven again by its
 * definitions, so its retained entry is dropped.
 */
export async function recordManagedCloneLifecycle(
  homeDir: string,
  label: string,
  command: ManagedCloneLifecycleCommand,
  decision: ManagedCloneLifecycleDecision,
): Promise<void> {
  if (decision.kind !== "clone-caller") return;
  if (command === "reset") return;
  if (command === "stop" && decision.ownedBefore !== true) return;
  const next = (current: readonly string[] | "unreadable"): readonly string[] | undefined => {
    // An unreadable record is rebuilt from what this command proves.
    const labels = new Set(current === "unreadable" ? [] : current);
    if (command === "stop") labels.add(label);
    else labels.delete(label);
    const unchanged = current !== "unreadable" && labels.size === current.length && current.every((entry) => labels.has(entry));
    return unchanged ? undefined : [...labels].sort().slice(0, MAX_STOPPED_LABELS);
  };
  // The common case (a start of a label that was never retained) writes nothing and takes no lock.
  if (next(await readManagedCloneStopped(homeDir)) === undefined) return;
  const paths = updatePaths(homeDir);
  await ensurePrivateUpdatesDirectory(paths);
  await withUpdateLock(managedCloneStoppedPath(homeDir).lock, "The managed clone's stopped-service record", async () => {
    const labels = next(await readManagedCloneStopped(homeDir));
    if (labels === undefined) return;
    await writeJsonAtomic(managedCloneStoppedPath(homeDir).file, { schema: STOPPED_SCHEMA, labels }, true, MAX_STOPPED_BYTES);
  });
}

/** Labels the clone stopped and retains; `unreadable` for anything but an absent or exact record. */
export async function readManagedCloneStopped(homeDir: string): Promise<readonly string[] | "unreadable"> {
  const paths = updatePaths(homeDir);
  let text: string;
  try {
    await verifyUpdateStateChain(paths);
    text = await readBoundedOwnerOnlyFile(managedCloneStoppedPath(homeDir).file, MAX_STOPPED_BYTES, "Managed clone stopped-service record");
  } catch (error) {
    return isErrno(error, "ENOENT") ? [] : "unreadable";
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "unreadable";
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || record.schema !== STOPPED_SCHEMA || !Array.isArray(record.labels)
      || record.labels.length > MAX_STOPPED_LABELS
      || !record.labels.every((label: unknown) => typeof label === "string" && LABEL.test(label))) return "unreadable";
    return record.labels as string[];
  } catch {
    return "unreadable";
  }
}
