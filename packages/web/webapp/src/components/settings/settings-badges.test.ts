import { describe, expect, it } from "vitest";
import type { HostUpdateState } from "../../host-update";
import { parseHostUpdateView } from "../../host-update-validate";
import { agent } from "../../test/fixtures";
import { availableNightly, checkFailed, neverChecked, readinessBlocked, restartPending, upToDate, view } from "../../test/host-update-fixtures";
import type { ProviderAuthProviderStatus, ProviderAuthStatusSnapshot } from "../../types";
import { aggregateSettingsBadges, providerSettingsBadge, settingsWarning, updateSettingsBadge } from "./settings-badges";

const now = Date.parse("2030-01-03T00:00:00.000Z");
const atlas = agent("atlas", { supportsProviderAuth: true });
const present: ProviderAuthProviderStatus = { providerId: "atlas", label: "Atlas", usages: [], state: "present", verification: "not_verified", methods: [] };
const status = (...providers: ProviderAuthProviderStatus[]): ProviderAuthStatusSnapshot => ({ schema: "mono-agent.provider-auth.v1", providers, generatedAt: new Date(now).toISOString() });
const rejected = (observedAt: string): ProviderAuthProviderStatus => ({ ...present, lastFailure: { kind: "provider_auth", message: "Example credential refused", observedAt } });

describe("settings directory badges", () => {
  it("reports missing credentials or an observed recent auth rejection", () => {
    expect(providerSettingsBadge(atlas, status({ ...present, state: "missing" }), now)?.text).toBe("Sign-in required");
    expect(providerSettingsBadge(atlas, status(rejected("2030-01-02T18:00:00.000Z")), now)?.text).toBe("Needs attention");
  });
  it("flags confirmed expiry without refresh but does not turn unreadable credentials into absence", () => {
    expect(providerSettingsBadge(atlas, status({ ...present, state: "expired", expiresAt: "2030-01-02T18:00:00.000Z" }), now)?.text).toBe("Needs attention");
    for (const unavailableReason of ["Pi auth store is unsafe (unreadable).", "Ambient credential evidence cannot establish a usable credential.", "Stored OAuth credential has an invalid expiry."]) {
      expect(providerSettingsBadge(atlas, status({ ...present, state: "missing", unavailableReason }), now)).toBeUndefined();
    }
  });
  it("does not infer an issue from unknown, stale, unsupported or transport-only evidence", () => {
    expect(providerSettingsBadge(atlas, null, now)).toBeUndefined();
    expect(providerSettingsBadge(atlas, status(present, rejected("2030-01-01T18:00:00.000Z")), now)).toBeUndefined();
    expect(providerSettingsBadge(atlas, status({ ...present, lastFailure: { kind: "provider_unavailable", message: "Example timeout", observedAt: new Date(now).toISOString() } }), now)).toBeUndefined();
    expect(providerSettingsBadge({ ...atlas, status: "offline" }, status({ ...present, state: "missing" }), now)).toBeUndefined();
    expect(providerSettingsBadge(agent("grove"), status({ ...present, state: "missing" }), now)).toBeUndefined();
  });
  it("distinguishes offered builds and owned restarts, not stale or unknown state", () => {
    const update = (fixture: typeof availableNightly, loadError = false): HostUpdateState => ({
      view: parseHostUpdateView(view(fixture)) ?? null, loading: false, loadError,
      requesting: false, checkFeedback: null, starting: false, unavailable: false,
    });
    expect(updateSettingsBadge(update(availableNightly))?.text).toBe("Update available");
    // Admission would refuse it: blocked, never "available".
    expect(updateSettingsBadge(update(readinessBlocked))).toEqual({ text: "Update blocked", tone: "warning" });
    expect(updateSettingsBadge(update(restartPending))?.text).toBe("Restart pending");
    expect(updateSettingsBadge(update(upToDate))).toBeUndefined();
    expect(updateSettingsBadge(update({ ...checkFailed, services: upToDate.services }))).toBeUndefined();
    expect(updateSettingsBadge(update({ ...checkFailed, services: restartPending.services }))?.text).toBe("Restart pending");
    expect(updateSettingsBadge(update({ ...neverChecked, services: upToDate.services }))).toBeUndefined();
    expect(updateSettingsBadge(update(availableNightly, true))).toBeUndefined();
    const elsewhere = { ...restartPending, services: restartPending.services.map(service => ({ ...service, ownership: "managed-elsewhere" as const })) };
    expect(updateSettingsBadge(update(elsewhere))).toBeUndefined();
  });
  it("repeats a sole child but counts multiple flagged pages", () => {
    const signIn = settingsWarning("Sign-in required");
    expect(aggregateSettingsBadges([undefined])).toBeUndefined();
    expect(aggregateSettingsBadges([undefined, signIn])).toEqual(signIn);
    expect(aggregateSettingsBadges([signIn, settingsWarning("Unsaved")])?.text).toBe("2 need attention");
  });
});
