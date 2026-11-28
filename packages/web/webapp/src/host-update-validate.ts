import type { HostUpdateService, HostUpdateStatus, HostUpdateView } from "./types";

type AttestedBuild = Extract<HostUpdateStatus["install"]["build"], { state: "attested" }>;
type Notes = Extract<HostUpdateStatus["changes"], { kind: "release-notes" }>;
type Target = NonNullable<HostUpdateStatus["target"]>;
type WithUnknown<T, K extends keyof T> = Omit<T, K> & { readonly [P in K]: T[P] | "unknown" };

/** Browser-only sentinels for newer values; the wire DTO stays unchanged. */
export interface DisplayUpdateStatus extends Omit<HostUpdateStatus, "channel" | "install" | "target" | "changes"> {
  readonly channel: HostUpdateStatus["channel"] | "unknown";
  readonly install: Omit<HostUpdateStatus["install"], "build"> & {
    readonly build: Exclude<HostUpdateStatus["install"]["build"], AttestedBuild> | WithUnknown<AttestedBuild, "sourceState">;
  };
  readonly target: WithUnknown<Target, "channel"> | null;
  readonly changes: Exclude<HostUpdateStatus["changes"], Notes> | WithUnknown<Notes, "source">;
}

type ParsedUpdate = Exclude<HostUpdateView["update"], { state: "ready" }>
  | { readonly state: "ready"; readonly status: DisplayUpdateStatus };

/**
 * Runtime normalisation of the host update envelope. A 200 response from an
 * older or newer server (or a test double) may not match this client's
 * contract. Only an unknown top-level `update.state` or an unusable core
 * shape (a missing or ill-typed field the UI dereferences) rejects the whole
 * view. Additive growth degrades locally: unknown enum values map to neutral
 * values ("unknown", generic text, an omitted section), and fields the UI
 * never reads (for example `apply`) are ignored. Free text always renders as
 * text.
 */

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const pick = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  isString(value) && (values as readonly string[]).includes(value) ? value as T : fallback;
const nullableString = (value: unknown): string | null => isString(value) ? value : null;
const bool = (value: unknown, fallback: boolean): boolean => typeof value === "boolean" ? value : fallback;

/** The neutral availability shown when the server reports a state this console does not know. */
const UNRECOGNISED_AVAILABILITY = {
  state: "unknown",
  reason: "unrecognized",
  message: "The update status is not recognised by this console version.",
} as const;

const RELATIONS = ["equal", "behind", "ahead", "diverged", "dirty", "unattested", "unknown"] as const;
const RESTART_STATES = ["no_target", "target_not_built", "restart_pending", "on_target", "unknown"] as const;
const STALE_REASONS = ["never_checked", "check_failed", "install_changed", "inputs_changed", "policy_unusable"] as const;
const RUNNING_REASONS = ["build_identity_unavailable", "not_running", "no_live_source", "ambiguous_source"] as const;

function build(value: unknown): DisplayUpdateStatus["install"]["build"] {
  if (isObject(value) && value.state === "attested" && isString(value.commit) && isString(value.completedAt)) {
    return { state: "attested", commit: value.commit, sourceState: pick(["clean", "dirty"], value.sourceState, "unknown"), completedAt: value.completedAt };
  }
  if (isObject(value) && value.state === "unattested") {
    return { state: "unattested", reason: pick(["missing", "malformed", "unsafe", "building"], value.reason, "missing") };
  }
  return { state: "not-applicable" };
}

function target(value: unknown): DisplayUpdateStatus["target"] {
  if (!isObject(value) || !isString(value.ref)) return null;
  return {
    channel: pick(["stable", "nightly"], value.channel, "unknown"),
    ref: value.ref,
    ...(isString(value.commit) ? { commit: value.commit } : {}),
    ...(isString(value.version) ? { version: value.version } : {}),
  };
}

function availability(value: unknown, relationKnown: boolean): HostUpdateStatus["availability"] {
  if (value === null || value === undefined) return relationKnown ? null : UNRECOGNISED_AVAILABILITY;
  if (!isObject(value) || !relationKnown) return UNRECOGNISED_AVAILABILITY;
  if (value.state === "up-to-date" || value.state === "available") return { state: value.state };
  if ((value.state === "not-available" || value.state === "unknown") && isString(value.reason) && isString(value.message)) {
    return { state: value.state, reason: value.reason, message: value.message };
  }
  return UNRECOGNISED_AVAILABILITY;
}

function changes(value: unknown): DisplayUpdateStatus["changes"] {
  if (!isObject(value)) return null;
  switch (value.kind) {
    case "none":
      return { kind: "none" };
    case "commits": {
      if (!isString(value.from) || !isString(value.to) || !isCount(value.total) || !Array.isArray(value.commits)) return null;
      const commits = value.commits.filter((entry): entry is { commit: string; subject: string } =>
        isObject(entry) && isString(entry.commit) && isString(entry.subject));
      return { kind: "commits", from: value.from, to: value.to, total: value.total, commits, truncated: bool(value.truncated, false) };
    }
    case "release-notes":
      if (!isString(value.version) || !isString(value.text)) return null;
      return {
        kind: "release-notes", version: value.version, source: pick(["changelog-at-tag", "github-release"], value.source, "unknown"),
        text: value.text, truncated: bool(value.truncated, false),
      };
    case "unavailable":
      return isString(value.reason) ? { kind: "unavailable", code: isString(value.code) ? value.code : "unknown", reason: value.reason } : null;
    default:
      // An unknown change kind omits the section.
      return null;
  }
}

function runningBuild(value: unknown): HostUpdateService["runningBuild"] {
  if (isObject(value) && value.state === "known" && isString(value.version)) {
    const matches = (inner: unknown): boolean | null => typeof inner === "boolean" ? inner : null;
    return {
      state: "known",
      version: value.version,
      ...(isString(value.commit) ? { commit: value.commit } : {}),
      ...(value.sourceState === "clean" || value.sourceState === "dirty" ? { sourceState: value.sourceState } : {}),
      matchesInstall: matches(value.matchesInstall),
      matchesTarget: matches(value.matchesTarget),
    };
  }
  return { state: "unknown", reason: pick(RUNNING_REASONS, isObject(value) ? value.reason : undefined, "build_identity_unavailable") };
}

function service(value: unknown): HostUpdateService | undefined {
  if (!isObject(value) || !isString(value.id) || !isString(value.displayName)) return undefined;
  return {
    id: value.id,
    kind: pick(["agent", "web-console"], value.kind, "agent"),
    displayName: value.displayName,
    ownership: pick(["owned", "managed-elsewhere", "unknown"], value.ownership, "unknown"),
    ownershipEvidence: pick(["loaded", "on-disk", "none"], value.ownershipEvidence, "none"),
    ownershipReason: isString(value.ownershipReason) ? value.ownershipReason : "",
    loaded: typeof value.loaded === "boolean" ? value.loaded : null,
    runningBuild: runningBuild(value.runningBuild),
    needsRestart: bool(value.needsRestart, false),
  };
}

function status(value: unknown): DisplayUpdateStatus | undefined {
  // Core shape: the objects and arrays the UI dereferences.
  if (!isObject(value) || !isObject(value.install) || !isObject(value.rollout) || !isObject(value.rollout.restart) || !Array.isArray(value.services)) {
    return undefined;
  }
  const services = value.services.map(service);
  if (services.some((entry) => entry === undefined)) return undefined;
  const restart = value.rollout.restart;
  const relationKnown = value.relation === null || value.relation === undefined || (RELATIONS as readonly unknown[]).includes(value.relation);
  const error = value.error;
  return {
    channel: pick(["stable", "nightly"], value.channel, "unknown"),
    channelSource: pick(["policy", "default"], value.channelSource, "default"),
    enrollment: pick(["enrolled", "default", "mismatch", "invalid"], value.enrollment, "default"),
    install: {
      sourceKind: pick(["existing-checkout", "updater-managed-clone", "npm-install", "unsupported"], value.install.sourceKind, "unsupported"),
      packageVersion: nullableString(value.install.packageVersion),
      build: build(value.install.build),
    },
    target: target(value.target),
    relation: relationKnown ? (value.relation ?? null) as HostUpdateStatus["relation"] : null,
    availability: availability(value.availability, relationKnown),
    changes: changes(value.changes),
    rollout: {
      targetBuilt: typeof value.rollout.targetBuilt === "boolean" ? value.rollout.targetBuilt : null,
      restart: {
        state: pick(RESTART_STATES, restart.state, "unknown"),
        ownedRunning: isCount(restart.ownedRunning) ? restart.ownedRunning : 0,
        onTarget: isCount(restart.onTarget) ? restart.onTarget : 0,
        needsRestart: isCount(restart.needsRestart) ? restart.needsRestart : 0,
        unknown: isCount(restart.unknown) ? restart.unknown : 0,
      },
    },
    inventory: pick(["launchd", "unsupported"], value.inventory, "unsupported"),
    services: services as HostUpdateService[],
    lastCheckedAt: nullableString(value.lastCheckedAt),
    lastAttemptAt: nullableString(value.lastAttemptAt),
    stale: bool(value.stale, false),
    staleReason: (STALE_REASONS as readonly unknown[]).includes(value.staleReason) ? value.staleReason as HostUpdateStatus["staleReason"] : null,
    error: isObject(error) && isString(error.code) && isString(error.message) && isString(error.at)
      ? { code: error.code, message: error.message, at: error.at } : null,
    autoCheck: bool(value.autoCheck, false),
    // Never read by this UI; normalised so later additive changes (a non-null apply) cannot break it.
    allowConsoleApply: bool(value.allowConsoleApply, false),
    apply: {
      available: false,
      reasons: isObject(value.apply) && Array.isArray(value.apply.reasons)
        ? value.apply.reasons.filter((reason): reason is { code: string; message: string } =>
          isObject(reason) && isString(reason.code) && isString(reason.message)).map((reason) => ({ code: reason.code, message: reason.message }))
        : [],
    },
  };
}

/** The normalised update envelope, or undefined when it is not one this client can show. */
export function parseHostUpdateView(value: unknown): { readonly update: ParsedUpdate; readonly checking: boolean } | undefined {
  if (!isObject(value) || !isObject(value.update)) return undefined;
  const checking = bool(value.checking, false);
  const update = value.update;
  if (update.state === "unsupported") {
    return isString(update.reason) ? { update: { state: "unsupported", reason: update.reason as never }, checking } : undefined;
  }
  if (update.state === "ready") {
    const normalised = status(update.status);
    return normalised === undefined ? undefined : { update: { state: "ready", status: normalised }, checking };
  }
  return undefined;
}

/** The check reply's `checkError`, validated; undefined when malformed. */
export function parseCheckError(value: unknown): { readonly code: string; readonly message: string; readonly at: string } | null | undefined {
  if (value === null) return null;
  return isObject(value) && isString(value.code) && isString(value.message) && isString(value.at)
    ? { code: value.code, message: value.message, at: value.at } : undefined;
}
