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
