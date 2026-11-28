import { chmod, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";

import { acquireOwnerPrivateLock } from "../../durable-state/owner-private-lock.js";
import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import { normalizeRemoteUrl } from "./upstream.js";
import { UPDATE_CHANNELS, UPDATE_SOURCE_KINDS } from "./types.js";
import type { UpdateChannel, UpdateSourceKind } from "./types.js";

export const UPDATE_POLICY_SCHEMA = "mono-agent.update-policy.v1";
const MAX_POLICY_BYTES = 16 * 1024;
const MAX_TRUSTED_UPSTREAMS = 8;
const POLICY_LOCK_WAIT_MS = 10_000;

/** Owner-private host update policy. Channel and source kind are stored separately. */
export interface UpdatePolicy {
  readonly schema: typeof UPDATE_POLICY_SCHEMA;
  readonly sourceKind: UpdateSourceKind;
  /** Canonical checkout root; present exactly for checkout source kinds. */
  readonly checkoutPath?: string;
  readonly channel: UpdateChannel;
  /** Gate for a future console-triggered apply; only the CLI toggles it. */
  readonly allowConsoleApply: boolean;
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
  readonly directory: string;
  readonly policyPath: string;
  readonly statusPath: string;
  /** Shared with the future apply command: every policy mutation holds it. */
  readonly policyLockPath: string;
  /** Cross-process single-flight for `update check`. */
  readonly checkLockPath: string;
}

export function updatePaths(homeDir: string): UpdatePaths {
  const directory = resolve(homeDir, ".mono-agent", "updates");
  return {
    directory,
    policyPath: join(directory, "policy.json"),
    statusPath: join(directory, "status.json"),
    policyLockPath: join(directory, ".policy.lock"),
    checkLockPath: join(directory, ".check.lock"),
  };
}

const POLICY_KEYS = new Set([
  "schema", "sourceKind", "checkoutPath", "channel", "allowConsoleApply", "trustedUpstreams", "registry", "updatedAt",
]);

export function parseUpdatePolicy(value: unknown): UpdatePolicy | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "the policy is not a JSON object";
  const record = value as Record<string, unknown>;
  const unknownKey = Object.keys(record).find((key) => !POLICY_KEYS.has(key));
  if (unknownKey !== undefined) return "the policy has an unsupported field";
  if (record.schema !== UPDATE_POLICY_SCHEMA) return "the policy has an unsupported schema";
  if (!(UPDATE_SOURCE_KINDS as readonly unknown[]).includes(record.sourceKind)) return "the policy source kind is invalid";
  if (!(UPDATE_CHANNELS as readonly unknown[]).includes(record.channel)) return "the policy channel is invalid";
  if (typeof record.allowConsoleApply !== "boolean") return "allowConsoleApply must be a boolean";
  if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) {
    return "updatedAt must be an ISO timestamp";
  }
  const sourceKind = record.sourceKind as UpdateSourceKind;
  const needsPath = sourceKind !== "npm-install";
  if (needsPath !== (record.checkoutPath !== undefined)) return "checkoutPath must be present exactly for checkout sources";
  if (record.checkoutPath !== undefined
    && (typeof record.checkoutPath !== "string" || !isAbsolute(record.checkoutPath)
      || /[\u0000-\u001f\u007f]/u.test(record.checkoutPath))) {
    return "checkoutPath must be an absolute path";
  }
  if (record.trustedUpstreams !== undefined) {
    const upstreams = record.trustedUpstreams;
    if (!Array.isArray(upstreams) || upstreams.length === 0 || upstreams.length > MAX_TRUSTED_UPSTREAMS
      || !upstreams.every((entry) => typeof entry === "string" && normalizeRemoteUrl(entry) !== undefined)) {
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
    ...(record.checkoutPath === undefined ? {} : { checkoutPath: record.checkoutPath as string }),
    channel: record.channel as UpdateChannel,
    allowConsoleApply: record.allowConsoleApply,
    ...(record.trustedUpstreams === undefined ? {} : { trustedUpstreams: [...(record.trustedUpstreams as string[])] }),
    ...(record.registry === undefined ? {} : { registry: record.registry as string }),
    updatedAt: record.updatedAt,
  };
}

export async function readUpdatePolicy(paths: UpdatePaths): Promise<UpdatePolicyRead> {
  let text: string;
  try {
    await assertPrivateDirectory(paths.directory);
    text = await readBoundedOwnerOnlyFile(paths.policyPath, MAX_POLICY_BYTES, "Update policy");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { kind: "absent" };
    return { kind: "invalid", detail: "the update policy is unreadable or not owner-private" };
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

/** Create or repair the owner-only 0700 updates directory. */
export async function ensurePrivateUpdatesDirectory(paths: UpdatePaths): Promise<void> {
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const details = await lstat(paths.directory);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error("The update state path is not a real directory.");
  }
  if (typeof process.getuid === "function" && details.uid !== process.getuid()) {
    throw new Error("The update state directory is not owned by the current user.");
  }
  if ((details.mode & 0o077) !== 0) await chmod(paths.directory, 0o700);
}

async function assertPrivateDirectory(path: string): Promise<void> {
  const details = await lstat(path);
  if (!details.isDirectory() || details.isSymbolicLink() || (details.mode & 0o077) !== 0
    || (typeof process.getuid === "function" && details.uid !== process.getuid())) {
    throw new Error("The update state directory is not owner-private.");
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
): Promise<T> {
  const lock = await acquireOwnerPrivateLock({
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
  change: (current: UpdatePolicyRead) => UpdatePolicy,
): Promise<UpdatePolicy> {
  await ensurePrivateUpdatesDirectory(paths);
  return await withUpdateLock(paths.policyLockPath, "The update policy", async () => {
    const current = await readUpdatePolicy(paths);
    const next = change(current);
    const validated = parseUpdatePolicy(next);
    if (typeof validated === "string") throw new Error(`Refusing to write an invalid update policy: ${validated}.`);
    await writeJsonAtomic(paths.policyPath, validated, true, MAX_POLICY_BYTES);
    return validated;
  });
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
