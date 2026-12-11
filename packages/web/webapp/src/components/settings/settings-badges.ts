import type { HostUpdateState } from "../../host-update";
import { updateOfferState } from "../../host-update-validate";
import type { AgentSummary, ProviderAuthStatusSnapshot } from "../../types";

export type SettingsBadge = { readonly text: string; readonly tone: "warning" | "accent" };
export const settingsWarning = (text: string): SettingsBadge => ({ text, tone: "warning" });

// Match the agent's lifetime for retained provider failure observations. A
// snapshot may stay on screen after that lifetime; no polling is needed to
// stop offering old rejection evidence when we next render the directory.
const providerFailureLifetimeMs = 86_400_000;

export function providerSettingsBadge(agent: AgentSummary | null, snapshot: ProviderAuthStatusSnapshot | null, now = Date.now()): SettingsBadge | undefined {
  if (agent?.status !== "online" || agent.supportsProviderAuth !== true || snapshot === null) return;
  // The wire can project `missing` when reading or validating the store
  // failed. Its explanatory reason is not evidence that a credential is absent.
  if (snapshot.providers.some(row => row.state === "missing" && row.unavailableReason === undefined)) return settingsWarning("Sign-in required");
  if (snapshot.providers.some(row => {
    if (row.state === "expired") return true; // Confirmed by the agent: no refresh credential.
    if (row.state === "not_applicable" || row.lastFailure?.kind !== "provider_auth") return false;
    const age = now - Date.parse(row.lastFailure.observedAt);
    return age >= 0 && age < providerFailureLifetimeMs;
  })) return settingsWarning("Needs attention");
}

export function updateSettingsBadge({ view, loadError, starting, unavailable }: HostUpdateState): SettingsBadge | undefined {
  if (view?.update.state !== "ready" || loadError || starting || unavailable) return;
  const status = view.update.status;
  // The panel's and the header's classification: an update admission would refuse is never "available".
  const offer = updateOfferState(status);
  if (offer === "update-blocked") return settingsWarning("Update blocked");
  if (offer === "update-available") return { text: "Update available", tone: "accent" };
  const { services } = status;
  if (services.some(service => service.ownership === "owned" && service.needsRestart)) return settingsWarning("Restart pending");
}

export function aggregateSettingsBadges(children: readonly (SettingsBadge | undefined)[]): SettingsBadge | undefined {
  const flagged = children.flatMap(child => child ?? []);
  return flagged.length > 1 ? settingsWarning(`${flagged.length} need attention`) : flagged[0];
}
