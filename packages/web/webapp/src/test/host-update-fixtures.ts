import type { HostUpdateStatus, HostUpdateView } from "../types";

const at = "2030-01-02T12:00:00.000Z";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

/** Fictional host-update states for unit and browser tests. */
export const availableNightly: HostUpdateStatus = {
  channel: "nightly", channelSource: "default", enrollment: "default",
  install: { sourceKind: "existing-checkout", packageVersion: "0.27.1", build: { state: "attested", commit: A, sourceState: "clean", completedAt: at } },
  target: { channel: "nightly", ref: "main", commit: B }, relation: "behind", availability: { state: "available" },
  changes: { kind: "commits", from: A, to: B, total: 3, truncated: true, commits: [
    { commit: B, subject: "feat(web): show the <b>console</b> update view" },
    { commit: C, subject: "fix(app): keep the example agent responsive" },
  ] },
  rollout: { targetBuilt: false, restart: { state: "target_not_built", ownedRunning: 2, onTarget: 0, needsRestart: 1, unknown: 0 } },
  inventory: "launchd",
  services: [
    { id: "svc_0000000000000001", kind: "agent", displayName: "atlas", ownership: "owned", ownershipEvidence: "loaded",
      ownershipReason: "controlled by this install's CLI (verified against the loaded definitions)", loaded: true, needsRestart: true,
      runningBuild: { state: "known", version: "0.27.0", commit: C, sourceState: "clean", matchesInstall: false, matchesTarget: false } },
    { id: "svc_0000000000000002", kind: "web-console", displayName: "Web console", ownership: "owned", ownershipEvidence: "loaded",
      ownershipReason: "controlled by this install's CLI (verified against the loaded definition)", loaded: true, needsRestart: false,
      runningBuild: { state: "known", version: "0.27.1", commit: A, sourceState: "clean", matchesInstall: true, matchesTarget: false } },
    { id: "svc_0000000000000003", kind: "agent", displayName: "beacon", ownership: "managed-elsewhere", ownershipEvidence: "loaded",
      ownershipReason: "controlled by a different mono-agent install (verified against the loaded definitions)", loaded: true, needsRestart: false,
      runningBuild: { state: "known", version: "0.26.0", matchesInstall: false, matchesTarget: false } },
    { id: "svc_0000000000000004", kind: "agent", displayName: "comet", ownership: "unknown", ownershipEvidence: "none",
      ownershipReason: "no recovery helper records this agent's controller CLI", loaded: false, needsRestart: false,
      runningBuild: { state: "unknown", reason: "not_running" } },
  ],
  lastCheckedAt: at, lastAttemptAt: at, stale: false, staleReason: null, error: null, autoCheck: true, allowConsoleApply: false,
  apply: { available: false, reasons: [{ code: "console_apply_disabled", message: "Console-triggered updates are turned off in the host policy." }] },
};

export const systemdAvailable: HostUpdateStatus = {
  ...availableNightly, inventory: "systemd", allowConsoleApply: true,
  apply: { available: false, reasons: [{
    code: "apply_unsupported",
    message: "Applying updates is not supported on Linux systemd hosts yet: these services run straight from this install's build output.",
    remedy: "Update on the host instead: pull and build a source checkout (git pull, pnpm install, pnpm run build) or update an npm install with npm, then run mono-agent restart in each agent's folder and mono-agent web restart.",
  }] },
};

export const upToDate: HostUpdateStatus = {
  ...availableNightly, relation: "equal", availability: { state: "up-to-date" }, changes: { kind: "none" },
  target: { channel: "nightly", ref: "main", commit: A },
  rollout: { targetBuilt: true, restart: { state: "on_target", ownedRunning: 1, onTarget: 1, needsRestart: 0, unknown: 0 } },
  services: [{ ...availableNightly.services[1]!, runningBuild: { state: "known", version: "0.27.1", commit: A, sourceState: "clean", matchesInstall: true, matchesTarget: true } }],
};

export const restartPending: HostUpdateStatus = {
  ...upToDate,
  rollout: { targetBuilt: true, restart: { state: "restart_pending", ownedRunning: 2, onTarget: 1, needsRestart: 1, unknown: 0 } },
  services: [availableNightly.services[0]!, upToDate.services[0]!],
};

export const checkFailed: HostUpdateStatus = {
  ...availableNightly, stale: true, staleReason: "check_failed", lastAttemptAt: "2030-01-02T18:00:00.000Z",
  error: { code: "fetch_failed", message: "Fetching from the trusted upstream failed.", at: "2030-01-02T18:00:00.000Z" },
};

export const neverChecked: HostUpdateStatus = {
  ...availableNightly, target: null, relation: null, availability: null, changes: null, lastCheckedAt: null, lastAttemptAt: null,
  stale: true, staleReason: "never_checked", rollout: { targetBuilt: null, restart: { state: "no_target", ownedRunning: 2, onTarget: 0, needsRestart: 0, unknown: 2 } },
};

export const stableNotes: HostUpdateStatus = {
  ...availableNightly, channel: "stable", channelSource: "policy", enrollment: "enrolled",
  install: { sourceKind: "npm-install", packageVersion: "0.27.1", build: { state: "not-applicable" } },
  target: { channel: "stable", ref: "v0.28.0", version: "0.28.0" },
  changes: { kind: "release-notes", version: "0.28.0", source: "github-release", text: "## Highlights\n- [link](javascript:alert(1)) stays text\n- <img src=x>", truncated: false },
};

export const notOffered = (reason: string, message: string): HostUpdateStatus => ({
  ...availableNightly, relation: "ahead", availability: { state: "not-available", reason, message },
  changes: { kind: "unavailable", code: "not_offered", reason: message },
});

export const view = (status: HostUpdateStatus, checking = false): HostUpdateView => ({ update: { state: "ready", status }, checking });

export const applyAvailable: HostUpdateStatus = { ...availableNightly, allowConsoleApply: true, apply: { available: true, reasons: [] } };
export const applyCurrent: HostUpdateStatus = {
  ...upToDate, allowConsoleApply: true, apply: { available: true, reasons: [] },
  install: { ...upToDate.install, build: { state: "attested", commit: B, sourceState: "clean", completedAt: at } },
  target: { channel: "nightly", ref: "main", commit: B },
  rollout: { ...upToDate.rollout, restart: { ...upToDate.rollout.restart, ownedRunning: 2, onTarget: 2 } },
  services: availableNightly.services.map((row) => row.ownership !== "owned" ? row : {
    ...row, needsRestart: false, runningBuild: { state: "known", version: "0.27.1", commit: B, sourceState: "clean", matchesInstall: true, matchesTarget: true },
  }),
};
export const applyDisabled: HostUpdateStatus = {
  ...availableNightly, apply: { available: false, reasons: [{ code: "console_apply_disabled", message: "Console-triggered updates are turned off in the host's update policy." }] },
};

export const applyRestarting: import("../types").HostUpdateOperation = {
  operationId: "op-0000000000000001", result: "active", stage: "restarting-console", updatedAt: at,
  target: { channel: "nightly", commit: B },
  services: [
    { id: availableNightly.services[0]!.id, kind: "agent", displayName: "atlas", state: "new" },
    { id: availableNightly.services[1]!.id, kind: "web-console", displayName: "Web console", state: "restarting" },
    { id: "svc_0000000000000005", kind: "agent", displayName: "orchard", state: "not-running" },
    { id: availableNightly.services[2]!.id, kind: "agent", displayName: "beacon", state: "skipped-managed-elsewhere" },
  ],
};

export const applySucceeded: import("../types").HostUpdateOperation = {
  ...applyRestarting, result: "succeeded", updatedAt: "2030-01-02T12:01:00.000Z",
  services: applyRestarting.services.map((row) => row.kind === "web-console" ? { ...row, state: "new" } : row),
};

export const applyFailed: import("../types").HostUpdateOperation = {
  ...applySucceeded, result: "failed", stage: "restarting-services",
  services: applyRestarting.services.map((row) => row.displayName === "atlas" ? { ...row, state: "failed" }
    : row.kind === "web-console" ? { ...row, state: "pending" } : row.displayName === "orchard" ? { ...row, state: "skipped-changed" } : row),
};

/** The npm host's owned services, running the installed release (nothing waits for a restart). */
const npmServices: HostUpdateStatus["services"] = availableNightly.services.map((row) => row.ownership !== "owned" ? row : {
  ...row, needsRestart: false, runningBuild: { state: "known", version: "0.27.1", matchesInstall: true, matchesTarget: null },
});

/** An npm host on nightly: main is a candidate for the first move to the managed clone. */
export const firstMove: HostUpdateStatus = {
  ...availableNightly, channel: "nightly", channelSource: "policy", enrollment: "enrolled",
  install: { sourceKind: "npm-install", packageVersion: "0.27.1", build: { state: "not-applicable" } },
  relation: "unknown",
  availability: { state: "unknown", reason: "handoff_candidate", message: "origin/main is the candidate for moving this npm installation to the managed clone; its history is verified when the move runs." },
  changes: { kind: "unavailable", code: "not_offered", reason: "origin/main is the candidate for moving this npm installation to the managed clone; its history is verified when the move runs." },
  rollout: { targetBuilt: null, restart: { state: "no_target", ownedRunning: 2, onTarget: 0, needsRestart: 0, unknown: 2 } },
  services: npmServices,
  allowConsoleApply: true,
  apply: { available: true, reasons: [], mode: "first-move" },
};

export const npmStable: HostUpdateStatus = {
  ...firstMove, channel: "stable", target: null, availability: null, changes: null,
  apply: { available: false, reasons: [{ code: "npm_stable_check_only", message: "Use npm to install stable updates for this installation." }] },
};

export const resumeMove: HostUpdateStatus = {
  ...firstMove,
  apply: { available: true, reasons: [], mode: "resume", resumeTarget: { operationId: "op-0123456789abcdef", commit: B, revision: `${at}#14` } },
};

export const moveInterrupted: import("../types").HostUpdateOperation = {
  operationId: "op-0123456789abcdef", kind: "move", target: { channel: "nightly", commit: B }, updatedAt: at, revision: `${at}#14`,
  stage: "restarting-services", result: "interrupted", recoveryRequired: true,
  services: [{ id: "svc_0000000000000001", kind: "agent", displayName: "atlas", state: "failed" }, { id: "svc_0000000000000002", kind: "web-console", displayName: "Web console", state: "pending" }],
};

export const moveSucceeded: import("../types").HostUpdateOperation = {
  operationId: moveInterrupted.operationId, kind: "move", target: moveInterrupted.target, updatedAt: at, revision: `${at}#30`, stage: "restarting-console", result: "succeeded",
  services: [{ id: "svc_0000000000000001", kind: "agent", displayName: "atlas", state: "new" }, { id: "svc_0000000000000002", kind: "web-console", displayName: "Web console", state: "new" }],
};

/** Readiness (synthetic): the host's admission checks found blockers before Update all. */
const orphaned = "orphaned controller: the controller CLI it records no longer exists (its install or checkout was removed)";
export const readinessBlocked: HostUpdateStatus = {
  ...applyAvailable,
  apply: {
    available: false, mode: "update", buildTool: { source: "host", version: "11.18.0" }, readinessCheckedAt: "2030-01-02T13:00:00.000Z",
    reasons: [
      { code: "inventory_incomplete", message: "The host could not verify the full service roster.",
        remedy: "Adopt each listed service by restarting it once from this install (mono-agent restart in its folder), or stop it (mono-agent stop in its folder); then check again.",
        services: [{ id: "svc_0000000000000004", displayName: "comet", reason: orphaned }] },
      { code: "checkout_dirty", message: "The source checkout has local changes.", remedy: "Commit, stash or remove them on the host (ignored files are fine), then check again." },
      { code: "disk_space_low", message: "The host does not have enough free disk space.", remedy: "Free disk space on the host (mono-agent update status says how much is needed), then check again." },
    ],
  },
};

/** One blocker naming many orphaned agents (fictional names): the panel lists some and counts the rest. */
export const readinessManyServices: HostUpdateStatus = {
  ...readinessBlocked,
  apply: {
    ...readinessBlocked.apply,
    reasons: [{
      ...readinessBlocked.apply.reasons[0]!,
      services: Array.from({ length: 40 }, (_, index) => ({
        id: `svc_${index.toString(16).padStart(16, "0")}`, displayName: `agent-with-a-long-folder-name-${String(index + 1)}`, reason: orphaned,
      })),
    }],
  },
};

const FIRST_MOVE_UNVERIFIED = [
  "The pnpm the target pins, and whether a compatible host pnpm exists or the updater must install it (known only after cloning).",
  "The target's history against the installed release (verified when the move starts).",
  "Access to the npm registry for the target's dependencies (and pnpm, when it must be installed).",
  "That the target installs and builds on this host.",
];

/** A first move offered as a candidate: what it verifies only once it runs. */
export const firstMoveCandidate: HostUpdateStatus = { ...firstMove, apply: { ...firstMove.apply, unverified: FIRST_MOVE_UNVERIFIED } };

/** A first move blocked by an orphaned controller and an occupied clone location. */
export const firstMoveBlocked: HostUpdateStatus = {
  ...firstMove,
  apply: {
    available: false, mode: "first-move", unverified: FIRST_MOVE_UNVERIFIED,
    reasons: [
      { code: "move_location_occupied", message: "The managed clone's checkout location on the host is occupied, so a move cannot start. Inspect it on the host and move it aside (mono-agent update status there names it), then check again." },
      readinessBlocked.apply.reasons[0]!,
    ],
  },
};

/** A move that failed before any stop, with its typed cause. */
export const moveFailedTool: import("../types").HostUpdateOperation = {
  operationId: "op-0123456789abcdef", kind: "move", target: { channel: "nightly", commit: B }, updatedAt: at, revision: `${at}#9`,
  stage: "creating-clone", result: "failed", services: [],
  failure: { code: "build_tool_unavailable", message: "No usable pnpm was available for the build, and the updater could not install one.",
    remedy: "Run mono-agent update status on the host to see what is missing, provide it, then move again." },
};

/* ---- A fictional 17-agent host for the overview and progress states. ---- */

const FLEET = ["atlas", "birch", "cedar", "dune", "ember", "fern", "grove", "harbor", "iris", "juniper", "kestrel", "lumen", "meadow", "nova", "orbit", "pine", "quill"] as const;
const fleetId = (index: number): string => `svc_${(0x100 + index).toString(16).padStart(16, "0")}`;
const CONSOLE_ID = "svc_00000000000001ff";
const owned = "controlled by this install's CLI (verified against the loaded definitions)";

/** Owned agents: most on the previous build, two already on target, one stopped. */
const fleetServices: HostUpdateStatus["services"] = [
  ...FLEET.map((name, index): HostUpdateStatus["services"][number] => index === 9
    ? { id: fleetId(index), kind: "agent", displayName: name, ownership: "owned", ownershipEvidence: "on-disk", ownershipReason: owned, loaded: false, needsRestart: false,
      runningBuild: { state: "unknown", reason: "not_running" } }
    : { id: fleetId(index), kind: "agent", displayName: name, ownership: "owned", ownershipEvidence: "loaded", ownershipReason: owned, loaded: true,
      needsRestart: index > 1, runningBuild: index <= 1
        ? { state: "known", version: "0.30.1", commit: B, sourceState: "clean", matchesInstall: false, matchesTarget: true }
        : { state: "known", version: "0.30.0", commit: A, sourceState: "clean", matchesInstall: true, matchesTarget: false } }),
  { id: CONSOLE_ID, kind: "web-console", displayName: "Web console", ownership: "owned", ownershipEvidence: "loaded",
    ownershipReason: "controlled by this install's CLI (verified against the loaded definition)", loaded: true, needsRestart: true,
    runningBuild: { state: "known", version: "0.30.0", commit: A, sourceState: "clean", matchesInstall: true, matchesTarget: false } },
  availableNightly.services[2]!,
];

/** Nightly, behind by 23 commits, with CHANGELOG highlights (fictional entries). */
export const fleetNightly: HostUpdateStatus = {
  ...availableNightly, allowConsoleApply: true,
  install: { sourceKind: "existing-checkout", packageVersion: "0.30.0", build: { state: "attested", commit: A, sourceState: "clean", completedAt: at } },
  changes: { kind: "commits", from: A, to: B, total: 23, truncated: true, commits: [
    { commit: B, subject: "feat(web): show update progress step by step" },
    { commit: C, subject: "fix(app): keep the example agent responsive during restarts" },
  ] },
  behind: { releases: 1 },
  highlights: { truncated: false, releases: [
    { version: "unreleased", entries: [
      "Show each update step in Settings → Console → Updates. A progress bar follows the build, the checks before anything restarts, every agent and the console.",
      "Fix `mono-agent validate` reporting a stale schedule for the example garden agent.",
    ] },
    { version: "0.30.1", entries: [
      "Refine the question card. Choices are calmer selectable tiles with one consistent type scale.",
      "Accept `subagents.commandTimeoutMs` in `mono-agent.config.json`.",
      "Keep the agent online when upgrading with Cron or Webhook folder problems.",
    ] },
  ] },
  rollout: { targetBuilt: false, restart: { state: "target_not_built", ownedRunning: 17, onTarget: 2, needsRestart: 15, unknown: 0 } },
  services: fleetServices,
  apply: { available: true, reasons: [], mode: "update" },
};

/** Stable on a source checkout, several releases behind. */
export const stableReleases: HostUpdateStatus = {
  ...fleetNightly, channel: "stable", channelSource: "policy", enrollment: "enrolled",
  install: { sourceKind: "existing-checkout", packageVersion: "0.28.0", build: { state: "attested", commit: A, sourceState: "clean", completedAt: at } },
  target: { channel: "stable", ref: "v0.30.1", commit: B, version: "0.30.1" },
  changes: { kind: "release-notes", version: "0.30.1", source: "changelog-at-tag", text: "- Refine the question card.\n- Accept `subagents.commandTimeoutMs`.", truncated: false },
  // Four releases newer than 0.28.0 (0.29.1 brought nothing new); the highlights stop at their bound.
  behind: { commits: 142, releases: 4 },
  highlights: { truncated: true, releases: [
    { version: "0.30.1", entries: ["Refine the question card. Choices are calmer selectable tiles with one consistent type scale.", "Accept `subagents.commandTimeoutMs` in `mono-agent.config.json`."] },
    { version: "0.30.0", entries: ["Move an npm host to a managed clone from the console. The move builds before anything stops.", "Edit capabilities from Settings, with a review before saving."] },
    { version: "0.29.0", entries: ["Keep long histories resilient across restarts."] },
  ] },
};

/** Up to date: every owned agent and the console on the installed build. */
export const fleetCurrent: HostUpdateStatus = {
  ...fleetNightly, relation: "equal", availability: { state: "up-to-date" }, changes: { kind: "none" },
  target: { channel: "nightly", ref: "main", commit: B },
  install: { ...fleetNightly.install, packageVersion: "0.30.1", build: { state: "attested", commit: B, sourceState: "clean", completedAt: at } },
  rollout: { targetBuilt: true, restart: { state: "on_target", ownedRunning: 17, onTarget: 16, needsRestart: 0, unknown: 0 } },
  services: fleetServices.map((row) => row.ownership !== "owned" || row.loaded !== true ? row : {
    ...row, needsRestart: false, runningBuild: { state: "known", version: "0.30.1", commit: B, sourceState: "clean", matchesInstall: true, matchesTarget: true },
  }),
};
const { behind: _behind, highlights: _highlights, ...currentRest } = fleetCurrent;
export const fleetUpToDate: HostUpdateStatus = currentRest;

export type FleetMoment = "building" | "preflight-detail" | "preflight" | "agents" | "console" | "succeeded" | "console-failed" | "interrupted" | "older-host";

type Operation = import("../types").HostUpdateOperation;
type Segment = NonNullable<Operation["progress"]>["segments"][number];

/**
 * One fictional update of the 17-agent host at a given moment. Times are
 * relative to `now`, so elapsed figures read naturally in stories and tests.
 */
export function fleetOperation(moment: FleetMoment, now = Date.now()): Operation {
  const iso = (secondsAgo: number): string => new Date(now - secondsAgo * 1_000).toISOString();
  const start = 400;
  const segment = (id: Segment["id"], state: Segment["state"], completed: number, total: number | null, from?: number, to?: number): Segment =>
    ({ id, state, completed, total, ...(from === undefined ? {} : { startedAt: iso(from) }), ...(to === undefined ? {} : { endedAt: iso(to) }) });
  const midway = moment === "agents" || moment === "older-host" || moment === "interrupted";
  const agentsDone = midway ? 7 : moment === "building" || moment.startsWith("preflight") ? 0 : 14;
  const services: Operation["services"] = [
    ...FLEET.map((name, index): Operation["services"][number] => {
      if (index === 9) return { id: fleetId(index), kind: "agent", displayName: name, state: "not-running" };
      if (index <= 1) return { id: fleetId(index), kind: "agent", displayName: name, state: "on-target" };
      const order = index - 2 - (index > 9 ? 1 : 0);
      if (order < agentsDone) return { id: fleetId(index), kind: "agent", displayName: name, state: "new", since: iso(240 - order * 14) };
      // The updater ended mid-restart: the host keeps the row's state, never a live sub-step.
      if (midway && order === agentsDone) return moment === "interrupted" ? { id: fleetId(index), kind: "agent", displayName: name, state: "restarting", since: iso(64) }
        : { id: fleetId(index), kind: "agent", displayName: name, state: "restarting", since: iso(4), step: "waiting-ready" };
      return { id: fleetId(index), kind: "agent", displayName: name, state: "pending" };
    }),
    { id: CONSOLE_ID, kind: "web-console", displayName: "Web console",
      state: moment === "console" ? "restarting" : moment === "succeeded" ? "new" : moment === "console-failed" ? "failed" : "pending",
      ...(moment === "console" ? { since: iso(6), step: "launching" as const } : moment === "succeeded" ? { since: iso(2) } : {}) },
    { id: availableNightly.services[2]!.id, kind: "agent", displayName: "beacon", state: "skipped-managed-elsewhere" },
  ];
  const base: Operation = {
    operationId: "op-00000000000000f1", result: "active", stage: "building", updatedAt: iso(1), startedAt: iso(start),
    target: { channel: "nightly", commit: B }, services,
  };
  const prepare = segment("prepare", "done", 1, 1, start, start - 2);
  const built = segment("build", "done", 6, 6, start - 2, 330);
  const checked = segment("preflight", "done", 1000, 1000, 330, 250);
  switch (moment) {
    case "building":
      return { ...base, stage: "building", progress: { phase: "build", detailed: true, step: { code: "installing", since: iso(40), completed: 3, total: 6 },
        segments: [prepare, segment("build", "active", 3, 6, start - 2), segment("preflight", "pending", 0, null), segment("agents", "pending", 0, 14), segment("console", "pending", 0, 6)] } };
    case "preflight-detail":
      return { ...base, stage: "restarting-services", progress: { phase: "preflight", detailed: true, step: { code: "validating", since: iso(25), completed: 8, total: 14 },
        segments: [prepare, built, segment("preflight", "active", 511, 1000, 330), segment("agents", "pending", 0, 14), segment("console", "pending", 0, 6)] } };
    case "preflight":
      return { ...base, stage: "restarting-services", progress: { phase: "preflight", detailed: false, step: { code: "checking-services", since: iso(70) },
        segments: [prepare, built, segment("preflight", "active", 0, null, 330), segment("agents", "pending", 0, 14), segment("console", "pending", 0, 6)] } };
    case "agents":
      return { ...base, stage: "restarting-services", progress: { phase: "agents", detailed: true, step: { code: "restarting-agents", since: iso(250), completed: 7, total: 14 },
        segments: [prepare, built, checked, segment("agents", "active", 7, 14, 250), segment("console", "pending", 0, 6)] } };
    case "console":
      return { ...base, stage: "restarting-console", progress: { phase: "console", detailed: true, step: { code: "replacing-console", since: iso(10) },
        segments: [prepare, built, checked, segment("agents", "done", 14, 14, 250, 12), segment("console", "active", 3, 6, 10)] } };
    case "succeeded":
      return { ...base, result: "succeeded", stage: "restarting-console", updatedAt: iso(1), progress: { phase: "done", detailed: false,
        segments: [prepare, built, checked, segment("agents", "done", 14, 14, 250, 12), segment("console", "done", 6, 6, 10, 2)] } };
    case "console-failed":
      return { ...base, result: "failed", stage: "restarting-console", updatedAt: iso(1),
        failure: { code: "update_failed", message: "The web console did not come back on the new build.", remedy: "Run mono-agent web restart on the host, then check the update status." },
        progress: { phase: "done", detailed: false,
          segments: [prepare, built, checked, segment("agents", "done", 14, 14, 250, 12), segment("console", "failed", 4, 6, 10, 2)] } };
    case "interrupted":
      // Launchd proved the updater ended without a failure entry: the host stops the part it was in.
      return { ...base, result: "interrupted", stage: "restarting-services", updatedAt: iso(60), recoveryRequired: true,
        failure: { code: "updater_ended", message: "The updater ended without finishing.", remedy: "Run mono-agent update status on the host for recovery steps." },
        progress: { phase: "done", detailed: false,
          segments: [prepare, built, checked, segment("agents", "failed", 7, 14, 250), segment("console", "pending", 0, 6)] } };
    case "older-host": {
      const { startedAt: _startedAt, ...older } = base;
      return { ...older, stage: "restarting-services", services: services.map(({ since: _since, step: _step, ...row }) => row) };
    }
  }
}
