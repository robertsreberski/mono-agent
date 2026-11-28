import { isAbsolute, resolve } from "node:path";

import { UPDATE_CHANNELS } from "./types.js";
import type { UpdateChannel } from "./types.js";

/**
 * The exact plan a read-only preflight pins and the updater re-proves before
 * touching the checkout. Path-bearing, owner-private (stored in the journal).
 */
export interface ApplyPlanTools {
  /** Absolute Node executable the build children run on. */
  readonly node: string;
  /** Exact argv prefix for pnpm (e.g. [node, <pnpm.mjs>] or [<pnpm binary>]). */
  readonly pnpm: readonly string[];
  readonly pnpmVersion: string;
  readonly git: string;
}

export interface ApplyPlanService {
  readonly id: string;
  readonly kind: "agent" | "web-console";
  readonly label: string;
  /** Helper closure declares `source-guard-1` (agents); null for the console. */
  readonly helperSourceGuard: boolean | null;
}

export interface ApplyPlan {
  readonly schema: "mono-agent.update-apply-plan.v1";
  readonly operationId: string;
  readonly checkoutPath: string;
  readonly channel: UpdateChannel;
  readonly targetCommit: string;
  /** Exact release version (stable only). */
  readonly targetVersion?: string;
  readonly currentCommit: string;
  /** `main` when the checkout is on local main; null when detached. */
  readonly currentBranch: "main" | null;
  /** HEAD already equals the target and the marker attests it, clean. */
  readonly alreadyBuilt: boolean;
  readonly tools: ApplyPlanTools;
  readonly cohort: readonly ApplyPlanService[];
  readonly managedElsewhere: readonly string[];
  readonly restartMode: "when-idle" | "now";
}

const COMMIT = /^[0-9a-f]{40,64}$/u;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/u;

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
    "schema", "operationId", "checkoutPath", "channel", "targetCommit", "currentCommit", "currentBranch",
    "alreadyBuilt", "tools", "cohort", "managedElsewhere", "restartMode",
  ], ["targetVersion"])) return "the apply plan has unexpected fields";
  if (value.schema !== "mono-agent.update-apply-plan.v1") return "the apply plan schema is unsupported";
  if (typeof value.operationId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(value.operationId)) return "the plan operation id is invalid";
  if (!isCanonicalPath(value.checkoutPath)) return "the plan checkout is not canonical";
  if (!(UPDATE_CHANNELS as readonly unknown[]).includes(value.channel)) return "the plan channel is invalid";
  if (typeof value.targetCommit !== "string" || !COMMIT.test(value.targetCommit)
    || typeof value.currentCommit !== "string" || !COMMIT.test(value.currentCommit)) return "the plan commits are invalid";
  if ((value.channel === "stable") !== (value.targetVersion !== undefined)
    || (value.targetVersion !== undefined && (typeof value.targetVersion !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(value.targetVersion)))) {
    return "the plan target version is invalid";
  }
  if (value.currentBranch !== "main" && value.currentBranch !== null) return "the plan branch is invalid";
  if (typeof value.alreadyBuilt !== "boolean") return "the plan build state is invalid";
  const tools = value.tools;
  if (!isObject(tools) || !exactKeys(tools, ["node", "pnpm", "pnpmVersion", "git"])
    || !isCanonicalPath(tools.node) || !isCanonicalPath(tools.git)
    || !Array.isArray(tools.pnpm) || tools.pnpm.length < 1 || tools.pnpm.length > 2 || !tools.pnpm.every(isCanonicalPath)
    || typeof tools.pnpmVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(tools.pnpmVersion)) return "the plan tools are invalid";
  if (!Array.isArray(value.cohort) || value.cohort.length > 64 || !value.cohort.every((service: unknown) => isObject(service)
    && exactKeys(service, ["id", "kind", "label", "helperSourceGuard"])
    && typeof service.id === "string" && service.id.length > 0 && service.id.length <= 128
    && (service.kind === "agent" || service.kind === "web-console")
    && typeof service.label === "string" && LABEL.test(service.label)
    && (service.helperSourceGuard === null || typeof service.helperSourceGuard === "boolean"))) return "the plan cohort is invalid";
  if (!Array.isArray(value.managedElsewhere) || value.managedElsewhere.length > 64
    || !value.managedElsewhere.every((label: unknown) => typeof label === "string" && LABEL.test(label))) return "the plan exclusions are invalid";
  if (value.restartMode !== "when-idle" && value.restartMode !== "now") return "the plan restart mode is invalid";
  return value as unknown as ApplyPlan;
}
