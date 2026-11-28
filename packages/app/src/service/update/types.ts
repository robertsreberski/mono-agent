/**
 * Read-only host update model. Everything in {@link HostUpdateStatus} is safe
 * for an owner-facing HTTP surface: it carries no absolute paths, credentials,
 * remote URLs or raw launchd definitions. Host-local paths live only in
 * {@link HostUpdateDetail}, which the CLI prints and the console must not.
 */

export const UPDATE_CHANNELS = ["stable", "nightly"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

/** Policy source kinds. Detection produces only checkout and npm installs today. */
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
  | { readonly state: "unattested"; readonly reason: "missing" | "malformed" | "unsafe" }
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
  | "requires_source_checkout";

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
  | { readonly kind: "unavailable"; readonly reason: string };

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
}

export type UpdateCheckErrorCode =
  | "unsupported_install"
  | "policy_install_mismatch"
  | "policy_invalid"
  | "git_unavailable"
  | "upstream_untrusted"
  | "fetch_failed"
  | "target_unresolved"
  | "registry_failed"
  | "registry_invalid"
  | "stable_tag_missing"
  | "stable_tag_not_on_main"
  | "busy"
  | "internal";

export interface UpdateCheckError {
  readonly code: UpdateCheckErrorCode;
  readonly message: string;
  readonly at: string;
}

export type UpdateServiceOwnership = "owned" | "managed-elsewhere" | "unknown";

/**
 * Per-service running build. Phase A cannot read running identities, so the
 * slot is always unknown; the console adapter fills a known variant later.
 */
export type UpdateRunningBuild =
  | { readonly state: "unknown"; readonly reason: "build_identity_unavailable" };

export interface UpdateServiceEntry {
  /** Stable opaque id derived from the launchd label. */
  readonly id: string;
  readonly kind: "agent" | "web-console";
  readonly displayName: string;
  readonly ownership: UpdateServiceOwnership;
  readonly ownershipReason: string;
  /** Null when launchd state could not be read. */
  readonly loaded: boolean | null;
  readonly runningBuild: UpdateRunningBuild;
}

/** CLI-only service detail. Never expose over HTTP. */
export interface UpdateServiceDetail {
  readonly id: string;
  readonly label: string;
  readonly plistPath: string;
  readonly controllerCliPath?: string;
  readonly configPath?: string;
  readonly cwd?: string;
}

export interface UpdateInventory {
  readonly platform: "launchd" | "unsupported";
  readonly services: readonly UpdateServiceEntry[];
  readonly details: readonly UpdateServiceDetail[];
}

export interface UpdateRollout {
  /** Whether this install's build is the target; null before a target is known. */
  readonly targetBuilt: boolean | null;
  /** Whether running services still need a restart onto the built target. */
  readonly restart: { readonly state: "unknown"; readonly reason: "build_identity_unavailable" };
}

export interface UpdateApplyAvailability {
  readonly available: false;
  readonly reasons: readonly { readonly code: string; readonly message: string }[];
}

export const HOST_UPDATE_STATUS_SCHEMA = "mono-agent.host-update-status.v1";

export type UpdateStaleReason = "never_checked" | "check_failed" | "install_changed";

/** Typed read-only snapshot for the CLI and the console adapter. */
export interface HostUpdateStatus {
  readonly schema: typeof HOST_UPDATE_STATUS_SCHEMA;
  readonly generatedAt: string;
  readonly channel: UpdateChannel;
  readonly channelSource: "policy" | "default";
  /** `mismatch`: the policy enrolls a different install than this CLI. */
  readonly enrollment: "enrolled" | "default" | "mismatch" | "invalid";
  readonly install: InstallSummary;
  readonly target: UpdateTarget | null;
  readonly relation: UpdateRelation | null;
  readonly availability: UpdateAvailability | null;
  readonly changes: UpdateChanges | null;
  readonly rollout: UpdateRollout;
  readonly inventory: UpdateInventory["platform"];
  readonly services: readonly UpdateServiceEntry[];
  readonly lastCheckedAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly stale: boolean;
  readonly staleReason: UpdateStaleReason | null;
  readonly error: UpdateCheckError | null;
  readonly allowConsoleApply: boolean;
  readonly apply: UpdateApplyAvailability;
}

/** Host-local paths for the CLI. Not part of the HTTP-safe snapshot. */
export interface HostUpdateDetail {
  readonly packageRoot: string;
  readonly cliPath: string;
  readonly checkoutRoot?: string;
  readonly policyPath: string;
  readonly statusPath: string;
  readonly unsupportedReason?: string;
  readonly enrollmentDetail?: string;
  readonly services: readonly UpdateServiceDetail[];
}

export interface HostUpdateReport {
  readonly status: HostUpdateStatus;
  readonly detail: HostUpdateDetail;
}
