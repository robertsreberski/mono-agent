import type { HostUpdateStatus, HostUpdateView } from "./types";

/**
 * Runtime validation of the host update envelope. A 200 response from an
 * older or newer server (or a test double) may not match this client's
 * contract; anything outside the known shape and enum values is rejected so
 * the UI degrades to a neutral "not available in this console version"
 * presentation instead of throwing. Free-text fields (messages, reasons,
 * subjects, notes) are accepted as strings and always render as text.
 */

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isNullableString = (value: unknown): boolean => value === null || isString(value);
const oneOf = <T extends string>(values: readonly T[]) => (value: unknown): value is T => isString(value) && (values as readonly string[]).includes(value);
const optional = (value: unknown, check: (inner: unknown) => boolean): boolean => value === undefined || check(value);

const isChannel = oneOf(["stable", "nightly"]);
const isSourceKind = oneOf(["existing-checkout", "updater-managed-clone", "npm-install", "unsupported"]);
const isRelation = oneOf(["equal", "behind", "ahead", "diverged", "dirty", "unattested", "unknown"]);
const isRestartState = oneOf(["no_target", "target_not_built", "restart_pending", "on_target", "unknown"]);
const isOwnership = oneOf(["owned", "managed-elsewhere", "unknown"]);
const isEvidence = oneOf(["loaded", "on-disk", "none"]);
const isStaleReason = oneOf(["never_checked", "check_failed", "install_changed", "inputs_changed", "policy_unusable"]);
const isRunningUnknownReason = oneOf(["build_identity_unavailable", "not_running", "no_live_source", "ambiguous_source"]);
const isSourceState = oneOf(["clean", "dirty"]);

function isError(value: unknown): boolean {
  return isObject(value) && isString(value.code) && isString(value.message) && isString(value.at);
}

function isBuild(value: unknown): boolean {
  if (!isObject(value)) return false;
  switch (value.state) {
    case "attested": return isString(value.commit) && isSourceState(value.sourceState) && isString(value.completedAt);
    case "unattested": return oneOf(["missing", "malformed", "unsafe", "building"])(value.reason);
    case "not-applicable": return true;
    default: return false;
  }
}

function isTarget(value: unknown): boolean {
  return value === null || (isObject(value) && isChannel(value.channel) && isString(value.ref)
    && optional(value.commit, isString) && optional(value.version, isString));
}

function isAvailability(value: unknown): boolean {
  if (value === null) return true;
  if (!isObject(value)) return false;
  if (value.state === "up-to-date" || value.state === "available") return true;
  return (value.state === "not-available" || value.state === "unknown") && isString(value.reason) && isString(value.message);
}

function isChanges(value: unknown): boolean {
  if (value === null) return true;
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "none": return true;
    case "commits":
      return isString(value.from) && isString(value.to) && isCount(value.total) && isBoolean(value.truncated)
        && Array.isArray(value.commits) && value.commits.every((entry) => isObject(entry) && isString(entry.commit) && isString(entry.subject));
    case "release-notes":
      return isString(value.version) && oneOf(["changelog-at-tag", "github-release"])(value.source) && isString(value.text) && isBoolean(value.truncated);
    case "unavailable": return isString(value.code) && isString(value.reason);
    default: return false;
  }
}

function isRunningBuild(value: unknown): boolean {
  if (!isObject(value)) return false;
  if (value.state === "unknown") return isRunningUnknownReason(value.reason);
  return value.state === "known" && isString(value.version) && optional(value.commit, isString) && optional(value.sourceState, isSourceState)
    && (value.matchesInstall === null || isBoolean(value.matchesInstall)) && (value.matchesTarget === null || isBoolean(value.matchesTarget));
}

function isService(value: unknown): boolean {
  return isObject(value) && isString(value.id) && oneOf(["agent", "web-console"])(value.kind) && isString(value.displayName)
    && isOwnership(value.ownership) && isEvidence(value.ownershipEvidence) && isString(value.ownershipReason)
    && (value.loaded === null || isBoolean(value.loaded)) && isRunningBuild(value.runningBuild) && isBoolean(value.needsRestart);
}

function isStatus(value: unknown): value is HostUpdateStatus {
  if (!isObject(value)) return false;
  const install = value.install;
  const rollout = value.rollout;
  const restart = isObject(rollout) ? rollout.restart : undefined;
  const apply = value.apply;
  return isChannel(value.channel) && oneOf(["policy", "default"])(value.channelSource)
    && oneOf(["enrolled", "default", "mismatch", "invalid"])(value.enrollment)
    && isObject(install) && isSourceKind(install.sourceKind) && isNullableString(install.packageVersion) && isBuild(install.build)
    && isTarget(value.target) && (value.relation === null || isRelation(value.relation))
    && isAvailability(value.availability) && isChanges(value.changes)
    && isObject(rollout) && (rollout.targetBuilt === null || isBoolean(rollout.targetBuilt))
    && isObject(restart) && isRestartState(restart.state)
    && isCount(restart.ownedRunning) && isCount(restart.onTarget) && isCount(restart.needsRestart) && isCount(restart.unknown)
    && oneOf(["launchd", "unsupported"])(value.inventory)
    && Array.isArray(value.services) && value.services.every(isService)
    && isNullableString(value.lastCheckedAt) && isNullableString(value.lastAttemptAt) && isBoolean(value.stale)
    && (value.staleReason === null || isStaleReason(value.staleReason))
    && (value.error === null || isError(value.error))
    && isBoolean(value.autoCheck) && isBoolean(value.allowConsoleApply)
    && isObject(apply) && apply.available === false && Array.isArray(apply.reasons)
    && apply.reasons.every((reason) => isObject(reason) && isString(reason.code) && isString(reason.message));
}

/** The validated update envelope, or undefined when it is not one this client understands. */
export function parseHostUpdateView(value: unknown): HostUpdateView | undefined {
  if (!isObject(value) || !isBoolean(value.checking) || !isObject(value.update)) return undefined;
  const update = value.update;
  if (update.state === "unsupported") {
    return isString(update.reason) ? value as unknown as HostUpdateView : undefined;
  }
  if (update.state === "ready") return isStatus(update.status) ? value as unknown as HostUpdateView : undefined;
  return undefined;
}

/** The check reply's `checkError`, validated; undefined when malformed. */
export function parseCheckError(value: unknown): { readonly code: string; readonly message: string; readonly at: string } | null | undefined {
  if (value === null) return null;
  return isError(value) ? value as { code: string; message: string; at: string } : undefined;
}
