import type { HandoffPins } from "./handoff-tips.js";

/**
 * Read-only host update model. Everything in {@link HostUpdateStatus} is safe
 * for an owner-facing HTTP surface: it carries no absolute paths, credentials,
 * remote URLs or raw launchd definitions. Host-local paths live only in
 * {@link HostUpdateDetail}, which the CLI prints and the console must not.
 */

export const UPDATE_CHANNELS = ["stable", "nightly"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/**
 * Policy source kinds. `updater-managed-clone` is the private checkout at the
 * fixed path `~/.mono-agent/updates/source/repo`, detected from that layout.
 */
export const UPDATE_SOURCE_KINDS = ["existing-checkout", "updater-managed-clone", "npm-install"] as const;
export type UpdateSourceKind = (typeof UPDATE_SOURCE_KINDS)[number];

/** Build provenance of the install that serves this CLI. */
export type BuildAttestation =
  | {
    readonly state: "attested";
    /** Full commit SHA recorded by the provenance build. */
    readonly commit: string;
    readonly sourceState: "clean" | "dirty";
    readonly completedAt: string;
  }
  /** `building`: a provenance build holds `.mono-agent-build.lock`. */
  | { readonly state: "unattested"; readonly reason: "missing" | "malformed" | "unsafe" | "building" }
  /** npm installs are identified by their package version, not a commit. */
  | { readonly state: "not-applicable" };

export interface InstallSummary {
  readonly sourceKind: UpdateSourceKind | "unsupported";
  /** Installed `@mono-agent/app` version, when its manifest is readable. */
  readonly packageVersion: string | null;
  readonly build: BuildAttestation;
}

/** Built commit (or installed version) compared with the channel target. */
export type UpdateRelation = "equal" | "behind" | "ahead" | "diverged" | "dirty" | "unattested" | "unknown";

export type UpdateUnavailableReason =
  | "stable_behind_installed"
  | "installed_ahead"
  | "diverged"
  | "dirty_build"
  | "unattested_build"
  | "build_commit_unknown"
  /** Shallow history or missing objects: ancestry cannot be decided. */
  | "history_incomplete"
  | "requires_source_checkout"
  /**
   * npm host, nightly: trusted `main` is a candidate for the move to the
   * managed clone. Its history and the installed release's place on it are
   * verified only when the move runs (status never fetches history).
   */
  | "handoff_candidate";

export type UpdateAvailability =
  | { readonly state: "up-to-date" }
  | { readonly state: "available" }
  | {
    readonly state: "not-available" | "unknown";
    readonly reason: UpdateUnavailableReason;
    readonly message: string;
  };

export interface UpdateTarget {
  readonly channel: UpdateChannel;
  /** `main` for nightly, `v<version>` for stable. */
  readonly ref: string;
  /** Full target commit on source-checkout hosts. */
  readonly commit?: string;
  /** Stable target version (npm dist-tag `latest`). */
  readonly version?: string;
}

export interface UpdateCommit {
  readonly commit: string;
  /** Sanitized, length-capped untrusted commit subject. */
  readonly subject: string;
}

export type UpdateChanges =
  | { readonly kind: "none" }
  | {
    readonly kind: "commits";
    /** Exact `from..to` range (full SHAs) the listing describes. */
    readonly from: string;
    readonly to: string;
    readonly total: number;
    readonly commits: readonly UpdateCommit[];
    readonly truncated: boolean;
  }
  | {
    readonly kind: "release-notes";
    readonly version: string;
    readonly source: "changelog-at-tag" | "github-release";
    /** Sanitized, length-capped untrusted release-note text. */
    readonly text: string;
    readonly truncated: boolean;
  }
  /** Explicitly unknown: never a claim that nothing changed. */
  | { readonly kind: "unavailable"; readonly code: UpdateChangesUnavailableCode; readonly reason: string };

export type UpdateChangesUnavailableCode =
  | "not_offered"
  | "range_unreadable"
  | "notes_unreadable"
  | "notes_section_missing"
  | "notes_source_missing"
  | "notes_unreachable"
  | "notes_absent";

/**
 * The user-facing CHANGELOG entries the target brings over the installed
 * build, grouped by the target's sections (`unreleased` or a release
 * version, newest first). Sanitized, bounded untrusted text.
 */
export interface UpdateHighlights {
  readonly releases: readonly { readonly version: string; readonly entries: readonly string[] }[];
  readonly truncated: boolean;
}

/** Result of one successful check, cached until the next one. */
export interface UpdateCheckResult {
  readonly channel: UpdateChannel;
  readonly install: InstallSummary;
  readonly target: UpdateTarget | null;
  readonly relation: UpdateRelation;
  readonly availability: UpdateAvailability;
  readonly changes: UpdateChanges;
  /** True when this install's build already is the target (no rebuild needed). */
  readonly targetBuilt: boolean;
  /**
   * Source checkouts, an available target: commits between the build and the
   * release tag (stable), and releases the target's CHANGELOG lists newer
   * than the build's own version.
   */
  readonly behind?: { readonly commits?: number; readonly releases?: number };
  /** Source checkouts, an available target: what it brings (from both builds' CHANGELOG.md). */
  readonly highlights?: UpdateHighlights;
  /**
   * npm host, nightly only: the pins the move to the managed clone is bound
   * to (owner-private cache; never projected onto `.status`).
   */
  readonly handoff?: HandoffPins;
}

export type UpdateCheckErrorCode =
  | "unsupported_install"
  | "policy_install_mismatch"
  | "policy_legacy_binding"
  | "policy_invalid"
  | "git_unavailable"
  | "upstream_untrusted"
  | "fetch_failed"
  | "target_unresolved"
  | "registry_failed"
  | "registry_invalid"
  | "stable_tag_missing"
  | "stable_tag_not_on_main"
  | "stable_tag_mismatch"
  | "npm_baseline_unproved"
  | "state_unavailable"
  | "busy"
  | "recently_checked"
  | "cancelled"
  | "internal";

/** In `.status` the message is the fixed public text for the code. */
export interface UpdateCheckError {
  readonly code: UpdateCheckErrorCode;
  readonly message: string;
  readonly at: string;
}

export type UpdateServiceOwnership = "owned" | "managed-elsewhere" | "unknown";

/**
 * Build of the process a service is running right now, bound to the loaded
 * launchd PID (agents: the live trace-source manifest with that PID and the
 * same config path; the console: its own process identity). Never derived
 * from a checkout HEAD.
 */
export type UpdateRunningBuild =
  | {
    readonly state: "unknown";
    readonly reason: "build_identity_unavailable" | "not_running" | "no_live_source" | "ambiguous_source";
  }
  | {
    readonly state: "known";
    readonly version: string;
    readonly commit?: string;
    readonly sourceState?: "clean" | "dirty";
    /** Running build equals this install's build; null when it cannot be decided. */
    readonly matchesInstall: boolean | null;
    /** Running build equals the channel target; null without a comparable target. */
    readonly matchesTarget: boolean | null;
  };

export interface UpdateServiceEntry {
  /** Stable opaque id derived from the launchd label. */
  readonly id: string;
  readonly kind: "agent" | "web-console";
  readonly displayName: string;
  readonly ownership: UpdateServiceOwnership;
  /**
   * `loaded`: every loaded launchd definition was read and agrees with the
   * on-disk helper; `on-disk`: nothing is loaded, so only the plists were
   * read; `none`: ownership could not be established.
   */
  readonly ownershipEvidence: "loaded" | "on-disk" | "none";
  readonly ownershipReason: string;
  /** Null when launchd state could not be read. */
  readonly loaded: boolean | null;
  readonly runningBuild: UpdateRunningBuild;
  /** Owned, running, and not on this install's current build. */
  readonly needsRestart: boolean;
}

/** CLI-only service detail. Never expose over HTTP. */
export interface UpdateServiceDetail {
  readonly id: string;
  readonly label: string;
  readonly plistPath: string;
  readonly controllerCliPath?: string;
  readonly configPath?: string;
  readonly cwd?: string;
  /** Loaded helper guard capability: null when its definition or runtime cannot be proven. */
  readonly helperSourceGuard?: boolean | null;
  /** Strict (apply) inventory only: whether the agent's recovery helper job is loaded. */
  readonly helperLoaded?: boolean;
}

export interface UpdateInventory {
  /** `systemd`: Linux systemd user services (roster and status; Apply is refused). */
  readonly platform: "launchd" | "systemd" | "unsupported";
  readonly services: readonly UpdateServiceEntry[];
  readonly details: readonly UpdateServiceDetail[];
}

export interface UpdateRollout {
  /** Whether this install's build is the target; null before a comparable target is known. */
  readonly targetBuilt: boolean | null;
  /**
   * `no_target`: nothing to roll out yet; `target_not_built`: the install
   * itself is not on the target; `restart_pending`: built, but owned running
   * services still run another build; `on_target`: every owned running service
   * runs the target; `unknown`: some owned running build cannot be compared.
   */
  readonly restart: {
    readonly state: "no_target" | "target_not_built" | "restart_pending" | "on_target" | "unknown";
    readonly ownedRunning: number;
    readonly onTarget: number;
    readonly needsRestart: number;
    readonly unknown: number;
  };
}

/** A service a readiness blocker names: opaque id, safe display name and its fixed, path-free reason. */
export interface UpdateBlockerService {
  readonly id: string;
  readonly displayName: string;
  readonly reason: string;
}

/**
 * Why Apply is not available (HTTP-safe): a stable code, fixed public text,
 * and, for readiness blockers, the owner's next step and the services it
 * names. Never a path, launchd label or tool output.
 */
export interface UpdateApplyReason {
  readonly code: string;
  readonly message: string;
  readonly remedy?: string;
  readonly services?: readonly UpdateBlockerService[];
}

/** Which pnpm a build would run (never a path): a compatible host pnpm, the verified private copy, or one the updater will install. */
export interface UpdateBuildTool {
  readonly source: "host" | "private" | "install";
  readonly version: string;
}

export interface UpdateApplyAvailability {
  readonly available: boolean;
  /** Every independent reason, not just the first. */
  readonly reasons: readonly UpdateApplyReason[];
  /**
   * Fixed texts saying what is verified only once Apply runs: for
   * `first-move` (offered as a candidate) what only the clone can tell; for
   * `update`, a host pnpm whose version is known only by running it.
   */
  readonly unverified?: readonly string[];
  /** In-place updates: which pnpm the build would run, when it is known locally. */
  readonly buildTool?: UpdateBuildTool;
  /** When the host last assessed readiness (the reasons, `unverified` and `buildTool` it found); absent when not assessed. */
  readonly readinessCheckedAt?: string;
  /**
   * What Apply does on this install: `update` in place (a checkout),
   * `first-move` (an npm host on nightly: move every owned running service
   * to the managed clone) or `resume` (finish an interrupted move).
   */
  readonly mode?: "update" | "first-move" | "resume";
  /**
   * `resume` only: the interrupted move, from its journal (never cached
   * `main`). A resume confirms exactly this operation, SHA and revision.
   */
  readonly resumeTarget?: { readonly operationId: string; readonly commit: string; readonly revision: string };
}

export const HOST_UPDATE_STATUS_SCHEMA = "mono-agent.host-update-status.v1";

/**
 * `install_changed`: rebuilt since; `inputs_changed`: channel, approved
 * upstream, registry or install identity differ from the check's;
 * `policy_unusable`: the policy is invalid or enrolls another install. In
 * these three cases the cached comparison is withheld (target shown as stale).
 */
export type UpdateStaleReason = "never_checked" | "check_failed" | "install_changed" | "inputs_changed" | "policy_unusable";

/** Typed read-only snapshot for the CLI and the console adapter. */
export interface HostUpdateStatus {
  readonly schema: typeof HOST_UPDATE_STATUS_SCHEMA;
  readonly generatedAt: string;
  readonly channel: UpdateChannel;
  readonly channelSource: "policy" | "default";
  /** `mismatch`: the policy does not exactly bind this CLI (including an unrefreshed legacy binding). */
  readonly enrollment: "enrolled" | "default" | "mismatch" | "invalid";
  readonly install: InstallSummary;
  readonly target: UpdateTarget | null;
  readonly relation: UpdateRelation | null;
  readonly availability: UpdateAvailability | null;
  readonly changes: UpdateChanges | null;
  /** How far the install is behind an available target (source checkouts). */
  readonly behind?: { readonly commits?: number; readonly releases?: number };
  /** What an available target brings; absent when unknown. */
  readonly highlights?: UpdateHighlights;
  readonly rollout: UpdateRollout;
  readonly inventory: UpdateInventory["platform"];
  readonly services: readonly UpdateServiceEntry[];
  readonly lastCheckedAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly stale: boolean;
  readonly staleReason: UpdateStaleReason | null;
  readonly error: UpdateCheckError | null;
  readonly allowConsoleApply: boolean;
  /** Scheduled background checks by the managed console (policy `autoCheck`). */
  readonly autoCheck: boolean;
  readonly apply: UpdateApplyAvailability;
}

/** Only a valid hold for a different checkout may be ignored. */
export type UpdateHoldState = "absent" | "present" | "other-checkout" | "unreadable";

/** Host-local paths for the CLI. Not part of the HTTP-safe snapshot. */
export interface HostUpdateDetail {
  readonly packageRoot: string;
  readonly cliPath: string;
  readonly checkoutRoot?: string;
  readonly policyPath: string;
  readonly statusPath: string;
  readonly updateHold?: UpdateHoldState;
  readonly unsupportedReason?: string;
  readonly enrollmentDetail?: string;
  /**
   * An npm host with no unfinished move whose managed checkout location is
   * occupied: no move can start until the owner inspects it and moves it
   * aside. `earlierMove` names the failed move that left it, only when the
   * apply journal proves it (that move recorded creating exactly this
   * directory). The CLI prints this; the console's DTO carries only fixed text.
   */
  readonly moveBlockedBy?: { readonly path: string; readonly earlierMove?: string };
  /**
   * Present under a managed-clone policy: the clone's CLI controls updates
   * and its services; `command` is the fixed way to run it. `thisCli` says
   * whether this CLI is that clone.
   */
  readonly controller?: {
    readonly sourceKind: "updater-managed-clone";
    readonly cliPath: string;
    readonly command: string;
    readonly thisCli: boolean;
  };
  /** Diagnostic text of the cached error (may name paths or git output). */
  readonly lastErrorDetail?: string;
  /**
   * CLI-only readiness (`update status` with readiness): every blocker the
   * read-only admission checks found, with its local detail and the labels
   * and ownership reasons of the services it names.
   */
  readonly readiness?: UpdateReadinessDetail;
  readonly services: readonly UpdateServiceDetail[];
}

/** One readiness blocker for the CLI (may name paths and labels). */
export interface UpdateReadinessBlocker {
  readonly code: string;
  readonly message: string;
  readonly remedy: string;
  readonly services?: readonly { readonly label: string; readonly displayName: string; readonly reason: string }[];
}

export interface UpdateReadinessDetail {
  /** `ready`: no blocker found; `candidate`: a first move with no blocker (some checks only run after cloning). */
  readonly state: "ready" | "candidate" | "blocked" | "not-assessed";
  readonly blockers: readonly UpdateReadinessBlocker[];
  readonly buildTool?: UpdateBuildTool;
  readonly unverified?: readonly string[];
  /** When readiness was assessed (a console snapshot may reuse an earlier assessment). */
  readonly checkedAt?: string;
}

export interface HostUpdateReport {
  readonly status: HostUpdateStatus;
  readonly detail: HostUpdateDetail;
}
