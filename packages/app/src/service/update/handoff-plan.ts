import { isAbsolute, resolve } from "node:path";

import { APPLY_MAX_ROSTER } from "./apply-plan.js";
import type { ApplyPlanService } from "./apply-plan.js";
import { isHandoffPins } from "./handoff-tips.js";
import type { HandoffPins } from "./handoff-tips.js";
import { isExactSemver } from "./semver.js";

/**
 * The move of an npm host's owned running services to the managed clone
 * (first move): what admission pins and every launch attempt of the same
 * operation keeps. The clone does not exist yet when this is admitted; the
 * updater creates it, builds it, transfers the frozen cohort and only then
 * binds the policy to it. Path-bearing and owner-private (journal only).
 */
export const HANDOFF_PLAN_SCHEMA = "mono-agent.update-handoff-plan.v1";

export interface HandoffPlan {
  readonly schema: typeof HANDOFF_PLAN_SCHEMA;
  readonly operationId: string;
  /** The npm install that admitted the move: the incumbent controller and the runner's source. */
  readonly npm: { readonly packageRoot: string; readonly cliPath: string; readonly version: string };
  /** The fixed managed-clone paths under the canonical home (the candidate). */
  readonly clone: { readonly repo: string; readonly packageRoot: string; readonly cliPath: string };
  readonly pins: HandoffPins;
  /** Node (the runner's and the moved services') and the trusted git; pnpm is pinned by the target after the fetch. */
  readonly tools: { readonly node: string; readonly git: string };
  /** Frozen cohort: exactly these owned running services move, agents first, the console last. */
  readonly cohort: readonly ApplyPlanService[];
  readonly managedElsewhere: readonly string[];
  readonly notRunning: readonly string[];
}

/**
 * How far the move got, persisted across launch attempts. Identities are
 * `dev:ino` of what the updater itself created, so recovery only ever
 * removes or adopts exactly that.
 */
export const HANDOFF_STAGES = ["admitted", "reserved", "published", "built", "transferring", "commit-intent"] as const;
export type HandoffStage = (typeof HANDOFF_STAGES)[number];

export interface HandoffReservation {
  /** `source/`, created exclusively by this operation. */
  readonly source: string;
  /** `source/repo`, created exclusively inside it; the checkout is cloned into it in place. */
  readonly repo?: string;
  /** The clone's `.git`, recorded once the checkout is complete. */
  readonly gitDir?: string;
}

export interface HandoffBuildInputs {
  readonly pnpm: readonly string[];
  readonly pnpmVersion: string;
  /** The app version the pinned main declares. */
  readonly targetVersion: string;
}

export interface HandoffProgress {
  readonly stage: HandoffStage;
  /** Launch attempts of this operation (first admission and every resume). */
  readonly attempt: number;
  readonly reservation?: HandoffReservation;
  readonly build?: HandoffBuildInputs;
}

/**
 * The verified runner closure the first attempt launched (materialized from
 * the npm install's packaged CLI). Every resume relaunches exactly it, after
 * re-verifying it, so removing or upgrading npm mid-move neither strands the
 * recovery nor swaps the runner. Same shape as the updater's runner launch.
 */
export interface HandoffRunner {
  readonly nodePath: string;
  /** `dist/update-apply-runner-entry.js` inside the immutable closure. */
  readonly entryPath: string;
  /** Path-free runner launch proof. */
  readonly launchProof: string;
}

export interface HandoffRecord {
  readonly plan: HandoffPlan;
  readonly progress: HandoffProgress;
  /** Absent only before the first launch was admitted. */
  readonly runner?: HandoffRunner;
}

/** Checkout + fetch (2.5 GiB) and state + one runtime closure (1.5 GiB): all under the account home. */
export const MIN_FREE_HANDOFF_BYTES = 4 * 1024 ** 3;

/** Bounded so a journal always fits; a move that needs more resumes is a bug, not a retry loop. */
export const HANDOFF_MAX_ATTEMPTS = 20;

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

function isLabelList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= APPLY_MAX_ROSTER && value.every((label: unknown) => typeof label === "string" && LABEL.test(label));
}

export function parseHandoffPlan(value: unknown): HandoffPlan | string {
  if (!isObject(value) || !exactKeys(value, ["schema", "operationId", "npm", "clone", "pins", "tools", "cohort", "managedElsewhere", "notRunning"])) {
    return "the handoff plan has unexpected fields";
  }
  if (value.schema !== HANDOFF_PLAN_SCHEMA) return "the handoff plan schema is unsupported";
  if (typeof value.operationId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/u.test(value.operationId)) return "the handoff operation id is invalid";
  const npm = value.npm;
  if (!isObject(npm) || !exactKeys(npm, ["packageRoot", "cliPath", "version"]) || !isCanonicalPath(npm.packageRoot)
    || !isCanonicalPath(npm.cliPath) || !isExactSemver(npm.version)) return "the handoff npm install is invalid";
  const clone = value.clone;
  if (!isObject(clone) || !exactKeys(clone, ["repo", "packageRoot", "cliPath"]) || !isCanonicalPath(clone.repo)
    || clone.packageRoot !== `${String(clone.repo)}/packages/app` || clone.cliPath !== `${String(clone.repo)}/packages/app/dist/cli.js`) {
    return "the handoff clone paths are invalid";
  }
  if (!isHandoffPins(value.pins) || value.pins.installedVersion !== npm.version) return "the handoff pins are invalid";
  const tools = value.tools;
  if (!isObject(tools) || !exactKeys(tools, ["node", "git"]) || !isCanonicalPath(tools.node) || !isCanonicalPath(tools.git)) {
    return "the handoff tools are invalid";
  }
  if (!Array.isArray(value.cohort) || value.cohort.length > APPLY_MAX_ROSTER || !value.cohort.every((service: unknown) => isObject(service)
    && exactKeys(service, ["id", "kind", "label", "helperSourceGuard"])
    && typeof service.id === "string" && service.id.length > 0 && service.id.length <= 128
    && (service.kind === "agent" || service.kind === "web-console")
    && typeof service.label === "string" && LABEL.test(service.label)
    && (service.helperSourceGuard === null || typeof service.helperSourceGuard === "boolean"))) return "the handoff cohort is invalid";
  if (!isLabelList(value.managedElsewhere) || !isLabelList(value.notRunning)) return "the handoff exclusions are invalid";
  return value as unknown as HandoffPlan;
}

export function parseHandoffProgress(value: unknown): HandoffProgress | string {
  if (!isObject(value) || !exactKeys(value, ["stage", "attempt"], ["reservation", "build"])) return "the handoff progress has unexpected fields";
  if (!(HANDOFF_STAGES as readonly unknown[]).includes(value.stage)) return "the handoff stage is invalid";
  if (typeof value.attempt !== "number" || !Number.isSafeInteger(value.attempt) || value.attempt < 1 || value.attempt > HANDOFF_MAX_ATTEMPTS) {
    return "the handoff attempt is invalid";
  }
  const reservation = value.reservation;
  if (reservation !== undefined) {
    if (!isObject(reservation) || !exactKeys(reservation, ["source"], ["repo", "gitDir"])
      || ![reservation.source, reservation.repo, reservation.gitDir]
        .every((identity, index) => (index > 0 && identity === undefined) || (typeof identity === "string" && IDENTITY.test(identity)))
      || (reservation.gitDir !== undefined && reservation.repo === undefined)) {
      return "the handoff reservation is invalid";
    }
  }
  const build = value.build;
  if (build !== undefined) {
    if (!isObject(build) || !exactKeys(build, ["pnpm", "pnpmVersion", "targetVersion"])
      || !Array.isArray(build.pnpm) || build.pnpm.length < 1 || build.pnpm.length > 2 || !build.pnpm.every(isCanonicalPath)
      || typeof build.pnpmVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(build.pnpmVersion) || !isExactSemver(build.targetVersion)) {
      return "the handoff build inputs are invalid";
    }
  }
  const order = HANDOFF_STAGES.indexOf(value.stage as HandoffStage);
  if (order >= HANDOFF_STAGES.indexOf("reserved") && reservation === undefined) return "the handoff progress lost its reservation";
  if (order >= HANDOFF_STAGES.indexOf("published") && (reservation as HandoffReservation | undefined)?.gitDir === undefined) {
    return "the handoff progress lost its published checkout";
  }
  if (order >= HANDOFF_STAGES.indexOf("built") && build === undefined) return "the handoff progress lost its build inputs";
  return value as unknown as HandoffProgress;
}

export function parseHandoffRecord(value: unknown): HandoffRecord | string {
  if (!isObject(value) || !exactKeys(value, ["plan", "progress"], ["runner"])) return "the handoff record has unexpected fields";
  const plan = parseHandoffPlan(value.plan);
  if (typeof plan === "string") return plan;
  const progress = parseHandoffProgress(value.progress);
  if (typeof progress === "string") return progress;
  const runner = value.runner;
  if (runner === undefined) return { plan, progress };
  if (!isObject(runner) || !exactKeys(runner, ["nodePath", "entryPath", "launchProof"]) || !isCanonicalPath(runner.nodePath)
    || !isCanonicalPath(runner.entryPath) || typeof runner.launchProof !== "string" || !/^[0-9A-Za-z_-]{1,2048}$/u.test(runner.launchProof)) {
    return "the handoff runner is invalid";
  }
  return { plan, progress, runner: { nodePath: runner.nodePath, entryPath: runner.entryPath, launchProof: runner.launchProof } };
}

/**
 * The confirmation revision of a resumable move: it changes on every journal
 * transition (each appends a phase), so a stale or replayed confirmation
 * never matches.
 */
export function handoffRevision(journal: { readonly updatedAt: string; readonly phases: readonly unknown[] }): string {
  return `${journal.updatedAt}#${String(journal.phases.length)}`;
}

/** Cohort agents (sorted by label) then the console: the transfer order. */
export function handoffTransferOrder(plan: Pick<HandoffPlan, "cohort">): readonly ApplyPlanService[] {
  const agents = plan.cohort.filter((service) => service.kind === "agent")
    .sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0));
  return [...agents, ...plan.cohort.filter((service) => service.kind === "web-console")];
}
