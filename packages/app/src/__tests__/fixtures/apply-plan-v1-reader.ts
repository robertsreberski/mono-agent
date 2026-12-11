import { isAbsolute, resolve } from "node:path";

import { APPLY_MAX_ROSTER } from "../../service/update/apply-plan.js";
import { isExactSemver } from "../../service/update/semver.js";
import { UPDATE_CHANNELS } from "../../service/update/types.js";

/**
 * The apply-plan reader of the last release before the updater's private
 * pnpm (b3b04658840, packages/app/src/service/update/apply-plan.ts), copied
 * verbatim except for its name and return type. A console still running that
 * closure reads the shared journal with it (for example after an
 * agents-only update), so every plan this build writes must pass it.
 * Never update this copy to match the current parser.
 */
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
export function parseApplyPlanV1(value: unknown): unknown {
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
  const tools = value.tools;
  if (!isObject(tools) || !exactKeys(tools, ["node", "pnpm", "pnpmVersion", "git"])
    || !isCanonicalPath(tools.node) || !isCanonicalPath(tools.git)
    || !Array.isArray(tools.pnpm) || tools.pnpm.length < 1 || tools.pnpm.length > 2 || !tools.pnpm.every(isCanonicalPath)
    || typeof tools.pnpmVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(tools.pnpmVersion)) return "the plan tools are invalid";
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
  return value;
}
