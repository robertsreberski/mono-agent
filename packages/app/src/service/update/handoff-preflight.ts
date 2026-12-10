import { lstat, realpath, statfs } from "node:fs/promises";
import process from "node:process";

import { readApplyJournal } from "./apply-journal.js";
import { readUpdateHoldRecord } from "./apply-hold.js";
import type { ApplyPlanService } from "./apply-plan.js";
import { defaultGuiDomain, runApplyPreflight } from "./apply-preflight.js";
import type { ApplyPreflightInput, ApplyPreflightResult, ApplyRefusal, ApplyRefusalCode, ApplyRestartForecast } from "./apply-preflight.js";
import { resolveGitExecutable } from "./git.js";
import { HANDOFF_PLAN_SCHEMA, handoffTransferOrder, MIN_FREE_HANDOFF_BYTES } from "./handoff-plan.js";
import type { HandoffPlan } from "./handoff-plan.js";
import { fixtureEndpointRefusal } from "./fixture-checkout.js";
import { handoffEndpoint, resolveHandoffTips } from "./handoff-tips.js";
import type { DetectedInstall } from "./install.js";
import { collectUpdateInventory, StrictInventoryRefusal } from "./inventory.js";
import { detectInstall, effectiveInstall } from "./install.js";
import { managedClonePaths } from "./managed-clone.js";
import { ensurePrivateUpdatesDirectory, isErrno, readUpdatePolicy, updatePaths } from "./policy.js";
import type { UpdatePolicyRead } from "./policy.js";
import type { UpdateInventory } from "./types.js";

/**
 * Read-only admission preflight for an npm host's first move to the managed
 * clone (nightly, every owned running service). It pins the endpoint, the
 * installed release, its tag and main (`ls-remote` only) and the exact owned
 * cohort; it never creates, fetches into or builds the clone (the updater
 * does, after admission). Every refusal that applies is reported.
 */

/** `mono-agent update` on any install: in place on a checkout, the first move on an npm host. */
export type UpdatePreflightResult =
  | ApplyPreflightResult
  /** An npm host on nightly: the first move of its owned running services to the managed clone. */
  | ({ readonly kind: "handoff"; readonly plan: HandoffPlan } & ApplyRestartForecast);

/** Dispatch by the install this CLI belongs to (never by a request). */
export async function runUpdatePreflight(input: ApplyPreflightInput): Promise<UpdatePreflightResult> {
  const { env } = input;
  if (env.platform === "darwin") {
    const policyRead = await readUpdatePolicy(updatePaths(env.homeDir));
    const install = effectiveInstall(await detectInstall(env.packageRoot, env.git, { homeDir: env.homeDir }), policyRead);
    if (install.kind === "npm-install") {
      const early: ApplyRefusal[] = [];
      if (!await (input.guiDomain ?? defaultGuiDomain)()) {
        early.push({ code: "no-gui-domain", message: "Run apply from your logged-in macOS session (the launchd GUI domain is not available)." });
      }
      return await runHandoffPreflight(input, install, policyRead, early);
    }
  }
  return await runApplyPreflight(input);
}

/** Fixed public texts for the move's refusal codes (the CLI may append scrubbed detail; the console never does). */
export const HANDOFF_REFUSAL_TEXT: Readonly<Partial<Record<ApplyRefusalCode, string>>> = {
  "npm-stable-check-only": "Use npm to install stable updates for this installation.",
  "managed-clone-path-unsafe": "The managed checkout location cannot be verified.",
  "upstream-unreachable": "The trusted update source could not be reached.",
  "npm-baseline-unproved": "The installed npm release could not be verified on trusted main.",
  "npm-downgrade": "The nightly target would downgrade the installed npm release.",
  "node-incompatible": "The updater's Node does not satisfy the target's requirements.",
  "handoff-requires-all": "The first move must update all owned running services together.",
  "handoff-recovery-required": "Resume the interrupted move before starting a different update.",
};

const refusal = (code: ApplyRefusalCode, detail?: string, services?: readonly string[]): ApplyRefusal => ({
  code,
  message: detail === undefined ? HANDOFF_REFUSAL_TEXT[code]! : `${HANDOFF_REFUSAL_TEXT[code] ?? ""} ${detail}`.trim(),
  ...(services === undefined || services.length === 0 ? {} : { services }),
});

export async function runHandoffPreflight(
  input: ApplyPreflightInput,
  install: DetectedInstall,
  policyRead: UpdatePolicyRead,
  early: readonly ApplyRefusal[],
): Promise<UpdatePreflightResult> {
  const { env } = input;
  const refusals: ApplyRefusal[] = [...early];
  const paths = updatePaths(env.homeDir);
  const policy = policyRead.kind === "valid" ? policyRead.policy : undefined;
  if (policy === undefined) {
    refusals.push({ code: "policy-not-enrolled", message: policyRead.kind === "invalid"
      ? `The update policy is invalid (${policyRead.detail}); fix it with \`mono-agent update status --channel nightly\`.`
      : "This install is not enrolled; choose nightly with `mono-agent update status --channel nightly` first." });
    return { kind: "refused", refusals };
  }
  if (policy.sourceKind !== "npm-install" || policy.packageRoot !== install.packageRoot) {
    refusals.push({ code: "policy-mismatch", message: "The update policy names a different install; re-enroll with `mono-agent update status --channel nightly`." });
    return { kind: "refused", refusals };
  }
  if (policy.channel === "stable") {
    refusals.push(refusal("npm-stable-check-only", "Stable is check-only for an npm installation: run `npm install -g @mono-agent/app@latest`, or choose nightly to move to the managed clone."));
    return { kind: "refused", refusals };
  }
  const selection = input.selection;
  if (selection !== undefined && (selection.agents !== "all" || !selection.console)) {
    refusals.push(refusal("handoff-requires-all", "Run `mono-agent update` without --agent or --console."));
  }

  // No conflicting operation: an unfinished move must be resumed, nothing else may start.
  const journal = await readApplyJournal(paths);
  if (journal.kind === "invalid") refusals.push({ code: "apply-journal-unreadable", message: `The apply journal is unreadable (${journal.detail}).` });
  else if (journal.kind === "valid" && journal.journal.state === "resumable") refusals.push(refusal("handoff-recovery-required"));
  else if (journal.kind === "valid" && journal.journal.state !== "terminal") {
    refusals.push({ code: "apply-operation-pending", message: `Update apply operation ${journal.journal.operationId} has not finished; check \`mono-agent update status\`.` });
  }
  const hold = await readUpdateHoldRecord(paths);
  if (hold.kind !== "absent") refusals.push({ code: "apply-hold-present", message: "An earlier update apply hold is present; check `mono-agent update status`." });

  // The fixed path must be free: the updater creates it exclusively and never adopts anything there.
  let home: string | undefined;
  try {
    await ensurePrivateUpdatesDirectory(paths);
    home = await realpath(env.homeDir);
    await lstat(managedClonePaths(home).container).then(
      () => { refusals.push(refusal("managed-clone-path-unsafe", "~/.mono-agent/updates/source already exists; the move never adopts or replaces it. Move it aside first.")); },
      (error: unknown) => { if (!isErrno(error, "ENOENT")) refusals.push(refusal("managed-clone-path-unsafe")); },
    );
  } catch {
    refusals.push(refusal("managed-clone-path-unsafe", "The update state directory is not a private directory chain."));
  }

  // The exact owned cohort, by the npm CLI. npm helpers are exempt from the
  // source-guard capability (their source is never rewritten), not from
  // strict ownership, cohort re-proof or lifecycle locking.
  let roster: { cohort: ApplyPlanService[]; managedElsewhere: string[]; notRunning: string[] } | undefined;
  try {
    const inventory = await collectUpdateInventory(install.cliPath, {
      ...env.inventory, platform: env.platform, homeDir: env.homeDir, uid: env.uid, launchctl: env.launchctl,
      includeHelperCapabilities: true, strict: true, ...(env.signal === undefined ? {} : { signal: env.signal }),
    });
    roster = handoffRoster(inventory);
  } catch (error) {
    refusals.push({ code: "inventory-incomplete", message: error instanceof StrictInventoryRefusal
      ? `${error.message} The move needs a complete roster.` : "The launchd roster could not be read completely; retry shortly.",
    ...(error instanceof StrictInventoryRefusal ? { services: error.services.map((service) => service.label) } : {}) });
  }

  // 4 GiB on the home volume (the clone, its fetch, state and one runtime closure all live there).
  try {
    const stats = await (input.freeBytes ?? (async (path: string) => {
      const measured = await statfs(path);
      return { device: "", free: measured.bavail * measured.bsize };
    }))(paths.directory);
    if (stats.free < MIN_FREE_HANDOFF_BYTES) {
      refusals.push({ code: "disk-space-low", message: `The home volume has ${(stats.free / 1024 ** 3).toFixed(1)} GiB free; the move needs at least 4.0 GiB.` });
    }
  } catch {
    refusals.push({ code: "disk-space-low", message: "Free disk space could not be measured." });
  }

  const git = env.git;
  if (git === undefined) {
    refusals.push({ code: "git-unavailable", message: "No trusted git executable was found." });
    return { kind: "refused", refusals };
  }
  // Under the fixture seam, only a fixture-local upstream is ever asked or fetched.
  const outsideFixture = await fixtureEndpointRefusal(handoffEndpoint(policy.trustedUpstreams)?.url ?? "");
  if (outsideFixture !== undefined) {
    refusals.push({ code: "upstream-untrusted", message: outsideFixture });
    return { kind: "refused", refusals };
  }
  const pins = await resolveHandoffTips({ git, cwd: paths.directory, trustedUpstreams: policy.trustedUpstreams, installedVersion: install.packageVersion });
  if ("code" in pins) refusals.push(refusal(pins.code, `${pins.detail}.`));
  const node = await realpath(process.execPath).catch(() => undefined);
  const gitCandidate = await resolveGitExecutable();
  const gitPath = gitCandidate === undefined ? undefined : await realpath(gitCandidate).catch(() => undefined);
  if (node === undefined || gitPath === undefined) refusals.push({ code: "tool-unavailable", message: "Node or git could not be resolved to a trusted absolute path." });
  if (refusals.length > 0 || "code" in pins || roster === undefined || home === undefined || install.packageVersion === null
    || node === undefined || gitPath === undefined) return { kind: "refused", refusals };

  const clone = managedClonePaths(home);
  const plan: HandoffPlan = {
    schema: HANDOFF_PLAN_SCHEMA,
    operationId: input.operationId,
    npm: { packageRoot: install.packageRoot, cliPath: install.cliPath, version: install.packageVersion },
    clone: { repo: clone.repo, packageRoot: clone.packageRoot, cliPath: clone.cliPath },
    pins,
    tools: { node, git: gitPath },
    cohort: roster.cohort,
    managedElsewhere: roster.managedElsewhere,
    notRunning: roster.notRunning,
  };
  // Every owned running member moves (a controller move, even on the same build).
  return { kind: "handoff", plan, restart: handoffTransferOrder(plan).map((service) => service.label), onTarget: [] };
}

/** The strict roster, keeping capability-unproven npm helpers in the cohort. */
export function handoffRoster(inventory: UpdateInventory): { cohort: ApplyPlanService[]; managedElsewhere: string[]; notRunning: string[] } {
  const cohort: ApplyPlanService[] = [];
  const managedElsewhere: string[] = [];
  const notRunning: string[] = [];
  inventory.services.forEach((service, index) => {
    const detail = inventory.details[index]!;
    if (service.ownership === "managed-elsewhere") { managedElsewhere.push(detail.label); return; }
    if (service.kind !== "agent") {
      cohort.push({ id: service.id, kind: service.kind, label: detail.label, helperSourceGuard: null });
      return;
    }
    const helperLoaded = detail.helperLoaded === true;
    if (!helperLoaded && service.loaded === false) { notRunning.push(detail.label); return; }
    cohort.push({ id: service.id, kind: "agent", label: detail.label, helperSourceGuard: helperLoaded ? detail.helperSourceGuard ?? null : null });
  });
  return { cohort, managedElsewhere, notRunning };
}
