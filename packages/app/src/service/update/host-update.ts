import { createHash } from "node:crypto";
import process from "node:process";

import { accountHomeDirectory } from "../../host/account-home.js";
import { makeLaunchctlRunner } from "../launchd/launchd.js";
import type { LaunchctlRunner } from "../launchd/launchd.js";
import { computeUpdateCheck, UpdateCheckFailure } from "./check.js";
import { createGitRunner, gitChildEnvironment, resolveGitExecutable } from "./git.js";
import type { GitRunner } from "./git.js";
import { defaultPackageRoot, detectInstall, installSummary } from "./install.js";
import type { DetectedInstall } from "./install.js";
import { collectUpdateInventory } from "./inventory.js";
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
import { readUpdateStatusCache, writeUpdateStatusCache } from "./status-cache.js";
import type { UpdateCacheEntry } from "./status-cache.js";
import { HOST_UPDATE_STATUS_SCHEMA } from "./types.js";
import type {
  HostUpdateReport,
  UpdateApplyAvailability,
  UpdateChannel,
  UpdateCheckError,
  UpdateStaleReason,
} from "./types.js";
import { DEFAULT_NPM_REGISTRY, DEFAULT_TRUSTED_UPSTREAMS } from "./upstream.js";

/**
 * Host update entry points shared by the CLI and (later) the console adapter.
 * `readHostUpdateStatus` is local-only: it never fetches, never touches the
 * network and never writes. `runHostUpdateCheck` is the explicit refresh.
 */

export interface HostUpdateEnvironment {
  readonly homeDir: string;
  /** The running CLI's own package root; never taken from a request. */
  readonly packageRoot: string;
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly git: GitRunner | undefined;
  readonly metadata: UpdateMetadataFetcher;
  readonly launchctl: LaunchctlRunner;
  readonly now: () => Date;
  /** Read-only inventory seams (plist reads, directory listing, web controller CLI). */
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
    launchctl: makeLaunchctlRunner(10_000),
    now: () => new Date(),
  };
}

interface Enrollment {
  readonly channel: UpdateChannel;
  readonly channelSource: "policy" | "default";
  readonly state: "enrolled" | "default" | "mismatch" | "invalid";
  readonly detail?: string;
  readonly policy?: UpdatePolicy;
}

export function defaultChannelFor(install: DetectedInstall): UpdateChannel {
  return install.kind === "npm-install" ? "stable" : "nightly";
}

function policyMatchesInstall(policy: UpdatePolicy, install: DetectedInstall): boolean {
  if (policy.sourceKind !== install.kind) return false;
  return policy.sourceKind === "npm-install" || policy.checkoutPath === install.checkoutRoot;
}

function enrollmentFor(read: UpdatePolicyRead, install: DetectedInstall): Enrollment {
  const fallback = defaultChannelFor(install);
  if (read.kind === "absent") return { channel: fallback, channelSource: "default", state: "default" };
  if (read.kind === "invalid") {
    return { channel: fallback, channelSource: "default", state: "invalid", detail: `The update policy is invalid: ${read.detail}.` };
  }
  if (!policyMatchesInstall(read.policy, install)) {
    return {
      channel: fallback,
      channelSource: "default",
      state: "mismatch",
      detail: `The update policy enrolls a different install (${read.policy.sourceKind}`
        + `${read.policy.checkoutPath === undefined ? "" : ` at ${read.policy.checkoutPath}`}); run`
        + " `mono-agent update channel <stable|nightly>` from this install to re-enroll it.",
      policy: read.policy,
    };
  }
  return { channel: read.policy.channel, channelSource: "policy", state: "enrolled", policy: read.policy };
}

function installKey(install: DetectedInstall): string {
  return createHash("sha256").update(`${install.kind}\0${install.cliPath}`).digest("hex").slice(0, 32);
}

function buildKey(install: DetectedInstall): string {
  const build = install.build;
  if (build.state === "attested") return `commit:${build.commit}:${build.sourceState}`;
  if (build.state === "unattested") return `unattested:${build.reason}`;
  return `version:${install.packageVersion ?? "unknown"}`;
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
  const cache = await readUpdateStatusCache(paths);
  const candidate = cache[enrollment.channel];
  const entry = candidate !== undefined && candidate.installKey === installKey(install) ? candidate : undefined;
  const result = entry?.result ?? null;

  let staleReason: UpdateStaleReason | null = null;
  if (result === null) staleReason = entry?.lastError === null || entry === undefined ? "never_checked" : "check_failed";
  else if (entry!.buildKey !== buildKey(install)) staleReason = "install_changed";
  else if (entry!.lastError !== null) staleReason = "check_failed";
  const allowConsoleApply = enrollment.state === "enrolled" && enrollment.policy!.allowConsoleApply;

  return {
    status: {
      schema: HOST_UPDATE_STATUS_SCHEMA,
      generatedAt: env.now().toISOString(),
      channel: enrollment.channel,
      channelSource: enrollment.channelSource,
      enrollment: enrollment.state,
      install: installSummary(install),
      target: result?.target ?? null,
      relation: result?.relation ?? null,
      availability: result?.availability ?? null,
      changes: result?.changes ?? null,
      rollout: {
        targetBuilt: result === null || result.target === null || staleReason === "install_changed" ? null : result.targetBuilt,
        restart: { state: "unknown", reason: "build_identity_unavailable" },
      },
      inventory: inventory.platform,
      services: inventory.services,
      lastCheckedAt: entry?.checkedAt ?? null,
      lastAttemptAt: entry?.lastAttemptAt ?? null,
      stale: staleReason !== null,
      staleReason,
      error: entry?.lastError ?? null,
      allowConsoleApply,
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
      services: inventory.details,
    },
  };
}

export interface HostUpdateCheckOutcome {
  readonly report: HostUpdateReport;
  /** Null when this refresh succeeded. */
  readonly error: UpdateCheckError | null;
}

const inflightChecks = new Map<string, Promise<HostUpdateCheckOutcome>>();

/**
 * Explicit refresh. Concurrent calls in this process share one run; another
 * process's concurrent run is waited out and its fresh result reused.
 */
export async function runHostUpdateCheck(env: HostUpdateEnvironment): Promise<HostUpdateCheckOutcome> {
  const paths = updatePaths(env.homeDir);
  const existing = inflightChecks.get(paths.statusPath);
  if (existing !== undefined) return await existing;
  const run = (async (): Promise<HostUpdateCheckOutcome> => {
    const error = await checkOnce(env, paths);
    return { report: await readHostUpdateStatus(env), error };
  })();
  inflightChecks.set(paths.statusPath, run);
  try {
    return await run;
  } finally {
    inflightChecks.delete(paths.statusPath);
  }
}

async function checkOnce(env: HostUpdateEnvironment, paths: UpdatePaths): Promise<UpdateCheckError | null> {
  const requestedAt = env.now();
  try {
    await ensurePrivateUpdatesDirectory(paths);
    return await withUpdateLock(paths.checkLockPath, "The update check", async () => {
      const install = await detectInstall(env.packageRoot, env.git);
      const enrollment = enrollmentFor(await readUpdatePolicy(paths), install);
      const cache = await readUpdateStatusCache(paths);
      const previous = cache[enrollment.channel];
      const key = installKey(install);
      const reusable = previous !== undefined && previous.installKey === key && previous.buildKey === buildKey(install)
        && Date.parse(previous.lastAttemptAt) > requestedAt.getTime();
      // Another process finished a check for this install after we asked.
      if (reusable) return previous.lastError;

      let entry: UpdateCacheEntry;
      let failure: UpdateCheckError | null = null;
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
          trustedUpstreams: enrollment.policy?.trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS,
          registry: enrollment.policy?.registry ?? DEFAULT_NPM_REGISTRY,
          git: env.git,
          metadata: env.metadata,
        });
        const checkedAt = env.now().toISOString();
        entry = { installKey: key, buildKey: buildKey(install), checkedAt, result, lastAttemptAt: checkedAt, lastError: null };
      } catch (error) {
        const at = env.now().toISOString();
        failure = error instanceof UpdateCheckFailure
          ? { code: error.code, message: error.message, at }
          : { code: "internal", message: "The update check failed unexpectedly.", at };
        const kept = previous !== undefined && previous.installKey === key ? previous : undefined;
        entry = {
          installKey: key,
          buildKey: kept?.buildKey ?? buildKey(install),
          checkedAt: kept?.checkedAt ?? null,
          result: kept?.result ?? null,
          lastAttemptAt: at,
          lastError: failure,
        };
      }
      await writeUpdateStatusCache(paths, { ...cache, [enrollment.channel]: entry });
      return failure;
    }, env.checkLockWaitMs ?? 180_000);
  } catch (error) {
    const at = env.now().toISOString();
    return error instanceof UpdateLockBusyError
      ? { code: "busy", message: "Another update check is still running; retry shortly.", at }
      : { code: "internal", message: "The update check could not record its result.", at };
  }
}

export interface UpdatePolicyChange {
  readonly policy: UpdatePolicy;
  readonly previousChannel: UpdateChannel | null;
  /** True when the policy now enrolls this install instead of another one (or none). */
  readonly enrolled: boolean;
}

/** `update channel` / `update console-apply`: policy only; never git, network or services. */
export async function changeUpdatePolicy(
  env: HostUpdateEnvironment,
  change: { readonly channel?: UpdateChannel; readonly allowConsoleApply?: boolean },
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
      ...(install.checkoutRoot === undefined ? {} : { checkoutPath: install.checkoutRoot }),
      channel: change.channel ?? same?.channel ?? defaultChannelFor(install),
      // Re-enrolling another install never inherits its console-apply grant.
      allowConsoleApply: change.allowConsoleApply ?? same?.allowConsoleApply ?? false,
      ...(prior?.trustedUpstreams === undefined ? {} : { trustedUpstreams: prior.trustedUpstreams }),
      ...(prior?.registry === undefined ? {} : { registry: prior.registry }),
      updatedAt: env.now().toISOString(),
    };
  });
  return { policy, previousChannel, enrolled };
}
