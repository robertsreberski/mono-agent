import type { AgentSettingsProcess, AgentSettingsSaveInput, SettingsV2Effect, SettingsV2Group, SettingsV2SaveInput } from "@mono-agent/channel-operator/client";

export const SETTINGS_ELIGIBILITY_REASONS = ["platform_unsupported", "not_managed", "protocol_unavailable", "target_unverified", "pending_settings", "credential_setup_unfinished", "controller_unavailable", "busy"] as const;
export const SETTINGS_RECOVERY_REASONS = ["no_confirmed_save", "restart_not_attempted", "restart_refused", "worker_running", "down_unverified", "target_changed", "owner_restore_only", "config_changed", "restore_not_done", "backup_missing", "backup_invalid", "backup_changed", "prior_invalid", "credential_setup_unfinished", "hold_expired", "review_expired", "already_used", "controller_unavailable", "busy", "automations_changed"] as const;
export type SettingsEligibility = { readonly available: true } | { readonly available: false; readonly reason: typeof SETTINGS_ELIGIBILITY_REASONS[number] };
export type SettingsRecovery = { readonly status: "available" } | { readonly status: "unavailable"; readonly reason: typeof SETTINGS_RECOVERY_REASONS[number] };
export type SettingsRestartDisposition = "not_requested" | "accepted" | "refused" | "unknown";
export type SettingsReconnect = "waiting" | "verified" | "not_confirmed" | "not_running";
export type SettingsSaveRequest = AgentSettingsSaveInput & { readonly revision: string; readonly expiresAt: string };
export type SettingsV2SaveRequest = SettingsV2SaveInput & { readonly revision: string; readonly expiresAt: string };
export interface ManagedSettingsStatus {
  readonly id: string;
  readonly reviewVersion?: 2;
  readonly save: { readonly kind: "not_done" | "unknown" } | { readonly kind: "committed"; readonly savedAt: string; readonly changeCount: number };
  readonly restart: SettingsRestartDisposition;
  readonly reconnect?: SettingsReconnect;
  readonly waitingUntil?: string;
  readonly recovery: SettingsRecovery;
  readonly restore?: {
    readonly id: string;
    readonly kind: "unknown" | "not_done" | "restored";
    readonly restoredAt?: string;
    readonly start: SettingsRestartDisposition;
    readonly reconnect?: SettingsReconnect;
    readonly waitingUntil?: string;
  };
}
export type SettingsRestoreReview = { readonly status: "ready"; readonly receipt: string; readonly expiresAt: string; readonly savedAt: string }
  | Extract<SettingsRecovery, { status: "unavailable" }>;

export type SettingsV2RestoreReview = (Extract<SettingsRestoreReview, { status: "ready" }> & {
  readonly version: 2; readonly effects: readonly SettingsV2Effect[];
}) | Extract<SettingsRecovery, { status: "unavailable" }>;

/** App-owned authority. Web passes only a source, process identity and reviewed action. */
export interface WebManagedSettingsController {
  eligibility(sourceId: string, process: AgentSettingsProcess): Promise<SettingsEligibility>;
  prepareSave(sourceId: string, id: string, input: SettingsSaveRequest | SettingsV2SaveRequest): Promise<SettingsEligibility>;
  abandonSave(sourceId: string, id: string): Promise<void>;
  status(sourceId: string, id?: string): Promise<ManagedSettingsStatus | null>;
  previewRestore(sourceId: string, id: string): Promise<SettingsRestoreReview>;
  previewRestoreV2?(sourceId: string, id: string, groups?: readonly SettingsV2Group[], subagents?: boolean): Promise<SettingsV2RestoreReview>;
  restoreV2?(sourceId: string, id: string, restoreId: string, receipt: string, reserve?: () => boolean, groups?: readonly SettingsV2Group[], subagents?: boolean): Promise<SettingsRecovery>;
  restore(sourceId: string, id: string, restoreId: string, receipt: string, reserve?: () => boolean): Promise<SettingsRecovery>;
}
