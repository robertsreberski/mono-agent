import { readBoundedOwnerOnlyFile, writeJsonAtomic } from "../../durable-state/private-files.js";
import { projectBehind, projectHighlights } from "./changelog-highlights.js";
import { verifyUpdateStateChain } from "./policy.js";
import type { UpdatePaths } from "./policy.js";
import { isHandoffPins } from "./handoff-tips.js";
import { isUpdateCheckErrorCode } from "./public-messages.js";
import { UPDATE_CHANNELS } from "./types.js";
import type {
  UpdateChangesUnavailableCode,
  UpdateChannel,
  UpdateCheckError,
  UpdateCheckResult,
  UpdateUnavailableReason,
} from "./types.js";

const UNAVAILABLE_REASONS: readonly UpdateUnavailableReason[] = [
  "stable_behind_installed", "installed_ahead", "diverged", "dirty_build", "unattested_build",
  "build_commit_unknown", "history_incomplete", "requires_source_checkout", "handoff_candidate",
];
const CHANGES_UNAVAILABLE_CODES: readonly UpdateChangesUnavailableCode[] = [
  "not_offered", "range_unreadable", "notes_unreadable", "notes_section_missing", "notes_source_missing",
  "notes_unreachable", "notes_absent",
];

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
  /**
   * Digest of the trust inputs the result was computed under: channel,
   * install identity, approved upstream endpoint, registry and trusted set.
   */
  readonly trustKey: string;
  readonly checkedAt: string | null;
  readonly result: UpdateCheckResult | null;
  readonly lastAttemptAt: string;
  /** Owner-private: `message` here is the diagnostic detail, never sent over HTTP. */
  readonly lastError: UpdateCheckError | null;
  /** The outbound attempt that produced this entry; peer reuse requires an exact match. */
  readonly attemptId?: string;
}

export type UpdateStatusCache = Partial<Record<UpdateChannel, UpdateCacheEntry>>;

export async function readUpdateStatusCache(paths: UpdatePaths): Promise<UpdateStatusCache> {
  let value: unknown;
  try {
    await verifyUpdateStateChain(paths);
    value = JSON.parse(await readBoundedOwnerOnlyFile(paths.statusPath, MAX_CACHE_BYTES, "Update status cache")) as unknown;
  } catch {
    // Missing, unsafe or corrupt state is simply "never checked".
    return {};
  }
  if (!isObject(value) || value.schema !== STATUS_CACHE_SCHEMA || !isObject(value.entries)) return {};
  const cache: UpdateStatusCache = {};
  for (const channel of UPDATE_CHANNELS) {
    const entry = value.entries[channel];
    if (isCacheEntry(entry, channel)) cache[channel] = withValidExtras(entry);
  }
  return cache;
}

/**
 * Fields later builds added to a check result (`behind`, `highlights`) are
 * optional: a malformed one is dropped on its own, never the whole entry.
 */
function withValidExtras(entry: UpdateCacheEntry): UpdateCacheEntry {
  if (entry.result === null) return entry;
  const { behind, highlights, ...rest } = entry.result;
  const keptHighlights = highlights === undefined ? undefined : projectHighlights(highlights);
  const keptBehind = projectBehind(behind);
  return { ...entry, result: { ...rest, ...(keptBehind === undefined ? {} : { behind: keptBehind }), ...(keptHighlights === undefined ? {} : { highlights: keptHighlights }) } };
}

const ATTEMPT_SCHEMA = "mono-agent.update-attempt.v1";
const MAX_ATTEMPT_BYTES = 4 * 1024;

/**
 * The last outbound check attempt, written under the check lock before any
 * upstream request. One record drives pacing (cooldown for the same inputs),
 * peer reuse (a changed `attemptId` while queued means a peer finished) and
 * survives a failed cache write.
 */
export interface UpdateAttemptRecord {
  readonly attemptId: string;
  readonly startedAt: string;
  /** Channel plus trust and build inputs. */
  readonly inputsKey: string;
  readonly outbound: true;
}

export async function readUpdateAttemptRecord(paths: UpdatePaths): Promise<UpdateAttemptRecord | undefined> {
  let value: unknown;
  try {
    await verifyUpdateStateChain(paths);
    value = JSON.parse(await readBoundedOwnerOnlyFile(paths.attemptPath, MAX_ATTEMPT_BYTES, "Update attempt record")) as unknown;
  } catch {
    return undefined;
  }
  if (!isObject(value) || value.schema !== ATTEMPT_SCHEMA || typeof value.attemptId !== "string" || value.attemptId.length === 0
    || !isInstant(value.startedAt) || typeof value.inputsKey !== "string" || value.outbound !== true) {
    return undefined;
  }
  return { attemptId: value.attemptId, startedAt: value.startedAt, inputsKey: value.inputsKey, outbound: true };
}

export async function writeUpdateAttemptRecord(paths: UpdatePaths, record: UpdateAttemptRecord): Promise<void> {
  await writeJsonAtomic(paths.attemptPath, { schema: ATTEMPT_SCHEMA, ...record }, true, MAX_ATTEMPT_BYTES);
}

export async function writeUpdateStatusCache(paths: UpdatePaths, cache: UpdateStatusCache): Promise<void> {
  await writeJsonAtomic(paths.statusPath, { schema: STATUS_CACHE_SCHEMA, entries: cache }, true, MAX_CACHE_BYTES);
}

function isCacheEntry(value: unknown, channel: UpdateChannel): value is UpdateCacheEntry {
  if (!isObject(value)) return false;
  return typeof value.installKey === "string"
    && typeof value.buildKey === "string"
    && typeof value.trustKey === "string"
    && (value.checkedAt === null || isInstant(value.checkedAt))
    && isInstant(value.lastAttemptAt)
    && (value.result === null || isCheckResult(value.result, channel))
    && (value.result === null) === (value.checkedAt === null)
    && (value.lastError === null || isCheckError(value.lastError))
    && (value.attemptId === undefined || (typeof value.attemptId === "string" && value.attemptId.length > 0));
}

function isCheckError(value: unknown): value is UpdateCheckError {
  return isObject(value) && isUpdateCheckErrorCode(value.code) && typeof value.message === "string" && isInstant(value.at);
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
    && (!(UNAVAILABLE_REASONS as readonly unknown[]).includes(availability.reason) || typeof availability.message !== "string")) {
    return false;
  }
  if (value.handoff !== undefined && (channel !== "nightly" || !isHandoffPins(value.handoff)
    || !isObject(target) || target.commit !== value.handoff.mainCommit)) return false;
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
      return (CHANGES_UNAVAILABLE_CODES as readonly unknown[]).includes(changes.code) && typeof changes.reason === "string";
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
