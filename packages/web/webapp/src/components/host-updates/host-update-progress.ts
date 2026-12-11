import type { DisplayProgress, DisplaySegment, DisplayServiceProgress, DisplayUpdateOperation, DisplayUpdateStatus } from "../../host-update-validate";
import type { HostUpdateService } from "../../types";
import { formatElapsed } from "../duration";

/**
 * Presentation rules for host updates, kept free of React so they are tested
 * directly: the bar's fixed segment weights (steps, never a time estimate),
 * fixed text for every host code (an unknown code reads as generic text),
 * agent statistics without the console, and what the screen-reader region
 * announces.
 */

/** Share of the bar per segment; a skipped segment's share goes to the others. */
export const SEGMENT_WEIGHTS: Readonly<Record<DisplaySegment["id"], number>> = {
  prepare: 3, clone: 15, build: 25, preflight: 22, agents: 40, console: 10,
};

export const SEGMENT_LABELS: Readonly<Record<DisplaySegment["id"], string>> = {
  prepare: "Prepare", clone: "Clone", build: "Build", preflight: "Checks", agents: "Agents", console: "Console",
};

/** How full one segment is (0–1). An active segment without a total is indeterminate: 0 here, animated in the bar. */
export function segmentFraction(segment: DisplaySegment): number {
  if (segment.state === "done" || segment.state === "skipped") return 1;
  if (segment.total === null || segment.total <= 0) return 0;
  return Math.min(1, Math.max(0, segment.completed / segment.total));
}

/** Overall share done (0–1) over the segments that apply. */
export function overallFraction(progress: Pick<DisplayProgress, "segments">): number {
  const counted = progress.segments.filter((segment) => segment.state !== "skipped");
  const total = counted.reduce((sum, segment) => sum + SEGMENT_WEIGHTS[segment.id], 0);
  if (total === 0) return 0;
  return counted.reduce((sum, segment) => sum + SEGMENT_WEIGHTS[segment.id] * segmentFraction(segment), 0) / total;
}

/** Segment layout: each applicable segment's share of the bar (sums to 1). */
export function segmentShares(progress: Pick<DisplayProgress, "segments">): readonly { readonly segment: DisplaySegment; readonly share: number }[] {
  const counted = progress.segments.filter((segment) => segment.state !== "skipped");
  const total = counted.reduce((sum, segment) => sum + SEGMENT_WEIGHTS[segment.id], 0) || 1;
  return counted.map((segment) => ({ segment, share: SEGMENT_WEIGHTS[segment.id] / total }));
}

const STEP_TEXT: Readonly<Record<NonNullable<DisplayProgress["step"]>["code"], string>> = {
  preparing: "Starting the updater",
  "creating-clone": "Creating the managed clone",
  "verifying-plan": "Verifying the update plan",
  holding: "Pausing recovery helpers",
  "checking-out": "Checking out the target",
  installing: "Installing dependencies",
  building: "Building the target",
  attesting: "Verifying the new build",
  "checking-services": "Checking every service before anything restarts",
  inspecting: "Inspecting services",
  validating: "Validating agent folders",
  staging: "Preparing the new runtime",
  "restarting-agents": "Restarting agents",
  "replacing-console": "Restarting the web console",
  finishing: "Finishing up",
  unknown: "Working",
};

/**
 * The current step as one line: what is happening and, when the host counts
 * it, how far. While agents restart, the one restarting now is named.
 */
export function stepText(step: NonNullable<DisplayProgress["step"]>, restarting?: string): string {
  const text = STEP_TEXT[step.code];
  const { completed, total } = step;
  if (step.code === "restarting-agents" && restarting !== undefined && completed !== undefined && total !== undefined && total > 0) {
    return `Restarting ${restarting} · ${String(Math.min(completed + 1, total))} of ${String(total)}`;
  }
  if (completed === undefined || total === undefined || total === 0) return text;
  switch (step.code) {
    case "inspecting": return `${text} · ${String(completed)} of ${String(total)}`;
    case "validating": return `${text} · ${String(completed)} of ${String(total)}`;
    case "restarting-agents": return `${text} · ${String(completed)} of ${String(total)} done`;
    case "verifying-plan": case "holding": case "checking-out": case "installing": case "building": case "attesting":
      return `${text} · step ${String(Math.min(completed + 1, total))} of ${String(total)}`;
    default: return text;
  }
}

const PHASE_HEADLINE: Readonly<Record<DisplayProgress["phase"], string>> = {
  prepare: "Preparing update…",
  clone: "Creating the managed clone…",
  build: "Building the target…",
  preflight: "Checking services before restarting…",
  agents: "Restarting agents…",
  console: "Restarting the console…",
  finishing: "Finishing up…",
  done: "Finishing up…",
  unknown: "Updating…",
};

export function phaseHeadline(phase: DisplayProgress["phase"]): string {
  return PHASE_HEADLINE[phase];
}

const SERVICE_STEP_TEXT: Readonly<Record<NonNullable<DisplayServiceProgress["step"]>, string>> = {
  "verifying-runtime": "Preparing its runtime",
  replacing: "Replacing the worker",
  staging: "Preparing its runtime",
  stopping: "Stopping the previous console",
  publishing: "Writing its service definition",
  launching: "Starting the new console",
  "waiting-ready": "Waiting for it to report ready",
  verifying: "Verifying the new build",
  unknown: "Working",
};

export function serviceStepText(step: NonNullable<DisplayServiceProgress["step"]>): string {
  return SERVICE_STEP_TEXT[step];
}

/** The console's restart sub-steps in order; a newer host's unknown step shows as generic text. */
export const CONSOLE_STEPS = ["staging", "stopping", "publishing", "launching", "waiting-ready", "verifying"] as const;
export const AGENT_STEPS = ["verifying-runtime", "replacing", "waiting-ready", "verifying"] as const;

/** Agents only: the console is shown, and counted, on its own. */
export interface AgentStats {
  readonly total: number;
  readonly running: number;
  readonly onTarget: number;
  readonly needsRestart: number;
  readonly notRunning: number;
  readonly unknown: number;
}

export function agentStats(services: readonly HostUpdateService[]): AgentStats {
  const owned = services.filter((service) => service.kind === "agent" && service.ownership === "owned");
  let running = 0; let onTarget = 0; let needsRestart = 0; let notRunning = 0; let unknown = 0;
  for (const service of owned) {
    if (service.loaded === false) { notRunning += 1; continue; }
    if (service.loaded === true) running += 1;
    const build = service.runningBuild;
    if (build.state === "known" && build.matchesTarget === true) onTarget += 1;
    else if (service.needsRestart || (build.state === "known" && build.matchesTarget === false)) needsRestart += 1;
    else unknown += 1;
  }
  return { total: owned.length, running, onTarget, needsRestart, notRunning, unknown };
}

/**
 * How far behind: commits (stable: the host's count; nightly: the listed
 * range) and releases, only as the host counted them from the target's
 * CHANGELOG (never from the highlights, which are bounded and skip releases
 * with nothing new). An older host's status says commits only.
 */
export function behindSummary(status: Pick<DisplayUpdateStatus, "behind" | "changes">): { readonly commits?: number; readonly releases?: number } {
  const commits = status.behind?.commits ?? (status.changes?.kind === "commits" ? status.changes.total : undefined);
  const releases = status.behind?.releases;
  return { ...(commits === undefined ? {} : { commits }), ...(releases === undefined ? {} : { releases }) };
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

/** First sentence of an entry (its headline); the rest is behind a disclosure. */
export function entryHeadline(entry: string): { readonly headline: string; readonly rest: string } {
  const match = /^(.+?[.!?])(?:\s+)([A-Z`*"(].*)$/su.exec(entry);
  if (match === null || match[1]!.length < 12) return { headline: entry, rest: "" };
  return { headline: match[1]!, rest: match[2]!.trim() };
}

/** Wall-clock span of a finished operation, from host stamps. */
export function operationDuration(operation: Pick<DisplayUpdateOperation, "startedAt" | "updatedAt">): string | undefined {
  if (operation.startedAt === undefined) return undefined;
  const span = Date.parse(operation.updatedAt) - Date.parse(operation.startedAt);
  return Number.isFinite(span) && span >= 0 ? formatElapsed(span) : undefined;
}

export function segmentDuration(segment: DisplaySegment): string | undefined {
  if (segment.startedAt === undefined || segment.endedAt === undefined) return undefined;
  const span = Date.parse(segment.endedAt) - Date.parse(segment.startedAt);
  return Number.isFinite(span) && span >= 0 ? formatElapsed(span) : undefined;
}

/**
 * The agents an operation restarts, counted once for every place that shows
 * them (heading, current step, bar and spoken milestones). A newer host's
 * agents segment is the authority (its restart cohort, where an agent left
 * alone during the restarts counts as done); an older host's rows are
 * counted here. `updated` and `skipped` are told apart: an agent left alone
 * because it changed since planning was never updated.
 */
export interface RestartCohort {
  /** Agents in the restart sequence. */
  readonly total: number;
  /** Of those, finished one way or another (updated, or left alone during the restarts). */
  readonly done: number;
  /** Agents that run the new build after this operation. */
  readonly updated: number;
  /** Agents left alone because they changed since planning. */
  readonly skipped: number;
}

const COHORT_STATES = new Set<DisplayServiceProgress["state"]>(["pending", "restarting", "new", "failed", "needs-repair", "unknown"]);

export function restartCohort(operation: Pick<DisplayUpdateOperation, "services" | "progress">): RestartCohort {
  const agents = operation.services.filter((row) => row.kind === "agent");
  const updated = agents.filter((row) => row.state === "new").length;
  const skipped = agents.filter((row) => row.state === "skipped-changed").length;
  const segment = operation.progress?.segments.find((entry) => entry.id === "agents");
  if (segment !== undefined && segment.total !== null) {
    return { total: segment.total, done: Math.min(segment.completed, segment.total), updated, skipped };
  }
  return { total: agents.filter((row) => COHORT_STATES.has(row.state)).length, done: updated, updated, skipped };
}

export function cohortText(cohort: RestartCohort): string {
  return `${String(cohort.updated)} of ${String(cohort.total)} updated`;
}

/**
 * The polite live region's text: one line for a phase change, an agent
 * milestone (at most every 30 seconds, never elapsed-time ticks) and the
 * result. `previous` is what was last announced.
 */
export interface Announcement {
  readonly text: string;
  readonly phase: string;
  readonly agentsDone: number;
  readonly at: number;
}

export const AGENT_ANNOUNCE_INTERVAL_MS = 30_000;

export function nextAnnouncement(
  operation: Pick<DisplayUpdateOperation, "result" | "progress" | "services" | "stage" | "kind">,
  previous: Announcement | undefined,
  now: number,
): Announcement | undefined {
  const cohort = restartCohort(operation);
  if (operation.result !== "active") {
    const phase = `result:${operation.result}`;
    if (previous?.phase === phase) return undefined;
    const noun = operation.kind === "move" ? "Move" : "Update";
    const text = operation.result === "succeeded" ? `${noun} succeeded.` : operation.result === "failed" ? `${noun} failed.`
      : operation.result === "interrupted" ? `${noun} interrupted.` : `${noun} result unknown.`;
    return { text, phase, agentsDone: cohort.done, at: now };
  }
  const phase = operation.progress?.phase ?? operation.stage;
  if (previous?.phase !== phase) {
    const text = operation.progress === undefined ? `Update: ${COARSE_STAGE[operation.stage] ?? "updating"}.` : `Update: ${phaseHeadline(operation.progress.phase).replace(/…$/u, "").toLowerCase()}.`;
    return { text, phase, agentsDone: cohort.done, at: now };
  }
  if (phase === "agents" && cohort.total > 0 && cohort.done !== previous.agentsDone && now - previous.at >= AGENT_ANNOUNCE_INTERVAL_MS) {
    const skipped = cohort.skipped > 0 ? `, ${String(cohort.skipped)} skipped` : "";
    return { text: `${String(cohort.updated)} of ${String(cohort.total)} agents updated${skipped}.`, phase, agentsDone: cohort.done, at: now };
  }
  return undefined;
}

const COARSE_STAGE: Readonly<Record<string, string>> = {
  preparing: "preparing", "creating-clone": "creating the managed clone", building: "building the target",
  "restarting-services": "restarting services", "restarting-console": "restarting the console",
};
