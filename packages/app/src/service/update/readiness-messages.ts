import { WEB_LAUNCHD_LABEL, WEB_MAINTENANCE_LAUNCHD_LABEL } from "../launchd/launchd.js";
import type { ApplyJournal } from "./apply-journal.js";
import type { ApplyRefusal, ApplyRefusalCode } from "./apply-preflight.js";
import { serviceId } from "./inventory.js";
import { SYSTEMD_APPLY_UNSUPPORTED_MESSAGE, SYSTEMD_APPLY_UNSUPPORTED_REMEDY } from "./inventory-systemd.js";
import { publicErrorMessage } from "./public-messages.js";
import type { UpdateApplyReason, UpdateBlockerService } from "./types.js";
import { sanitizeUntrustedText } from "./untrusted-text.js";

/**
 * Fixed, path-free public texts for every admission refusal: what is wrong
 * and the owner's next step. The console shows only these (with safe
 * service display names and fixed ownership reasons); the CLI shows the
 * refusal's own detail with the same next step.
 */
export const PUBLIC_BLOCKERS: Readonly<Record<ApplyRefusalCode, { readonly message: string; readonly remedy: string }>> = {
  "unsupported-platform": { message: "Applying updates is supported only for macOS launchd installs.", remedy: "Update this host with its package manager instead." },
  "systemd-apply-unsupported": { message: SYSTEMD_APPLY_UNSUPPORTED_MESSAGE, remedy: SYSTEMD_APPLY_UNSUPPORTED_REMEDY },
  "no-gui-domain": { message: "The host's logged-in macOS session is not available to the updater.", remedy: "Log in to the host's macOS desktop session, then check again." },
  "not-a-source-checkout": { message: "This install cannot be updated in place.", remedy: "Run mono-agent update status on the host for details." },
  "policy-not-enrolled": { message: "This install is not enrolled for updates.", remedy: "Choose a channel on the host with mono-agent update status --channel <stable|nightly>." },
  "policy-mismatch": { message: publicErrorMessage("policy_install_mismatch"), remedy: "Use the enrolled install on the host." },
  "inventory-incomplete": {
    message: "The host could not verify the full service roster.",
    remedy: "Adopt each listed service by restarting it once from this install (mono-agent restart in its folder), or stop it (mono-agent stop in its folder); then check again. If no service is listed, check again shortly.",
  },
  "helper-not-guard-capable": { message: "A running agent's recovery helper needs a manual upgrade first.", remedy: "Restart each listed agent once from this install (mono-agent restart in its folder), then check again." },
  "helper-capability-unknown": { message: "The host could not verify a running agent's recovery helper.", remedy: "Check again; if it persists, restart each listed agent once (mono-agent restart in its folder)." },
  "git-unavailable": { message: "No trusted git executable is available on the host.", remedy: "Install git on the host (for example the Xcode Command Line Tools), then check again." },
  "checkout-shallow": { message: "The source checkout's history is incomplete.", remedy: "Fetch its full history on the host (git fetch --unshallow), then check again." },
  "git-operation-in-progress": { message: "A git operation is in progress in the source checkout.", remedy: "Finish or abort it on the host, then check again." },
  "checkout-dirty": { message: "The source checkout has local changes.", remedy: "Commit, stash or remove them on the host (ignored files are fine), then check again." },
  "checkout-not-on-main": { message: "Nightly updates require the checkout to be on main.", remedy: "Check out main on the host, then check again." },
  "checkout-not-at-release": { message: "The checkout is not on main or a verified release.", remedy: "Check out main or that exact release on the host, then check again." },
  "checkout-unsupported-layout": { message: "The source checkout uses a layout the updater does not support.", remedy: "Run mono-agent update status on the host to see what to remove (content filters, sparse checkout or submodules)." },
  "build-lock-present": { message: "A build is running on the host, or an interrupted build left its lock.", remedy: "Wait for it to finish; if it persists, run mono-agent update status on the host for recovery steps." },
  "apply-hold-present": { message: "An earlier update still holds the checkout.", remedy: "Wait for it to finish; if it persists, run mono-agent update status on the host." },
  "apply-operation-pending": { message: "Another update is still running.", remedy: "Wait for it to finish, then check again." },
  "apply-journal-unreadable": { message: "The host's update journal is unreadable.", remedy: "Run mono-agent update status on the host for recovery steps." },
  "tool-unavailable": { message: "A required build tool is not available on the host.", remedy: "Run mono-agent update status on the host to see which tool is missing and how to provide it." },
  "pnpm-version-mismatch": {
    message: "No compatible pnpm is installed on the host, and the updater cannot install one.",
    remedy: "Install a pnpm compatible with the target's pin on the host, or make npm available next to the updater's Node (mono-agent update status names both), then check again.",
  },
  "disk-space-low": { message: "The host does not have enough free disk space.", remedy: "Free disk space on the host (mono-agent update status says how much is needed), then check again." },
  "upstream-untrusted": { message: "The update source is not trusted by the host policy.", remedy: "Run mono-agent update status on the host for details." },
  "target-unresolved": { message: "The host could not resolve the target. Try again shortly.", remedy: "Check again shortly." },
  "not-fast-forward": { message: "Local main has commits that are not on the upstream main.", remedy: "Reconcile local main with the upstream on the host, then check again." },
  "stable-tag-not-on-main": { message: "The release target could not be verified on the trusted history.", remedy: "Check again later." },
  "stable-tag-version-mismatch": { message: "The release target does not declare the published version.", remedy: "Check again later." },
  "stable-downgrade": { message: "The release target is not ahead of this install.", remedy: "Nothing to apply; check again after the next release." },
  "version-downgrade": { message: "The nightly target declares a lower version than this install.", remedy: "Nothing to apply; check again later." },
  "selection-invalid": { message: "The selected services are no longer owned by this install. Refresh the service list.", remedy: "Refresh the service list." },
  "npm-stable-check-only": { message: "Use npm to install stable updates for this installation.", remedy: "Install stable updates with npm on the host." },
  "managed-clone-path-unsafe": {
    message: "The managed checkout location cannot be verified.",
    remedy: "Inspect the managed clone's location on the host and move it aside (mono-agent update status names it), then check again.",
  },
  "upstream-unreachable": { message: "The trusted update source could not be reached.", remedy: "Check the host's network, then check again." },
  "npm-baseline-unproved": { message: "The installed npm release could not be verified on trusted main.", remedy: "Run mono-agent update status on the host for details." },
  "npm-downgrade": { message: "The nightly target would downgrade the installed npm release.", remedy: "Wait for a newer nightly." },
  "node-incompatible": { message: "The updater's Node does not satisfy the target's requirements.", remedy: "Update the host's Node runtime as the target requires (mono-agent update status has details)." },
  "handoff-requires-all": { message: "The first move must update all owned running services together.", remedy: "Update all services." },
  "handoff-recovery-required": { message: "Resume the interrupted move before starting a different update.", remedy: "Resume the interrupted move." },
};

/** Fixed per-service reasons for refusals that name services without one. */
const SERVICE_REASON: Partial<Record<ApplyRefusalCode, string>> = {
  "helper-not-guard-capable": "its recovery helper predates the build guard",
  "helper-capability-unknown": "its recovery helper could not be verified in time",
  "selection-invalid": "not owned by this install",
};

/** The public code of a refusal: `inventory-incomplete` → `inventory_incomplete`. */
export function publicBlockerCode(code: ApplyRefusalCode): string {
  return code.replaceAll("-", "_");
}

/**
 * A safe display name for a managed launchd label (never the label itself):
 * the agent's folder name, "Web console", or either with "(recovery helper)".
 */
export function serviceDisplayName(label: string): string {
  if (label === WEB_MAINTENANCE_LAUNCHD_LABEL || label.startsWith("com.mono-agent-web-maintenance")) return "Web console (recovery helper)";
  if (label === WEB_LAUNCHD_LABEL || label.startsWith("com.mono-agent-web")) return "Web console";
  const helper = /^com\.mono-agent-maintenance\./u.test(label);
  const name = label.replace(/^com\.mono-agent(?:-maintenance)?\./u, "").replace(/-[0-9a-f]{8}$/u, "");
  const safe = sanitizeUntrustedText(name, { maxBytes: 80, multiline: false }).text;
  const shown = safe.length === 0 || safe === label ? "an agent" : safe;
  return helper ? `${shown} (recovery helper)` : shown;
}

/** The services a refusal names, each with its ownership reason when one is known (CLI: with labels). */
export function refusalServices(refusal: ApplyRefusal): readonly { readonly label: string; readonly displayName: string; readonly reason: string }[] {
  const labels = refusal.serviceReasons?.map((entry) => entry.label) ?? refusal.services ?? [];
  return labels.map((label) => ({
    label,
    displayName: serviceDisplayName(label),
    reason: safeReason(refusal.serviceReasons?.find((entry) => entry.label === label)?.reason ?? SERVICE_REASON[refusal.code] ?? ""),
  }));
}

/** HTTP-safe: fixed message and remedy by code, services by opaque id, display name and fixed reason. */
export function publicReadinessReason(refusal: ApplyRefusal): UpdateApplyReason {
  const text = PUBLIC_BLOCKERS[refusal.code];
  const services: UpdateBlockerService[] = refusalServices(refusal)
    .map((service) => ({ id: serviceId(service.label), displayName: service.displayName, reason: service.reason }));
  return {
    code: publicBlockerCode(refusal.code),
    message: text.message,
    remedy: text.remedy,
    ...(services.length === 0 ? {} : { services }),
  };
}

/** Aggregate refusals for public display: one reason per code, services merged (first occurrence order). */
export function publicReadinessReasons(refusals: readonly ApplyRefusal[]): readonly UpdateApplyReason[] {
  const byCode = new Map<string, UpdateApplyReason>();
  for (const refusal of refusals) {
    const reason = publicReadinessReason(refusal);
    const existing = byCode.get(reason.code);
    if (existing === undefined) { byCode.set(reason.code, reason); continue; }
    const merged = [...(existing.services ?? [])];
    for (const service of reason.services ?? []) if (!merged.some((entry) => entry.id === service.id)) merged.push(service);
    byCode.set(reason.code, { ...existing, ...(merged.length === 0 ? {} : { services: merged }) });
  }
  return [...byCode.values()];
}

function safeReason(reason: string): string {
  // Ownership reasons are fixed inventory texts; sanitize and bound them anyway.
  return sanitizeUntrustedText(reason, { maxBytes: 240, multiline: false }).text;
}

/** The typed, fixed public reason of a finished operation that did not succeed (never its tool output). */
export interface OperationFailureReason {
  readonly code: string;
  readonly message: string;
  readonly remedy: string;
}

const MOVE_FAILURES: Readonly<Record<string, OperationFailureReason>> = {
  "tool-unavailable": { code: "build_tool_unavailable", message: "No usable pnpm was available for the build, and the updater could not install one.", remedy: "Run mono-agent update status on the host to see what is missing, provide it, then move again." },
  "pnpm-version-mismatch": { code: "build_tool_unavailable", message: "No usable pnpm was available for the build, and the updater could not install one.", remedy: "Run mono-agent update status on the host to see what is missing, provide it, then move again." },
  "disk-space-low": { code: "disk_space_low", message: "The host ran out of free disk space for the move.", remedy: "Free disk space on the host, then move again." },
  "managed-clone-path-unsafe": { code: "managed_clone_path_unsafe", message: "The managed checkout location could not be verified.", remedy: "Inspect the managed clone's location on the host (mono-agent update status names it), then move again." },
  "upstream-untrusted": { code: "upstream_untrusted", message: "The update source is not trusted by the host policy.", remedy: "Run mono-agent update status on the host for details." },
  "upstream-unreachable": { code: "upstream_unreachable", message: "The trusted update source could not be reached.", remedy: "Check the host's network, then move again." },
  "npm-baseline-unproved": { code: "npm_baseline_unproved", message: "The installed npm release could not be verified on trusted main.", remedy: "Run mono-agent update status on the host for details." },
  "npm-downgrade": { code: "npm_downgrade", message: "The nightly target would downgrade the installed npm release.", remedy: "Wait for a newer nightly." },
  "node-incompatible": { code: "node_incompatible", message: "The updater's Node does not satisfy the target's requirements.", remedy: "Update the host's Node runtime as the target requires, then move again." },
  "target-unresolved": { code: "target_unresolved", message: "The move's target could not be resolved.", remedy: "Check now, then move again." },
  "target-moved": { code: "target_moved", message: "The upstream target changed while the move ran.", remedy: "Check now, then move again." },
  "checkout-unsupported-layout": { code: "checkout_unsupported_layout", message: "The target's layout is not supported by the updater.", remedy: "Run mono-agent update status on the host for details." },
  "candidate-unsupported": { code: "candidate_unsupported", message: "The built target cannot control services as the managed clone.", remedy: "Run mono-agent update status on the host for details." },
  "build-failed": { code: "build_failed", message: "Preparing or building the managed clone failed.", remedy: "Run mono-agent update status on the host for the cause, fix it, then move again." },
};

const BUILD_FAILURES: Readonly<Record<string, OperationFailureReason>> = {
  "verify-plan": { code: "plan_changed", message: "The host changed after the update was planned, so nothing was changed.", remedy: "Check now, then update again." },
  tools: { code: "build_tool_unavailable", message: "No usable pnpm was available for the build, and the updater could not install one; nothing was changed.", remedy: "Run mono-agent update status on the host to see what is missing, provide it, then update again." },
  hold: { code: "hold_failed", message: "The update could not hold the checkout; nothing was changed.", remedy: "Update again." },
  drain: { code: "helper_busy", message: "A recovery helper did not finish in time; nothing was changed.", remedy: "Update again." },
  lock: { code: "build_lock_present", message: "A build lock blocked the update; nothing was changed.", remedy: "Wait for the running build to finish, then update again." },
  checkout: { code: "checkout_failed", message: "The checkout could not be moved to the target.", remedy: "Run mono-agent update status on the host for recovery steps." },
  install: { code: "install_failed", message: "Installing the target's dependencies failed.", remedy: "Run mono-agent update status on the host for the cause and recovery steps." },
  build: { code: "build_failed", message: "Building the target failed.", remedy: "Run mono-agent update status on the host for the cause and recovery steps." },
  attest: { code: "attest_failed", message: "The built target could not be verified.", remedy: "Run mono-agent update status on the host for recovery steps." },
};

const RESTART_FAILED: OperationFailureReason = { code: "restart_failed", message: "The target was built, but restarting a service failed.", remedy: "Update again to restart the rest; mono-agent update status on the host names the service." };
const MOVE_INTERRUPTED: OperationFailureReason = { code: "move_interrupted", message: "The move stopped after it began moving services.", remedy: "Resume the move." };
const ABANDONED: OperationFailureReason = { code: "updater_ended", message: "The updater ended without finishing.", remedy: "Run mono-agent update status on the host for recovery steps." };
const UNKNOWN_FAILURE: OperationFailureReason = { code: "update_failed", message: "The update failed.", remedy: "Run mono-agent update status on the host for details." };

/**
 * The fixed reason of a failed, abandoned or resumable operation, from the
 * code its journal recorded (the `<code>:` prefix of a move's failure, the
 * `<step>:` of a failed build). Never the recorded detail itself.
 */
export function operationFailureReason(journal: ApplyJournal): OperationFailureReason | undefined {
  if (journal.state === "resumable") return MOVE_INTERRUPTED;
  if (journal.state !== "terminal" || journal.outcome === null || journal.outcome.result === "succeeded") return undefined;
  if (journal.outcome.result === "abandoned") return ABANDONED;
  const coded = (name: string): string | undefined => {
    const phase = [...journal.phases].reverse().find((entry) => entry.name === name);
    return phase?.detail === undefined ? undefined : /^([a-z-]+):/u.exec(phase.detail)?.[1];
  };
  if (journal.handoff !== undefined) return MOVE_FAILURES[coded("handoff:failed") ?? ""] ?? UNKNOWN_FAILURE;
  const step = coded("build:failed");
  if (step !== undefined) return BUILD_FAILURES[step] ?? UNKNOWN_FAILURE;
  return journal.phases.some((entry) => entry.name === "build:attested") ? RESTART_FAILED : UNKNOWN_FAILURE;
}
