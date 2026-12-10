import type { Stats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";

import { acquireOwnerPrivateLock } from "../../durable-state/owner-private-lock.js";
import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import { ensureOwnerPrivateLaunchdDirectory } from "../launchd/launchd-private-files.js";
import { isSupportedRemote } from "./upstream.js";
import { UPDATE_CHANNELS, UPDATE_SOURCE_KINDS } from "./types.js";
import type { UpdateChannel, UpdateSourceKind } from "./types.js";

export const UPDATE_POLICY_SCHEMA = "mono-agent.update-policy.v2";
/**
 * Read-only legacy schema. Under v1 `allowConsoleApply: false` was the
 * written default, not an owner's choice, so a v1 policy reads as console
 * apply enabled; the next policy write stores v2.
 */
const LEGACY_UPDATE_POLICY_SCHEMA = "mono-agent.update-policy.v1";
const MAX_POLICY_BYTES = 16 * 1024;
const MAX_TRUSTED_UPSTREAMS = 8;
const POLICY_LOCK_WAIT_MS = 10_000;

/** Owner-private host update policy. Channel and source kind are stored separately. */
export interface UpdatePolicy {
  readonly schema: typeof UPDATE_POLICY_SCHEMA;
  readonly sourceKind: UpdateSourceKind;
  /**
   * Canonical (realpath) package root of the enrolled install. Every source
   * kind is bound to it: a policy without it, or naming another install,
   * never authorizes anything for this one.
   */
  readonly packageRoot?: string;
  /** Canonical checkout root; present exactly for checkout source kinds. */
  readonly checkoutPath?: string;
  readonly channel: UpdateChannel;
  /**
   * Whether the managed console may start `update`. Enabled by default; the
   * documented opt-out is `"allowConsoleApply": false` in the policy file
   * (no command changes it). Stored only when false.
   */
  readonly allowConsoleApply: boolean;
  /** Scheduled background checks by the managed console; absent means enabled. */
  readonly autoCheck?: boolean;
  /** Owner-edited override of the trusted upstream URL set. */
  readonly trustedUpstreams?: readonly string[];
  /** Owner-edited HTTPS npm registry override. */
  readonly registry?: string;
  readonly updatedAt: string;
}

export type UpdatePolicyRead =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly policy: UpdatePolicy }
  | { readonly kind: "invalid"; readonly detail: string };

export interface UpdatePaths {
  readonly home: string;
  /** `~/.mono-agent`, shared with other mono-agent state. */
  readonly stateRoot: string;
  readonly directory: string;
  readonly policyPath: string;
  readonly statusPath: string;
  readonly holdPath: string;
  /** Shared with the future apply command: every policy mutation holds it. */
  readonly policyLockPath: string;
  /** Cross-process single-flight for the update check. */
  readonly checkLockPath: string;
  /** Last outbound check attempt (written under the check lock before any upstream work). */
  readonly attemptPath: string;
}

export function updatePaths(homeDir: string): UpdatePaths {
  const home = resolve(homeDir);
  const stateRoot = join(home, ".mono-agent");
  const directory = join(stateRoot, "updates");
  return {
    home,
    stateRoot,
    directory,
    policyPath: join(directory, "policy.json"),
    statusPath: join(directory, "status.json"),
    holdPath: join(directory, "apply-hold.json"),
    policyLockPath: join(directory, ".policy.lock"),
    checkLockPath: join(directory, ".check.lock"),
    attemptPath: join(directory, "attempt.json"),
  };
}

const POLICY_KEYS = new Set([
  "schema", "sourceKind", "packageRoot", "checkoutPath", "channel", "allowConsoleApply", "autoCheck", "trustedUpstreams", "registry", "updatedAt",
]);

export function parseUpdatePolicy(value: unknown): UpdatePolicy | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "the policy is not a JSON object";
  const record = value as Record<string, unknown>;
  const unknownKey = Object.keys(record).find((key) => !POLICY_KEYS.has(key));
  if (unknownKey !== undefined) return "the policy has an unsupported field";
  const legacy = record.schema === LEGACY_UPDATE_POLICY_SCHEMA;
  if (record.schema !== UPDATE_POLICY_SCHEMA && !legacy) return "the policy has an unsupported schema";
  if (!(UPDATE_SOURCE_KINDS as readonly unknown[]).includes(record.sourceKind)) return "the policy source kind is invalid";
  // The managed clone is enrolled only by a current (v2) writer.
  if (legacy && record.sourceKind === "updater-managed-clone") return "a legacy policy cannot enroll the managed clone";
  if (!(UPDATE_CHANNELS as readonly unknown[]).includes(record.channel)) return "the policy channel is invalid";
  if (legacy ? typeof record.allowConsoleApply !== "boolean"
    : record.allowConsoleApply !== undefined && typeof record.allowConsoleApply !== "boolean") return "allowConsoleApply must be a boolean";
  if (record.autoCheck !== undefined && typeof record.autoCheck !== "boolean") return "autoCheck must be a boolean";
  if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) {
    return "updatedAt must be an ISO timestamp";
  }
  const sourceKind = record.sourceKind as UpdateSourceKind;
  const needsPath = sourceKind !== "npm-install";
  if (needsPath !== (record.checkoutPath !== undefined)) return "checkoutPath must be present exactly for checkout sources";
  if (sourceKind === "updater-managed-clone" && record.packageRoot === undefined) return "a managed clone policy must name its packageRoot";
  for (const key of ["checkoutPath", "packageRoot"] as const) {
    const value = record[key];
    if (value !== undefined && (typeof value !== "string" || !isAbsolute(value) || /[\u0000-\u001f\u007f]/u.test(value))) {
      return `${key} must be an absolute path`;
    }
  }
  if (record.trustedUpstreams !== undefined) {
    const upstreams = record.trustedUpstreams;
    if (!Array.isArray(upstreams) || upstreams.length === 0 || upstreams.length > MAX_TRUSTED_UPSTREAMS
      || !upstreams.every((entry) => typeof entry === "string" && isSupportedRemote(entry))) {
      return "trustedUpstreams must list 1-8 supported remote URLs without credentials";
    }
  }
  if (record.registry !== undefined) {
    let url: URL | undefined;
    try {
      url = typeof record.registry === "string" ? new URL(record.registry) : undefined;
    } catch {
      url = undefined;
    }
    if (url === undefined || url.protocol !== "https:" || url.username !== "" || url.password !== "") {
      return "registry must be an HTTPS URL without credentials";
    }
  }
  return {
    schema: UPDATE_POLICY_SCHEMA,
    sourceKind,
    ...(record.packageRoot === undefined ? {} : { packageRoot: record.packageRoot as string }),
    ...(record.checkoutPath === undefined ? {} : { checkoutPath: record.checkoutPath as string }),
    channel: record.channel as UpdateChannel,
    allowConsoleApply: legacy || record.allowConsoleApply !== false,
    ...(record.autoCheck === undefined ? {} : { autoCheck: record.autoCheck }),
    ...(record.trustedUpstreams === undefined ? {} : { trustedUpstreams: [...(record.trustedUpstreams as string[])] }),
    ...(record.registry === undefined ? {} : { registry: record.registry as string }),
    updatedAt: record.updatedAt,
  };
}

export async function readUpdatePolicy(paths: UpdatePaths): Promise<UpdatePolicyRead> {
  let text: string;
  try {
    await verifyUpdateStateChain(paths);
    text = await readBoundedOwnerOnlyFile(paths.policyPath, MAX_POLICY_BYTES, "Update policy");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "absent" };
    return { kind: "invalid", detail: "the update policy or its directory is unreadable or not owner-private" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return { kind: "invalid", detail: "the update policy is not valid JSON" };
  }
  const parsed = parseUpdatePolicy(value);
  return typeof parsed === "string" ? { kind: "invalid", detail: parsed } : { kind: "valid", policy: parsed };
}

/**
 * Read-only proof of the state chain before any policy, cache or lock file is
 * trusted: the home and `~/.mono-agent` are real (non-symlink) directories
 * owned by this user and not group/world-writable; `updates` is owner-only.
 * Throws ENOENT-coded errors for a missing component, anything else is unsafe.
 */
export async function verifyUpdateStateChain(paths: UpdatePaths): Promise<void> {
  assertTraversable(await lstat(paths.home), "home");
  assertTraversable(await lstat(paths.stateRoot), "state root");
  const directory = await lstat(paths.directory);
  assertTraversable(directory, "update state directory");
  if ((directory.mode & 0o077) !== 0) throw new Error("The update state directory is not owner-only.");
}

/**
 * Create the chain without ever chmod-repairing by path: `~/.mono-agent` is
 * only created (0700) when missing and otherwise must already be safe; the
 * leaf is created and secured through a no-follow directory handle.
 */
export async function ensurePrivateUpdatesDirectory(paths: UpdatePaths): Promise<void> {
  assertTraversable(await lstat(paths.home), "home");
  try {
    await mkdir(paths.stateRoot, { mode: 0o700 });
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  assertTraversable(await lstat(paths.stateRoot), "state root");
  await ensureOwnerPrivateLaunchdDirectory(paths.directory);
  await verifyUpdateStateChain(paths);
}

function assertTraversable(details: Stats, label: string): void {
  if (!details.isDirectory() || details.isSymbolicLink()
    || (typeof process.getuid === "function" && details.uid !== process.getuid())
    || (details.mode & 0o022) !== 0) {
    throw new Error(`The update ${label} is not a private directory owned by this user.`);
  }
}

export class UpdateLockBusyError extends Error {
  constructor(label: string) {
    super(`${label} is busy in another mono-agent process; retry shortly.`);
    this.name = "UpdateLockBusyError";
  }
}

/** Serialize with every other policy writer (and, later, apply). */
export async function withUpdateLock<T>(
  path: string,
  label: string,
  operation: () => Promise<T>,
  waitTimeoutMs = POLICY_LOCK_WAIT_MS,
  signal?: AbortSignal,
): Promise<T> {
  const lock = await acquireOwnerPrivateLock({
    ...(signal === undefined ? {} : {
      // A cancelled waiter stops polling at once instead of outliving its owner.
      beforeIteration: () => { signal.throwIfAborted(); },
      sleep: async (ms: number) => await abortableSleep(ms, signal),
    }),
    path,
    label,
    schemaTag: "mono-agent.update-lock.v1",
    ownerlessGraceMs: 5_000,
    waitTimeoutMs,
    pollIntervalMs: 50,
    invalidOwner: "error",
  });
  if (lock === undefined) throw new UpdateLockBusyError(label);
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

/** Read-modify-write of the policy under the shared policy lock. */
export async function mutateUpdatePolicy(
  paths: UpdatePaths,
  change: (current: UpdatePolicyRead) => UpdatePolicy | Promise<UpdatePolicy>,
): Promise<UpdatePolicy> {
  await ensurePrivateUpdatesDirectory(paths);
  return await withUpdateLock(paths.policyLockPath, "The update policy", async () => {
    const current = await readUpdatePolicy(paths);
    return await writeUpdatePolicyLocked(paths, await change(current));
  });
}

/** Validate and atomically write the policy. The caller holds the policy lock. */
export async function writeUpdatePolicyLocked(paths: UpdatePaths, next: UpdatePolicy): Promise<UpdatePolicy> {
  const validated = parseUpdatePolicy(next);
  if (typeof validated === "string") throw new Error(`Refusing to write an invalid update policy: ${validated}.`);
  // The default (enabled) is not stored, so only an explicit opt-out appears in the file.
  const { allowConsoleApply, ...stored } = validated;
  await writeJsonAtomic(paths.policyPath, allowConsoleApply ? stored : validated, true, MAX_POLICY_BYTES);
  return validated;
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
