import { fixtureCatalog, fixtureProviders } from "../../test/agent-settings-fixture";
import { NotificationsContext, type NotificationsValue } from "../../notifications-context";
import type { SettingsLeaf } from "../../mobile-history";
import { useEffect, useLayoutEffect, useState } from "react";
import { AgentSettingsScreen } from "../../components/agent-settings/AgentSettingsScreen";
import { Dashboard } from "../../components/dashboard/Dashboard";
import { setSettingsDraft, discardSettingsDraft } from "../../settings-drafts";
import { atlas, grove } from "../fixtures";
import { agent } from "../../test/fixtures";
import { storyStore, StoryStoreProvider } from "../store";

export type Variant = "no-agent" | "capabilities-editor" | "capabilities" | "base" | "dense" | "stress" | "offline" | "unsaved" | "confirm" | "progress" | "success" | "override" | "draft-use" | "saving" | "save-error" | "loading" | "read-error" | "failure" | "not-confirmed" | "unsupported" | "unpinned" | "usage-only" | "no-usage" | "needs-action" | "usage-stale" | "provider-unsupported" | "provider-loading" | "checks-running" | "checks-complete" | "device-code" | "prompt" | "pin-pending" | "pin-failed" | "no-recent" | "restart-loading" | "confirm-no-running" | "idle";
const baseline = { ...storyStore };
type Switcher = "active" | "switched" | "vanished";
const draftUsers = new Map<string, number>();
const fixtureSource = (variant: Variant) => `atlas-story-settings-${variant}`;
function makeFixture(variant: Variant, switcher: Switcher | undefined, cacheFailure: boolean | undefined, onPinFailure: () => void) {
  const fixture = { ...baseline };
  if (cacheFailure) fixture.clearCachedData = async () => ({ status: "failed", retryable: true });
  Object.assign(fixture, { setAgentRunDefaults: variant === "saving" ? () => new Promise<void>(() => undefined) : variant === "save-error" ? async () => { throw new Error("Example save unavailable"); } : baseline.setAgentRunDefaults,
    setAgentPinned: variant === "pin-pending" ? () => new Promise<void>(() => undefined) : variant === "pin-failed" ? async () => { onPinFailure(); throw new Error("Example pin unavailable"); } : baseline.setAgentPinned,
    catalogByProvider: variant === "loading" ? {
      atlas: { status: "loading", models: [] },
      grove: { status: "loaded", models: [{ id: "preview", provider: "grove", providerLabel: "Grove Research Cloud", name: "Grove Preview" }] },
    } : {} });
  const sourceId = fixtureSource(variant);
  const supportsUsage = !["no-usage", "provider-unsupported"].includes(variant);
  Object.assign(fixture, { selectedAgent: { ...atlas, sourceId, status: variant === "offline" ? "offline" : "online", supportsCapabilitySetup: variant === "capabilities" || variant === "capabilities-editor" ? true : undefined, supportsCapabilityActions: variant === "capabilities" ? true : undefined, supportsCredentialSetup: variant === "capabilities" ? true : undefined, pinned: variant !== "unpinned",
    supportsProviderUsageHistory: supportsUsage ? true : undefined, supportsProviderUsageRefresh: supportsUsage ? true : undefined, supportsProviderAuthChecks: variant !== "usage-only" ? true : undefined,
    restart: variant === "unsupported" ? { supported: false, reason: "Restart is unavailable for this example agent." } : { supported: true },
    supportsProviderAuth: !["usage-only", "provider-unsupported"].includes(variant) ? true : undefined, supportsProviderUsage: supportsUsage ? true : undefined, providers: [{ id: "atlas", label: "Atlas Cloud", configured: true }, { id: "grove", label: "Grove Research Cloud", configured: true }],
    models: ["atlas/standard", "grove/fast"], defaultModel: "atlas/standard", defaultEffort: "medium",
    modelOptions: { "atlas/standard": { label: "Atlas Standard", reasoning: true, effortLevels: ["low", "medium", "high"] }, "grove/fast": { label: "Grove Fast", reasoning: true, effortLevels: ["low", "medium", "high"] } },
    runSettings: { config: { model: "atlas/standard", effort: "medium" }, override: ["override", "draft-use"].includes(variant) ? { model: "grove/fast", effort: "low" } : null, effective: ["override", "draft-use"].includes(variant) ? { model: "grove/fast", effort: "low", modelSource: "override", effortSource: "override" } : { model: "atlas/standard", effort: "medium", modelSource: "config", effortSource: "config" } },
    ...(variant === "loading" ? { models: ["atlas/pending"], defaultModel: "atlas/pending", modelOptions: {}, runSettings: { config: { model: "atlas/pending" }, override: null, effective: { model: "atlas/pending", modelSource: "config", effortSource: "config" } } } : {}),
  }, selectedAgentId: sourceId, activeThreads: { ...fixture.activeThreads, runningCounts: { [sourceId]: variant === "confirm-no-running" ? 0 : 1 } } });
  // The editor story uses the settings fixture's providers throughout, so its current model is catalog-backed.
  if (variant === "capabilities-editor") Object.assign(fixture.selectedAgent ?? {}, { agentSettingsVersion: 1, providers: fixtureProviders,
    models: ["morgan:standard", "harbor:deep"], defaultModel: "morgan:standard", defaultEffort: "medium",
    modelOptions: { "morgan:standard": { label: "Atlas Standard", reasoning: true, effortLevels: ["low", "medium", "high"] }, "harbor:deep": { label: "Harbor Deep", reasoning: true, effortLevels: ["low", "medium", "high"] } },
    runSettings: { config: { model: "morgan:standard", effort: "medium" }, override: null, effective: { model: "morgan:standard", effort: "medium", modelSource: "config", effortSource: "config" } } });
  Object.assign(fixture, { catalogBySource: { [sourceId]: variant === "capabilities-editor" ? fixtureCatalog : fixture.catalogByProvider } });
  Object.assign(fixture, { bootstrap: { ...baseline.bootstrap, console: { ...baseline.bootstrap.console,
    appearance: { name: "Garden Console", theme: "evergreen", monogram: "GC" } } } });
  if (switcher) Object.assign(fixture, { agents: [fixture.selectedAgent, grove, agent("morgan", { label: "Morgan" })] });
  if (variant === "no-agent") Object.assign(fixture, { selectedAgent: null, selectedAgentId: null, visibleAgents: [], agents: [] });
  return fixture;
}

function retainDraft(variant: Variant) {
  const sourceId = fixtureSource(variant);
  const users = draftUsers.get(sourceId) ?? 0;
  if (users === 0) {
    if (["unsaved", "saving", "save-error"].includes(variant)) setSettingsDraft(sourceId, { model: "grove/fast", effort: "low" });
    if (variant === "draft-use") setSettingsDraft(sourceId, { model: "", effort: "" });
  }
  draftUsers.set(sourceId, users + 1);
  return () => {
    const remaining = (draftUsers.get(sourceId) ?? 1) - 1;
    if (remaining > 0) draftUsers.set(sourceId, remaining);
    else { draftUsers.delete(sourceId); discardSettingsDraft(sourceId); }
  };
}

type PreviewProps = { readonly variant: Variant; readonly section: SettingsLeaf | null; readonly layout: "split" | "stacked"; readonly directLeaf?: boolean; readonly switcher?: Switcher; readonly notificationExample?: "enabled" | "denied" | "revoked" | "unsupported" | "degraded"; readonly cacheFailure?: boolean };
export function Preview(props: PreviewProps) {
  return <ScopedPreview key={`${props.variant}:${props.switcher ?? "none"}:${String(props.cacheFailure)}`} {...props} />;
}

function ScopedPreview({ variant, section, layout, directLeaf = false, switcher, notificationExample, cacheFailure }: PreviewProps) {
  const [fixture, setFixture] = useState<ReturnType<typeof makeFixture> | null>(null);
  const [pinError, setPinError] = useState(false);
  const [picked, setPicked] = useState<string>();
  const [navigation, setNavigation] = useState<{ initial: SettingsLeaf | null; leaf: SettingsLeaf | null }>({ initial: section, leaf: section });
  const leaf = navigation.initial === section ? navigation.leaf : section;
  useEffect(() => { setNavigation({ initial: section, leaf: section }); }, [section]);
  useLayoutEffect(() => {
    const releaseDraft = retainDraft(variant);
    setFixture(makeFixture(variant, switcher, cacheFailure, () => setPinError(true)));
    return releaseDraft;
  }, [variant, switcher, cacheFailure]);
  const sourceId = picked ?? (switcher === "switched" ? grove.sourceId : switcher === "vanished" ? "fern-former-source" : undefined);
  if (!fixture) return null;
  const content = <StoryStoreProvider value={fixture}>
    <div className="app-shell is-settings-open">
      <div className="dashboard-panel" aria-hidden={layout === "stacked" || undefined} inert={layout === "stacked"}><Dashboard settingsOpen highlightSelected={false} /></div>
      <div className="chat-region" aria-hidden="true" inert />
      <div className="settings-region"><AgentSettingsScreen {...(sourceId === undefined ? {} : { sourceId })} {...(switcher ? { onSelectAgent: setPicked } : {})} directLeaf={directLeaf && leaf !== null} section={leaf} onNavigate={next => setNavigation({ initial: section, leaf: next })} onBack={() => setNavigation({ initial: section, leaf: null })} layout={layout} onClose={() => undefined} onNotice={() => undefined} /></div>
      {pinError && <div className="toast" role="alert">Example pin unavailable</div>}
    </div>
  </StoryStoreProvider>;
  if (!notificationExample) return content;
  const optedIn = notificationExample === "enabled" || notificationExample === "degraded" || notificationExample === "revoked";
  const preference = notificationExample === "revoked" ? "denied" : notificationExample;
  const notifications: NotificationsValue = {
    preference,
    permission: preference === "denied" || preference === "unsupported" ? preference : "granted",
    optedIn,
    enabled: optedIn,
    canTest: notificationExample === "enabled",
    cleanupPending: false,
    busy: false,
    setEnabled: async () => undefined,
    reconnect: async report => { report?.("Example background push connection is unavailable."); },
    retryCleanup: async () => undefined,
    test: async report => { report?.("Example test notification queued for this device."); },
  };
  return <NotificationsContext.Provider value={notifications}>{content}</NotificationsContext.Provider>;
}
export async function waitForEnabledButton(root: HTMLElement, label: string): Promise<HTMLButtonElement> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const button = [...root.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent === label);
    if (button && !button.disabled) return button;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Enabled story control ${label} did not appear`);
}
export async function waitForButton(root: HTMLElement, label: string): Promise<HTMLButtonElement> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const button = [...root.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === label || item.textContent === label);
    if (button) return button;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Story control ${label} did not appear`);
}
