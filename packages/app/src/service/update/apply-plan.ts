import { isAbsolute, resolve } from "node:path";

import { isExactSemver } from "./semver.js";
import { UPDATE_CHANNELS } from "./types.js";
import type { UpdateChannel } from "./types.js";

/**
 * The exact plan a read-only preflight pins and the updater re-proves before
 * touching the checkout. Path-bearing, owner-private (stored in the journal).
 */
/**
 * The v1 tool record every reader of the shared journal (including a console
 * still running an older closure) accepts: exactly these four fields.
 */
export interface ApplyPlanTools {
  /** Absolute Node executable the build children run on. */
  readonly node: string;
  /**
   * Exact argv prefix for pnpm. A compatible host pnpm: [node, <pnpm.mjs>] or
   * [<pnpm binary>]. The updater's private copy of exactly the pin:
   * [node, <~/.mono-agent/updates/tools/pnpm-<version>-<sha512>>] — the
   * runner revalidates it, or installs it (verified against that SHA-512,
   * the target's pin), and runs its entrypoint. A restart-only plan runs no
   * build: [node] with {@link RESTART_ONLY_PNPM_VERSION}, never executed.
   */
  readonly pnpm: readonly string[];
  /** The pnpm version the TARGET pins (`packageManager`), re-proved by the runner. */
  readonly pnpmVersion: string;
  readonly git: string;
}

/** A restart-only (already built) plan names no pnpm: this version and `pnpm: [node]`. */
export const RESTART_ONLY_PNPM_VERSION = "0.0.0";

/** Tools of a restart-only plan: Node and git only. */
export function restartOnlyTools(node: string, git: string): ApplyPlanTools {
  return { node, git, pnpm: [node], pnpmVersion: RESTART_ONLY_PNPM_VERSION };
}

export interface ApplyPlanService {
  readonly id: string;
  readonly kind: "agent" | "web-console";
  readonly label: string;
  /**
   * Agents: the LOADED helper's closure declares `source-guard-1` (always
   * true in an admitted plan). null: the console, or an agent whose main job
   * is loaded without a loaded helper (no helper to protect against).
   */
  readonly helperSourceGuard: boolean | null;
}

/** Filesystem identity (`dev:ino`, decimal) of the checkout root and its git directory. */
export interface ApplyCheckoutIdentity {
  readonly root: string;
  readonly gitDir: string;
}

/**
 * Upper bound on every roster list in a plan. The strict inventory refuses
 * more managed plists than this, and every service derives from at least one
 * plist, so a roster the preflight accepts always fits a plan admission can
 * persist.
 */
export const APPLY_MAX_ROSTER = 256;

export interface ApplyPlan {
  readonly schema: "mono-agent.update-apply-plan.v1";
  readonly operationId: string;
  /**
   * Pinned source kind. Absent: an ordinary `existing-checkout` (plans
   * written before the managed clone have no such field and stay readable).
   */
  readonly sourceKind?: "updater-managed-clone";
  readonly checkoutPath: string;
  readonly checkoutIdentity: ApplyCheckoutIdentity;
  /** Canonical controller CLI of this install (the runner re-collects the roster with it). */
  readonly controllerCli: string;
  readonly channel: UpdateChannel;
  /** Peeled commit SHA; never a ref name. */
  readonly targetCommit: string;
  /** Exact release version (stable only). */
  readonly targetVersion?: string;
  readonly currentCommit: string;
  /** `main` when the checkout is on local main; null when detached. */
  readonly currentBranch: "main" | null;
  /** HEAD already equals the target and the marker attests it, clean. */
  readonly alreadyBuilt: boolean;
  /**
   * Managed clone, nightly, from a detached release only: the checkout is
   * attached to local `main` at the target in one step. `from` is the local
   * `main` the preflight proved can fast-forward to the target (null: no
   * local `main` yet). Even at the same SHA this is work, never nothing-to-do.
   */
  readonly reattachMain?: { readonly from: string | null };
  readonly tools: ApplyPlanTools;
  readonly cohort: readonly ApplyPlanService[];
  readonly managedElsewhere: readonly string[];
  /** Owned agents with no loaded job: excluded; they use the new build when started. */
  readonly notRunning: readonly string[];
  /** Which cohort services the cutover restarts (the build always covers the whole checkout). */
  readonly selection: ApplySelection;
  /**
   * Owned services an earlier failed update stopped mid-restart (journal
   * `wasRunning`, not `new`): agents, and the console when its replacement
   * failed after the launch boundary. The cutover restarts them, when
   * selected, even though they are not loaded. Absent: none.
   */
  readonly retry?: readonly string[];
}

/**
 * The owner's choice of services to restart. `agents: "all"` means every
 * owned running agent; a list names exact agent labels. The console is
 * restarted last when selected. No options = every agent and the console.
 */
export interface ApplySelection {
  readonly agents: "all" | readonly string[];
  readonly console: boolean;
}

export const APPLY_SELECT_EVERYTHING: ApplySelection = { agents: "all", console: true };

/** Cohort members the cutover restarts, agents first (sorted by label), the console last. */
export function selectedCutoverServices(plan: Pick<ApplyPlan, "cohort" | "selection">): readonly ApplyPlanService[] {
  const { agents, console } = plan.selection;
  const chosen = plan.cohort.filter((service) => service.kind === "agent"
    && (agents === "all" || agents.includes(service.label)));
  const ordered = [...chosen].sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0));
  const web = console ? plan.cohort.filter((service) => service.kind === "web-console") : [];
  return [...ordered, ...web];
}

/** Failed prior cutovers may have left selected agents or the selected console stopped. */
export function selectedApplyRetryLabels(plan: Pick<ApplyPlan, "cohort" | "selection" | "retry">): readonly string[] {
  const consoleLabels = new Set(plan.cohort.filter((service) => service.kind === "web-console").map((service) => service.label));
  return (plan.retry ?? []).filter((label) => consoleLabels.has(label)
    ? plan.selection.console : plan.selection.agents === "all" || plan.selection.agents.includes(label));
}

/**
 * The v1 shape exactly (older readers accept nothing else). A build plan may
 * not carry the restart-only placeholder.
 */
function isPlanTools(tools: unknown, alreadyBuilt: unknown): boolean {
  if (!isObject(tools) || !exactKeys(tools, ["node", "pnpm", "pnpmVersion", "git"])
    || !isCanonicalPath(tools.node) || !isCanonicalPath(tools.git)
    || !Array.isArray(tools.pnpm) || tools.pnpm.length < 1 || tools.pnpm.length > 2 || !tools.pnpm.every(isCanonicalPath)
    || typeof tools.pnpmVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(tools.pnpmVersion)) return false;
  return alreadyBuilt === true || tools.pnpmVersion !== RESTART_ONLY_PNPM_VERSION;
}

// SHA-1 or SHA-256 object names (the journal uses the same rule).
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;
const IDENTITY = /^\d{1,20}:\d{1,20}$/u;

function isCanonicalPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && resolve(value) === value && !CONTROL.test(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

/** Strict structural parser; returns a reason on any anomaly. */
export function parseApplyPlan(value: unknown): ApplyPlan | string {
  if (!isObject(value) || !exactKeys(value, [
    "schema", "operationId", "checkoutPath", "checkoutIdentity", "controllerCli", "channel", "targetCommit", "currentCommit", "currentBranch",
    "alreadyBuilt", "tools", "cohort", "managedElsewhere", "notRunning", "selection",
  ], ["targetVersion", "retry", "sourceKind", "reattachMain"])) return "the apply plan has unexpected fields";
  if (value.schema !== "mono-agent.update-apply-plan.v1") return "the apply plan schema is unsupported";
  if (typeof value.operationId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(value.operationId)) return "the plan operation id is invalid";
  if (!isCanonicalPath(value.checkoutPath)) return "the plan checkout is not canonical";
  const identity = value.checkoutIdentity;
  if (!isObject(identity) || !exactKeys(identity, ["root", "gitDir"])
    || typeof identity.root !== "string" || !IDENTITY.test(identity.root)
    || typeof identity.gitDir !== "string" || !IDENTITY.test(identity.gitDir)) return "the plan checkout identity is invalid";
  if (!isCanonicalPath(value.controllerCli)) return "the plan controller CLI is not canonical";
  if (!(UPDATE_CHANNELS as readonly unknown[]).includes(value.channel)) return "the plan channel is invalid";
  if (typeof value.targetCommit !== "string" || !COMMIT.test(value.targetCommit)
    || typeof value.currentCommit !== "string" || !COMMIT.test(value.currentCommit)) return "the plan commits are invalid";
  if ((value.channel === "stable") !== (value.targetVersion !== undefined)
    || (value.targetVersion !== undefined && !isExactSemver(value.targetVersion))) {
    return "the plan target version is invalid";
  }
  if (value.currentBranch !== "main" && value.currentBranch !== null) return "the plan branch is invalid";
  if (typeof value.alreadyBuilt !== "boolean") return "the plan build state is invalid";
  if (value.sourceKind !== undefined && value.sourceKind !== "updater-managed-clone") return "the plan source kind is invalid";
  if (value.reattachMain !== undefined) {
    const reattach = value.reattachMain;
    if (value.sourceKind !== "updater-managed-clone" || value.channel !== "nightly" || value.currentBranch !== null
      || !isObject(reattach) || !exactKeys(reattach, ["from"])
      || !(reattach.from === null || (typeof reattach.from === "string" && COMMIT.test(reattach.from)))) return "the plan reattach is invalid";
  }
  if (!isPlanTools(value.tools, value.alreadyBuilt)) return "the plan tools are invalid";
  if (!Array.isArray(value.cohort) || value.cohort.length > APPLY_MAX_ROSTER || !value.cohort.every((service: unknown) => isObject(service)
    && exactKeys(service, ["id", "kind", "label", "helperSourceGuard"])
    && typeof service.id === "string" && service.id.length > 0 && service.id.length <= 128
    && (service.kind === "agent" || service.kind === "web-console")
    && typeof service.label === "string" && LABEL.test(service.label)
    && (service.helperSourceGuard === null || typeof service.helperSourceGuard === "boolean"))) return "the plan cohort is invalid";
  for (const list of [value.managedElsewhere, value.notRunning, ...(value.retry === undefined ? [] : [value.retry])]) {
    if (!Array.isArray(list) || list.length > APPLY_MAX_ROSTER
      || !list.every((label: unknown) => typeof label === "string" && LABEL.test(label))) return "the plan exclusions are invalid";
  }
  const selection = value.selection;
  if (!isObject(selection) || !exactKeys(selection, ["agents", "console"]) || typeof selection.console !== "boolean"
    || !(selection.agents === "all" || (Array.isArray(selection.agents) && selection.agents.length <= APPLY_MAX_ROSTER
      && selection.agents.every((label: unknown) => typeof label === "string" && LABEL.test(label))
      && new Set(selection.agents).size === selection.agents.length))) return "the plan selection is invalid";
  if (selection.agents !== "all" && (selection.agents as readonly string[]).length === 0 && selection.console !== true) {
    return "the plan selects no service";
  }
  return value as unknown as ApplyPlan;
}
