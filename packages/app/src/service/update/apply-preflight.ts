import { lstat, realpath, statfs } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import process from "node:process";

import { appBuildStampRefusal } from "./app-build-stamp.js";
import { fixtureCheckoutRefusal } from "./fixture-checkout.js";
import { applyRetryLabels, readApplyJournal } from "./apply-journal.js";
import type { ApplyJournalRead } from "./apply-journal.js";
import { readUpdateHoldRecord } from "./apply-hold.js";
import { APPLY_SELECT_EVERYTHING, selectedApplyRetryLabels, selectedCutoverServices } from "./apply-plan.js";
import { restartOnlyTools } from "./apply-plan.js";
import type { ApplyCheckoutIdentity, ApplyPlan, ApplyPlanService, ApplyPlanTools, ApplySelection } from "./apply-plan.js";
import { describeBuildLock, inspectBuildLock } from "./build-lock.js";
import {
  fetchPrivateRef,
  hasIncompleteHistory,
  isAncestor,
  packageVersionAt,
  resolveApprovedUpstream,
  resolveCommit,
  UPDATE_PRIVATE_REF_PREFIX,
  UpdateCheckFailure,
} from "./check.js";
import type { UpstreamResolution } from "./check.js";
import type { GitRunner } from "./git.js";
import type { HostUpdateEnvironment } from "./host-update.js";
import { detectInstall, effectiveInstall, isSourceCheckoutKind, readBuildAttestation } from "./install.js";
import type { DetectedInstall } from "./install.js";
import { collectUpdateInventory, StrictInventoryRefusal } from "./inventory.js";
import { SYSTEMD_APPLY_UNSUPPORTED_MESSAGE } from "./inventory-systemd.js";
import { managedCloneWorktreeRefusal } from "./managed-clone.js";
import { ensurePrivateUpdatesDirectory, readUpdatePolicy, updatePaths, UpdateLockBusyError, withUpdateLock } from "./policy.js";
import type { UpdatePaths, UpdatePolicy } from "./policy.js";
import { parsePnpmPackageManager, privatePnpmDirectory, privatePnpmPinFromArgv, selectPnpm } from "./pnpm-toolchain.js";
import type { HostPnpmProbe, PnpmPin } from "./pnpm-toolchain.js";
import { enrolledInstallMismatch } from "./policy-binding.js";
import type { BuildAttestation, UpdateChannel, UpdateInventory } from "./types.js";
import { compareSemver, isExactSemver } from "./semver.js";
import { APP_PACKAGE_NAME, DEFAULT_NPM_REGISTRY, DEFAULT_TRUSTED_UPSTREAMS } from "./upstream.js";

/**
 * Read-only `update apply` admission preflight: either an exact plan or every
 * refusal that applies, each with an owner-readable reason. Its only writes
 * are the private apply refs the target fetch needs (the same kind of write
 * the update check makes); HEAD, branches, tags, the index and the worktree are
 * never touched.
 */

export const APPLY_MAIN_REF = `${UPDATE_PRIVATE_REF_PREFIX}apply/main`;
export const APPLY_STABLE_REF = `${UPDATE_PRIVATE_REF_PREFIX}apply/stable`;
/** The release a detached checkout claims to be (stable retry). */
export const APPLY_RELEASE_REF = `${UPDATE_PRIVATE_REF_PREFIX}apply/release`;

export type ApplyRefusalCode =
  | "unsupported-platform"
  | "systemd-apply-unsupported"
  | "no-gui-domain"
  | "not-a-source-checkout"
  | "policy-not-enrolled"
  | "policy-mismatch"
  | "inventory-incomplete"
  | "helper-not-guard-capable"
  | "helper-capability-unknown"
  | "git-unavailable"
  | "checkout-shallow"
  | "git-operation-in-progress"
  | "checkout-dirty"
  | "checkout-not-on-main"
  | "checkout-not-at-release"
  | "checkout-unsupported-layout"
  | "build-lock-present"
  | "apply-hold-present"
  | "apply-operation-pending"
  | "apply-journal-unreadable"
  | "tool-unavailable"
  | "pnpm-version-mismatch"
  | "disk-space-low"
  | "upstream-untrusted"
  | "target-unresolved"
  | "not-fast-forward"
  | "stable-tag-not-on-main"
  | "stable-tag-version-mismatch"
  | "stable-downgrade"
  | "version-downgrade"
  | "selection-invalid"
  // The first move of an npm host to the managed clone (handoff-preflight.ts).
  | "npm-stable-check-only"
  | "managed-clone-path-unsafe"
  | "upstream-unreachable"
  | "npm-baseline-unproved"
  | "npm-downgrade"
  | "node-incompatible"
  | "handoff-requires-all"
  | "handoff-recovery-required";

export interface ApplyRefusal {
  readonly code: ApplyRefusalCode;
  readonly message: string;
  /** Services the owner must act on (labels), when the refusal names any. */
  readonly services?: readonly string[];
  /** The named services with their (fixed, path-free) ownership reason, when known. */
  readonly serviceReasons?: readonly { readonly label: string; readonly reason: string }[];
}

export type ApplyPreflightResult =
  | ({ readonly kind: "plan" | "already-built"; readonly plan: ApplyPlan; readonly pnpm?: PnpmForecast } & ApplyRestartForecast)
  | { readonly kind: "refused"; readonly refusals: readonly ApplyRefusal[] };

/**
 * Which pnpm a build plan will run, for the owner (never persisted):
 * a compatible host pnpm, the updater's verified private copy, or a private
 * copy the updater will install before the build.
 */
export interface PnpmForecast {
  readonly source: "host" | "private" | "install";
  /** The version that runs (a host pnpm may be newer than the pin). */
  readonly version: string;
}

/** Resolved build tools plus, for the owner's view only, where the pnpm comes from. */
export type ResolvedApplyTools = ApplyPlanTools & { readonly pnpmForecast?: PnpmForecast };

/** What the cutover is expected to restart, from the preflight's own (read-only) evidence. */
export interface ApplyRestartForecast {
  /** Selected cohort labels that are loaded and not proven on the target build, in cutover order. */
  readonly restart: readonly string[];
  /** Selected loaded labels whose verified running build already is the target. */
  readonly onTarget: readonly string[];
}

/** `already-built` and nothing selected needs a restart: no updater job is submitted. */
export function applyHasNothingToDo(result: ApplyPreflightResult): boolean {
  // A managed clone's branch-only move (detached release -> main at the same SHA) is still work.
  return result.kind === "already-built" && result.restart.length === 0 && result.plan.reattachMain === undefined;
}

/** Agents by name as the owner types them: the exact label, `<folder>-<hash>` or the folder name. */
export interface ApplySelectionRequest {
  readonly agents: "all" | readonly string[];
  readonly console: boolean;
}

/** Measured: node_modules ≈ 0.5 GB, build output ≈ 55 MB, one runtime closure ≈ 0.45 GB (see RESULT). */
export const MIN_FREE_CHECKOUT_BYTES = 2 * 1024 ** 3;
export const MIN_FREE_STATE_BYTES = 1.5 * 1024 ** 3;

const LOCAL_TIMEOUT_MS = 15_000;
const IN_PROGRESS_MARKERS: readonly [string, string][] = [
  ["MERGE_HEAD", "a merge"],
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase or am"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["BISECT_LOG", "a bisect"],
];

export interface ApplyPreflightInput {
  readonly env: HostUpdateEnvironment;
  readonly operationId: string;
  /** Services to restart; default: every owned running agent and the console. */
  readonly selection?: ApplySelectionRequest;
  /** Build the managed console serves now (its `/api/v1/bootstrap`), when it can be read. */
  readonly consoleBuild?: () => Promise<RunningBuildEvidence | undefined>;
  /**
   * Running build of a loaded agent the machine-wide registry has no evidence
   * for (its own registry, resolved from its durable inputs).
   */
  readonly agentBuild?: (label: string) => Promise<RunningBuildEvidence | undefined>;
  /** Tests: a fixed approved endpoint (otherwise resolved from the checkout's origin). */
  readonly upstream?: UpstreamResolution;
  /**
   * Resolve the build tools for the pnpm the TARGET commit pins (read-only:
   * never installs). `pin` is undefined for a restart-only plan, which needs
   * only Node and git.
   */
  readonly resolveTools?: (checkout: string, pin: PnpmPin | undefined, homeDir: string) => Promise<ResolvedApplyTools | ApplyRefusal>;
  /** Wait for the update-check lock (fetch/resolve serialization). */
  readonly lockWaitMs?: number;
  readonly freeBytes?: (path: string) => Promise<{ readonly device: string; readonly free: number }>;
  readonly guiDomain?: () => Promise<boolean>;
}

const refusal = (code: ApplyRefusalCode, message: string, services?: readonly string[]): ApplyRefusal =>
  ({ code, message, ...(services === undefined || services.length === 0 ? {} : { services }) });

/**
 * Collect every refusal (never stop at the first) or return the exact plan.
 */
export async function runApplyPreflight(input: ApplyPreflightInput): Promise<ApplyPreflightResult> {
  const host = await collectApplyHostChecks(input);
  if (host.kind === "early") return { kind: "refused", refusals: host.refusals };
  const { env } = input;
  const { refusals, install, policy, channel, paths, checkout, journal, attestation, roster, inventoryServices, git, state } = host;
  if (git === undefined || state === undefined) return { kind: "refused", refusals };
  if (state.head === undefined || state.ref === undefined || state.identity === undefined) return { kind: "refused", refusals };
  const reattach = host.reattach;

  // Target: fetch and resolve under the update-check lock, so two preflights
  // (or a preflight and the update check) never interleave on the private refs.
  // After resolution only peeled SHAs are used.
  let target: TargetResult;
  try {
    await ensurePrivateUpdatesDirectory(paths);
    target = await withUpdateLock(paths.checkLockPath, "The update check", async () => await resolveTarget(input, git, checkout, channel,
      policy?.trustedUpstreams ?? DEFAULT_TRUSTED_UPSTREAMS, policy?.registry ?? DEFAULT_NPM_REGISTRY, state, reattach), input.lockWaitMs);
  } catch (error) {
    if (!(error instanceof UpdateLockBusyError)) throw error;
    target = { refusals: [refusal("target-unresolved", "Another update check or apply preflight is running; retry shortly.")] };
  }
  if ("refusals" in target) refusals.push(...target.refusals);

  // Layout at the target, then tools pinned by the TARGET (that is what gets installed).
  let tools: ApplyPlanTools | undefined;
  let pnpmForecast: PnpmForecast | undefined;
  let alreadyBuilt = false;
  if (!("refusals" in target)) {
    const checked = await targetBuildChecks(input, { git, checkout, head: state.head, attestation, cliPath: install.cliPath, homeDir: env.homeDir }, target.commit);
    refusals.push(...checked.refusals);
    tools = checked.tools;
    pnpmForecast = checked.pnpm;
    alreadyBuilt = checked.alreadyBuilt;
  }
  let selection: ApplySelection | undefined;
  if (roster !== undefined) {
    const resolved = resolveApplySelection(input.selection ?? APPLY_SELECT_EVERYTHING, roster);
    if ("code" in resolved) refusals.push(resolved);
    else selection = resolved;
  }
  if (refusals.length > 0 || "refusals" in target || tools === undefined || roster === undefined || selection === undefined) {
    return { kind: "refused", refusals };
  }

  // Services an earlier failed update left stopped mid-restart, still owned by this install
  // (an owned console is in the cohort whether or not it is loaded).
  const owned = new Set([...roster.cohort.map((service) => service.label), ...roster.notRunning]);
  const retry = applyRetryLabels(journal).filter((label) => owned.has(label));
  const plan: ApplyPlan = {
    schema: "mono-agent.update-apply-plan.v1",
    operationId: input.operationId,
    ...(install.kind === "updater-managed-clone" ? { sourceKind: install.kind } : {}),
    checkoutPath: checkout,
    checkoutIdentity: state.identity,
    controllerCli: install.cliPath,
    channel,
    targetCommit: target.commit,
    ...(target.version === undefined ? {} : { targetVersion: target.version }),
    currentCommit: state.head,
    currentBranch: state.ref.kind === "branch" && state.ref.ref === MAIN_REF ? "main" : null,
    alreadyBuilt,
    ...(target.reattachFrom === undefined ? {} : { reattachMain: { from: target.reattachFrom } }),
    tools,
    cohort: roster.cohort,
    managedElsewhere: roster.managedElsewhere,
    notRunning: roster.notRunning,
    selection,
    ...(retry.length === 0 ? {} : { retry }),
  };
  const forecast = await restartForecast(plan, inventoryServices, input);
  const view = { plan, ...(pnpmForecast === undefined || alreadyBuilt ? {} : { pnpm: pnpmForecast }), ...forecast };
  return alreadyBuilt ? { kind: "already-built", ...view } : { kind: "plan", ...view };
}

/** The strict roster, or how it failed (a `StrictInventoryRefusal` names the services and their ownership reasons). */
export type StrictInventoryOutcome =
  | { readonly kind: "ok"; readonly inventory: UpdateInventory }
  | { readonly kind: "failed"; readonly error: unknown };

/** One `inventory-incomplete` refusal for a failed strict roster, naming every service it could not place, with its reason. */
export function inventoryRefusal(error: unknown, needs: string): ApplyRefusal {
  if (!(error instanceof StrictInventoryRefusal)) {
    return refusal("inventory-incomplete", "The launchd roster could not be read completely; retry shortly.");
  }
  const named = error.services.map((service) => ({ label: service.label, reason: service.reason }));
  const listed = named.map((service) => `${service.label}: ${service.reason}`).join("; ");
  return {
    ...refusal("inventory-incomplete", `${error.message}${listed.length === 0 ? "" : ` (${listed})`} ${needs}`, named.map((service) => service.label)),
    ...(named.length === 0 ? {} : { serviceReasons: named }),
  };
}

/** The read-only host checks every in-place admission makes, before its target is fetched. */
export type ApplyHostChecks =
  /** Not an updateable checkout (or outside the fixture): nothing else applies. */
  | { readonly kind: "early"; readonly refusals: ApplyRefusal[] }
  | {
    readonly kind: "checked";
    readonly refusals: ApplyRefusal[];
    readonly install: DetectedInstall;
    readonly policy: UpdatePolicy | undefined;
    readonly channel: UpdateChannel;
    readonly paths: UpdatePaths;
    readonly checkout: string;
    readonly journal: ApplyJournalRead;
    readonly attestation: BuildAttestation;
    readonly roster: ApplyRoster | undefined;
    readonly inventoryServices: ForecastInput[];
    readonly git: GitRunner | undefined;
    /** Absent when git is unavailable. */
    readonly state: CheckoutState | undefined;
    /** Only the managed clone may move from a detached release to nightly `main`. */
    readonly reattach: boolean;
  };

/**
 * GUI session, policy, hold, journal, build lock, strict roster, disk space
 * and checkout state: read-only (no lock, no fetch, no write), shared by
 * admission and `update status`. `strictInventory` supplies an already
 * collected strict roster; `reconcilable` (status only) says the next
 * admission's reconciliation provably clears the hold and unfinished journal
 * (an in-place journal, a hold naming that operation, an updater launchd
 * proves ended), so they are not reported.
 */
export async function collectApplyHostChecks(
  input: ApplyPreflightInput,
  options: { readonly strictInventory?: StrictInventoryOutcome; readonly reconcilable?: boolean; readonly defaultChannel?: UpdateChannel } = {},
): Promise<ApplyHostChecks> {
  const { env } = input;
  const refusals: ApplyRefusal[] = [];
  if (env.platform === "linux") {
    // Honest refusal: the systemd units run the checkout's own build output, and the updater cannot yet restart and prove them.
    return { kind: "early", refusals: [refusal("systemd-apply-unsupported", SYSTEMD_APPLY_UNSUPPORTED_MESSAGE)] };
  }
  if (env.platform !== "darwin") {
    return { kind: "early", refusals: [refusal("unsupported-platform", "Applying updates is supported only for macOS launchd installs.")] };
  }
  if (!await (input.guiDomain ?? defaultGuiDomain)()) {
    refusals.push(refusal("no-gui-domain", "Run apply from your logged-in macOS session (the launchd GUI domain is not available)."));
  }
  const git = env.git;
  if (git === undefined) refusals.push(refusal("git-unavailable", "No trusted git executable was found."));
  const paths = updatePaths(env.homeDir);
  const policyRead = await readUpdatePolicy(paths);
  // The checkout at the fixed path acts as the managed clone only under its clone enrollment.
  const install = effectiveInstall(await detectInstall(env.packageRoot, git, { homeDir: env.homeDir }), policyRead);
  if (!isSourceCheckoutKind(install.kind) || install.checkoutRoot === undefined) {
    refusals.push(refusal("not-a-source-checkout", install.kind === "npm-install"
      ? "This is an npm installation; it is updated by moving it to the managed clone (`mono-agent update` on nightly)."
      : `This install cannot be updated in place: ${install.unsupportedReason ?? "unsupported layout"}.`));
    return { kind: "early", refusals };
  }
  const checkout = install.checkoutRoot;
  // Under the fixture seam, nothing outside the fixture is fetched, built or enrolled.
  const outsideFixture = await fixtureCheckoutRefusal(git, checkout);
  if (outsideFixture !== undefined) {
    refusals.push(refusal("not-a-source-checkout", outsideFixture));
    return { kind: "early", refusals };
  }
  const policy = policyRead.kind === "valid" ? policyRead.policy : undefined;
  if (policy === undefined) {
    refusals.push(refusal("policy-not-enrolled", policyRead.kind === "invalid"
      ? `The update policy is invalid (${policyRead.detail}); repair or remove it before retrying.`
      : "This install is not enrolled; choose a channel with `mono-agent update status --channel <stable|nightly>` first."));
  } else if (policy.sourceKind !== install.kind || policy.checkoutPath !== checkout
    || (policy.packageRoot !== undefined && policy.packageRoot !== install.packageRoot)
    || (install.kind === "updater-managed-clone" && policy.packageRoot !== install.packageRoot)) {
    refusals.push(refusal("policy-mismatch", await enrolledInstallMismatch(policy, install, paths)));
  }
  const channel = policy?.channel ?? options.defaultChannel ?? "stable";

  // Apply state: an existing hold or unfinished operation blocks a new one.
  const hold = await readUpdateHoldRecord(paths);
  if (hold.kind === "unreadable" || (hold.kind !== "absent" && options.reconcilable !== true)) {
    refusals.push(refusal("apply-hold-present", hold.kind === "unreadable"
      ? "An update apply hold is present but unreadable; inspect ~/.mono-agent/updates/apply-hold.json."
      : "An earlier update apply still holds the checkout; check `mono-agent update status` (a stuck hold is cleared by the next apply once its updater is proven ended)."));
  }
  const journal = await readApplyJournal(paths);
  if (journal.kind === "invalid") refusals.push(refusal("apply-journal-unreadable", `The apply journal is unreadable (${journal.detail}).`));
  else if (journal.kind === "valid" && journal.journal.state !== "terminal" && options.reconcilable !== true) {
    refusals.push(refusal("apply-operation-pending", `Update apply operation ${journal.journal.operationId} has not finished; check \`mono-agent update status\`.`));
  }

  // Build lock and marker.
  const lock = inspectBuildLock(checkout);
  if (lock.state !== "absent") refusals.push(refusal("build-lock-present", describeBuildLock(lock)));
  const attestation = (await readBuildAttestation(checkout)).attestation;

  // Strict cohort.
  let roster: ApplyRoster | undefined;
  let inventoryServices: ForecastInput[] = [];
  const strict = options.strictInventory ?? await collectUpdateInventory(install.cliPath, {
    ...env.inventory,
    platform: env.platform,
    homeDir: env.homeDir,
    uid: env.uid,
    launchctl: env.launchctl,
    includeHelperCapabilities: true,
    strict: true,
    ...(env.signal === undefined ? {} : { signal: env.signal }),
  }).then((inventory): StrictInventoryOutcome => ({ kind: "ok", inventory }), (error: unknown): StrictInventoryOutcome => ({ kind: "failed", error }));
  if (strict.kind === "ok") {
    const inventory = strict.inventory;
    const assessed = applyRosterFromInventory(inventory);
    roster = assessed.roster;
    refusals.push(...assessed.refusals);
    inventoryServices = inventory.services.map((service, index) => ({
      label: inventory.details[index]!.label, kind: service.kind, ownership: service.ownership, loaded: service.loaded, runningBuild: service.runningBuild,
    }));
  } else {
    refusals.push(inventoryRefusal(strict.error, "Apply needs a complete roster."));
  }

  // Disk space.
  const free = input.freeBytes ?? defaultFreeBytes;
  try {
    const [checkoutVolume, stateVolume] = await Promise.all([free(checkout), free(paths.home)]);
    const sameVolume = checkoutVolume.device === stateVolume.device;
    const needCheckout = MIN_FREE_CHECKOUT_BYTES + (sameVolume ? MIN_FREE_STATE_BYTES : 0);
    if (checkoutVolume.free < needCheckout) {
      refusals.push(refusal("disk-space-low", `The checkout volume has ${gib(checkoutVolume.free)} free; apply needs at least ${gib(needCheckout)}.`));
    }
    if (!sameVolume && stateVolume.free < MIN_FREE_STATE_BYTES) {
      refusals.push(refusal("disk-space-low", `The home volume has ${gib(stateVolume.free)} free; apply needs at least ${gib(MIN_FREE_STATE_BYTES)}.`));
    }
  } catch {
    refusals.push(refusal("disk-space-low", "Free disk space could not be measured."));
  }

  const common = { kind: "checked" as const, refusals, install, policy, channel, paths, checkout, journal, attestation, roster, inventoryServices, git };
  if (git === undefined) return { ...common, state: undefined, reattach: false };
  // Checkout state (read-only: GIT_OPTIONAL_LOCKS=0 keeps status from refreshing the index).
  const state = await inspectCheckout(git, checkout);
  refusals.push(...state.refusals);
  if (state.head === undefined || state.ref === undefined || state.identity === undefined) return { ...common, state, reattach: false };
  const reattach = channel === "nightly" && install.kind === "updater-managed-clone" && state.ref.kind === "detached";
  if (channel === "nightly" && !reattach && !(state.ref.kind === "branch" && state.ref.ref === MAIN_REF)) {
    refusals.push(refusal("checkout-not-on-main", state.ref.kind === "branch"
      ? `Nightly applies fast-forward local \`main\`; the checkout is on \`${shortRef(state.ref.ref)}\`. Check out \`main\` first.`
      : "Nightly applies fast-forward local `main`; the checkout is detached. Check out `main` first."));
  }
  return { ...common, state, reattach };
}

/**
 * Read-only checks at an exact target commit already in the checkout:
 * history, layout and the build tools it pins (never installs). Shared by
 * admission (after the fetch) and `update status` (the checked target).
 */
export async function targetBuildChecks(
  input: Pick<ApplyPreflightInput, "resolveTools">,
  at: TargetCheckContext,
  targetCommit: string,
): Promise<{ readonly refusals: readonly ApplyRefusal[]; readonly alreadyBuilt: boolean; readonly tools?: ApplyPlanTools; readonly pnpm?: PnpmForecast }> {
  const layout = await targetLayoutChecks(at, targetCommit);
  const { alreadyBuilt } = layout;
  const refusals = [...layout.refusals];
  if (!alreadyBuilt && layout.pin === undefined) return { refusals, alreadyBuilt };
  const resolved = await (input.resolveTools ?? defaultResolveTools)(at.checkout, layout.pin, at.homeDir);
  if ("code" in resolved) {
    refusals.push(resolved);
    return { refusals, alreadyBuilt };
  }
  const { pnpmForecast: forecast, ...tools } = resolved;
  const paths = updatePaths(at.homeDir);
  const pnpm = forecast ?? (alreadyBuilt ? undefined : {
    source: privatePnpmPinFromArgv(paths, tools.pnpm, tools.pnpmVersion) === undefined ? "host" as const : "install" as const,
    version: tools.pnpmVersion,
  });
  return { refusals, alreadyBuilt, tools, ...(pnpm === undefined ? {} : { pnpm }) };
}

export interface TargetCheckContext {
  readonly git: GitRunner;
  readonly checkout: string;
  readonly head: string;
  readonly attestation: BuildAttestation;
  readonly cliPath: string;
  readonly homeDir: string;
}

/**
 * History, layout and the pnpm pin at the target, without selecting a tool:
 * `pin` is the target's pin when a build is needed (a missing pin is a refusal).
 */
export async function targetLayoutChecks(
  at: TargetCheckContext,
  targetCommit: string,
): Promise<{ readonly refusals: readonly ApplyRefusal[]; readonly alreadyBuilt: boolean; readonly pin?: PnpmPin }> {
  const { git, checkout, attestation } = at;
  const refusals: ApplyRefusal[] = [];
  // The root marker alone is not enough: a package-only app build after a root
  // build rewrites dist and removes the app's own stamp. Then it is rebuilt.
  const alreadyBuilt = at.head === targetCommit && attestation.state === "attested"
    && attestation.commit === targetCommit && attestation.sourceState === "clean"
    && appBuildStampRefusal(at.cliPath, { commit: targetCommit }) === undefined;
  // Same rule as the update check: only shallow boundaries reachable from the
  // checkout, the target or the attested build make the history incomplete.
  if (await hasIncompleteHistory(git, checkout, attestation, [targetCommit, at.head])) {
    refusals.push(refusal("checkout-shallow", "The checkout's history is incomplete (shallow) between it and the target; fetch its full history (`git fetch --unshallow`) first."));
  }
  if (await hasSubmodules(git, checkout, targetCommit)) {
    refusals.push(refusal("checkout-unsupported-layout", "The target commit contains submodules (.gitmodules); apply does not update submodules."));
  }
  // A restart-only update (already built) runs no build, so it needs no pnpm.
  const pinned = alreadyBuilt ? undefined : await pnpmPinAt(git, checkout, targetCommit);
  if (!alreadyBuilt && pinned === undefined) refusals.push(refusal("tool-unavailable", PNPM_PIN_MISSING));
  return { refusals, alreadyBuilt, ...(pinned === undefined ? {} : { pin: pinned }) };
}

/**
 * Resolve the owner's agent names against the strict roster. A name matches
 * an exact label, the label without its `com.mono-agent.` prefix, or the
 * folder name without the hash suffix; it must match exactly one owned agent.
 * A selected agent that is owned but not loaded is accepted (the cutover
 * journals it `not-running`); one managed by another install is refused.
 */
export function resolveApplySelection(request: ApplySelectionRequest, roster: ApplyRoster): ApplySelection | ApplyRefusal {
  if (request.agents === "all") return { agents: "all", console: request.console };
  const owned = [...roster.cohort.filter((service) => service.kind === "agent").map((service) => service.label), ...roster.notRunning];
  const names = (label: string): readonly string[] => {
    const suffix = label.replace(/^com\.mono-agent\./u, "");
    return [label, suffix, suffix.replace(/-[0-9a-f]{8}$/u, "")];
  };
  const labels: string[] = [];
  for (const name of request.agents) {
    const matches = owned.filter((label) => names(label).includes(name));
    if (matches.length === 1) {
      if (!labels.includes(matches[0]!)) labels.push(matches[0]!);
      continue;
    }
    const elsewhere = roster.managedElsewhere.filter((label) => names(label).includes(name));
    return refusal("selection-invalid", matches.length > 1
      ? `The agent name \`${name}\` matches more than one agent; use one of the full labels.`
      : elsewhere.length > 0
        ? `The agent \`${name}\` is managed by another mono-agent install; update it from that install.`
        : `No agent managed by this install is named \`${name}\`; see \`mono-agent update status\`.`,
    matches.length > 1 ? matches : elsewhere);
  }
  if (labels.length === 0 && !request.console) return refusal("selection-invalid", "Select at least one agent or the console.");
  return { agents: labels.sort(), console: request.console };
}

/** A served or manifest build: commit and source provenance are what "on target" compares. */
export interface RunningBuildEvidence {
  readonly version?: string;
  readonly commit?: string;
  readonly sourceState?: string;
}

/** One service as the inventory reports it (label from the CLI-only detail). */
export interface ForecastInput {
  readonly label: string;
  readonly kind: "agent" | "web-console";
  readonly ownership: UpdateInventory["services"][number]["ownership"];
  readonly loaded: boolean | null;
  readonly runningBuild: UpdateInventory["services"][number]["runningBuild"];
}

export type ServiceForecastState = "will-restart" | "on-target" | "not-running" | "managed-elsewhere";

export interface ServiceForecast {
  readonly label: string;
  readonly kind: "agent" | "web-console";
  readonly forecast: ServiceForecastState;
}

/**
 * What `mono-agent update` would do to each service for a target commit:
 * agents (sorted by label) then the console. On target needs the target
 * commit AND clean source provenance, from the agent's manifest (the
 * machine-wide registry, else its own registry via `agentBuild`) or the
 * console's served build. `retry` agents (left stopped by an earlier failed
 * update) restart even when not loaded. The same function feeds the apply
 * forecast and the read-only `update status` plan view.
 */
export async function forecastServices(input: {
  readonly targetCommit: string;
  /** Stable: the release version the target declares; a service on the commit but another version is not on target. */
  readonly targetVersion?: string;
  readonly services: readonly ForecastInput[];
  readonly include?: (service: ForecastInput) => boolean;
  readonly retry?: readonly string[];
  readonly agentBuild?: (label: string) => Promise<RunningBuildEvidence | undefined>;
  readonly consoleBuild?: () => Promise<RunningBuildEvidence | undefined>;
}): Promise<readonly ServiceForecast[]> {
  const ordered = [
    ...input.services.filter((service) => service.kind === "agent").sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0)),
    ...input.services.filter((service) => service.kind === "web-console"),
  ];
  const out: ServiceForecast[] = [];
  for (const service of ordered) {
    if (service.ownership === "unknown" || (input.include !== undefined && !input.include(service))) continue;
    const entry = (forecast: ServiceForecastState): void => { out.push({ label: service.label, kind: service.kind, forecast }); };
    if (service.ownership === "managed-elsewhere") { entry("managed-elsewhere"); continue; }
    if (service.loaded !== true) { entry(input.retry?.includes(service.label) === true ? "will-restart" : "not-running"); continue; }
    let build: RunningBuildEvidence | undefined = service.runningBuild.state === "known" ? service.runningBuild : undefined;
    if (build === undefined) {
      build = await (service.kind === "web-console" ? input.consoleBuild?.() : input.agentBuild?.(service.label))?.catch(() => undefined);
    }
    // The same rule as the cutover's isTargetBuild: commit, clean source and (stable) version.
    entry(build?.commit === input.targetCommit && build.sourceState === "clean"
      && (input.targetVersion === undefined || build.version === input.targetVersion) ? "on-target" : "will-restart");
  }
  return out;
}

async function restartForecast(plan: ApplyPlan, services: readonly ForecastInput[], input: ApplyPreflightInput): Promise<ApplyRestartForecast> {
  const selected = new Set(selectedCutoverServices(plan).map((service) => service.label));
  const retry = selectedApplyRetryLabels(plan);
  const forecast = await forecastServices({
    targetCommit: plan.targetCommit,
    ...(plan.targetVersion === undefined ? {} : { targetVersion: plan.targetVersion }),
    services,
    include: (service) => service.ownership === "owned" && (selected.has(service.label) || retry.includes(service.label)),
    retry,
    ...(input.agentBuild === undefined ? {} : { agentBuild: input.agentBuild }),
    ...(input.consoleBuild === undefined ? {} : { consoleBuild: input.consoleBuild }),
  });
  return {
    restart: forecast.filter((entry) => entry.forecast === "will-restart").map((entry) => entry.label),
    onTarget: forecast.filter((entry) => entry.forecast === "on-target").map((entry) => entry.label),
  };
}

/** The roster lists a plan pins; the runner re-derives and compares them at the hold. */
export interface ApplyRoster {
  readonly cohort: readonly ApplyPlanService[];
  readonly managedElsewhere: readonly string[];
  readonly notRunning: readonly string[];
}

/**
 * Cohort policy. Guard capability is required only of LOADED helpers: an
 * owned agent with no loaded job is excluded (it uses the new build when it
 * starts); a loaded main job without a loaded helper is included (there is
 * no helper to protect against); a loaded helper whose capability is false
 * or unreadable is a refusal. The console is always included.
 */
export function applyRosterFromInventory(inventory: UpdateInventory): { readonly roster: ApplyRoster; readonly refusals: readonly ApplyRefusal[] } {
  const cohort: ApplyPlanService[] = [];
  const managedElsewhere: string[] = [];
  const notRunning: string[] = [];
  const notCapable: string[] = [];
  const capabilityUnknown: string[] = [];
  inventory.services.forEach((service, index) => {
    const detail = inventory.details[index]!;
    if (service.ownership === "managed-elsewhere") { managedElsewhere.push(detail.label); return; }
    if (service.kind !== "agent") {
      cohort.push({ id: service.id, kind: service.kind, label: detail.label, helperSourceGuard: null });
      return;
    }
    const helperLoaded = detail.helperLoaded === true;
    if (!helperLoaded && service.loaded === false) { notRunning.push(detail.label); return; }
    if (!helperLoaded) {
      cohort.push({ id: service.id, kind: "agent", label: detail.label, helperSourceGuard: null });
      return;
    }
    const guard = detail.helperSourceGuard ?? null;
    if (guard === false) notCapable.push(detail.label);
    else if (guard === null) capabilityUnknown.push(detail.label);
    else cohort.push({ id: service.id, kind: "agent", label: detail.label, helperSourceGuard: true });
  });
  const refusals: ApplyRefusal[] = [];
  if (notCapable.length > 0) {
    refusals.push(refusal("helper-not-guard-capable",
      "These agents' recovery helpers predate the build guard; restart each once with `mono-agent restart` (from its folder), then retry.", notCapable));
  }
  if (capabilityUnknown.length > 0) {
    refusals.push(refusal("helper-capability-unknown",
      "The loaded recovery helper of these agents could not be verified; retry once, and if it persists, restart each with `mono-agent restart` from its folder using the CLI that controls it.", capabilityUnknown));
  }
  return { roster: { cohort, managedElsewhere, notRunning }, refusals };
}

export const MAIN_REF = "refs/heads/main";

export type CheckoutRef = { readonly kind: "branch"; readonly ref: string } | { readonly kind: "detached" };

export interface CheckoutState {
  readonly refusals: ApplyRefusal[];
  readonly head?: string;
  /** Full symbolic ref, or a real detach; absent when the probe failed (a refusal says so). */
  readonly ref?: CheckoutRef;
  readonly identity?: ApplyCheckoutIdentity;
}

/**
 * Read-only checkout inspection shared by the preflight and the runner's
 * re-proofs. Unsupported layouts (custom content filters, sparse checkout,
 * submodules) are refused BEFORE `git status` runs, so status can never
 * launch a configured filter.
 */
export async function inspectCheckout(git: GitRunner, checkout: string): Promise<CheckoutState> {
  const refusals: ApplyRefusal[] = [];
  // The runner's re-proofs too: under the fixture seam the checkout must stay inside the fixture.
  const outsideFixture = await fixtureCheckoutRefusal(git, checkout);
  if (outsideFixture !== undefined) refusals.push(refusal("not-a-source-checkout", outsideFixture));
  const gitDir = await git(["rev-parse", "--absolute-git-dir"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 4_096 });
  const dir = gitDir.code === 0 ? gitDir.stdout.trim() : "";
  if (!isAbsolute(dir)) {
    refusals.push(refusal("git-operation-in-progress", "The checkout's git directory could not be resolved."));
  } else {
    for (const [name, description] of IN_PROGRESS_MARKERS) {
      if (await present(join(dir, name))) {
        refusals.push(refusal("git-operation-in-progress", `The checkout has ${description} in progress; finish or abort it first.`));
      }
    }
  }
  const layout = await unsupportedLayout(git, checkout);
  refusals.push(...layout);
  if (layout.length === 0) {
    const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], {
      cwd: checkout, timeoutMs: 60_000, maxOutputBytes: 64 * 1024,
    });
    if (status.code !== 0 || status.truncated) {
      refusals.push(refusal("checkout-dirty", "The checkout's status could not be read."));
    } else if (status.stdout.trim().length > 0) {
      refusals.push(refusal("checkout-dirty", "The checkout has uncommitted or untracked changes; commit, stash or remove them first (ignored files are fine)."));
    }
  }
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  const headCommit = head.code === 0 && /^[0-9a-f]{40,64}$/u.test(head.stdout.trim()) ? head.stdout.trim() : undefined;
  if (headCommit === undefined) refusals.push(refusal("target-unresolved", "The checkout's HEAD does not resolve to a commit."));
  const symbolic = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  let ref: CheckoutRef | undefined;
  // Exit 0: on a branch (full ref name); exit 1: HEAD is detached; anything else: unknown.
  if (symbolic.code === 0 && /^refs\/heads\/\S+$/u.test(symbolic.stdout.trim())) ref = { kind: "branch", ref: symbolic.stdout.trim() };
  else if (symbolic.code === 1 && !symbolic.timedOut) ref = { kind: "detached" };
  else refusals.push(refusal("target-unresolved", "The checkout's branch could not be read."));
  let identity: ApplyCheckoutIdentity | undefined;
  if (isAbsolute(dir)) {
    try {
      const [root, gitDirStats] = await Promise.all([lstat(checkout, { bigint: true }), lstat(dir, { bigint: true })]);
      identity = { root: `${String(root.dev)}:${String(root.ino)}`, gitDir: `${String(gitDirStats.dev)}:${String(gitDirStats.ino)}` };
    } catch {
      refusals.push(refusal("target-unresolved", "The checkout's directory identity could not be read."));
    }
  }
  return {
    refusals,
    ...(headCommit === undefined ? {} : { head: headCommit }),
    ...(ref === undefined ? {} : { ref }),
    ...(identity === undefined ? {} : { identity }),
  };
}

async function unsupportedLayout(git: GitRunner, checkout: string): Promise<ApplyRefusal[]> {
  const refusals: ApplyRefusal[] = [];
  // Global and system config are disabled for every child (gitChildEnvironment); this reads local/worktree config.
  const filters = await git(["config", "--get-regexp", "^filter\\..+\\.(clean|smudge|process)$"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 16 * 1024 });
  // Exit 1 is git's "no such key"; anything else (a match, or a failure) refuses.
  if (filters.code !== 1 || filters.timedOut) {
    refusals.push(refusal("checkout-unsupported-layout", filters.code === 0
      ? "The checkout's git config defines a content filter (filter.*.clean, smudge or process); apply never runs custom filters. Remove it first."
      : "The checkout's git configuration could not be read."));
  }
  const sparse = await git(["config", "--type=bool", "--get", "core.sparseCheckout"], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 64 });
  if (sparse.code === 0 && sparse.stdout.trim() === "true") {
    refusals.push(refusal("checkout-unsupported-layout", "The checkout uses sparse checkout; apply needs a full working tree."));
  }
  if (await hasSubmodules(git, checkout, "HEAD")) {
    refusals.push(refusal("checkout-unsupported-layout", "The checkout contains submodules (.gitmodules); apply does not update submodules."));
  }
  return refusals;
}

async function hasSubmodules(git: GitRunner, checkout: string, revision: string): Promise<boolean> {
  const probe = await git(["cat-file", "-e", "--end-of-options", `${revision}:.gitmodules`], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  return probe.code === 0;
}

/** Fixed guidance when the target pins no exact release pnpm (a prerelease or range is not accepted). */
export const PNPM_PIN_MISSING = "The target commit does not pin an exact release pnpm version (root package.json packageManager `pnpm@X.Y.Z`, optionally `+sha512.<hash>`); the updater builds only with such a pin.";

/** `packageManager: pnpm@X.Y.Z[+sha512.<hex>]` of the root package.json at an exact commit. */
export async function pnpmPinAt(git: GitRunner, checkout: string, commit: string): Promise<PnpmPin | undefined> {
  const shown = await git(["show", "--no-color", "--end-of-options", `${commit}:package.json`], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 256 * 1024 });
  if (shown.code !== 0 || shown.truncated) return undefined;
  try {
    return parsePnpmPackageManager((JSON.parse(shown.stdout) as { packageManager?: unknown }).packageManager);
  } catch {
    return undefined;
  }
}

function shortRef(ref: string): string {
  return ref.replace(/^refs\/heads\//u, "");
}

type TargetResult =
  | {
    readonly commit: string;
    readonly version?: string;
    /** Managed-clone reattach only: local `main` before the move (null: none). */
    readonly reattachFrom?: string | null;
  }
  | { readonly refusals: ApplyRefusal[] };

async function resolveTarget(
  input: ApplyPreflightInput,
  git: GitRunner,
  checkout: string,
  channel: "stable" | "nightly",
  trusted: readonly string[],
  registry: string,
  state: CheckoutState,
  reattach = false,
): Promise<TargetResult> {
  const head = state.head!;
  const upstream = input.upstream ?? await resolveApprovedUpstream(git, checkout, trusted);
  if (upstream.kind === "refused") return { refusals: [refusal("upstream-untrusted", `${upstream.detail} Nothing was fetched.`)] };
  try {
    await fetchPrivateRef(git, checkout, upstream.endpoint, "refs/heads/main", APPLY_MAIN_REF, "origin/main");
    const mainCommit = await resolveCommit(git, checkout, APPLY_MAIN_REF, "origin/main");
    if (channel === "nightly" && reattach) return await reattachTarget(git, checkout, upstream.endpoint, state, head, mainCommit);
    if (channel === "nightly") {
      const forward = await fastForwards(git, checkout, head, mainCommit);
      return forward === true ? { commit: mainCommit } : { refusals: [nightlyForwardRefusal(forward)] };
    }
    const headVersion = await packageVersionAt(git, checkout, head);
    const startRefusal = await stableStartingPoint(git, checkout, upstream.endpoint, state, head, headVersion);
    if (startRefusal !== undefined) return { refusals: [startRefusal] };
    let version: unknown;
    try {
      version = await input.env.metadata.latestVersion({ registry, packageName: APP_PACKAGE_NAME });
    } catch {
      return { refusals: [refusal("target-unresolved", "The npm registry could not be read for the latest stable version.")] };
    }
    if (!isExactSemver(version)) return { refusals: [refusal("target-unresolved", "The npm registry returned no valid `latest` version.")] };
    const tag = `v${version}`;
    await fetchPrivateRef(git, checkout, upstream.endpoint, `refs/tags/${tag}`, APPLY_STABLE_REF, tag);
    // Peel once; from here only the SHA is used (the private ref may be replaced by a later fetch).
    const tagCommit = await resolveCommit(git, checkout, APPLY_STABLE_REF, tag);
    const refusals: ApplyRefusal[] = [];
    const onMain = await isAncestor(git, checkout, tagCommit, mainCommit);
    if (onMain !== true) {
      refusals.push(refusal(onMain === false ? "stable-tag-not-on-main" : "target-unresolved",
        onMain === false ? `The upstream tag ${tag} is not on the trusted main history; refusing it.` : `Could not prove that ${tag} is on the trusted main history.`));
    }
    const tagVersion = await packageVersionAt(git, checkout, tagCommit);
    if (tagVersion !== version) {
      refusals.push(refusal("stable-tag-version-mismatch", `The upstream tag ${tag} does not declare @mono-agent/app ${version}.`));
    }
    const forward = head === tagCommit ? true : await isAncestor(git, checkout, head, tagCommit);
    if (forward !== true || headVersion === undefined || compareSemver(version, headVersion) < 0) {
      refusals.push(refusal(forward === undefined || headVersion === undefined ? "target-unresolved" : "stable-downgrade",
        forward === undefined || headVersion === undefined
          ? `Could not prove that ${tag} moves the checkout forward.`
          : `${tag} is not ahead of the checkout (that would be a downgrade or a sideways move); nothing to apply.`));
    }
    return refusals.length > 0 ? { refusals } : { commit: tagCommit, version };
  } catch (error) {
    if (error instanceof UpdateCheckFailure) return { refusals: [refusal("target-unresolved", error.message)] };
    throw error;
  }
}

/**
 * Managed clone only: nightly from a detached HEAD. HEAD must be the
 * approved upstream's release for the version it declares (exactly the
 * state a stable apply leaves). Local `main` must be absent or a plain
 * branch (never a symbolic ref), the clone must be its only worktree, both
 * HEAD and local `main` (when it exists) must fast-forward to the pinned
 * upstream `main`, and the target must not declare a lower app version than
 * HEAD. Under the build lock the runner re-proves all of that (with `main`
 * still at `from`) and attaches in one step at the pinned SHA.
 */
async function reattachTarget(
  git: GitRunner,
  checkout: string,
  endpoint: Parameters<typeof fetchPrivateRef>[2],
  state: CheckoutState,
  head: string,
  mainCommit: string,
): Promise<TargetResult> {
  const layout = await reattachLayout(git, checkout);
  if ("refusal" in layout) return { refusals: [layout.refusal] };
  const { from } = layout;
  const headVersion = await packageVersionAt(git, checkout, head);
  const released = await stableStartingPoint(git, checkout, endpoint, state, head, headVersion);
  // Its own cause (no version, not the release, or the tag could not be fetched) stays visible.
  if (released !== undefined) return { refusals: [released] };
  for (const [commit, what] of [[head, "the detached release"], ...(from === null ? [] : [[from, "local `main`"]])] as const) {
    const forward = await fastForwards(git, checkout, commit, mainCommit);
    if (forward !== true) return { refusals: [reattachForwardRefusal(forward, what)] };
  }
  const versions = reattachVersionRefusal(headVersion, await packageVersionAt(git, checkout, mainCommit));
  if (versions !== undefined) return { refusals: [versions] };
  return { commit: mainCommit, reattachFrom: from };
}

/**
 * The managed clone's local reattach layout, read-only and without the
 * upstream: local `main` absent or a plain branch (never a symbolic ref), and
 * the clone its only worktree. `from` is local `main` (null when absent).
 * Shared by admission and `update status`.
 */
async function reattachLayout(git: GitRunner, checkout: string): Promise<{ readonly from: string | null } | { readonly refusal: ApplyRefusal }> {
  const symbolic = await git(["symbolic-ref", "--quiet", MAIN_REF], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  if (symbolic.code !== 1 || symbolic.timedOut) {
    return { refusal: refusal("checkout-unsupported-layout", symbolic.code === 0
      ? "Local `main` is a symbolic ref; the managed clone reattaches only to a plain `main` branch."
      : "Whether local `main` is a symbolic ref could not be read.") };
  }
  const local = await git(["rev-parse", "--verify", "--quiet", `${MAIN_REF}^{commit}`], { cwd: checkout, timeoutMs: LOCAL_TIMEOUT_MS, maxOutputBytes: 1_024 });
  const from = local.code === 0 && /^[0-9a-f]{40,64}$/u.test(local.stdout.trim()) ? local.stdout.trim()
    : local.code === 1 && !local.timedOut ? null : undefined;
  if (from === undefined) return { refusal: refusal("target-unresolved", "The checkout's local `main` could not be read.") };
  const worktrees = await managedCloneWorktreeRefusal(git, checkout);
  if (worktrees !== undefined) return { refusal: refusal("checkout-unsupported-layout", `${worktrees.charAt(0).toUpperCase()}${worktrees.slice(1)}.`) };
  return { from };
}

/** The reattach target must declare a readable app version no lower than the detached release's. */
export function reattachVersionRefusal(current: string | undefined, target: string | undefined): ApplyRefusal | undefined {
  if (current === undefined || target === undefined) {
    return refusal("target-unresolved", "The app version of the detached release or of the nightly target could not be read.");
  }
  return compareSemver(target, current) < 0
    ? refusal("version-downgrade", `Nightly \`main\` declares @mono-agent/app ${target}, lower than the detached release ${current}; nothing to apply.`)
    : undefined;
}

/**
 * Stable starts from local `main` or from a detached HEAD that IS the
 * approved upstream's release for the version the checkout declares (the
 * state a previous stable apply leaves). The manifest only names which tag
 * to fetch; identity is the peeled upstream tag SHA equalling HEAD. Local
 * tags are never trusted for this.
 */
async function stableStartingPoint(
  git: GitRunner,
  checkout: string,
  endpoint: Parameters<typeof fetchPrivateRef>[2],
  state: CheckoutState,
  head: string,
  headVersion: string | undefined,
): Promise<ApplyRefusal | undefined> {
  const ref = state.ref!;
  if (ref.kind === "branch") return stableBranchRefusal(ref);
  if (headVersion === undefined) {
    return refusal("checkout-not-at-release", "The detached checkout declares no @mono-agent/app version, so it cannot be a release; check out `main` first.");
  }
  const tag = `v${headVersion}`;
  try {
    await fetchPrivateRef(git, checkout, endpoint, `refs/tags/${tag}`, APPLY_RELEASE_REF, tag);
    const released = await resolveCommit(git, checkout, APPLY_RELEASE_REF, tag);
    return released === head ? undefined : refusal("checkout-not-at-release",
      `The detached checkout is not the upstream release ${tag}; check out \`main\` or that exact release first.`);
  } catch (error) {
    if (error instanceof UpdateCheckFailure) {
      return refusal("checkout-not-at-release", `The detached checkout could not be matched to the upstream release ${tag} (${error.message}).`);
    }
    throw error;
  }
}

/** Stable starts from `main` (or a detached release, proven against the upstream tag by admission). */
function stableBranchRefusal(ref: NonNullable<CheckoutState["ref"]>): ApplyRefusal | undefined {
  return ref.kind !== "branch" || ref.ref === MAIN_REF ? undefined : refusal("checkout-not-at-release",
    `Stable applies start from \`main\` or a detached release; the checkout is on \`${shortRef(ref.ref)}\`. Check out \`main\` first.`);
}

/** `from` is the target or its ancestor; undefined when git could not tell. */
async function fastForwards(git: GitRunner, checkout: string, from: string, to: string): Promise<boolean | undefined> {
  return from === to ? true : await isAncestor(git, checkout, from, to);
}

function nightlyForwardRefusal(forward: false | undefined): ApplyRefusal {
  return refusal(forward === false ? "not-fast-forward" : "target-unresolved", forward === false
    ? "Local `main` is not an ancestor of the upstream `main` (it has local commits or diverged); nightly applies only fast-forward."
    : "Could not prove that upstream `main` fast-forwards the checkout.");
}

function reattachForwardRefusal(forward: false | undefined, what: string): ApplyRefusal {
  return refusal(forward === false ? "not-fast-forward" : "target-unresolved", forward === false
    ? `Upstream \`main\` does not fast-forward ${what}; nightly applies only fast-forward.`
    : `Could not prove that upstream \`main\` fast-forwards ${what}.`);
}

/**
 * Status only, read-only (no fetch): the local starting-point and ancestry
 * rules admission applies, evaluated against the checked target already in
 * the checkout. Stable's branch rule needs no target. What git cannot tell
 * here is left to admission, which fetches and re-proves everything.
 */
export async function localTargetRefusals(
  git: GitRunner,
  checkout: string,
  context: { readonly channel: UpdateChannel; readonly state: CheckoutState; readonly reattach: boolean; readonly targetCommit?: string },
): Promise<readonly ApplyRefusal[]> {
  const { channel, state, targetCommit } = context;
  const head = state.head;
  if (head === undefined || state.ref === undefined) return [];
  if (channel === "stable") {
    const start = stableBranchRefusal(state.ref);
    if (start !== undefined) return [start];
    // A stable target behind the checkout is a downgrade or sideways move.
    if (targetCommit === undefined || await fastForwards(git, checkout, head, targetCommit) !== false) return [];
    return [refusal("stable-downgrade", "The checked release is not ahead of the checkout (that would be a downgrade or a sideways move); nothing to apply.")];
  }
  if (!context.reattach) {
    // Off `main` is the host checks' own refusal.
    if (targetCommit === undefined || state.ref.kind !== "branch" || state.ref.ref !== MAIN_REF) return [];
    return await fastForwards(git, checkout, head, targetCommit) === false ? [nightlyForwardRefusal(false)] : [];
  }
  // The managed clone's reattach layout needs no target: a plain local `main` and no other worktree.
  const layout = await reattachLayout(git, checkout);
  if ("refusal" in layout) return [layout.refusal];
  if (targetCommit === undefined) return [];
  for (const [commit, what] of [[head, "the detached release"], ...(layout.from === null ? [] : [[layout.from, "local `main`"]])] as const) {
    if (await fastForwards(git, checkout, commit, targetCommit) === false) return [reattachForwardRefusal(false, what)];
  }
  return [];
}

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { return (error as { code?: unknown }).code !== "ENOENT"; }
}

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

/** Read-only: `launchctl managername` answers "Aqua" inside a logged-in GUI session. */
export async function defaultGuiDomain(): Promise<boolean> {
  const { runBoundedProcess } = await import("./bounded-process.js");
  const printed = await runBoundedProcess("/bin/launchctl", ["managername"], {
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, timeoutMs: 5_000, maxOutputBytes: 256,
  });
  return printed.code === 0 && printed.stdout.trim() === "Aqua";
}

async function defaultFreeBytes(path: string): Promise<{ readonly device: string; readonly free: number }> {
  const [stats, details] = await Promise.all([statfs(path), lstat(path)]);
  return { device: String(details.dev), free: stats.bavail * stats.bsize };
}

/**
 * The tools the build children run: this process's Node (the same binary
 * services were installed with, resolved to its real path), the trusted git
 * and — for a build — the pnpm selected for the TARGET's pin
 * (pnpm-toolchain.ts): a compatible host pnpm at a fixed location, else the
 * updater's private copy of exactly the pin, which the runner installs when
 * it is missing. Read-only: this never installs or downloads anything.
 */
export async function defaultResolveTools(_checkout: string, pin: PnpmPin | undefined, homeDir: string): Promise<ResolvedApplyTools | ApplyRefusal> {
  const node = await realpath(process.execPath).catch(() => undefined);
  const { resolveGitExecutable } = await import("./git.js");
  const gitCandidate = await resolveGitExecutable();
  const git = gitCandidate === undefined ? undefined : await realpath(gitCandidate).catch(() => undefined);
  if (node === undefined || git === undefined) return refusal("tool-unavailable", "Node or git could not be resolved to a trusted absolute path.");
  return pin === undefined ? restartOnlyTools(node, git) : await resolvePlanTools(pin, { node, git, paths: updatePaths(homeDir) });
}

/** Plan tools for a pin from a read-only pnpm selection (tests inject the probe and fixture scope). */
export async function resolvePlanTools(
  pin: PnpmPin,
  context: { readonly node: string; readonly git: string; readonly paths: ReturnType<typeof updatePaths>; readonly probe?: HostPnpmProbe; readonly fixtureHome?: string | null },
): Promise<ResolvedApplyTools | ApplyRefusal> {
  const { node, git } = context;
  const selected = await selectPnpm(pin, context);
  if ("code" in selected) return selected;
  if (selected.kind === "host") {
    return { node, git, pnpmVersion: pin.version, pnpm: selected.argv, pnpmForecast: { source: "host", version: selected.version } };
  }
  // The private copy is named by its directory (the pin's version and sha512):
  // the runner revalidates or installs it and runs its entrypoint.
  return {
    node, git, pnpmVersion: pin.version, pnpm: [node, privatePnpmDirectory(context.paths, { version: pin.version, sha512: selected.sha512 })],
    pnpmForecast: { source: selected.kind === "private" ? "private" : "install", version: pin.version },
  };
}
