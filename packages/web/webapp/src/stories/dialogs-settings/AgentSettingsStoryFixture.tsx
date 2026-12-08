import type { SettingsLeaf } from "../../mobile-history";
import { useEffect, useState } from "react";
import { AgentSettingsScreen } from "../../components/agent-settings/AgentSettingsScreen";
import { Dashboard } from "../../components/dashboard/Dashboard";
import { setSettingsDraft, discardSettingsDraft } from "../../settings-drafts";
import { atlas, grove } from "../fixtures";
import { agent } from "../../test/fixtures";
import { storyStore } from "../store";

export type Variant = "no-agent" | "capabilities" | "base" | "dense" | "stress" | "offline" | "unsaved" | "confirm" | "progress" | "success" | "override" | "draft-use" | "saving" | "save-error" | "loading" | "read-error" | "failure" | "not-confirmed" | "unsupported" | "unpinned" | "usage-only" | "no-usage" | "needs-action" | "usage-stale" | "provider-unsupported" | "provider-loading" | "checks-running" | "checks-complete" | "device-code" | "prompt" | "pin-pending" | "pin-failed" | "no-recent" | "restart-loading" | "confirm-no-running" | "idle";
const defaultSave = storyStore.setAgentRunDefaults;
const defaultPin = storyStore.setAgentPinned;
const originalAgents = storyStore.agents;
const originalBootstrap = storyStore.bootstrap;
const select = (variant: Variant, onPinFailure: () => void) => {
  Object.assign(storyStore, { setAgentRunDefaults: variant === "saving" ? () => new Promise<void>(() => undefined) : variant === "save-error" ? async () => { throw new Error("Example save unavailable"); } : defaultSave,
    setAgentPinned: variant === "pin-pending" ? () => new Promise<void>(() => undefined) : variant === "pin-failed" ? async () => { onPinFailure(); throw new Error("Example pin unavailable"); } : defaultPin,
    catalogByProvider: variant === "loading" ? { atlas: { status: "loading", models: [] } } : {} });
  const sourceId = `atlas-story-settings-${variant}`;
  Object.assign(storyStore, { selectedAgent: { ...atlas, sourceId, status: variant === "offline" ? "offline" : "online", supportsCapabilitySetup: variant === "capabilities" ? true : undefined, supportsCapabilityActions: variant === "capabilities" ? true : undefined, supportsCredentialSetup: variant === "capabilities" ? true : undefined, pinned: variant !== "unpinned",
    supportsProviderUsageRefresh: variant !== "no-usage" ? true : undefined, supportsProviderAuthChecks: variant !== "usage-only" ? true : undefined,
    restart: variant === "unsupported" ? { supported: false, reason: "Restart is unavailable for this example agent." } : { supported: true },
    supportsProviderAuth: !["usage-only", "provider-unsupported"].includes(variant) ? true : undefined, supportsProviderUsage: !["no-usage", "provider-unsupported"].includes(variant) ? true : undefined, providers: [{ id: "atlas", label: "Atlas Cloud", configured: true }, { id: "grove", label: "Grove Research Cloud", configured: true }],
    models: ["atlas/standard", "grove/fast"], defaultModel: "atlas/standard", defaultEffort: "medium",
    modelOptions: { "atlas/standard": { label: "Atlas Standard", reasoning: true, effortLevels: ["low", "medium", "high"] }, "grove/fast": { label: "Grove Fast", reasoning: true, effortLevels: ["low", "medium", "high"] } },
    runSettings: { config: { model: "atlas/standard", effort: "medium" }, override: ["override", "draft-use"].includes(variant) ? { model: "grove/fast", effort: "low" } : null, effective: ["override", "draft-use"].includes(variant) ? { model: "grove/fast", effort: "low", modelSource: "override", effortSource: "override" } : { model: "atlas/standard", effort: "medium", modelSource: "config", effortSource: "config" } },
    ...(variant === "loading" ? { models: ["atlas/pending"], defaultModel: "atlas/pending", modelOptions: {}, runSettings: { config: { model: "atlas/pending" }, override: null, effective: { model: "atlas/pending", modelSource: "config", effortSource: "config" } } } : {}),
  }, selectedAgentId: sourceId, activeThreads: { ...storyStore.activeThreads, runningCounts: { [sourceId]: variant === "confirm-no-running" ? 0 : 1 } } });
  Object.assign(storyStore, { catalogBySource: { [sourceId]: storyStore.catalogByProvider } });
  if (["unsaved", "saving", "save-error"].includes(variant)) setSettingsDraft(sourceId, { model: "grove/fast", effort: "low" });
  if (variant === "draft-use") setSettingsDraft(sourceId, { model: "", effort: "" });
};
export function Preview({ variant, section, layout, directLeaf = false, switcher }: { readonly variant: Variant; readonly section: SettingsLeaf | null; readonly layout: "split" | "stacked"; directLeaf?: boolean; switcher?: "active" | "switched" | "vanished" }) {
  const [pinError, setPinError] = useState(false);
  const [picked, setPicked] = useState<string>();
  const [navigation, setNavigation] = useState<{ initial: SettingsLeaf | null; leaf: SettingsLeaf | null }>({ initial: section, leaf: section });
  const leaf = navigation.initial === section ? navigation.leaf : section;
  useEffect(() => { setNavigation({ initial: section, leaf: section }); }, [section]);
  select(variant, () => setPinError(true));
  Object.assign(storyStore, { bootstrap: { ...originalBootstrap, console: { ...originalBootstrap.console,
    appearance: { name: "Garden Console", theme: "evergreen", monogram: "GC" } } } });
  if (switcher) Object.assign(storyStore, { agents: [storyStore.selectedAgent, grove, agent("morgan", { label: "Morgan" })] });
  const sourceId = picked ?? (switcher === "switched" ? grove.sourceId : switcher === "vanished" ? "fern-former-source" : undefined);
  if (variant === "no-agent") Object.assign(storyStore, { selectedAgent: null, selectedAgentId: null, visibleAgents: [], agents: [] });
  useEffect(() => () => { discardSettingsDraft(`atlas-story-settings-${variant}`); Object.assign(storyStore, { selectedAgent: atlas, selectedAgentId: atlas.sourceId, setAgentRunDefaults: defaultSave, setAgentPinned: defaultPin, catalogByProvider: {}, catalogBySource: {}, bootstrap: originalBootstrap, visibleAgents: originalAgents, agents: originalAgents }); }, [variant]);
  return <div className="app-shell is-settings-open"><div className="dashboard-panel" aria-hidden={layout === "stacked" || undefined} inert={layout === "stacked"}><Dashboard settingsOpen highlightSelected={false} /></div><div className="chat-region" aria-hidden="true" inert /><div className="settings-region"><AgentSettingsScreen {...(sourceId === undefined ? {} : { sourceId })} {...(switcher ? { onSelectAgent: setPicked } : {})} directLeaf={directLeaf && leaf !== null} section={leaf} onNavigate={next => setNavigation({ initial: section, leaf: next })} onBack={() => setNavigation({ initial: section, leaf: null })} layout={layout} onClose={() => undefined} onNotice={() => undefined} /></div>{pinError && <div className="toast" role="alert">Example pin unavailable</div>}</div>;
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
