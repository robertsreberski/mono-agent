import "../settings/settings-workspace.css";
import { consoleHandoffTarget } from "../../settings-navigation";
import { CapabilitiesSection } from "./CapabilitiesSection";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { AgentSummary } from "../../types";
import { useConsoleStore } from "../../console-store";
import { clearSettingsDraftIfEqual, hasSettingsDraft, useSettingsDraft } from "../../settings-drafts";
import type { SettingsLeaf } from "../../mobile-history";
import { Icon } from "../Icon";
import { runningCountFor } from "../running-count";
import { AgentAbout, AgentPinRow, AgentSection, BuildRow } from "./AgentSection";
import { NewConversationsSection } from "./NewConversationsSection";
import { ProvidersSection } from "./ProvidersSection";
import { checkTerminal } from "./provider-auth-presentation";
import { useRestartOwner } from "./RestartOwner";
import { useProviderAuth } from "./use-provider-auth";

type ProviderState = ReturnType<typeof useProviderAuth>;
type RestartState = ReturnType<typeof useRestartOwner>;
// The two async owners must remount on their own lifetime boundaries, but the
// screen (focus, announcer, picker) must NOT be their render-prop child.
const ProvidersOwnerBridge = memo(function ProvidersOwnerBridge({ agent, onChange }: {
  readonly agent: AgentSummary; readonly onChange: (key: string, state: ProviderState) => void;
}) {
  const state = useProviderAuth(agent);
  useEffect(() => onChange(`${agent.sourceId}:${agent.generation ?? "unknown"}`, state), [agent.sourceId, agent.generation, state, onChange]);
  return null;
});
const RestartOwnerBridge = memo(function RestartOwnerBridge({ agent, onChange }: {
  readonly agent: AgentSummary; readonly onChange: (key: string, state: RestartState) => void;
}) {
  const state = useRestartOwner(agent);
  useEffect(() => onChange(agent.sourceId, state), [agent.sourceId, state, onChange]);
  return null;
});

import { hostUpdateNeedsAttention, useHostUpdate } from "../../host-update";
import { ConsoleAppearanceScreen } from "../console-appearance/ConsoleAppearanceScreen";
import { HostUpdatesScreen } from "../host-updates/HostUpdatesScreen";
import { UsageAnalyticsScreen } from "../usage-analytics/UsageAnalyticsScreen";


type Scope = "Agent" | "Console";
const leaves = {
  "new-conversations": { scope: "Agent", title: "New conversations", summary: "The model and effort new conversations start with. Existing conversations keep theirs." },
  providers: { scope: "Agent", title: "Providers", summary: "Sign-in and subscription usage for this agent." },
  usage: { scope: "Agent", title: "Usage analytics", summary: "Review quota history, model usage and conversation costs for this agent." },
  capabilities: { scope: "Agent", title: "Capabilities", summary: "Check readiness and configure the features this agent supports." },
  agent: { scope: "Agent", title: "Restart & status", summary: "Restart this agent and review its latest operation." },
  "agent-about": { scope: "Agent", title: "About this agent", summary: "The running agent build, source and supported features." },
  console: { scope: "Console", title: "Appearance", summary: null },
  updates: { scope: "Console", title: "Updates", summary: "Host update status and the builds running on this host." },
  "console-about": { scope: "Console", title: "About this console", summary: "The build serving this console across all agents." },
} as const satisfies Record<SettingsLeaf, { scope: Scope; title: string; summary: string | null }>;
const agentItems = ["new-conversations", "providers", "usage"] as const;
const advancedItems = ["capabilities", "agent", "agent-about"] as const;
const consoleItems = ["console", "updates", "console-about"] as const;
const ignoreNavigation = () => {};

type Badge = { text: string; tone: "warning" | "accent" };
function Status({ agent, dot = false }: { agent: AgentSummary; dot?: boolean }) {
  return <span className={`chat-status is-${agent.status === "online" ? "ready" : agent.status}`}>{dot && <i aria-hidden="true" />}{agent.status}</span>;
}
function NavBadge({ badge }: { badge: Badge }) {
  return <span className={`settings-nav-badge is-${badge.tone}`}>{badge.text}</span>;
}
function combinedBadge(items: readonly SettingsLeaf[], badges: Partial<Record<SettingsLeaf, Badge>>): Badge | undefined {
  const flagged = items.flatMap(item => badges[item] ?? []);
  return flagged.length > 1 ? { text: `${flagged.length} need attention`, tone: "warning" } : flagged[0];
}

export function AgentSettingsScreen({ section, intent = 0, layout, onClose, onNotice,
  onNavigate = ignoreNavigation, onBack = onClose, directLeaf = false, sourceId, onOpenConversation = ignoreNavigation,
  onOpenProject = ignoreNavigation }: {
  readonly section: SettingsLeaf | null;
  readonly intent?: number;
  readonly layout: "split" | "stacked";
  readonly onClose: () => void;
  readonly onNotice: (message: string) => void;
  readonly onNavigate?: (leaf: SettingsLeaf | null) => void;
  readonly onBack?: () => void;
  readonly directLeaf?: boolean;
  readonly sourceId?: string;
  readonly onOpenConversation?: (id: string) => void;
  readonly onOpenProject?: (id: string) => void;
}) {
  const store = useConsoleStore();
  const agent = store.selectedAgent;
  const qualified = sourceId !== undefined && (section === "usage" || section === "capabilities" || section === "agent");
  // Resolve once for both the page identity and every operation on the leaf.
  const pageAgent = qualified
    ? (agent?.sourceId === sourceId ? agent : store.agents.find(item => item.sourceId === sourceId) ?? null)
    : agent;
  const lastResolvedSource = useRef<string | null>(null);
  useEffect(() => { if (qualified && pageAgent) lastResolvedSource.current = pageAgent.sourceId; }, [qualified, pageAgent?.sourceId]);
  const restartAgent = section === "capabilities" || section === "agent" ? pageAgent : agent;
  const [providerOwner, setProviderOwner] = useState<{ key: string; state: ProviderState } | null>(null);
  const [restartOwner, setRestartOwner] = useState<{ key: string; state: RestartState } | null>(null);
  const onProviderChange = useCallback((key: string, state: ProviderState) => setProviderOwner({ key, state }), []);
  const onRestartChange = useCallback((key: string, state: RestartState) => setRestartOwner({ key, state }), []);
  const opensAgentOwners = section === null || (section !== "usage" && leaves[section].scope === "Agent");
  const [visitedAgent, setVisitedAgent] = useState(opensAgentOwners);
  useEffect(() => { if (opensAgentOwners) setVisitedAgent(true); }, [opensAgentOwners]);
  const providerKey = agent ? `${agent.sourceId}:${agent.generation ?? "unknown"}` : null;
  const provider = providerOwner?.key === providerKey ? providerOwner.state : null;
  const restart = restartOwner?.key === restartAgent?.sourceId ? restartOwner?.state ?? null : null;
  const registered = section === null ? null : leaves[section];
  const page = useRef<HTMLElement>(null);
  const headerTitle = useRef<HTMLHeadingElement>(null);
  const directoryTitle = useRef<HTMLHeadingElement>(null);
  const directory = useRef<HTMLElement>(null);
  const directoryScroller = useRef<HTMLDivElement>(null);
  const directoryOffset = useRef(0);
  const directoryOrigin = useRef<SettingsLeaf | null>(null);
  const previous = useRef<SettingsLeaf | null>(null);
  const lastNav = useRef<{ section: SettingsLeaf | null; intent: number } | null>(null);
  const id = useId();
  const [narrowPane, setNarrowPane] = useState(window.innerWidth < 1200);
  useEffect(() => {
    const pane = page.current;
    if (!pane || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (width) setNarrowPane(width < 600);
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const [expanded, setExpanded] = useState(() => ({ Agent: true, Console: !agent || registered?.scope === "Console" }));
  const [returning, setReturning] = useState(false);
  const [pushed, setPushed] = useState(false);
  const mobile = layout === "stacked";
  const useMobile = useRef(mobile); useMobile.current = mobile;
  const draftOwner = agent?.sourceId;
  const savedModel = agent?.runSettings.override?.model ?? "";
  const savedEffort = agent?.runSettings.override?.effort ?? "";
  const savedContext = agent?.runSettings.override?.context1M ?? null;
  const draft = useSettingsDraft(draftOwner ?? "");
  useEffect(() => {
    if (draftOwner !== undefined) clearSettingsDraftIfEqual(draftOwner, { model: savedModel, effort: savedEffort, context1M: savedContext });
  }, [draftOwner, savedModel, savedEffort, savedContext]);
  const update = useHostUpdate().view;
  const badges: Partial<Record<SettingsLeaf, Badge>> = {};
  if (agent && hasSettingsDraft(draft, agent.runSettings.override)) badges["new-conversations"] = { text: "Unsaved", tone: "warning" };
  if (agent?.status === "online" && provider?.status?.providers.some(row => row.state === "missing")) badges.providers = { text: "Sign-in required", tone: "warning" };
  else if (agent?.status === "online" && provider?.status?.providers.some(row => row.lastFailure?.kind === "provider_auth")) badges.providers = { text: "Needs attention", tone: "warning" };
  if (hostUpdateNeedsAttention(update)) badges.updates = update?.update.state === "ready" && update.update.status.availability?.state === "available"
    ? { text: "Update available", tone: "accent" } : { text: "Restart pending", tone: "warning" };

  useLayoutEffect(() => {
    if (lastNav.current?.section === section && lastNav.current.intent === intent) return;
    const first = lastNav.current === null;
    lastNav.current = { section, intent };
    const prior = previous.current;
    previous.current = section;
    setReturning(section === null && prior !== null);
    setPushed(!first && section !== null && prior === null);
    if (registered) setExpanded(current => current[registered.scope] ? current : { ...current, [registered.scope]: true });
    if (section === null && useMobile.current) {
      if (directoryScroller.current) directoryScroller.current.scrollTop = directoryOffset.current;
      const origin = directoryOrigin.current ?? prior;
      const target = origin ? directory.current?.querySelector<HTMLElement>(`[data-settings-leaf="${origin}"]`) : null;
      if (target?.getClientRects().length) target.focus({ preventScroll: true });
      else directoryTitle.current?.focus({ preventScroll: true });
    } else {
      if (page.current) page.current.scrollTop = 0;
      headerTitle.current?.focus({ preventScroll: true });
    }
  }, [intent, section, registered]);
  const previousProviderPage = useRef(section);
  useEffect(() => {
    if (previousProviderPage.current === "providers" && section !== "providers") provider?.setInputValue("");
    previousProviderPage.current = section;
  }, [provider, section]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || document.querySelector('[data-slot="model-selector-content"], [role="dialog"][aria-modal="true"]')) return;
      event.preventDefault(); event.stopPropagation();
      if (mobile) onBack(); else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobile, onBack, onClose]);

  const [announcement, setAnnouncement] = useState("");
  const announcementSource = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    announcementSource.current = draftOwner;
    return () => { announcementSource.current = undefined; };
  }, [draftOwner]);
  const eventState = { usageRefreshing: provider?.usageRefreshing, usageFeedback: provider?.usageFeedback,
    check: provider?.check, session: provider?.session, restartStage: restart?.progressStage,
    restartOutcome: restart?.outcome, restartUnknown: restart?.requestUnknown };
  const previousEvents = useRef<typeof eventState | null>(null);
  useEffect(() => { previousEvents.current = null; setAnnouncement(""); }, [agent?.sourceId]);
  useEffect(() => {
    const previous = previousEvents.current;
    previousEvents.current = eventState;
    if (previous === null) return;
    if (eventState.restartOutcome && previous.restartOutcome !== eventState.restartOutcome) setAnnouncement(`Restart ${eventState.restartOutcome}.`);
    else if (eventState.restartUnknown && previous.restartUnknown !== eventState.restartUnknown) setAnnouncement(eventState.restartUnknown);
    else if (eventState.restartStage && previous.restartStage !== eventState.restartStage) setAnnouncement(`Restart: ${eventState.restartStage.replace("_", " ")}.`);
    else if (eventState.check && (eventState.check.id !== previous.check?.id || eventState.check.state !== previous.check?.state)) setAnnouncement(checkTerminal(eventState.check.state) ? "Provider access checks finished." : "Provider access checks started.");
    else if (eventState.session && (eventState.session.id !== previous.session?.id || eventState.session.state !== previous.session?.state)) setAnnouncement(`Sign-in ${eventState.session.state.replaceAll("_", " ")}.`);
    else if (eventState.usageFeedback && eventState.usageFeedback !== previous.usageFeedback) setAnnouncement(eventState.usageFeedback.tone === "warning" ? "Subscription limits could not be refreshed." : eventState.usageFeedback.tone === "pending" ? "Usage refresh started." : "Subscription limits refreshed.");
    else if (eventState.usageRefreshing && !previous.usageRefreshing) setAnnouncement("Usage refresh started.");
  }, [provider?.usageRefreshing, provider?.usageFeedback, provider?.check, provider?.session, restart?.progressStage, restart?.outcome, restart?.requestUnknown]);

  const navigate = (leaf: SettingsLeaf | null) => {
    if (section === null && leaf !== null && directoryScroller.current) {
      directoryOffset.current = directoryScroller.current.scrollTop;
      directoryOrigin.current = leaf;
    }
    onNavigate(leaf);
  };
  const renderLeaves = (items: readonly SettingsLeaf[]) => <ul className="settings-leaves">{items.map(item => <li key={item} className="settings-leaf-item">
    <button type="button" className="settings-leaf" data-settings-leaf={item} aria-current={section === item ? "page" : undefined} onClick={() => navigate(item)}>
      <span className="settings-leaf-label">{leaves[item].title}</span>{badges[item] && <NavBadge badge={badges[item]} />}
      <Icon name="chevron" size={14} className="settings-leaf-chevron" />
    </button>
  </li>)}</ul>;
  const handoff = sourceId ?? consoleHandoffTarget(window.location.href);
  const noAgent = handoff ? `Waiting for ${handoff} to be discovered. No other agent has been selected.` : "No agent is connected. Agent settings appear here as soon as one is discovered.";
  const unavailable = qualified && (lastResolvedSource.current === sourceId || consoleHandoffTarget(window.location.href) !== sourceId)
    ? `The requested agent ${sourceId} is unavailable.` : noAgent;
  const renderScope = (scope: Scope) => {
    const isAgent = scope === "Agent";
    const badge = expanded[scope] ? undefined : combinedBadge(isAgent ? [...agentItems, ...advancedItems] : consoleItems, badges);
    return <li className="settings-scope">
      <div className="dashboard-section-label settings-scope-head">
        <button type="button" className="dashboard-section-toggle settings-scope-toggle" aria-expanded={expanded[scope]} aria-controls={`${id}-${scope}`}
          aria-describedby={badge ? `${id}-badge-${scope}` : undefined} onClick={() => setExpanded(current => ({ ...current, [scope]: !current[scope] }))}>
          <span className="dashboard-section-chevron" aria-hidden="true"><Icon name="chevron" size={12} /></span>{scope}
          {(!isAgent || !agent || !expanded[scope]) && <span className={`settings-scope-note${isAgent && agent ? " is-name" : ""}`}>{isAgent ? agent?.label ?? "None connected" : "Shared by all agents"}</span>}
        </button>
        {badge && <span id={`${id}-badge-${scope}`}><NavBadge badge={badge} /></span>}
      </div>
      <div className="settings-scope-body" id={`${id}-${scope}`} hidden={!expanded[scope]}>
        {isAgent ? agent ? <>
          <div className="settings-agent-switch">
            <div className="settings-agent-switch-trigger" aria-label={`${agent.label}, ${agent.status}`} role="group">
              <span className={`settings-agent-switch-tile${agent.status === "offline" ? " is-offline" : ""}`} aria-hidden="true">{agent.label.slice(0, 2).toUpperCase()}</span>
              <span className="settings-agent-switch-name">{agent.label}</span>{agent.status !== "online" && <Status agent={agent} />}
            </div>
            <AgentPinRow key={agent.sourceId} agent={agent} />
          </div>
          {renderLeaves(agentItems)}<div className="thread-search-group settings-leaf-group">Advanced</div>{renderLeaves(advancedItems)}
        </> : <p className="agent-strip-empty settings-scope-empty">{noAgent}</p> : renderLeaves(consoleItems)}
      </div>
    </li>;
  };
  const backButton = (label: string) => <button type="button" className="project-back settings-back" aria-label={label} onClick={onBack}><Icon name="chevron-left" size={18} /></button>;
  const confirmRestart = (source: string): void => {
    if (source !== restartAgent?.sourceId || !restart || restart.readState !== "ready") return;
    const inProgress = restart.requesting || (restart.operationId !== undefined && restart.outcome === undefined);
    if (!inProgress) {
      if (restart.disabled) return;
      restart.restartAgain();
    }
    navigate("agent");
  };
  const capabilityRestart = restartAgent && restart ? { ...restart, restartAgain: () => confirmRestart(restartAgent.sourceId) } : null;
  const consoleBuild = store.bootstrap?.console?.build;
  return <div className="settings-workspace" data-view={section === null ? "directory" : "page"} data-dir-motion={returning ? "back" : undefined} data-leaf-motion={pushed ? "push" : undefined} data-modal-surface="settings">
    {restartAgent && (visitedAgent || opensAgentOwners) && <RestartOwnerBridge key={restartAgent.sourceId} agent={restartAgent} onChange={onRestartChange} />}
    {agent && (visitedAgent || opensAgentOwners) && <ProvidersOwnerBridge key={providerKey} agent={agent} onChange={onProviderChange} />}
    <div className="sr-only" role="status" aria-atomic="true">{announcement}</div>
    <nav ref={directory} className="settings-directory" aria-label="Settings">
      <header className="settings-header settings-directory-header">
        {mobile && backButton("Back from settings")}
        {mobile ? <h1 className="settings-directory-title" tabIndex={-1} ref={directoryTitle}>Settings</h1>
          : <button type="button" className="settings-directory-title" onClick={() => navigate(null)}>Settings</button>}
      </header>
      <div className="settings-directory-scroll" ref={directoryScroller}><ul className="settings-scopes">{renderScope("Agent")}{renderScope("Console")}</ul></div>
    </nav>
    <section className="settings-screen settings-page" data-leaf={section ?? "overview"} data-section={section ?? "index"} aria-labelledby={`${id}-title`}>
      <header className="settings-header">
        {mobile && backButton(directLeaf ? "Back from settings" : "Back to settings")}
        <div className="settings-title-block">
          <span className="eyebrow">{registered?.scope === "Agent" ? `Agent${pageAgent ? ` · ${pageAgent.label}` : ""}` : registered?.scope ?? "Settings"}</span>
          <h1 ref={headerTitle} id={`${id}-title`} tabIndex={-1} className="settings-agent-name">{registered?.title ?? "Overview"}</h1>
        </div>
        {registered?.scope === "Agent" && pageAgent && <Status agent={pageAgent} dot />}
        {!mobile && <span className="settings-header-actions"><button type="button" className="icon-button" aria-label="Close settings" onClick={onClose}><Icon name="close" size={16} /></button></span>}
      </header>
      <main className="settings-content" ref={page}>
        <div className="settings-pane">
          {mobile && directLeaf && <button type="button" className="settings-button is-ghost" onClick={() => navigate(null)}>All settings</button>}
          {registered?.summary && <p className="settings-section-summary">{registered.summary}</p>}
          {registered?.scope === "Agent" && !pageAgent && <p className="settings-notice">{unavailable}</p>}
          {registered?.scope === "Agent" && pageAgent?.status === "offline" && <div className="settings-notice">{pageAgent.label} is offline. Changes that need the agent are paused. Using the agent config still works.</div>}
          {section === null && <div className="settings-group">
            {(["Agent", "Console"] as const).map(scope => <button key={scope} type="button" className="settings-row" disabled={scope === "Agent" && !agent}
              onClick={() => navigate(scope === "Agent" ? "new-conversations" : "console")}>
              <span className="settings-row-copy"><span className="settings-row-title">{scope}</span><span className="settings-row-note">{scope === "Agent" ? agent?.label ?? "None connected" : "Shared by all agents"}</span></span>
              <Icon name="chevron" size={14} />
            </button>)}
          </div>}
          {section === "new-conversations" && agent && <section data-settings-target="new-conversations" className="settings-page-section">
            <NewConversationsSection key={agent.sourceId} agent={agent} onNotice={message => { setAnnouncement(message); onNotice(message); }} onSaveError={message => { if (announcementSource.current === agent.sourceId) setAnnouncement(message); }} />
          </section>}
          {section === "providers" && agent && <section className="settings-page-section">
            {provider ? <ProvidersSection agent={agent} controller={provider} compact={mobile || narrowPane} /> : <p className="settings-row-note">Loading provider status…</p>}
          </section>}
          {section === "agent" && pageAgent && (restart ? <AgentSection agent={pageAgent} restart={restart} runningCount={pageAgent.status === "offline" ? undefined : runningCountFor(pageAgent, store.activeThreads)} /> : <p className="settings-row-note">Checking restart status…</p>)}
          {restartAgent && <CapabilitiesSection key={restartAgent.sourceId} active={section === "capabilities"} agent={restartAgent} restart={capabilityRestart} />}
          {section === "agent-about" && agent && <AgentAbout agent={agent} consoleBuild={consoleBuild} includeConsoleBuild={false} />}
          {section === "console" && <ConsoleAppearanceScreen layout={layout} onClose={onClose} embedded />}
          {section === "updates" && <HostUpdatesScreen layout={layout} onClose={onClose} embedded />}
          {section === "console-about" && <><div className="settings-group"><BuildRow label="Console build" build={consoleBuild} /></div><button type="button" className="settings-button" onClick={() => navigate("updates")}>View updates</button></>}
          {section === "usage" && <UsageAnalyticsScreen embedded agent={pageAgent} onClose={onClose} onOpenConversation={onOpenConversation} onOpenProject={onOpenProject} />}
        </div>
      </main>
    </section>
  </div>;
}
