import { realpath } from "node:fs/promises";
import process from "node:process";

import { readUpdateHoldRecord } from "./apply-hold.js";
import { readApplyJournal } from "./apply-journal.js";
import { collectApplyHostChecks, defaultGuiDomain, targetBuildChecks } from "./apply-preflight.js";
import type { ApplyPreflightInput, ApplyRefusal, PnpmForecast, StrictInventoryOutcome } from "./apply-preflight.js";
import { isProvenEnded, probeLaunchdLabelStrict, UPDATER_LAUNCHD_LABEL } from "./apply-updater.js";
import { resolveGitExecutable } from "./git.js";
import { collectHandoffHostChecks } from "./handoff-preflight.js";
import type { HostUpdateEnvironment } from "./host-update.js";
import type { DetectedInstall } from "./install.js";
import { updatePaths } from "./policy.js";
import type { UpdateChannel } from "./types.js";

/**
 * Readiness for `update status` and the console: the same bounded,
 * read-only admission checks `mono-agent update` makes before it starts,
 * reported all together. Status never fetches, downloads, writes or takes a
 * lock here; admission and the runner stay authoritative (they re-prove
 * everything under their locks), and status cannot prove future registry
 * access, build success or a racing change on the host.
 */

/** Test seams (production: the same defaults admission uses). */
export interface ReadinessOptions {
  readonly guiDomain?: () => Promise<boolean>;
  readonly freeBytes?: ApplyPreflightInput["freeBytes"];
  readonly resolveTools?: ApplyPreflightInput["resolveTools"];
}

export interface ReadinessAssessment {
  /** Every independent blocker, in admission's order. */
  readonly blockers: readonly ApplyRefusal[];
  /** In place: which pnpm the build would run (host, verified private copy, or one the updater will install). */
  readonly buildTool?: PnpmForecast;
  /** First move: what is verified only once the move runs (fixed, path-free). */
  readonly unverified?: readonly string[];
}

/** What a first move can verify only after it starts (the clone does not exist before). */
export const FIRST_MOVE_UNVERIFIED: readonly string[] = [
  "The pnpm the target pins, and whether a compatible host pnpm exists or the updater must install it (known only after cloning).",
  "The target's history against the installed release (verified when the move starts).",
  "Access to the npm registry for the target's dependencies (and pnpm, when it must be installed).",
  "That the target installs and builds on this host.",
];

/**
 * In-place readiness: the host checks, then (for a checked target that is
 * already in the checkout) its layout and the pnpm it pins. The status
 * channel stands in for an absent policy (admission enrolls the default).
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
    ...(options.resolveTools === undefined ? {} : { resolveTools: options.resolveTools }),
  };
  const host = await collectApplyHostChecks(input, {
    strictInventory: context.strictInventory, reconcilable: await reconcilable(env), defaultChannel: context.channel,
  });
  // Enrollment is status's own concern (an absent policy is enrolled by admission; a mismatch is reported apart).
  const blockers = host.refusals.filter((refusal) => refusal.code !== "policy-not-enrolled" && refusal.code !== "policy-mismatch");
  if (host.kind === "early") return { blockers };
  const { git, state } = host;
  if (context.targetCommit === undefined || git === undefined || state?.head === undefined
    || !await commitPresent(git, host.checkout, context.targetCommit)) return { blockers };
  const checked = await targetBuildChecks(input, {
    git, checkout: host.checkout, head: state.head, attestation: host.attestation, cliPath: host.install.cliPath, homeDir: env.homeDir,
  }, context.targetCommit);
  return { blockers: [...blockers, ...checked.refusals], ...(checked.pnpm === undefined ? {} : { buildTool: checked.pnpm }) };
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
  context: { readonly strictInventory: StrictInventoryOutcome },
  options: ReadinessOptions = {},
): Promise<ReadinessAssessment> {
  const blockers: ApplyRefusal[] = [];
  if (!await (options.guiDomain ?? defaultGuiDomain)()) {
    blockers.push({ code: "no-gui-domain", message: "Run the move from your logged-in macOS session (the launchd GUI domain is not available)." });
  }
  const host = await collectHandoffHostChecks({ env, ...(options.freeBytes === undefined ? {} : { freeBytes: options.freeBytes }) }, install, {
    strictInventory: context.strictInventory, reconcilable: await reconcilable(env), readOnly: true,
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
 * A hold or unfinished journal left by an updater launchd proves ended is
 * reconciled by the next admission before its preflight, so it is not a
 * blocker. One read-only probe, only when something is pending.
 */
async function reconcilable(env: HostUpdateEnvironment): Promise<boolean> {
  const paths = updatePaths(env.homeDir);
  const [journal, hold] = await Promise.all([readApplyJournal(paths), readUpdateHoldRecord(paths)]);
  const pending = (journal.kind === "valid" && journal.journal.state !== "terminal") || hold.kind === "valid";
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
