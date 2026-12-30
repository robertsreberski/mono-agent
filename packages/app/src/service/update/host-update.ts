import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import process from "node:process";

import { resolveGlobalTraceRegistryDir } from "../../composition/app-config.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { activeFixtureAccountScope } from "../../host/fixture-account-home.js";
import { readServiceRecord } from "../web/record.js";
import { managedWebPaths } from "../web/web-maintenance-paths.js";
import { readUpdateHold } from "./apply-hold.js";
import { readApplyJournal } from "./apply-journal.js";
import { computeUpdateCheck, resolveApprovedUpstream, UpdateCheckFailure } from "./check.js";
import type { UpstreamResolution } from "./check.js";
import { projectBehind, projectHighlights } from "./changelog-highlights.js";
import { scrubCredentials } from "./diagnostic-scrub.js";
import { fixtureCheckoutRefusal, fixtureEndpointRefusal } from "./fixture-checkout.js";
import { isProvenEnded, probeLaunchdLabelStrict, UPDATER_LAUNCHD_LABEL } from "./apply-updater.js";
import { endedMoveDisposition } from "./handoff-commit.js";
import { canRetireSource, classifySourceLocation, reservationPaths } from "./handoff-reservation.js";
import type { StrictInventoryOutcome } from "./apply-preflight.js";
import { assessFirstMoveReadiness, assessInPlaceReadiness } from "./readiness.js";
import type { ReadinessAssessment, ReadinessRequest, ReadinessSnapshot } from "./readiness.js";
import { PUBLIC_BLOCKERS, publicReadinessReasons, refusalServices } from "./readiness-messages.js";
import { handoffRevision } from "./handoff-plan.js";
import { handoffEndpoint } from "./handoff-tips.js";
import { createGitRunner, gitChildEnvironment, resolveGitExecutable } from "./git.js";
import type { GitRunner } from "./git.js";
import { defaultPackageRoot, detectInstall, effectiveInstall, installSummary, isSourceCheckoutKind } from "./install.js";
import type { DetectedInstall } from "./install.js";
import { collectUpdateInventory, createLaunchctlPrinter } from "./inventory.js";
import type { LaunchctlPrinter, UpdateInventoryDeps, WebRecordBinding } from "./inventory.js";
import { createSystemctlReader, SYSTEMD_APPLY_UNSUPPORTED_MESSAGE, SYSTEMD_APPLY_UNSUPPORTED_REMEDY } from "./inventory-systemd.js";
import { MANAGED_CLONE_COMMAND, managedCloneBinding, managedClonePaths } from "./managed-clone.js";
import { readTrustedTraceSources } from "./trace-evidence.js";
import { createHttpsMetadataFetcher } from "./metadata.js";
import type { UpdateMetadataFetcher } from "./metadata.js";
import {
  ensurePrivateUpdatesDirectory,
  isErrno,
  mutateUpdatePolicy,
  readUpdatePolicy,
  UPDATE_POLICY_SCHEMA,
  UpdateLockBusyError,
  updatePaths,
  withUpdateLock,
} from "./policy.js";
import type { UpdatePaths, UpdatePolicy, UpdatePolicyRead } from "./policy.js";
import { assessIncumbentBinding, enrolledInstallMismatch } from "./policy-binding.js";
import { publicErrorMessage, RECENTLY_CHECKED_NO_RESULT_MESSAGE } from "./public-messages.js";
import {
  readUpdateAttemptRecord,
  readUpdateStatusCache,
  writeUpdateAttemptRecord,
  writeUpdateStatusCache,
} from "./status-cache.js";
import type { UpdateCacheEntry } from "./status-cache.js";
import {
  projectAvailability,
  projectChanges,
  projectError,
  projectInstall,
  projectRelation,
  projectTarget,
} from "./status-projection.js";
import { HOST_UPDATE_STATUS_SCHEMA } from "./types.js";
import type {
  HostUpdateDetail,
  HostUpdateReport,
  HostUpdateStatus,
  InstallSummary,
  UpdateApplyAvailability,
  UpdateApplyReason,
  UpdateReadinessBlocker,
  UpdateReadinessDetail,
  UpdateRollout,
  UpdateServiceEntry,
  UpdateTarget,
  UpdateChannel,
  UpdateCheckError,
  UpdateCheckErrorCode,
  UpdateCheckResult,
  UpdateStaleReason,
} from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";
import { DEFAULT_NPM_REGISTRY, DEFAULT_TRUSTED_UPSTREAMS } from "./upstream.js";

/**
 * Host update entry points shared by the CLI and (later) the console adapter.
 * `readHostUpdateStatus` is local-only: it never fetches, never touches the
 * network and never writes. `runHostUpdateCheck` is the explicit refresh.
 *
 * Authority notes for later PRs: enrollment is bound to one canonical install
 * (package root realpath), so `allowConsoleApply` — which will authorize a
 * network-reachable console to update the fleet — never carries over to
 * another install; `.status` is the only part meant for HTTP.
 */

export interface HostUpdateEnvironment {
  readonly homeDir: string;
  /** The running CLI's own package root; never taken from a request. */
  readonly packageRoot: string;
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly git: GitRunner | undefined;
  readonly metadata: UpdateMetadataFetcher;
  /** Read-only `launchctl print` runner. */
  readonly launchctl: LaunchctlPrinter;
  readonly now: () => Date;
  /** Read-only inventory seams (plist reads, listing, web record, trace sources, console process). */
  readonly inventory?: Omit<UpdateInventoryDeps, "platform" | "homeDir" | "uid" | "launchctl">;
  /** Cross-process check wait before reporting `busy`. */
  readonly checkLockWaitMs?: number;
  /** Host-wide minimum interval between check attempts (success or failure). */
  readonly minCheckIntervalMs?: number;
  /** Cancels lock waits and result publication; the git runner and fetcher carry the same signal. */
  readonly signal?: AbortSignal;
  /** Tests: whether the internal fixture account home is active (default: its process-start scope). */
  readonly fixtureScope?: () => boolean;
}

export const MIN_CHECK_INTERVAL_MS = 60_000;

export async function defaultHostUpdateEnvironment(signal?: AbortSignal): Promise<HostUpdateEnvironment> {
  const homeDir = accountHomeDirectory();
  const executable = await resolveGitExecutable();
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  return {
    homeDir,
    packageRoot: defaultPackageRoot(),
    platform: process.platform,
    uid,
    git: executable === undefined ? undefined : createGitRunner(executable, gitChildEnvironment(process.env, homeDir), signal),
    metadata: createHttpsMetadataFetcher(undefined, undefined, signal),
    launchctl: createLaunchctlPrinter(undefined, signal),
    now: () => new Date(),
    inventory: {
      ...defaultInventorySources(homeDir, process.env, uid),
      ...(process.platform === "linux" ? defaultSystemdInventorySources(process.env, uid, signal) : {}),
    },
    ...(signal === undefined ? {} : { signal }),
  };
}

/** Linux: the show/list-only systemctl reader and the XDG config root the lifecycle publishes units under. */
export function defaultSystemdInventorySources(
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
  signal?: AbortSignal,
): Pick<NonNullable<HostUpdateEnvironment["inventory"]>, "systemctl" | "systemdConfigDir"> {
  const configDir = env.XDG_CONFIG_HOME;
  return {
    systemctl: createSystemctlReader(env, uid, signal),
    ...(configDir !== undefined && isAbsolute(configDir) ? { systemdConfigDir: configDir } : {}),
  };
}

/** Local reads only: the web service record and the machine-wide trace registry. */
export function defaultInventorySources(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
): NonNullable<HostUpdateEnvironment["inventory"]> {
  return {
    webRecord: async () => await readWebRecordBinding(homeDir),
    traceSources: async () => await readTrustedTraceSources(resolveGlobalTraceRegistryDir({ ...env }), uid),
  };
}

/** The managed web record's controller/runtime binding (absent fields stay absent). */
export async function readWebRecordBinding(homeDir: string): Promise<WebRecordBinding | undefined> {
  const read = await readServiceRecord(managedWebPaths(homeDir).recordPath);
  if (read.kind !== "valid") return undefined;
  const record = read.record;
  return {
    host: record.host,
    port: record.port,
    ...(record.theme === undefined ? {} : { theme: record.theme }),
    ...(record.name === undefined ? {} : { name: record.name }),
    ...(record.controllerCli === undefined ? {} : { controllerCli: record.controllerCli }),
    ...(record.runtimeCli === undefined ? {} : { runtimeCli: record.runtimeCli }),
    ...(record.runtimeNode === undefined ? {} : { runtimeNode: record.runtimeNode }),
  };
}

interface Enrollment {
  readonly channel: UpdateChannel;
  readonly channelSource: "policy" | "default";
  readonly state: "enrolled" | "default" | "mismatch" | "invalid";
  readonly detail?: string;
  readonly issue?: Extract<UpdateCheckErrorCode, "policy_invalid" | "policy_install_mismatch" | "policy_legacy_binding">;
  /** Only for `enrolled`: a mismatched policy never configures this install. */
  readonly policy?: UpdatePolicy;
}

/**
 * A legacy ordinary binding (no packageRoot yet) of exactly this checkout:
 * this install's own enrollment, which `--channel` upgrades in place, also
 * at the managed clone's fixed path.
 */
function legacyOwnBinding(policy: UpdatePolicy, install: DetectedInstall): boolean {
  return policy.sourceKind === "existing-checkout" && policy.packageRoot === undefined
    && install.kind === "existing-checkout" && policy.checkoutPath === install.checkoutRoot;
}

export function defaultChannelFor(install: DetectedInstall): UpdateChannel {
  return install.kind === "npm-install" ? "stable" : "nightly";
}

/** Exact binding: source kind, canonical package root, and checkout root when applicable. */
function policyMatchesInstall(policy: UpdatePolicy, install: DetectedInstall): boolean {
  if (policy.sourceKind !== install.kind || policy.packageRoot !== install.packageRoot) return false;
  return policy.sourceKind === "npm-install" || policy.checkoutPath === install.checkoutRoot;
}

function enrollmentFor(read: UpdatePolicyRead, install: DetectedInstall): Enrollment {
  const fallback = defaultChannelFor(install);
  if (read.kind === "absent") return { channel: fallback, channelSource: "default", state: "default" };
  if (read.kind === "invalid") {
    return { channel: fallback, channelSource: "default", state: "invalid", issue: "policy_invalid", detail: `The update policy is invalid (${read.detail}); repair or remove it before retrying.` };
  }
  if (!policyMatchesInstall(read.policy, install)) {
    const issue = legacyOwnBinding(read.policy, install) ? "policy_legacy_binding" : "policy_install_mismatch";
    return { channel: fallback, channelSource: "default", state: "mismatch", issue, detail: publicErrorMessage(issue) };
  }
  return { channel: read.policy.channel, channelSource: "policy", state: "enrolled", policy: read.policy };
}

function digest(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

function installKey(install: DetectedInstall): string {
  return digest([install.kind, install.packageRoot, install.checkoutRoot ?? ""]);
}

function buildKey(install: DetectedInstall): string {
  const build = install.build;
  if (build.state === "attested") return `commit:${build.commit}:${build.sourceState}`;
  if (build.state === "unattested") return `unattested:${build.reason}`;
  return `version:${install.packageVersion ?? "unknown"}`;
}

interface TrustInputs {
  readonly key: string;
  readonly trustedUpstreams: readonly string[];
  readonly registry: string;
  readonly upstream?: UpstreamResolution;
}

/** Local-only: the effective inputs a check result is bound to. */
async function trustInputs(env: HostUpdateEnvironment, install: DetectedInstall, enrollment: Enrollment): Promise<TrustInputs> {
  const trustedUpstreams = enrollment.policy?.trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS;
  const registry = enrollment.policy?.registry ?? DEFAULT_NPM_REGISTRY;
  const upstream = isSourceCheckoutKind(install.kind) && env.git !== undefined
    ? await resolveApprovedUpstream(env.git, install.checkoutRoot!, trustedUpstreams)
    : undefined;
  // npm nightly asks exactly one endpoint (the first trusted entry) for its tips.
  const npmNightly = install.kind === "npm-install" && enrollment.channel === "nightly"
    ? handoffEndpoint(enrollment.policy?.trustedUpstreams)?.url ?? "refused" : "";
  const endpoint = upstream === undefined ? npmNightly : upstream.kind === "approved" ? upstream.endpoint.url : "refused";
  return {
    key: digest([enrollment.channel, installKey(install), endpoint, registry, ...[...trustedUpstreams].sort()]),
    trustedUpstreams,
    registry,
    ...(upstream === undefined ? {} : { upstream }),
  };
}

// Two schedule intervals: a stale or deliberately disabled background check
// must not leave an old confirmation actionable indefinitely.
const APPLY_TARGET_MAX_AGE_MS = 12 * 60 * 60_000;

export function isFreshApplyCheck(checkedAt: string | null, now: Date): boolean {
  const age = checkedAt === null ? Number.NaN : now.getTime() - Date.parse(checkedAt);
  return age >= 0 && age <= APPLY_TARGET_MAX_AGE_MS;
}

/** Fixed console text: the target or inputs changed since readiness was assessed; it is being assessed again. */
export const READINESS_PENDING_MESSAGE = "The host is checking what would block this target before offering it; this takes a moment.";

/** Fixed console text: a first move cannot start while an earlier attempt's checkout location remains. */
export const MOVE_LOCATION_OCCUPIED_MESSAGE = "The managed clone's checkout location on the host is occupied, so a move cannot start. "
  + "Inspect it on the host and move it aside (mono-agent update status there names it), then check again.";

/** Apply is unavailable on this supervisor: systemd hosts get their own honest reason and the manual steps. */
function applyUnsupported(inventory: HostUpdateStatus["inventory"]): UpdateApplyAvailability {
  if (inventory === "systemd") {
    return { available: false, reasons: [{ code: "apply_unsupported", message: SYSTEMD_APPLY_UNSUPPORTED_MESSAGE, remedy: SYSTEMD_APPLY_UNSUPPORTED_REMEDY }] };
  }
  return { available: false, reasons: [{ code: "apply_unsupported", message: "Applying from the console requires a managed macOS install." }] };
}

function applyAvailability(
  status: Omit<HostUpdateStatus, "apply">,
  now: Date,
  pendingMove: PendingMove | undefined,
  issue: Enrollment["issue"],
  moveBlocked = false,
  readiness?: ReadinessAssessment,
  readinessCheckedAt?: string,
  readinessPending = false,
): UpdateApplyAvailability {
  const unavailable = (code: string, message: string): UpdateApplyAvailability => ({ available: false, reasons: [{ code, message }] });
  const npm = status.install.sourceKind === "npm-install";
  // An interrupted move is resumed before anything else, from its journal's
  // frozen target, by either participant (the npm install or the clone).
  if (pendingMove !== undefined) {
    if (pendingMove.state !== "resumable") return { ...unavailable("update_in_progress", "The move to the managed clone is still running."), mode: "resume" };
    if (pendingMove.repair.length > 0) {
      return { ...unavailable("move_repair_required", `The move cannot resume until ${pendingMove.repair.join(", ")} ${pendingMove.repair.length === 1 ? "is" : "are"} repaired on the host: `
        + "a definition write was interrupted while the move had it stopped. Run mono-agent update status on the host for the steps."), mode: "resume" };
    }
    if (!pendingMove.allowConsoleApply) return { ...unavailable("console_apply_disabled", "Console-triggered updates are turned off in the host's update policy."), mode: "resume" };
    if (status.inventory !== "launchd") return applyUnsupported(status.inventory);
    return { available: true, reasons: [], mode: "resume", resumeTarget: pendingMove.target };
  }
  // These make Apply inapplicable as a whole; nothing else is worth listing.
  if (issue !== undefined) return unavailable(issue === "policy_legacy_binding" ? issue : "policy_unusable", publicErrorMessage(issue));
  if (!status.allowConsoleApply) return unavailable("console_apply_disabled", "Console-triggered updates are turned off in the host's update policy.");
  if (npm && status.channel === "stable") {
    return unavailable("npm_stable_check_only", "Use npm to install stable updates for this installation.");
  }
  if (status.inventory !== "launchd" || (!isSourceCheckoutKind(status.install.sourceKind) && !npm)) return applyUnsupported(status.inventory);
  // Every independent reason, not just the first.
  const reasons: UpdateApplyReason[] = [];
  // Its fixed text already says what to do.
  if (npm && moveBlocked) reasons.push({ code: "move_location_occupied", message: MOVE_LOCATION_OCCUPIED_MESSAGE });
  if (!status.services.some((service) => service.kind === "web-console" && service.ownership === "owned" && service.loaded === true)) {
    reasons.push({ code: "controller_unverified", message: "This console could not verify that it is managed by this install." });
  }
  if (readiness !== undefined) reasons.push(...publicReadinessReasons(readiness.blockers));
  if (readinessPending) reasons.push({ code: "readiness_pending", message: READINESS_PENDING_MESSAGE });
  if (status.stale || !isFreshApplyCheck(status.lastCheckedAt, now) || status.target?.commit === undefined) {
    reasons.push({ code: "check_required", message: "Check now to confirm the current target before applying." });
  } else if (npm ? !(status.availability?.state === "unknown" && status.availability.reason === "handoff_candidate")
    : status.availability?.state !== "available" && status.availability?.state !== "up-to-date") {
    reasons.push({ code: "no_target", message: "This install has no applicable target." });
  }
  const mode = npm ? "first-move" as const : "update" as const;
  const extras = {
    // The candidate is verified (pin, pnpm, history, release floor) only when the move runs;
    // in place, a host pnpm known only by running it is checked when the update runs.
    ...(readiness?.unverified === undefined ? {} : { unverified: readiness.unverified }),
    ...(!npm && readiness?.buildTool !== undefined ? { buildTool: { source: readiness.buildTool.source, version: readiness.buildTool.version } } : {}),
    ...(readinessCheckedAt === undefined ? {} : { readinessCheckedAt }),
  };
  // The mode says what Apply would do once the reasons are resolved.
  if (reasons.length > 0) return { available: false, reasons, mode, ...extras };
  return { available: true, reasons: [], mode, ...extras };
}

/** `abandonable`: an ended pre-cutover move whose reservation admission provably retires (it reconciles that operation). */
type MoveStatus = PendingMove | { readonly state: "abandonable"; readonly operationId: string };

interface PendingMove {
  /** `resumable` also for an attempt launchd proves ended without recording it (a killed runner). */
  readonly state: "submitting" | "running" | "resumable";
  readonly target: { readonly operationId: string; readonly commit: string; readonly revision: string };
  /** The move's policy (the npm enrollment) allows console-started updates. */
  readonly allowConsoleApply: boolean;
  /** Display names of members left `needs-repair`: the move cannot resume until the owner repairs them on the host. */
  readonly repair: readonly string[];
}

/**
 * The unfinished move to the managed clone, for either participant: the npm
 * install that started it, or the clone it is creating (whose console may
 * already be serving). Journal, policy and one read-only launchd probe.
 */
async function pendingMoveFor(env: HostUpdateEnvironment, paths: UpdatePaths, install: DetectedInstall, policy: UpdatePolicyRead): Promise<MoveStatus | undefined> {
  const read = await readApplyJournal(paths);
  if (read.kind !== "valid" || read.journal.handoff === undefined || read.journal.state === "terminal") return undefined;
  const journal = read.journal;
  const plan = journal.handoff!.plan;
  if (install.packageRoot !== plan.npm.packageRoot && install.packageRoot !== plan.clone.packageRoot) return undefined;
  let state = journal.state as PendingMove["state"];
  if (state !== "resumable") {
    // A killed runner leaves `running`: offer the resume once launchd proves
    // the attempt ended and it may have stopped something (admission
    // re-proves it under the locks); an ended attempt that stopped nothing
    // is ended by the next admission instead.
    const probe = await probeLaunchdLabelStrict(async (args) => await env.launchctl(args), UPDATER_LAUNCHD_LABEL, env.uid);
    const ended = probe.state === "absent" || (probe.state === "loaded" && isProvenEnded(probe));
    if (ended) {
      if (endedMoveDisposition(journal) === "abandon") {
        const reservation = reservationPaths(await realpath(env.homeDir).catch(() => env.homeDir));
        return await canRetireSource(reservation, journal.handoff!.progress.reservation, journal.operationId)
          ? { state: "abandonable", operationId: journal.operationId } : undefined;
      }
      state = "resumable";
    }
  }
  return {
    state,
    target: { operationId: journal.operationId, commit: plan.pins.mainCommit, revision: handoffRevision(journal) },
    allowConsoleApply: policy.kind === "valid" && policy.policy.allowConsoleApply,
    repair: journal.services.filter((service) => service.state === "needs-repair")
      .map((service) => (service.kind === "web" ? "the web console" : service.label.replace(/^com\.mono-agent\./u, "").replace(/-[0-9a-f]{8}$/u, "").slice(0, 80) || "an agent")),
  };
}

/** Local-only snapshot: policy, install, cached check and launchd roster. */
export async function readHostUpdateStatus(
  env: HostUpdateEnvironment,
  options: {
    readonly includeUpdateGuard?: boolean;
    /**
     * Also run the read-only admission checks (readiness): every blocker
     * `mono-agent update` would refuse with, before it is pressed. Local only:
     * no fetch, download, write or lock; one strict roster read.
     */
    readonly readiness?: ReadinessRequest;
  } = {},
): Promise<HostUpdateReport> {
  const paths = updatePaths(env.homeDir);
  const policyRead = await readUpdatePolicy(paths);
  const install = effectiveInstall(await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir }), policyRead);
  const enrollment = enrollmentFor(policyRead, install);
  const controller = await managedCloneController(env.homeDir, policyRead, install);
  const inventoryInput = {
    ...env.inventory,
    platform: env.platform,
    homeDir: env.homeDir,
    uid: env.uid,
    launchctl: env.launchctl,
    ...(env.signal === undefined ? {} : { signal: env.signal }),
  };
  // Readiness reads the strict roster admission uses; the status shows it
  // when it is complete, and the ordinary roster when it is not.
  const reuse = options.readiness?.reuse;
  const pending = options.readiness?.pending === true;
  const assess = options.readiness !== undefined && reuse === undefined && !pending;
  let strict: StrictInventoryOutcome | undefined;
  if (assess && env.platform === "darwin") {
    strict = await collectUpdateInventory(install.cliPath, { ...inventoryInput, includeHelperCapabilities: true, strict: true })
      .then((value): StrictInventoryOutcome => ({ kind: "ok", inventory: value }), (error: unknown): StrictInventoryOutcome => ({ kind: "failed", error }));
    if (cancelled(env)) throw new HostUpdateCheckCancelled();
  }
  const inventory = strict?.kind === "ok" ? strict.inventory
    : await collectUpdateInventory(install.cliPath, { ...inventoryInput, includeHelperCapabilities: options.includeUpdateGuard === true || assess });
  const trust = await trustInputs(env, install, enrollment);
  const cache = await readUpdateStatusCache(paths);
  const updateHold = options.includeUpdateGuard === true ? (await readUpdateHold(paths, install.checkoutRoot)).state : undefined;
  // A cancelled owner (console stop) never receives a freshly built report.
  if (cancelled(env)) throw new HostUpdateCheckCancelled();
  const candidate = cache[enrollment.channel];
  const entry = candidate !== undefined && candidate.installKey === installKey(install) ? candidate : undefined;
  const result = entry?.result ?? null;

  let staleReason: UpdateStaleReason | null = null;
  if (result === null) staleReason = entry?.lastError === null || entry === undefined ? "never_checked" : "check_failed";
  else if (enrollment.state === "invalid" || enrollment.state === "mismatch") staleReason = "policy_unusable";
  else if (entry!.buildKey !== buildKey(install)) staleReason = "install_changed";
  else if (entry!.trustKey !== trust.key) staleReason = "inputs_changed";
  else if (entry!.lastError !== null) staleReason = "check_failed";
  // The cached comparison is only current for the same build and trust inputs.
  const comparable = result !== null && staleReason !== "policy_unusable" && staleReason !== "install_changed"
    && staleReason !== "inputs_changed";
  // Enabled by default (also before enrollment); only an explicit opt-out in a usable policy disables it.
  const allowConsoleApply = enrollment.state === "enrolled" ? enrollment.policy!.allowConsoleApply : enrollment.state === "default";
  // A target computed for other inputs is withheld with the comparison; the
  // private cache keeps it for when the inputs match again.
  const target = comparable ? projectTarget(result.target) : null;
  const availability = comparable ? projectAvailability(result.availability, target?.ref ?? null) : null;
  // Rollout only tracks a target this install was offered or already runs;
  // ahead, no-downgrade, unknown and withheld comparisons stay neutral.
  const tracksTarget = availability?.state === "available" || availability?.state === "up-to-date";
  const targetBuilt = tracksTarget && target !== null ? result!.targetBuilt === true : null;
  const summary = projectInstall(installSummary(install));
  const services = inventory.services.map((service) => compareRunning(service, summary, comparable ? target : null));

  const now = env.now();
  const status: Omit<HostUpdateStatus, "apply"> = {
    schema: HOST_UPDATE_STATUS_SCHEMA,
    generatedAt: now.toISOString(),
    channel: enrollment.channel,
    channelSource: enrollment.channelSource,
    enrollment: enrollment.state,
    install: summary,
    target,
    relation: comparable ? projectRelation(result.relation) : null,
    availability,
    changes: comparable && availability !== null ? projectChanges(result.changes, availability, target?.ref ?? null) : null,
    // What an available target brings and how far behind the install is: only for the current comparison.
    ...(comparable && availability?.state === "available" ? projectOffer(result) : {}),
    rollout: rolloutFor(targetBuilt, services),
    inventory: inventory.platform,
    services,
    lastCheckedAt: entry?.checkedAt ?? null,
    lastAttemptAt: entry?.lastAttemptAt ?? null,
    stale: staleReason !== null,
    staleReason,
    error: entry?.lastError === null || entry?.lastError === undefined ? null : projectError(entry.lastError),
    allowConsoleApply,
    autoCheck: autoCheckEnabled(enrollment),
  };
  const move = await pendingMoveFor(env, paths, install, policyRead);
  const pendingMove = move?.state === "abandonable" ? undefined : move;
  // An ended pre-cutover move may be reconciled by confirmed apply; legacy-only
  // occupancy likewise doesn't block an offer. Status never moves either.
  const moveBlockedBy = move === undefined && install.kind === "npm-install" && enrollment.channel === "nightly"
    ? await occupiedCloneLocation(env.homeDir, paths) : undefined;
  // What readiness applies to: an in-place update of a checkout, or an npm host's first move.
  const readinessMode = pendingMove !== undefined || enrollment.issue !== undefined || inventory.platform !== "launchd" ? undefined
    : isSourceCheckoutKind(install.kind) ? "update" as const
      : install.kind === "npm-install" && enrollment.channel === "nightly" ? "first-move" as const : undefined;
  const targetCommit = readinessMode === "update" ? target?.commit : undefined;
  // What an assessment was made for: the mode, the target (a first move's candidate SHA too) and the
  // inputs (install, build, channel, trust).
  const readinessKey = readinessMode === undefined ? undefined
    : JSON.stringify([readinessMode, target?.commit ?? null, installKey(install), buildKey(install), enrollment.channel, trust.key]);
  let snapshot: ReadinessSnapshot | undefined;
  let rejected = false;
  if (pending) {
    rejected = readinessKey !== undefined;
  } else if (reuse !== undefined) {
    // A cheap snapshot reuses an earlier assessment only for the same mode, target and inputs.
    if (readinessKey !== undefined && reuse.key === readinessKey) snapshot = reuse;
    else rejected = readinessKey !== undefined;
  } else if (strict !== undefined && readinessMode !== undefined) {
    const assessment = readinessMode === "update"
      ? await assessInPlaceReadiness(env, { strictInventory: strict, channel: enrollment.channel, ...(targetCommit === undefined ? {} : { targetCommit }) }, options.readiness)
      : await assessFirstMoveReadiness(env, install, {
        strictInventory: strict, ...(move?.state === "abandonable" ? { reconciledMove: move.operationId } : {}),
      }, options.readiness);
    snapshot = { mode: readinessMode, ...(targetCommit === undefined ? {} : { targetCommit }), key: readinessKey!, checkedAt: env.now().toISOString(), assessment };
  }
  if (cancelled(env)) throw new HostUpdateCheckCancelled();
  options.readiness?.observe?.(snapshot, rejected);
  const readiness = snapshot?.assessment;
  // Never offered without readiness for this target and these inputs: withheld while it is assessed again.
  const apply = applyAvailability(status, now, pendingMove, enrollment.issue, moveBlockedBy !== undefined, readiness, snapshot?.checkedAt, rejected);
  return {
    status: { ...status, apply },
    detail: {
      ...(options.readiness === undefined ? {} : { readiness: readinessDetail(readiness, apply, install, moveBlockedBy, snapshot?.checkedAt) }),
      ...(moveBlockedBy === undefined ? {} : { moveBlockedBy }),
      packageRoot: install.packageRoot,
      cliPath: install.cliPath,
      ...(install.checkoutRoot === undefined ? {} : { checkoutRoot: install.checkoutRoot }),
      policyPath: paths.policyPath,
      statusPath: paths.statusPath,
      ...(updateHold === undefined ? {} : { updateHold }),
      ...(install.unsupportedReason === undefined ? {} : { unsupportedReason: install.unsupportedReason }),
      ...(enrollment.detail === undefined ? {} : { enrollmentDetail: policyRead.kind === "valid" && enrollment.issue === "policy_install_mismatch"
        ? await enrolledInstallMismatch(policyRead.policy, install, paths) : enrollment.detail }),
      ...(controller === undefined ? {} : { controller }),
      ...(entry?.lastError === null || entry?.lastError === undefined ? {} : { lastErrorDetail: diagnostic(entry.lastError.message) }),
      services: inventory.details,
    },
  };
}

/** CLI readiness: every blocker with its local detail, its next step and the services it names (labels included). */
function readinessDetail(
  readiness: ReadinessAssessment | undefined,
  apply: UpdateApplyAvailability,
  install: DetectedInstall,
  moveBlockedBy: HostUpdateDetail["moveBlockedBy"],
  checkedAt: string | undefined,
): UpdateReadinessDetail {
  if (readiness === undefined) return { state: "not-assessed", blockers: [] };
  const blockers: UpdateReadinessBlocker[] = [
    ...(moveBlockedBy === undefined ? [] : [{
      code: "move-location-occupied",
      message: `${moveBlockedBy.path} is occupied${moveBlockedBy.earlierMove === undefined ? "" : ` (the failed move ${moveBlockedBy.earlierMove} created it)`}; nothing there is adopted or removed for you.`,
      remedy: "Inspect it and move it aside, then check again.",
    }]),
    ...readiness.blockers.map((blocker): UpdateReadinessBlocker => {
      const services = refusalServices(blocker);
      return {
        code: blocker.code, message: blocker.message, remedy: PUBLIC_BLOCKERS[blocker.code].remedy, ...(services.length === 0 ? {} : { services }),
      };
    }),
  ];
  const firstMove = install.kind === "npm-install";
  return {
    state: blockers.length > 0 ? "blocked" : firstMove ? "candidate" : "ready",
    blockers,
    ...(apply.buildTool === undefined ? {} : { buildTool: apply.buildTool }),
    ...(readiness.unverified === undefined ? {} : { unverified: readiness.unverified }),
    ...(checkedAt === undefined ? {} : { checkedAt }),
  };
}

/**
 * CLI-only: under a managed-clone policy that binds the fixed path (the same
 * binding the lifecycle guard enforces), the clone's CLI is the active
 * controller of updates and its services.
 */
async function managedCloneController(homeDir: string, read: UpdatePolicyRead, install: DetectedInstall): Promise<HostUpdateDetail["controller"]> {
  const binding = await managedCloneBinding(homeDir, read);
  if (binding === undefined || read.kind !== "valid") return undefined;
  return {
    sourceKind: "updater-managed-clone",
    cliPath: binding.paths.cliPath,
    command: MANAGED_CLONE_COMMAND,
    thisCli: policyMatchesInstall(read.policy, install),
  };
}

/** Absent policy: enabled by default. An unusable policy never authorizes background network. */
function autoCheckEnabled(enrollment: Enrollment): boolean {
  if (enrollment.state === "default") return true;
  return enrollment.state === "enrolled" && enrollment.policy!.autoCheck !== false;
}

/** Background-check gate for the managed console, read fresh on every tick. */
export async function hostUpdateAutoCheckEnabled(env: HostUpdateEnvironment): Promise<boolean> {
  const paths = updatePaths(env.homeDir);
  const read = await readUpdatePolicy(paths);
  const install = effectiveInstall(await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir }), read);
  if (install.kind === "unsupported") return false;
  return autoCheckEnabled(enrollmentFor(read, install));
}

/**
 * Compare a running build with this install and the target: by full commit
 * plus source state when the running build records one, by version
 * otherwise. A dirty running build never equals a clean one.
 */
export function compareRunning(service: UpdateServiceEntry, install: InstallSummary, target: UpdateTarget | null): UpdateServiceEntry {
  const running = service.runningBuild;
  if (running.state !== "known") return { ...service, needsRestart: false };
  let matchesInstall: boolean | null = null;
  const build = install.build;
  if (build.state === "attested") {
    matchesInstall = sameSourceBuild(running, build.commit, build.sourceState);
  } else if (build.state === "not-applicable" && install.packageVersion !== null) {
    matchesInstall = running.version === install.packageVersion;
  }
  let matchesTarget: boolean | null = null;
  if (target !== null) {
    if (target.commit !== undefined) {
      // A source target needs a comparable commit and source state; version-only evidence is insufficient.
      matchesTarget = target.channel === "stable" && target.version !== undefined && running.version !== target.version
        ? false : sameSourceBuild(running, target.commit, "clean");
    } else if (target.version !== undefined) {
      // npm targets only: versions are the identity.
      matchesTarget = running.version === target.version && running.sourceState !== "dirty";
    }
  }
  return {
    ...service,
    runningBuild: { ...running, matchesInstall, matchesTarget },
    needsRestart: service.ownership === "owned" && service.loaded === true && matchesInstall === false,
  };
}

/** Commit plus source state; a missing commit or state at the same commit is insufficient evidence (null). */
function sameSourceBuild(
  running: { readonly commit?: string; readonly sourceState?: "clean" | "dirty" },
  commit: string,
  sourceState: "clean" | "dirty",
): boolean | null {
  if (running.commit === undefined) return null;
  if (running.commit !== commit) return false;
  if (running.sourceState === undefined || sourceState === "dirty") return null;
  return running.sourceState === "clean";
}

function projectOffer(result: UpdateCheckResult): Pick<HostUpdateStatus, "behind" | "highlights"> {
  const behind = projectBehind(result.behind);
  const highlights = result.highlights === undefined ? undefined : projectHighlights(result.highlights);
  return {
    ...(behind === undefined ? {} : { behind }),
    ...(highlights === undefined ? {} : { highlights }),
  };
}

export function rolloutFor(targetBuilt: boolean | null, services: readonly UpdateServiceEntry[]): UpdateRollout {
  const owned = services.filter((service) => service.ownership === "owned" && service.loaded === true);
  let onTarget = 0;
  let needsRestart = 0;
  let unknown = 0;
  for (const service of owned) {
    const running = service.runningBuild;
    if (running.state !== "known" || running.matchesTarget === null) unknown += 1;
    else if (running.matchesTarget) onTarget += 1;
    else needsRestart += 1;
  }
  const counts = { ownedRunning: owned.length, onTarget, needsRestart, unknown };
  if (targetBuilt === null) return { targetBuilt, restart: { state: "no_target", ...counts } };
  if (!targetBuilt) return { targetBuilt, restart: { state: "target_not_built", ...counts } };
  const state = needsRestart > 0 ? "restart_pending" : unknown > 0 ? "unknown" : "on_target";
  return { targetBuilt, restart: { state, ...counts } };
}

export interface HostUpdateCheckOutcome {
  readonly report: HostUpdateReport;
  /**
   * This operation's error (public message); null when this refresh succeeded.
   * `recently_checked` means no upstream work was done because another attempt
   * finished inside the host-wide minimum interval.
   */
  readonly error: UpdateCheckError | null;
  /** CLI-only diagnostic for `error` (may name paths or git output). */
  readonly errorDetail: string | null;
  /** Set when a scheduled check found auto-check disabled under the lock and did nothing. */
  readonly skipped?: "auto_check_disabled";
}

/** Scheduled checks honour `autoCheck` (re-read under the lock); manual checks ignore it. */
export type HostUpdateCheckTrigger = "manual" | "scheduled";

export class HostUpdateCheckCancelled extends Error {
  constructor() {
    super("The update check was cancelled.");
    this.name = "HostUpdateCheckCancelled";
  }
}

interface OperationError {
  readonly error: UpdateCheckError;
  readonly detail: string;
  readonly skipped?: "auto_check_disabled";
}

const inflightChecks = new Map<string, Promise<HostUpdateCheckOutcome>>();

/**
 * Explicit refresh. Concurrent calls in this process share one run; another
 * process's concurrent run is waited out and its fresh result reused when it
 * was computed for the same install, build and trust inputs.
 */
export async function runHostUpdateCheck(
  env: HostUpdateEnvironment,
  /** `readiness`: the returned report also runs the read-only admission checks (see `readHostUpdateStatus`). */
  options: { readonly trigger?: HostUpdateCheckTrigger; readonly readiness?: ReadinessRequest } = {},
): Promise<HostUpdateCheckOutcome> {
  // Fast refusal before queueing; the check itself decides again under its lock.
  if (underFixture(env) && !await fixtureLocalNpmNightly(env, await readUpdatePolicy(updatePaths(env.homeDir)))) {
    throw new FixtureCheckRefused();
  }
  const paths = updatePaths(env.homeDir);
  const trigger = options.trigger ?? "manual";
  const key = `${paths.statusPath}\0${trigger}`;
  const existing = inflightChecks.get(key);
  if (existing !== undefined) return await existing;
  const run = (async (): Promise<HostUpdateCheckOutcome> => {
    const failure = await checkOnce(env, paths, trigger);
    if (cancelled(env)) throw new HostUpdateCheckCancelled();
    const reportOptions = options.readiness === undefined ? {} : { readiness: options.readiness };
    if (failure?.skipped !== undefined) {
      return { report: await readHostUpdateStatus(env, reportOptions), error: null, errorDetail: null, skipped: failure.skipped };
    }
    return {
      report: await readHostUpdateStatus(env, reportOptions),
      error: failure?.error ?? null,
      errorDetail: failure === null ? null : diagnostic(failure.detail),
    };
  })();
  inflightChecks.set(key, run);
  try {
    return await run;
  } finally {
    inflightChecks.delete(key);
  }
}

/**
 * A check fetches into the source checkout's shared object store. Only an
 * npm install on nightly (ls-remote, no object store) of a fixture-local
 * upstream may check under the fixture.
 */
class FixtureCheckRefused extends Error {
  constructor() {
    super("Update checks are not available under the internal fixture account home.");
    this.name = "FixtureCheckRefused";
  }
}

function underFixture(env: HostUpdateEnvironment): boolean {
  return env.fixtureScope?.() ?? activeFixtureAccountScope() !== undefined;
}

/**
 * Under the fixture account home, the console's host-update view exists only
 * for the npm-handoff scenarios' two consoles: the npm install enrolled on
 * nightly with a fixture-local upstream (it offers the move), and the
 * managed clone's console at the fixed path that replaces it. That console
 * starts before the commit binds the policy, so it is recognized by its
 * proven layout, not the policy. Every other fixture console stays
 * `not_managed`. Checks remain gated by `runHostUpdateCheck` (only the npm
 * install may check under the fixture), so the clone's view is read-only.
 * Neither console schedules a check under the fixture (see the console
 * adapter's `fixture` option).
 */
export async function fixtureConsoleHostUpdateAllowed(env: HostUpdateEnvironment): Promise<boolean> {
  if (await fixtureLocalNpmNightly(env, await readUpdatePolicy(updatePaths(env.homeDir)))) return true;
  const install = await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir });
  return install.managedClone?.eligible === true;
}

async function fixtureLocalNpmNightly(env: HostUpdateEnvironment, read: UpdatePolicyRead): Promise<boolean> {
  if (read.kind !== "valid" || read.policy.sourceKind !== "npm-install" || read.policy.channel !== "nightly") return false;
  const install = await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir });
  const endpoint = handoffEndpoint(read.policy.trustedUpstreams)?.url;
  return install.kind === "npm-install" && read.policy.packageRoot === install.packageRoot
    && endpoint !== undefined && await fixtureEndpointRefusal(endpoint, env.git) === undefined;
}

function operationError(code: UpdateCheckErrorCode, detail: string, at: Date, message = publicErrorMessage(code)): OperationError {
  return { error: { code, message, at: at.toISOString() }, detail };
}

function cancelled(env: HostUpdateEnvironment): boolean {
  return env.signal?.aborted === true;
}

/** Clock skew tolerated before a recorded attempt time counts as "in the future" and is ignored. */
const ATTEMPT_CLOCK_SKEW_MS = 5_000;

/** True when this check will contact an upstream (git fetch, registry or release metadata). */
function contactsUpstream(env: HostUpdateEnvironment, install: DetectedInstall, channel: UpdateChannel, trust: TrustInputs): boolean {
  if (isSourceCheckoutKind(install.kind)) return env.git !== undefined && trust.upstream?.kind === "approved";
  if (install.kind === "npm-install") return channel === "stable" || env.git !== undefined;
  return false;
}

async function checkOnce(env: HostUpdateEnvironment, paths: UpdatePaths, trigger: HostUpdateCheckTrigger): Promise<OperationError | null> {
  try {
    await ensurePrivateUpdatesDirectory(paths);
  } catch {
    return operationError("state_unavailable", "The update state directory could not be created or is not owner-private.", env.now());
  }
  // Read before queueing on the lock: a different attempt under the lock means a peer ran meanwhile.
  const queuedAttempt = await readUpdateAttemptRecord(paths);
  try {
    return await withUpdateLock(paths.checkLockPath, "The update check", async () => {
      const read = await readUpdatePolicy(paths);
      // Dispatch is gated on this locked snapshot: a policy switched while
      // this check waited (to stable, say) never reaches its upstream.
      if (underFixture(env) && !await fixtureLocalNpmNightly(env, read)) throw new FixtureCheckRefused();
      const install = effectiveInstall(await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir }), read);
      const enrollment = enrollmentFor(read, install);
      const trust = await trustInputs(env, install, enrollment);
      const cache = await readUpdateStatusCache(paths);
      const previous = cache[enrollment.channel];
      const key = installKey(install);
      const inputsKey = digest([trust.key, buildKey(install)]);
      const attempt = await readUpdateAttemptRecord(paths);
      const current = previous !== undefined && previous.installKey === key && previous.buildKey === buildKey(install)
        && previous.trustKey === trust.key ? previous : undefined;
      // A peer finished an attempt for exactly these inputs while we waited for
      // the lock, and published its own outcome (exact attempt id match).
      if (attempt !== undefined && attempt.attemptId !== queuedAttempt?.attemptId && attempt.inputsKey === inputsKey
        && current !== undefined && current.attemptId === attempt.attemptId) {
        return current.lastError === null ? null : { error: projectError(current.lastError), detail: current.lastError.message };
      }
      // Re-evaluated under the lock: a scheduled check queued behind another
      // process never runs after the owner disabled auto-check.
      if (trigger === "scheduled" && (install.kind === "unsupported" || !autoCheckEnabled(enrollment))) {
        return { ...operationError("internal", "Auto-check is disabled.", env.now()), skipped: "auto_check_disabled" };
      }
      // Cooldown: only after an outbound attempt for the same inputs; a future timestamp is ignored.
      const sinceAttempt = attempt === undefined || attempt.inputsKey !== inputsKey ? undefined
        : env.now().getTime() - Date.parse(attempt.startedAt);
      if (sinceAttempt !== undefined && sinceAttempt >= -ATTEMPT_CLOCK_SKEW_MS
        && sinceAttempt < (env.minCheckIntervalMs ?? MIN_CHECK_INTERVAL_MS)) {
        const hasResult = current?.result !== null && current?.result !== undefined;
        return operationError(
          "recently_checked",
          "An outbound check for the same inputs ran inside the minimum interval; nothing was fetched.",
          env.now(),
          hasResult ? publicErrorMessage("recently_checked") : RECENTLY_CHECKED_NO_RESULT_MESSAGE,
        );
      }
      if (cancelled(env)) return operationError("cancelled", "The update check was cancelled.", env.now());
      const usable = enrollment.state !== "invalid" && enrollment.state !== "mismatch";
      let attemptId: string | undefined;
      if (usable && contactsUpstream(env, install, enrollment.channel, trust)) {
        attemptId = randomUUID();
        try {
          await writeUpdateAttemptRecord(paths, {
            attemptId, startedAt: env.now().toISOString(), inputsKey, outbound: true,
          });
        } catch {
          return operationError("state_unavailable", "The update attempt could not be recorded; nothing was fetched.", env.now());
        }
      }

      let entry: UpdateCacheEntry;
      let failure: OperationError | null = null;
      try {
        if (enrollment.issue !== undefined) {
          throw new UpdateCheckFailure(
            enrollment.issue,
            read.kind === "valid" && enrollment.issue === "policy_install_mismatch"
              ? await enrolledInstallMismatch(read.policy, install, paths) : enrollment.detail!,
          );
        }
        const result = await computeUpdateCheck({
          install,
          channel: enrollment.channel,
          trustedUpstreams: trust.trustedUpstreams,
          registry: trust.registry,
          git: env.git,
          metadata: env.metadata,
          ...(trust.upstream === undefined ? {} : { upstream: trust.upstream }),
        });
        const checkedAt = env.now().toISOString();
        entry = {
          installKey: key, buildKey: buildKey(install), trustKey: trust.key, checkedAt, result, lastAttemptAt: checkedAt, lastError: null,
          ...(attemptId === undefined ? {} : { attemptId }),
        };
      } catch (error) {
        // Never publish a result for a check whose owner went away.
        if (cancelled(env)) return operationError("cancelled", "The update check was cancelled.", env.now());
        const at = env.now();
        failure = error instanceof UpdateCheckFailure
          ? operationError(error.code, error.detail, at)
          : operationError("internal", "The update check failed unexpectedly.", at);
        const kept = previous !== undefined && previous.installKey === key ? previous : undefined;
        entry = {
          installKey: key,
          buildKey: kept?.buildKey ?? buildKey(install),
          trustKey: kept?.trustKey ?? trust.key,
          checkedAt: kept?.checkedAt ?? null,
          result: kept?.result ?? null,
          lastAttemptAt: at.toISOString(),
          // The owner-private cache keeps the diagnostic; `.status` shows the fixed text.
          lastError: { code: failure.error.code, message: failure.detail, at: at.toISOString() },
          ...(attemptId === undefined ? {} : { attemptId }),
        };
      }
      if (cancelled(env)) return operationError("cancelled", "The update check was cancelled.", env.now());
      try {
        await writeUpdateStatusCache(paths, { ...cache, [enrollment.channel]: entry });
      } catch {
        return operationError("state_unavailable", "The update check could not record its result.", env.now());
      }
      return failure;
    }, env.checkLockWaitMs ?? 180_000, env.signal);
  } catch (error) {
    if (error instanceof FixtureCheckRefused) throw error;
    if (cancelled(env)) return operationError("cancelled", "The update check was cancelled.", env.now());
    return error instanceof UpdateLockBusyError
      ? operationError("busy", "Another update check is still running.", env.now())
      : operationError("internal", "The update check failed unexpectedly.", env.now());
  }
}

function diagnostic(text: string): string {
  return sanitizeUntrustedText(scrubCredentials(text), { maxBytes: 1024, multiline: false }).text;
}

export interface UpdatePolicyChange {
  readonly policy: UpdatePolicy;
  readonly previousChannel: UpdateChannel | null;
  /** True when the policy now enrolls this install instead of another one (or none). */
  readonly enrolled: boolean;
}

/** `--channel` (and enrollment): policy only; never fetches, network or services. */
export async function changeUpdatePolicy(
  env: HostUpdateEnvironment,
  change: { readonly channel?: UpdateChannel; readonly allowConsoleApply?: boolean; readonly autoCheck?: boolean },
  options: { readonly onlyIfAbsent?: boolean } = {},
): Promise<UpdatePolicyChange> {
  const detected = await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir });
  if (detected.kind === "unsupported") {
    throw new Error(`This install cannot be enrolled for updates: ${detected.unsupportedReason ?? "unsupported layout"}.`);
  }
  if (detected.checkoutRoot !== undefined) {
    const outsideFixture = await fixtureCheckoutRefusal(env.git, detected.checkoutRoot);
    if (outsideFixture !== undefined) throw new Error(outsideFixture);
  }
  const paths = updatePaths(env.homeDir);
  const explicit = change.channel !== undefined || change.allowConsoleApply !== undefined || change.autoCheck !== undefined;
  let previousChannel: UpdateChannel | null = null;
  let enrolled = false;
  const policy = await mutateUpdatePolicy(paths, async (current) => {
    // Read under the policy lock, which every move admission also holds: a
    // move admitted after this read cannot interleave with this write.
    const journal = await readApplyJournal(paths);
    const pendingMove = journal.kind === "valid" && journal.journal.handoff !== undefined && journal.journal.state !== "terminal"
      ? journal.journal.operationId : undefined;
    // A move only ever starts from an npm enrollment and always creates the
    // managed checkout location first: only then can an unreadable journal hide one.
    const hiddenMove = journal.kind === "invalid" && current.kind === "valid" && current.policy.sourceKind === "npm-install"
      && await managedCloneContainerExists(env.homeDir);
    if (options.onlyIfAbsent === true && current.kind !== "absent") throw new Error("An update policy already exists.");
    if (current.kind === "invalid") {
      throw new Error(`The update policy is invalid (${current.detail}); repair or remove it first.`);
    }
    const prior = current.kind === "valid" ? current.policy : undefined;
    const effective = effectiveInstall(detected, current);
    let same = prior !== undefined && (policyMatchesInstall(prior, effective) || legacyOwnBinding(prior, effective)) ? prior : undefined;
    if (prior !== undefined && same === undefined) {
      const binding = await assessIncumbentBinding(prior, effective, paths);
      if (!explicit || binding.kind === "different") throw new Error(await enrolledInstallMismatch(prior, effective, paths, binding));
      if (binding.kind === "same-installer") same = prior;
    }
    // A standalone enrollment at the fixed path must prove the managed
    // layout and its approved origin. Its ordinary enrollment stays ordinary.
    let install = effective;
    if (detected.managedClone !== undefined && (same === undefined || effective.kind !== "existing-checkout")) {
      if (!detected.managedClone.eligible) {
        throw new Error(`The managed clone cannot be enrolled: the managed checkout location cannot be verified: ${detected.managedClone.reason}.`);
      }
      const upstream = env.git === undefined ? { kind: "refused" as const, detail: "No trusted git executable was found." }
        : await resolveApprovedUpstream(env.git, detected.checkoutRoot!, prior?.trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS);
      if (upstream.kind === "refused") throw new Error(`The managed clone cannot be enrolled: ${upstream.detail}`);
      install = { ...detected, kind: "updater-managed-clone" };
    }
    if (install.kind === "unsupported") {
      throw new Error(`This install cannot be enrolled for updates: ${install.unsupportedReason ?? "unsupported layout"}.`);
    }
    previousChannel = same?.channel ?? null;
    enrolled = same === undefined;
    const next: UpdatePolicy = {
      schema: UPDATE_POLICY_SCHEMA,
      sourceKind: install.kind,
      packageRoot: install.packageRoot,
      ...(install.checkoutRoot === undefined ? {} : { checkoutPath: install.checkoutRoot }),
      channel: change.channel ?? same?.channel ?? defaultChannelFor(install),
      // Enabled by default; only an explicit opt-out of this same install is kept.
      allowConsoleApply: change.allowConsoleApply ?? same?.allowConsoleApply ?? true,
      ...((change.autoCheck ?? same?.autoCheck) === undefined ? {} : { autoCheck: (change.autoCheck ?? same?.autoCheck)! }),
      ...(prior?.trustedUpstreams === undefined ? {} : { trustedUpstreams: prior.trustedUpstreams }),
      ...(prior?.registry === undefined ? {} : { registry: prior.registry }),
      updatedAt: env.now().toISOString(),
    };
    // While a move to the managed clone is unresolved, its policy is not changed (an unchanged write is allowed).
    const changes = JSON.stringify({ ...next, updatedAt: "" }) !== JSON.stringify(prior === undefined ? undefined : { ...prior, updatedAt: "" });
    if (pendingMove !== undefined && changes) {
      throw new Error(`The move ${pendingMove} to the managed clone has not finished; run \`mono-agent update\` to resume it before changing the update policy.`);
    }
    if (hiddenMove && changes) {
      throw new Error("The update apply journal is unreadable, so a move to the managed clone may be unfinished; check `mono-agent update status` before changing the update policy.");
    }
    return next;
  });
  return { policy, previousChannel, enrolled };
}

/**
 * An occupied `~/.mono-agent/updates/source`, and the failed move that left
 * it only when the journal proves that (the latest move recorded creating
 * exactly this directory, by identity). Otherwise nothing is claimed about
 * where it came from.
 */
async function occupiedCloneLocation(homeDir: string, paths: UpdatePaths): Promise<{ readonly path: string; readonly earlierMove?: string } | undefined> {
  const reservation = reservationPaths(await realpath(homeDir).catch(() => homeDir));
  if ((await classifySourceLocation(reservation)).kind !== "blocked") return undefined;
  const path = reservation.source;
  const read = await readApplyJournal(paths).catch(() => undefined);
  const move = read?.kind === "valid" && read.journal.handoff !== undefined && read.journal.state === "terminal" ? read.journal : undefined;
  const recorded = move?.handoff?.progress.reservation?.source;
  const actual = await lstat(path).then((stats) => `${String(stats.dev)}:${String(stats.ino)}`, () => undefined);
  return recorded !== undefined && actual === recorded ? { path, earlierMove: move!.operationId } : { path };
}

/** Whether `~/.mono-agent/updates/source` exists (any entry, or unreadable): a move may have begun. */
async function managedCloneContainerExists(homeDir: string): Promise<boolean> {
  let container: string;
  try { container = managedClonePaths(await realpath(homeDir)).container; } catch { return false; }
  try {
    await lstat(container);
    return true;
  } catch (error) {
    return !(isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR"));
  }
}
