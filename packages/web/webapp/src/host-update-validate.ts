import type { HostUpdateApplyRequest, HostUpdateOperation } from "./types";
import type { HostUpdateService, HostUpdateStatus, HostUpdateView } from "./types";

type AttestedBuild = Extract<HostUpdateStatus["install"]["build"], { state: "attested" }>;
type Notes = Extract<HostUpdateStatus["changes"], { kind: "release-notes" }>;
type Target = NonNullable<HostUpdateStatus["target"]>;
type WithUnknown<T, K extends keyof T> = Omit<T, K> & { readonly [P in K]: T[P] | "unknown" };

type WireApplyReason = HostUpdateStatus["apply"]["reasons"][number];

/** A reason as the browser shows it: `unlistedServices` counts named services it does not list (over the bound or malformed). */
export type DisplayApplyReason = WireApplyReason & { readonly unlistedServices?: number };

/** Browser-only sentinels for newer values; the wire DTO stays unchanged. */
export interface DisplayUpdateStatus extends Omit<HostUpdateStatus, "channel" | "install" | "target" | "changes" | "apply"> {
  readonly apply: Omit<HostUpdateStatus["apply"], "reasons"> & { readonly reasons: readonly DisplayApplyReason[] };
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
 * never reads are ignored. Free text always renders as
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

/** A typed readiness blocker from the host's admission checks (a next step or named services), not a plain status note. */
export const isReadinessBlocker = (reason: DisplayApplyReason): boolean =>
  // Like the CLI, treat platform support as a fact about Apply as a whole; the
  // remedy tells the operator how to update manually, not how to unblock Apply.
  reason.code !== "apply_unsupported"
  && (reason.remedy !== undefined || reason.services !== undefined || reason.unlistedServices !== undefined);

/** What blocks Apply on the host: its readiness blockers, and a leftover at the managed clone's location. */
export const readinessBlockers = (status: Pick<DisplayUpdateStatus, "apply">): readonly DisplayApplyReason[] =>
  status.apply.reasons.filter((reason) => isReadinessBlocker(reason) || reason.code === "move_location_occupied");

/**
 * The one readiness classification the Updates panel, the header indicator
 * and the Settings badge share. Blockers are local facts: an update the host
 * still offers (its last comparison, kept after a failed check) is
 * `update-blocked` whether or not that comparison is stale. A stale offer
 * with no blocker is not an attention-worthy offer (`none`); the panel still
 * shows it as the last known result.
 */
export type UpdateOfferState = "update-available" | "update-blocked" | "move-candidate" | "move-blocked" | "none";

export function updateOfferState(status: Pick<DisplayUpdateStatus, "apply" | "availability" | "install" | "stale">): UpdateOfferState {
  const blocked = readinessBlockers(status).length > 0;
  if (status.install.sourceKind === "npm-install" && blocked) return "move-blocked";
  if (status.apply.mode === "first-move" && status.availability?.state === "unknown") return "move-candidate";
  if (status.availability?.state !== "available") return "none";
  if (blocked) return "update-blocked";
  return status.stale ? "none" : "update-available";
}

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
    inventory: pick(["launchd", "systemd", "unsupported"], value.inventory, "unsupported"),
    services: services as HostUpdateService[],
    lastCheckedAt: nullableString(value.lastCheckedAt),
    lastAttemptAt: nullableString(value.lastAttemptAt),
    stale: bool(value.stale, false),
    staleReason: (STALE_REASONS as readonly unknown[]).includes(value.staleReason) ? value.staleReason as HostUpdateStatus["staleReason"] : null,
    error: isObject(error) && isString(error.code) && isString(error.message) && isString(error.at)
      ? { code: error.code, message: error.message, at: error.at } : null,
    autoCheck: bool(value.autoCheck, false),
    allowConsoleApply: bool(value.allowConsoleApply, false),
    apply: applyState(value),
    ...behindOf(value.behind),
    ...highlightsOf(value.highlights),
  };
}

const MAX_HIGHLIGHT_RELEASES = 64;
const MAX_HIGHLIGHT_ENTRIES = 100;
const MAX_HIGHLIGHT_TEXT = 1_300;
const RELEASE_VERSION = /^(?:unreleased|\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]{1,40})?)$/u;

/** How far the install is behind; a malformed part is simply not shown. */
function behindOf(value: unknown): Pick<DisplayUpdateStatus, "behind"> {
  if (!isObject(value)) return {};
  const commits = isCount(value.commits) && value.commits <= 1_000_000 ? value.commits : undefined;
  const releases = isCount(value.releases) && value.releases <= 10_000 ? value.releases : undefined;
  if (commits === undefined && releases === undefined) return {};
  return { behind: { ...(commits === undefined ? {} : { commits }), ...(releases === undefined ? {} : { releases }) } };
}

/** What the target brings: bounded, untrusted plain text; anything malformed drops the section (the commit list remains). */
function highlightsOf(value: unknown): Pick<DisplayUpdateStatus, "highlights"> {
  if (!isObject(value) || !Array.isArray(value.releases)) return {};
  const releases: { version: string; entries: string[] }[] = [];
  let count = 0;
  let truncated = bool(value.truncated, false);
  for (const release of (value.releases as readonly unknown[]).slice(0, MAX_HIGHLIGHT_RELEASES)) {
    if (!isObject(release) || !isString(release.version) || !RELEASE_VERSION.test(release.version) || !Array.isArray(release.entries)) return {};
    const entries = (release.entries as readonly unknown[]).filter(isString).map((entry) => bounded(entry.trim(), MAX_HIGHLIGHT_TEXT)).filter((entry) => entry.length > 0);
    const room = Math.max(0, MAX_HIGHLIGHT_ENTRIES - count);
    if (entries.length > room) truncated = true;
    const kept = entries.slice(0, room);
    count += kept.length;
    if (kept.length > 0) releases.push({ version: release.version, entries: kept });
  }
  if ((value.releases as readonly unknown[]).length > MAX_HIGHLIGHT_RELEASES) truncated = true;
  return { highlights: { releases, truncated } };
}

const MAX_REASONS = 32;
/** The host's own bound: a strict roster names at most 256 services. */
const MAX_REASON_SERVICES = 256;
const MAX_TEXT = 600;
const MAX_UNVERIFIED = 8;
const bounded = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** Reason and failure codes are short snake-case identifiers; anything else is not a code this console can show. */
const reasonCode = (value: unknown): value is string => isString(value) && /^[a-z][a-z0-9_]{0,63}$/u.test(value);
const exactVersion = (value: unknown): value is string => isString(value) && value.length <= 32 && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/u.test(value);
const timestamp = (value: unknown): value is string => isString(value) && value.length <= 64 && Number.isFinite(Date.parse(value));
/** A host time this console can format; anything else renders as an unknown time, never throws. */
export const isHostTimestamp = timestamp;

function applyReason(reason: unknown): DisplayApplyReason[] {
  if (!isObject(reason) || !reasonCode(reason.code) || !isString(reason.message)) return [];
  const raw = Array.isArray(reason.services) ? reason.services as readonly unknown[] : [];
  const services = raw.slice(0, MAX_REASON_SERVICES)
    .filter((entry): entry is { id: string; displayName: string; reason: string } => isObject(entry) && isString(entry.id)
      && /^svc_[0-9a-f]{16}$/u.test(entry.id) && isString(entry.displayName) && isString(entry.reason))
    .map((entry) => ({ id: entry.id, displayName: bounded(entry.displayName, 80), reason: bounded(entry.reason, 240) }));
  // Never omitted silently: what is over the bound or malformed is counted and said.
  const unlisted = Math.min(raw.length, 100_000) - services.length;
  return [{
    code: reason.code, message: bounded(reason.message, MAX_TEXT),
    ...(isString(reason.remedy) ? { remedy: bounded(reason.remedy, MAX_TEXT) } : {}),
    ...(services.length === 0 ? {} : { services }),
    ...(unlisted > 0 ? { unlistedServices: unlisted } : {}),
  }];
}

/**
 * Apply availability. A resume needs no console opt-in check here (the host
 * decides); an unknown mode degrades to "not available". Confirmation needs
 * `available` AND an explicitly empty reasons list: a contradictory payload
 * never enables Update or Move. Reasons from older hosts carry only a code
 * and message; newer ones may add a remedy and the services they name
 * (opaque id, display name, reason), all bounded and rendered as text.
 * Malformed optional fields are dropped locally.
 */
function applyState(value: Json): DisplayUpdateStatus["apply"] {
  const apply = isObject(value.apply) ? value.apply : undefined;
  const raw = apply !== undefined && Array.isArray(apply.reasons) ? apply.reasons as readonly unknown[] : undefined;
  const reasons = (raw ?? []).slice(0, MAX_REASONS).flatMap(applyReason);
  const mode = apply?.mode === undefined ? undefined : pick(["update", "first-move", "resume", "unknown"], apply.mode, "unknown");
  // What the host verifies only when Apply runs (a first move's candidate list; in place, a host pnpm known only by running it).
  const unverified = (mode === "first-move" || mode === "update") && Array.isArray(apply?.unverified)
    ? (apply.unverified as readonly unknown[]).slice(0, MAX_UNVERIFIED).filter(isString).map((item) => bounded(item, MAX_TEXT)) : [];
  const tool = apply?.buildTool;
  const source = isObject(tool) ? pick(["host", "private", "install", "unknown"], tool.source, "unknown") : "unknown";
  // An in-place build only (a first move knows its pnpm only after cloning).
  const buildTool = mode === "update" && isObject(tool) && source !== "unknown" && exactVersion(tool.version) ? { source, version: tool.version } : undefined;
  const checkedAt = apply?.readinessCheckedAt;
  const readinessCheckedAt = timestamp(checkedAt) ? checkedAt : undefined;
  const resume = apply?.resumeTarget;
  const resumeTarget = isObject(resume) && operationId(resume.operationId) && commitSha(resume.commit) && isString(resume.revision)
    && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z#\d{1,4}$/u.test(resume.revision)
    ? { operationId: resume.operationId, commit: resume.commit, revision: resume.revision } : undefined;
  const optedIn = value.allowConsoleApply === true || mode === "resume";
  const available = optedIn && apply?.available === true && raw !== undefined && raw.length === 0
    && mode !== "unknown" && (mode !== "resume" || resumeTarget !== undefined);
  return {
    available, reasons,
    ...(unverified.length === 0 ? {} : { unverified }),
    ...(buildTool === undefined ? {} : { buildTool }),
    ...(readinessCheckedAt === undefined ? {} : { readinessCheckedAt }),
    ...(mode === undefined || mode === "unknown" ? {} : { mode }),
    ...(mode === "resume" && resumeTarget !== undefined ? { resumeTarget } : {}),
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

const commitSha = (value: unknown): value is string => isString(value) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
const operationId = (value: unknown): value is string => isString(value) && /^[A-Za-z0-9_-]{8,128}$/u.test(value);

export type ExpectedApplyTarget = Extract<HostUpdateApplyRequest, { expectedTarget: unknown }>["expectedTarget"];

export function expectedApplyTarget(status: DisplayUpdateStatus): ExpectedApplyTarget | undefined {
  const { target, lastCheckedAt } = status;
  if (!status.apply.available || status.apply.mode === "resume" || target === null || !commitSha(target.commit) || lastCheckedAt === null) return undefined;
  // A first move is nightly only (the host decides the channel).
  if (status.apply.mode === "first-move" && target.channel !== "nightly") return undefined;
  const common = { commit: target.commit, checkedAt: lastCheckedAt };
  if (target.channel === "nightly") return { ...common, channel: "nightly" };
  if (target.channel === "stable" && target.version !== undefined) return { ...common, channel: "stable", version: target.version };
  return undefined;
}

export function parseApplyReply(value: unknown): { readonly result: "nothing-to-do" } | { readonly result: "accepted"; readonly operationId: string } | undefined {
  if (!isObject(value)) return undefined;
  if (value.result === "nothing-to-do") return { result: "nothing-to-do" };
  return value.result === "accepted" && operationId(value.operationId) ? { result: "accepted", operationId: value.operationId } : undefined;
}

const PROGRESS_STATES = ["pending", "restarting", "new", "failed", "not-running", "on-target", "skipped-managed-elsewhere", "skipped-changed", "needs-repair"] as const;
const SERVICE_STEPS = ["verifying-runtime", "replacing", "staging", "stopping", "publishing", "launching", "waiting-ready", "verifying"] as const;
const SEGMENT_IDS = ["prepare", "clone", "build", "preflight", "agents", "console"] as const;
const SEGMENT_STATES = ["pending", "active", "done", "skipped", "failed"] as const;
const STEP_CODES = ["preparing", "creating-clone", "verifying-plan", "holding", "checking-out", "installing", "building", "attesting",
  "checking-services", "inspecting", "validating", "staging", "restarting-agents", "replacing-console", "finishing"] as const;

type ProgressService = HostUpdateOperation["services"][number];
type WireProgress = NonNullable<HostUpdateOperation["progress"]>;
export type DisplayServiceProgress = Omit<ProgressService, "state" | "step"> & {
  readonly state: ProgressService["state"] | "unknown";
  readonly step?: NonNullable<ProgressService["step"]> | "unknown";
};
export type DisplaySegment = WireProgress["segments"][number];
export interface DisplayProgress {
  readonly phase: WireProgress["phase"] | "unknown";
  readonly segments: readonly DisplaySegment[];
  readonly step?: Omit<NonNullable<WireProgress["step"]>, "code"> & { readonly code: NonNullable<WireProgress["step"]>["code"] | "unknown" };
  readonly detailed: boolean;
}
export type DisplayUpdateOperation = Omit<HostUpdateOperation, "stage" | "result" | "services" | "progress"> & {
  readonly stage: HostUpdateOperation["stage"] | "unknown";
  readonly result: HostUpdateOperation["result"] | "unknown";
  readonly services: readonly DisplayServiceProgress[];
  readonly progress?: DisplayProgress;
};

/** Segmented progress from a newer host; a malformed or unusable shape is dropped so the coarse stage view remains. */
function progressOf(value: unknown): DisplayProgress | undefined {
  if (!isObject(value) || !Array.isArray(value.segments) || value.segments.length > 12 || !isString(value.phase)) return undefined;
  const segments: DisplaySegment[] = [];
  for (const raw of value.segments as readonly unknown[]) {
    if (!isObject(raw) || !isCount(raw.completed) || !(raw.total === null || isCount(raw.total))) return undefined;
    // A segment this console does not know is left out of the bar; the others still add up.
    if (!(SEGMENT_IDS as readonly unknown[]).includes(raw.id) || segments.some((entry) => entry.id === raw.id)) continue;
    segments.push({
      id: raw.id as DisplaySegment["id"], state: pick(SEGMENT_STATES, raw.state, "pending"),
      completed: raw.completed, total: raw.total as number | null,
      ...(timestamp(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
      ...(timestamp(raw.endedAt) ? { endedAt: raw.endedAt } : {}),
    });
  }
  // Nothing this console can draw (empty, or only future segments): the coarse stage view, never an empty bar.
  if (segments.length === 0) return undefined;
  const step = isObject(value.step) && timestamp(value.step.since) && isString(value.step.code) ? {
    code: pick(STEP_CODES, value.step.code, "unknown"), since: value.step.since,
    ...(isCount(value.step.completed) ? { completed: value.step.completed } : {}),
    ...(isCount(value.step.total) ? { total: value.step.total } : {}),
  } : undefined;
  return {
    phase: pick([...SEGMENT_IDS, "finishing", "done"], value.phase, "unknown"), segments,
    ...(step === undefined ? {} : { step }), detailed: value.detailed === true,
  };
}

/** Unknown enum values degrade locally; malformed structure is not an observation. */
export function parseHostUpdateOperation(value: unknown): DisplayUpdateOperation | null | undefined {
  if (!isObject(value)) return undefined;
  if (value.operation === null) return null;
  const op = value.operation;
  if (!isObject(op) || !operationId(op.operationId) || !isString(op.updatedAt) || op.updatedAt.length > 64 || !Number.isFinite(Date.parse(op.updatedAt))
    || !isString(op.stage) || !isString(op.result) || !isObject(op.target) || !commitSha(op.target.commit)
    || (op.target.channel !== "stable" && op.target.channel !== "nightly") || (op.target.channel === "stable" && !isString(op.target.version))
    || !Array.isArray(op.services) || op.services.length > 257) return undefined;
  const stage = pick(["preparing", "creating-clone", "building", "restarting-services", "restarting-console", "unknown"], op.stage, "unknown");
  const result = pick(["active", "succeeded", "failed", "interrupted", "unknown"], op.result, "unknown");
  const services = [];
  for (const row of op.services as readonly unknown[]) {
    if (!isObject(row) || !isString(row.id) || !isString(row.displayName) || !isString(row.state)
      || (row.kind !== "agent" && row.kind !== "web-console")) return undefined;
    services.push({
      id: row.id, displayName: row.displayName, kind: row.kind, state: pick([...PROGRESS_STATES, "unknown"], row.state, "unknown"),
      ...(timestamp(row.since) ? { since: row.since } : {}),
      ...(isString(row.step) ? { step: pick([...SERVICE_STEPS, "unknown"], row.step, "unknown") } : {}),
    } as const);
  }
  const progress = progressOf(op.progress);
  const retries = Array.isArray(op.retryServiceIds) ? (op.retryServiceIds as unknown[]).slice(0, 257)
    .filter((id): id is string => isString(id) && /^svc_[0-9a-f]{16}$/u.test(id)) : [];
  return {
    operationId: op.operationId, result, stage, updatedAt: op.updatedAt, services,
    ...(timestamp(op.startedAt) ? { startedAt: op.startedAt } : {}),
    ...(progress === undefined ? {} : { progress }),
    ...(op.kind === "move" ? { kind: "move" as const } : {}),
    ...(isString(op.revision) && op.revision.length <= 128 ? { revision: op.revision } : {}),
    ...(retries.length === 0 ? {} : { retryServiceIds: retries }),
    ...(typeof op.recoveryRequired === "boolean" ? { recoveryRequired: op.recoveryRequired } : {}),
    // A typed cause of a failed or interrupted operation (fixed host text); older hosts omit it.
    ...(isObject(op.failure) && reasonCode(op.failure.code) && isString(op.failure.message) && isString(op.failure.remedy)
      ? { failure: { code: op.failure.code, message: bounded(op.failure.message, MAX_TEXT), remedy: bounded(op.failure.remedy, MAX_TEXT) } } : {}),
    target: { channel: op.target.channel, commit: op.target.commit, ...(isString(op.target.version) ? { version: op.target.version } : {}) },
  };
}
