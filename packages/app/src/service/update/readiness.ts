import { realpath } from "node:fs/promises";
import process from "node:process";

import { readUpdateHoldRecord } from "./apply-hold.js";
import { readApplyJournal } from "./apply-journal.js";
import { collectApplyHostChecks, defaultGuiDomain, localTargetRefusals, targetLayoutChecks } from "./apply-preflight.js";
import type { ApplyPreflightInput, ApplyRefusal, PnpmForecast, StrictInventoryOutcome } from "./apply-preflight.js";
import { isProvenEnded, probeLaunchdLabelStrict, UPDATER_LAUNCHD_LABEL } from "./apply-updater.js";
import { resolveGitExecutable } from "./git.js";
import { collectHandoffHostChecks } from "./handoff-preflight.js";
import type { HostUpdateEnvironment } from "./host-update.js";
import type { DetectedInstall } from "./install.js";
import { updatePaths } from "./policy.js";
import { forecastPnpm } from "./pnpm-toolchain.js";
import type { PnpmPin, PnpmReadiness, PnpmRefusal } from "./pnpm-toolchain.js";
import type { UpdateChannel } from "./types.js";

/**
 * Readiness for `update status` and the console: the same bounded,
 * read-only admission checks `mono-agent update` makes before it starts,
 * reported all together. The assessment never fetches, downloads, writes,
 * takes a lock or runs a build tool (pnpm's version comes from static
 * evidence); admission and the runner stay authoritative (they re-prove
 * everything under their locks), and status cannot prove future registry
 * access, build success or a racing change on the host.
 */

/** Test seams (production: the same defaults admission uses, and a static pnpm forecast). */
export interface ReadinessOptions {
  readonly guiDomain?: () => Promise<boolean>;
  readonly freeBytes?: ApplyPreflightInput["freeBytes"];
  /** Which pnpm the build for a pin would run, from static evidence (default: {@link forecastPnpm} for this Node). */
  readonly forecastPnpm?: (pin: PnpmPin, homeDir: string) => Promise<PnpmReadiness | PnpmRefusal>;
}

export interface ReadinessAssessment {
  /** Every independent blocker, in admission's order. */
  readonly blockers: readonly ApplyRefusal[];
  /** In place: which pnpm the build would run (host, verified private copy, or one the updater will install). */
  readonly buildTool?: PnpmForecast;
  /** What is verified only once the update or move runs (fixed, path-free). */
  readonly unverified?: readonly string[];
}

/**
 * One assessment and what it was made for. A later snapshot may reuse it
 * only for the same mode and target; admission never does.
 */
export interface ReadinessSnapshot {
  readonly mode: "update" | "first-move";
  readonly targetCommit?: string;
  /** The mode, target and inputs (install, build, channel, trust) it was made for; reuse needs the same key. */
  readonly key: string;
  readonly checkedAt: string;
  readonly assessment: ReadinessAssessment;
}

/** What `readHostUpdateStatus` does about readiness. */
export interface ReadinessRequest extends ReadinessOptions {
  /** Reuse this earlier assessment instead of assessing (a cheap snapshot); it applies only to the same mode and target. */
  readonly reuse?: ReadinessSnapshot;
  /** An assessment for this is in flight elsewhere: do not assess; withhold the offer as pending. */
  readonly pending?: true;
  /** Receives the snapshot the report used (fresh or reused; undefined when none applies), and whether `reuse` no longer matched. */
  readonly observe?: (snapshot: ReadinessSnapshot | undefined, rejected: boolean) => void;
}

/** In place, a host pnpm whose version only running it can tell (a wrapper or a compiled binary). */
export const HOST_PNPM_UNVERIFIED = "The pnpm on this host is checked when the update runs (its version is known only by running it).";

/** What a first move can verify only after it starts (the clone does not exist before). */
export const FIRST_MOVE_UNVERIFIED: readonly string[] = [
  "The pnpm the target pins, and whether a compatible host pnpm exists or the updater must install it (known only after cloning).",
  "The target's history against the installed release (verified when the move starts).",
  "Access to the npm registry for the target's dependencies (and pnpm, when it must be installed).",
  "That the target installs and builds on this host.",
];

/**
 * In-place readiness: the host checks, the local starting-point and
 * ancestry rules, then (for a checked target that is already in the
 * checkout) its layout and the pnpm it pins. The status channel stands in
 * for an absent policy (admission enrolls the default).
 */
export async function assessInPlaceReadiness(
  env: HostUpdateEnvironment,
  context: { readonly strictInventory: StrictInventoryOutcome; readonly channel: UpdateChannel; readonly targetCommit?: string },
  options: ReadinessOptions = {},
): Promise<ReadinessAssessment> {
  const input: ApplyPreflightInput = {
    env, operationId: "op-status-readiness",
    ...(options.guiDomain === undefined ? {} : { guiDomain: options.guiDomain }),
    ...(options.freeBytes === undefined ? {} : { freeBytes: options.freeBytes }),
  };
  const host = await collectApplyHostChecks(input, {
    strictInventory: context.strictInventory, reconcilable: await reconcilable(env), defaultChannel: context.channel,
  });
  // Enrollment is status's own concern (an absent policy is enrolled by admission; a mismatch is reported apart).
  const blockers = host.refusals.filter((refusal) => refusal.code !== "policy-not-enrolled" && refusal.code !== "policy-mismatch");
  if (host.kind === "early") return { blockers };
  const { git, state } = host;
  if (git === undefined || state?.head === undefined) return { blockers };
  const present = context.targetCommit !== undefined && await commitPresent(git, host.checkout, context.targetCommit);
  blockers.push(...await localTargetRefusals(git, host.checkout, {
    channel: host.channel, state, reattach: host.reattach, ...(present ? { targetCommit: context.targetCommit } : {}),
  }));
  if (!present) return { blockers };
  const layout = await targetLayoutChecks({
    git, checkout: host.checkout, head: state.head, attestation: host.attestation, cliPath: host.install.cliPath, homeDir: env.homeDir,
  }, context.targetCommit!);
  blockers.push(...layout.refusals);
  if (layout.alreadyBuilt || layout.pin === undefined) return { blockers };
  const pnpm = await (options.forecastPnpm ?? defaultForecastPnpm)(layout.pin, env.homeDir);
  if ("code" in pnpm) return { blockers: [...blockers, pnpm] };
  if (pnpm.kind === "host-unverified") return { blockers, unverified: [HOST_PNPM_UNVERIFIED] };
  return { blockers, buildTool: { source: pnpm.kind, version: pnpm.version } };
}

/** Static: the real Node the build would run on, then the forecast for its fixed host locations and the private copy. */
async function defaultForecastPnpm(pin: PnpmPin, homeDir: string): Promise<PnpmReadiness | PnpmRefusal> {
  const node = await realpath(process.execPath).catch(() => undefined);
  if (node === undefined) return { code: "tool-unavailable", message: "Node could not be resolved to a trusted absolute path." };
  return await forecastPnpm(pin, { node, paths: updatePaths(homeDir) });
}

/**
 * First-move readiness (an npm host on nightly): the cheap host checks the
 * move's admission makes. The move is then offered as a candidate; what the
 * clone alone can tell is listed as unverified, and a preparation failure
 * leaves the clone location free for a clean retry.
 */
export async function assessFirstMoveReadiness(
  env: HostUpdateEnvironment,
  install: DetectedInstall,
  context: {
    readonly strictInventory: StrictInventoryOutcome;
    /**
     * An ended pre-cutover move whose reservation admission provably retires:
     * its unfinished journal is reconciled by the move's admission, so it is
     * not "another update still running". Independent of hold suppression.
     */
    readonly reconciledMove?: string;
  },
  options: ReadinessOptions = {},
): Promise<ReadinessAssessment> {
  const blockers: ApplyRefusal[] = [];
  if (!await (options.guiDomain ?? defaultGuiDomain)()) {
    blockers.push({ code: "no-gui-domain", message: "Run the move from your logged-in macOS session (the launchd GUI domain is not available)." });
  }
  const host = await collectHandoffHostChecks({ env, ...(options.freeBytes === undefined ? {} : { freeBytes: options.freeBytes }) }, install, {
    strictInventory: context.strictInventory, reconcilable: await reconcilable(env), readOnly: true,
    ...(context.reconciledMove === undefined ? {} : { reconciledMove: context.reconciledMove }),
  });
  blockers.push(...host.refusals);
  const node = await realpath(process.execPath).catch(() => undefined);
  const gitCandidate = env.git === undefined ? undefined : await resolveGitExecutable();
  const gitPath = gitCandidate === undefined ? undefined : await realpath(gitCandidate).catch(() => undefined);
  if (node === undefined || (env.git !== undefined && gitPath === undefined)) {
    blockers.push({ code: "tool-unavailable", message: "Node or git could not be resolved to a trusted absolute path." });
  }
  return { blockers, unverified: FIRST_MOVE_UNVERIFIED };
}

/**
 * The hold and unfinished journal an ended updater left are not reported
 * only when admission's reconciliation provably clears them: an in-place
 * operation's journal (a move's is reconciled by its own rules), a hold
 * absent or naming that same operation, and launchd proving the updater
 * ended. Anything else stays a blocker. One read-only probe, only when
 * something is pending.
 */
async function reconcilable(env: HostUpdateEnvironment): Promise<boolean> {
  const paths = updatePaths(env.homeDir);
  const [journal, hold] = await Promise.all([readApplyJournal(paths), readUpdateHoldRecord(paths)]);
  if (journal.kind !== "valid" || journal.journal.handoff !== undefined || journal.journal.state === "resumable") return false;
  if (hold.kind === "unreadable" || (hold.kind === "valid" && hold.hold.operationId !== journal.journal.operationId)) return false;
  const pending = journal.journal.state !== "terminal" || hold.kind === "valid";
  if (!pending) return false;
  try {
    const probe = await probeLaunchdLabelStrict(async (args) => await env.launchctl(args), UPDATER_LAUNCHD_LABEL, env.uid);
    return probe.state === "absent" || (probe.state === "loaded" && isProvenEnded(probe));
  } catch {
    return false;
  }
}

/** The checked target is already in the checkout's object store (the check fetched it); never fetches. */
async function commitPresent(git: NonNullable<HostUpdateEnvironment["git"]>, checkout: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{40,64}$/u.test(commit)) return false;
  const probe = await git(["cat-file", "-e", "--end-of-options", `${commit}^{commit}`], { cwd: checkout, timeoutMs: 15_000, maxOutputBytes: 1_024 });
  return probe.code === 0 && !probe.timedOut;
}
