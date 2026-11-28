import { createHash } from "node:crypto";
import process from "node:process";

import { listTraceSources } from "@mono-agent/observability";

import { resolveGlobalTraceRegistryDir } from "../../composition/app-config.js";
import { accountHomeDirectory } from "../../host/account-home.js";
import { readServiceRecord } from "../web/record.js";
import { managedWebPaths } from "../web/web-maintenance-paths.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import { computeUpdateCheck, resolveApprovedUpstream, UpdateCheckFailure } from "./check.js";
import type { UpstreamResolution } from "./check.js";
import { createGitRunner, gitChildEnvironment, resolveGitExecutable } from "./git.js";
import type { GitRunner } from "./git.js";
import { defaultPackageRoot, detectInstall, installSummary } from "./install.js";
import type { DetectedInstall } from "./install.js";
import { collectUpdateInventory, createLaunchctlPrinter } from "./inventory.js";
import type { UpdateInventoryDeps } from "./inventory.js";
import { createHttpsMetadataFetcher } from "./metadata.js";
import type { UpdateMetadataFetcher } from "./metadata.js";
import {
  ensurePrivateUpdatesDirectory,
  mutateUpdatePolicy,
  readUpdatePolicy,
  UPDATE_POLICY_SCHEMA,
  UpdateLockBusyError,
  updatePaths,
  withUpdateLock,
} from "./policy.js";
import type { UpdatePaths, UpdatePolicy, UpdatePolicyRead } from "./policy.js";
import { publicErrorMessage } from "./public-messages.js";
import { readUpdateStatusCache, writeUpdateStatusCache } from "./status-cache.js";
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
  HostUpdateReport,
  HostUpdateStatus,
  InstallSummary,
  UpdateApplyAvailability,
  UpdateRollout,
  UpdateServiceEntry,
  UpdateTarget,
  UpdateChannel,
  UpdateCheckError,
  UpdateCheckErrorCode,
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
  readonly launchctl: LaunchctlRunner;
  readonly now: () => Date;
  /** Read-only inventory seams (plist reads, listing, web record, trace sources, console process). */
  readonly inventory?: Omit<UpdateInventoryDeps, "platform" | "homeDir" | "uid" | "launchctl">;
  /** Cross-process check wait before reporting `busy`. */
  readonly checkLockWaitMs?: number;
}

export async function defaultHostUpdateEnvironment(): Promise<HostUpdateEnvironment> {
  const homeDir = accountHomeDirectory();
  const executable = await resolveGitExecutable();
  return {
    homeDir,
    packageRoot: defaultPackageRoot(),
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    git: executable === undefined ? undefined : createGitRunner(executable, gitChildEnvironment(process.env, homeDir)),
    metadata: createHttpsMetadataFetcher(),
    launchctl: createLaunchctlPrinter(),
    now: () => new Date(),
    inventory: defaultInventorySources(homeDir, process.env),
  };
}

/** Local reads only: the web service record and the machine-wide trace registry. */
export function defaultInventorySources(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): NonNullable<HostUpdateEnvironment["inventory"]> {
  return {
    webRecord: async () => {
      const read = await readServiceRecord(managedWebPaths(homeDir).recordPath);
      if (read.kind !== "valid") return undefined;
      return {
        ...(read.record.controllerCli === undefined ? {} : { controllerCli: read.record.controllerCli }),
        ...(read.record.runtimeCli === undefined ? {} : { runtimeCli: read.record.runtimeCli }),
      };
    },
    traceSources: async () => (await listTraceSources({ registryDir: resolveGlobalTraceRegistryDir({ ...env }) })).sources,
  };
}

interface Enrollment {
  readonly channel: UpdateChannel;
  readonly channelSource: "policy" | "default";
  readonly state: "enrolled" | "default" | "mismatch" | "invalid";
  readonly detail?: string;
  /** Only for `enrolled`: a mismatched policy never configures this install. */
  readonly policy?: UpdatePolicy;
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
    return { channel: fallback, channelSource: "default", state: "invalid", detail: `The update policy is invalid: ${read.detail}.` };
  }
  if (!policyMatchesInstall(read.policy, install)) {
    const bound = read.policy.packageRoot === undefined ? "no install binding" : read.policy.packageRoot;
    return {
      channel: fallback,
      channelSource: "default",
      state: "mismatch",
      detail: `The update policy enrolls a different install (${read.policy.sourceKind}, ${bound}); run`
        + " `mono-agent update channel <stable|nightly>` from this install to re-enroll it.",
    };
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
  const upstream = install.kind === "existing-checkout" && env.git !== undefined
    ? await resolveApprovedUpstream(env.git, install.checkoutRoot!, trustedUpstreams)
    : undefined;
  const endpoint = upstream === undefined ? "" : upstream.kind === "approved" ? upstream.endpoint.url : "refused";
  return {
    key: digest([enrollment.channel, installKey(install), endpoint, registry, ...[...trustedUpstreams].sort()]),
    trustedUpstreams,
    registry,
    ...(upstream === undefined ? {} : { upstream }),
  };
}

function applyAvailability(allowConsoleApply: boolean): UpdateApplyAvailability {
  return {
    available: false,
    reasons: [
      { code: "apply_unavailable", message: "Applying updates is not available in this version; this view is read-only." },
      ...(allowConsoleApply ? [] : [{
        code: "console_apply_disabled",
        message: "Console-triggered apply is disabled; enable it with `mono-agent update console-apply enable`.",
      }]),
    ],
  };
}

/** Local-only snapshot: policy, install, cached check and launchd roster. */
export async function readHostUpdateStatus(env: HostUpdateEnvironment): Promise<HostUpdateReport> {
  const paths = updatePaths(env.homeDir);
  const install = await detectInstall(env.packageRoot, env.git);
  const enrollment = enrollmentFor(await readUpdatePolicy(paths), install);
  const inventory = await collectUpdateInventory(install.cliPath, {
    ...env.inventory,
    platform: env.platform,
    homeDir: env.homeDir,
    uid: env.uid,
    launchctl: env.launchctl,
  });
  const trust = await trustInputs(env, install, enrollment);
  const cache = await readUpdateStatusCache(paths);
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
  const allowConsoleApply = enrollment.state === "enrolled" && enrollment.policy!.allowConsoleApply;
  const target = result === null ? null : projectTarget(result.target);
  const availability = comparable ? projectAvailability(result.availability, target?.ref ?? null) : null;
  const targetBuilt = comparable && target !== null ? result.targetBuilt === true : null;
  const summary = projectInstall(installSummary(install));
  const services = inventory.services.map((service) => compareRunning(service, summary, comparable ? target : null));

  return {
    status: {
      schema: HOST_UPDATE_STATUS_SCHEMA,
      generatedAt: env.now().toISOString(),
      channel: enrollment.channel,
      channelSource: enrollment.channelSource,
      enrollment: enrollment.state,
      install: summary,
      target,
      relation: comparable ? projectRelation(result.relation) : null,
      availability,
      changes: comparable && availability !== null ? projectChanges(result.changes, availability, target?.ref ?? null) : null,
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
      apply: applyAvailability(allowConsoleApply),
    },
    detail: {
      packageRoot: install.packageRoot,
      cliPath: install.cliPath,
      ...(install.checkoutRoot === undefined ? {} : { checkoutRoot: install.checkoutRoot }),
      policyPath: paths.policyPath,
      statusPath: paths.statusPath,
      ...(install.unsupportedReason === undefined ? {} : { unsupportedReason: install.unsupportedReason }),
      ...(enrollment.detail === undefined ? {} : { enrollmentDetail: enrollment.detail }),
      ...(entry?.lastError === null || entry?.lastError === undefined ? {} : { lastErrorDetail: diagnostic(entry.lastError.message) }),
      services: inventory.details,
    },
  };
}

/** Absent policy: enabled by default. An unusable policy never authorizes background network. */
function autoCheckEnabled(enrollment: Enrollment): boolean {
  if (enrollment.state === "default") return true;
  return enrollment.state === "enrolled" && enrollment.policy!.autoCheck !== false;
}

/** Background-check gate for the managed console, read fresh on every tick. */
export async function hostUpdateAutoCheckEnabled(env: HostUpdateEnvironment): Promise<boolean> {
  const install = await detectInstall(env.packageRoot, env.git);
  if (install.kind === "unsupported") return false;
  return autoCheckEnabled(enrollmentFor(await readUpdatePolicy(updatePaths(env.homeDir)), install));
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
    if (running.commit !== undefined) {
      matchesInstall = running.commit !== build.commit ? false
        : build.sourceState === "clean" && running.sourceState === "clean" ? true
          : build.sourceState === "clean" ? false : null;
    }
  } else if (build.state === "not-applicable" && install.packageVersion !== null) {
    matchesInstall = running.version === install.packageVersion;
  }
  let matchesTarget: boolean | null = null;
  if (target !== null) {
    if (target.commit !== undefined && running.commit !== undefined) {
      matchesTarget = running.commit === target.commit && running.sourceState === "clean";
    } else if (target.version !== undefined) {
      matchesTarget = running.version === target.version && running.sourceState !== "dirty";
    }
  }
  return {
    ...service,
    runningBuild: { ...running, matchesInstall, matchesTarget },
    needsRestart: service.ownership === "owned" && service.loaded === true && matchesInstall === false,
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
  /** This operation's error (public message); null when this refresh succeeded. */
  readonly error: UpdateCheckError | null;
  /** CLI-only diagnostic for `error` (may name paths or git output). */
  readonly errorDetail: string | null;
}

interface OperationError {
  readonly error: UpdateCheckError;
  readonly detail: string;
}

const inflightChecks = new Map<string, Promise<HostUpdateCheckOutcome>>();

/**
 * Explicit refresh. Concurrent calls in this process share one run; another
 * process's concurrent run is waited out and its fresh result reused when it
 * was computed for the same install, build and trust inputs.
 */
export async function runHostUpdateCheck(env: HostUpdateEnvironment): Promise<HostUpdateCheckOutcome> {
  const paths = updatePaths(env.homeDir);
  const existing = inflightChecks.get(paths.statusPath);
  if (existing !== undefined) return await existing;
  const run = (async (): Promise<HostUpdateCheckOutcome> => {
    const failure = await checkOnce(env, paths);
    return {
      report: await readHostUpdateStatus(env),
      error: failure?.error ?? null,
      errorDetail: failure === null ? null : diagnostic(failure.detail),
    };
  })();
  inflightChecks.set(paths.statusPath, run);
  try {
    return await run;
  } finally {
    inflightChecks.delete(paths.statusPath);
  }
}

function operationError(code: UpdateCheckErrorCode, detail: string, at: Date): OperationError {
  return { error: { code, message: publicErrorMessage(code), at: at.toISOString() }, detail };
}

async function checkOnce(env: HostUpdateEnvironment, paths: UpdatePaths): Promise<OperationError | null> {
  const requestedAt = env.now();
  try {
    await ensurePrivateUpdatesDirectory(paths);
  } catch {
    return operationError("state_unavailable", "The update state directory could not be created or is not owner-private.", env.now());
  }
  try {
    return await withUpdateLock(paths.checkLockPath, "The update check", async () => {
      const install = await detectInstall(env.packageRoot, env.git);
      const enrollment = enrollmentFor(await readUpdatePolicy(paths), install);
      const trust = await trustInputs(env, install, enrollment);
      const cache = await readUpdateStatusCache(paths);
      const previous = cache[enrollment.channel];
      const key = installKey(install);
      const reusable = previous !== undefined && previous.installKey === key && previous.buildKey === buildKey(install)
        && previous.trustKey === trust.key && Date.parse(previous.lastAttemptAt) > requestedAt.getTime();
      // Another process finished a check for exactly these inputs after we asked.
      if (reusable) {
        return previous.lastError === null ? null : { error: projectError(previous.lastError), detail: previous.lastError.message };
      }

      let entry: UpdateCacheEntry;
      let failure: OperationError | null = null;
      try {
        if (enrollment.state === "invalid" || enrollment.state === "mismatch") {
          throw new UpdateCheckFailure(
            enrollment.state === "invalid" ? "policy_invalid" : "policy_install_mismatch",
            enrollment.detail!,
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
        };
      } catch (error) {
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
        };
      }
      try {
        await writeUpdateStatusCache(paths, { ...cache, [enrollment.channel]: entry });
      } catch {
        return operationError("state_unavailable", "The update check could not record its result.", env.now());
      }
      return failure;
    }, env.checkLockWaitMs ?? 180_000);
  } catch (error) {
    return error instanceof UpdateLockBusyError
      ? operationError("busy", "Another update check is still running.", env.now())
      : operationError("internal", "The update check failed unexpectedly.", env.now());
  }
}

function diagnostic(text: string): string {
  return sanitizeUntrustedText(text, { maxBytes: 1024, multiline: false }).text;
}

export interface UpdatePolicyChange {
  readonly policy: UpdatePolicy;
  readonly previousChannel: UpdateChannel | null;
  /** True when the policy now enrolls this install instead of another one (or none). */
  readonly enrolled: boolean;
}

/** `update channel` / `update console-apply`: policy only; never fetches, network or services. */
export async function changeUpdatePolicy(
  env: HostUpdateEnvironment,
  change: { readonly channel?: UpdateChannel; readonly allowConsoleApply?: boolean; readonly autoCheck?: boolean },
): Promise<UpdatePolicyChange> {
  const install = await detectInstall(env.packageRoot, env.git);
  if (install.kind === "unsupported") {
    throw new Error(`This install cannot be enrolled for updates: ${install.unsupportedReason ?? "unsupported layout"}.`);
  }
  const sourceKind = install.kind;
  const paths = updatePaths(env.homeDir);
  let previousChannel: UpdateChannel | null = null;
  let enrolled = false;
  const policy = await mutateUpdatePolicy(paths, (current) => {
    if (current.kind === "invalid") {
      throw new Error(`The update policy is invalid (${current.detail}); repair or remove it first.`);
    }
    const same = current.kind === "valid" && policyMatchesInstall(current.policy, install) ? current.policy : undefined;
    const prior = current.kind === "valid" ? current.policy : undefined;
    previousChannel = same?.channel ?? null;
    enrolled = same === undefined;
    return {
      schema: UPDATE_POLICY_SCHEMA,
      sourceKind,
      packageRoot: install.packageRoot,
      ...(install.checkoutRoot === undefined ? {} : { checkoutPath: install.checkoutRoot }),
      channel: change.channel ?? same?.channel ?? defaultChannelFor(install),
      // Re-enrolling another (or an unbound) install never inherits its console-apply grant.
      allowConsoleApply: change.allowConsoleApply ?? same?.allowConsoleApply ?? false,
      ...((change.autoCheck ?? same?.autoCheck) === undefined ? {} : { autoCheck: (change.autoCheck ?? same?.autoCheck)! }),
      ...(prior?.trustedUpstreams === undefined ? {} : { trustedUpstreams: prior.trustedUpstreams }),
      ...(prior?.registry === undefined ? {} : { registry: prior.registry }),
      updatedAt: env.now().toISOString(),
    };
  });
  return { policy, previousChannel, enrolled };
}
