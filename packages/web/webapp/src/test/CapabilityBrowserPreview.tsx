import { useState } from "react";
import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import type { AgentSummary } from "../types";
import type { SettingsLeaf } from "../mobile-history";
import { AgentSettingsScreen } from "../components/agent-settings/AgentSettingsScreen";
import { Dashboard } from "../components/dashboard/Dashboard";
import { NotificationsProvider } from "../notifications";
import { fixtureCatalog, fixtureProviders } from "./agent-settings-fixture";
import { capabilityConsoleStore as storyStore } from "./capability-console-store";
import { agent } from "./fixtures";

export function CapabilityBrowserPreview({ width, older = false, degraded = false, managed = false, credentials = false, editable = false, offline = false, catalog = fixtureCatalog, settingsGroups, synthetic = false, initialLeaf = "capabilities", automations = false }: { readonly automations?: boolean; readonly editable?: boolean; readonly offline?: boolean; readonly credentials?: boolean; readonly width: number; readonly older?: boolean; readonly degraded?: boolean; readonly managed?: boolean; readonly catalog?: typeof fixtureCatalog; readonly settingsGroups?: AgentSummary["agentSettingsV2Groups"]; readonly initialLeaf?: SettingsLeaf; readonly synthetic?: boolean }) {
  const runtime = useLocalRuntime({ async *run() { yield { content: [{ type: "text", text: "Synthetic preview only" }] }; } });
  const [leaf, setLeaf] = useState<SettingsLeaf | null>(initialLeaf);
  const [sourceId, setSourceId] = useState("atlas");
  const selected = agent("atlas", { label: "Atlas", defaultModel: "atlas/standard", defaultEffort: "medium", modelOptions: { "atlas/standard": { label: "Atlas Standard" } }, status: offline ? "offline" : degraded ? "degraded" : "online", ...(editable ? { agentSettingsVersion: 1, providers: fixtureProviders, ...(settingsGroups === undefined ? {} : { agentSettingsV2Groups: settingsGroups.filter((group) => group !== "cron" && group !== "webhook-endpoints" && group !== "helpers"), ...(settingsGroups.includes("cron") ? { agentSettingsV2Cron: true as const } : {}), ...(settingsGroups.includes("helpers") ? { agentSettingsV2Helpers: true as const } : {}), ...(settingsGroups.includes("webhook-endpoints") ? { agentSettingsV2WebhookEndpoints: true as const } : {}) }) } : {}), restart: { supported: managed }, ...(automations ? { cron: { read: true, actions: true } } : {}), ...(older ? {} : { supportsCapabilitySetup: true, supportsCapabilityActions: true, ...(credentials ? { supportsCredentialSetup: true } : {}) }) });
  const grove = agent("grove", { label: "Grove" });
  Object.assign(storyStore, { selectedAgent: selected, selectedAgentId: selected.sourceId, agents: [selected, grove], visibleAgents: [selected, grove], selectedThread: null, selectedThreadId: null });
  if (editable) Object.assign(storyStore, { catalogBySource: { atlas: catalog } });
  // Same shell, actual Dashboard navigation, header, scrollport and settings
  // screen as the console. Only store/API display data are synthetic.
  return <AssistantRuntimeProvider runtime={runtime}><NotificationsProvider><div className="app-shell is-settings-open">
    <div className="dashboard-panel" aria-hidden={width <= 900 || undefined} inert={width <= 900}><Dashboard /></div>
    {synthetic && <small style={{ position: "fixed", zIndex: 300, inset: "4px 6px auto auto", fontSize: "10px", pointerEvents: "none", color: "var(--text-muted)" }}>Synthetic settings fixture</small>}
    <div className="chat-region" aria-hidden="true" inert />
    <div className="settings-region"><AgentSettingsScreen section={leaf} sourceId={sourceId} onSelectAgent={setSourceId} onNavigate={setLeaf} onBack={() => setLeaf(null)} layout={width <= 900 ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} {...(automations ? { onOpenAutomations: () => undefined } : {})} /></div>
  </div></NotificationsProvider></AssistantRuntimeProvider>;
}
