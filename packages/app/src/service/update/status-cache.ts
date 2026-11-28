import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import type { UpdatePaths } from "./policy.js";
import { UPDATE_CHANNELS } from "./types.js";
import type { UpdateChannel, UpdateCheckError, UpdateCheckResult } from "./types.js";

/**
 * Last check per channel, owner-private beside the policy. A failed check
 * keeps the previous good result and records the error beside it, so status
 * can present it as stale with a reason. Status only ever reads this file.
 */

const STATUS_CACHE_SCHEMA = "mono-agent.update-status-cache.v1";
const MAX_CACHE_BYTES = 512 * 1024;

export interface UpdateCacheEntry {
  /** Opaque identity of the install the entry was computed for. */
  readonly installKey: string;
  /** Build identity at check time; a different current build makes the entry stale. */
  readonly buildKey: string;
  readonly checkedAt: string | null;
  readonly result: UpdateCheckResult | null;
  readonly lastAttemptAt: string;
  readonly lastError: UpdateCheckError | null;
}

export type UpdateStatusCache = Partial<Record<UpdateChannel, UpdateCacheEntry>>;

export async function readUpdateStatusCache(paths: UpdatePaths): Promise<UpdateStatusCache> {
  let value: unknown;
  try {
    value = JSON.parse(await readBoundedOwnerOnlyFile(paths.statusPath, MAX_CACHE_BYTES, "Update status cache")) as unknown;
  } catch {
    // Missing, unsafe or corrupt state is simply "never checked".
    return {};
  }
  if (!isObject(value) || value.schema !== STATUS_CACHE_SCHEMA || !isObject(value.entries)) return {};
  const cache: UpdateStatusCache = {};
  for (const channel of UPDATE_CHANNELS) {
    const entry = value.entries[channel];
    if (isCacheEntry(entry, channel)) cache[channel] = entry;
  }
  return cache;
}

export async function writeUpdateStatusCache(paths: UpdatePaths, cache: UpdateStatusCache): Promise<void> {
  await writeJsonAtomic(paths.statusPath, { schema: STATUS_CACHE_SCHEMA, entries: cache }, true, MAX_CACHE_BYTES);
}

function isCacheEntry(value: unknown, channel: UpdateChannel): value is UpdateCacheEntry {
  if (!isObject(value)) return false;
  return typeof value.installKey === "string"
    && typeof value.buildKey === "string"
    && (value.checkedAt === null || isInstant(value.checkedAt))
    && isInstant(value.lastAttemptAt)
    && (value.result === null || isCheckResult(value.result, channel))
    && (value.result === null) === (value.checkedAt === null)
    && (value.lastError === null || isCheckError(value.lastError));
}

function isCheckError(value: unknown): value is UpdateCheckError {
  return isObject(value) && typeof value.code === "string" && typeof value.message === "string" && isInstant(value.at);
}

function isCheckResult(value: unknown, channel: UpdateChannel): value is UpdateCheckResult {
  if (!isObject(value) || value.channel !== channel || typeof value.targetBuilt !== "boolean") return false;
  const install = value.install;
  if (!isObject(install) || typeof install.sourceKind !== "string"
    || !(install.packageVersion === null || typeof install.packageVersion === "string")
    || !isObject(install.build) || typeof install.build.state !== "string") return false;
  const target = value.target;
  if (target !== null && (!isObject(target) || target.channel !== channel || typeof target.ref !== "string"
    || !(target.commit === undefined || typeof target.commit === "string")
    || !(target.version === undefined || typeof target.version === "string"))) return false;
  if (typeof value.relation !== "string"
    || !["equal", "behind", "ahead", "diverged", "dirty", "unattested", "unknown"].includes(value.relation)) return false;
  const availability = value.availability;
  if (!isObject(availability) || !["up-to-date", "available", "not-available", "unknown"].includes(String(availability.state))) {
    return false;
  }
  if ((availability.state === "not-available" || availability.state === "unknown")
    && (typeof availability.reason !== "string" || typeof availability.message !== "string")) return false;
  const changes = value.changes;
  if (!isObject(changes)) return false;
  switch (changes.kind) {
    case "none":
      return true;
    case "commits":
      return typeof changes.from === "string" && typeof changes.to === "string"
        && Number.isSafeInteger(changes.total) && typeof changes.truncated === "boolean"
        && Array.isArray(changes.commits)
        && changes.commits.every((commit) => isObject(commit)
          && typeof commit.commit === "string" && typeof commit.subject === "string");
    case "release-notes":
      return typeof changes.version === "string" && typeof changes.text === "string"
        && (changes.source === "changelog-at-tag" || changes.source === "github-release")
        && typeof changes.truncated === "boolean";
    case "unavailable":
      return typeof changes.reason === "string";
    default:
      return false;
  }
}

function isInstant(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
