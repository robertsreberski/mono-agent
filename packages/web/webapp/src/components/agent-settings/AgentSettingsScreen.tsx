import { ManagedSettingsStatusGroup, useManagedSettingsOwner } from "./ManagedSettingsStatus";
import { useSettingsCatalog } from "./AgentSettingsField";
import { useAgentSettingsEditor, type AgentSettingsEditor } from "./use-agent-settings-editor";
import "../settings/settings-workspace.css";
import { consoleHandoffTarget } from "../../settings-navigation";
import type { CapabilityAnchor } from "./CapabilityTree";
import { CapabilitiesSection, capabilityNeedsAttention, useCapabilitySession } from "./CapabilitiesSection";
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import type { AgentSummary } from "../../types";
import { useConsoleStore } from "../../console-store";
import { clearSettingsDraftIfEqual, hasSettingsDraft, useSettingsDraft } from "../../settings-drafts";
import type { SettingsLeaf } from "../../mobile-history";
import { BrowserDataSection, BrowserNotificationsSection } from "../settings/BrowserSettingsSections";
import { ChromeExtensionSection } from "../settings/ChromeExtensionSection";
import { SettingsAgentPicker } from "../settings/SettingsAgentPicker";
import { Icon } from "../Icon";
import { runningCountFor } from "../running-count";
import { AgentLogoSettings } from "./AgentLogoSettings";
import { AgentAbout, AgentPinRow, AgentSection, BuildRow } from "./AgentSection";
import { NewConversationsSection } from "./NewConversationsSection";
import { ActiveProviderIds } from "./AddProvider";
import { ProviderSetup } from "./ProviderSetup";
import { ProvidersSection } from "./ProvidersSection";
import { SubagentsSection, subagentsBadgeCount } from "./SubagentsSection";
import { checkTerminal } from "./provider-auth-presentation";
import { useRestartOwner } from "./RestartOwner";
import { useProviderAuth } from "./use-provider-auth";

type ProviderState = ReturnType<typeof useProviderAuth>;
type RestartState = ReturnType<typeof useRestartOwner>;
// The two async owners must remount on their own lifetime boundaries, but the
// screen (focus, announcer, picker) must NOT be their render-prop child.
const ProvidersOwnerBridge = memo(function ProvidersOwnerBridge({ agent, ownerKey, onChange }: {
  readonly ownerKey: string;
  readonly agent: AgentSummary; readonly onChange: (key: string, state: ProviderState) => void;
}) {
  const state = useProviderAuth(agent);
  useEffect(() => onChange(ownerKey, state), [ownerKey, state, onChange]);
  return null;
});
const RestartOwnerBridge = memo(function RestartOwnerBridge({ agent, onChange }: {
  readonly agent: AgentSummary; readonly onChange: (agent: AgentSummary, state: RestartState | null) => void;
}) {
  const state = useRestartOwner(agent);
  useEffect(() => onChange(agent, state), [agent, state, onChange]);
  useEffect(() => () => onChange(agent, null), [agent.sourceId, onChange]);
  return null;
});

import { useHostUpdate } from "../../host-update";
import { ConsoleAppearanceFields, useConsoleAppearanceDraft } from "../console-appearance/ConsoleAppearanceScreen";
import { HostUpdatesScreen } from "../host-updates/HostUpdatesScreen";
import { UsageAnalyticsScreen } from "../usage-analytics/UsageAnalyticsScreen";
import { TimeTrackingScreen } from "../console-time/TimeTrackingScreen";
import { aggregateSettingsBadges, providerSettingsBadge, settingsWarning, updateSettingsBadge, type SettingsBadge } from "../settings/settings-badges";


const scopes = ["Agent", "Console", "This browser"] as const;
type Scope = (typeof scopes)[number];
const scopeKeys = { Agent: "agent", Console: "console", "This browser": "this-browser" } as const;
const leaves = {
  "new-conversations": { scope: "Agent", title: "New conversations", summary: "The model and effort new conversations start with. Existing conversations keep theirs." },
  providers: { scope: "Agent", title: "Providers", summary: "Provider setup, sign-in and subscription usage for this agent." },
  subagents: { scope: "Agent", title: "Subagents", summary: "Subagents this agent can start, what they may use, and how many run at once." },
  usage: { scope: "Agent", title: "Usage analytics", summary: "Review quota history, model usage and conversation costs for this agent." },
  capabilities: { scope: "Agent", title: "Capabilities", summary: null },
  agent: { scope: "Agent", title: "Restart & status", summary: "Restart this agent and review its latest operation." },
  "agent-about": { scope: "Agent", title: "About this agent", summary: "The agent logo, running build, source and supported features." },
  console: { scope: "Console", title: "Appearance", summary: null },
  "time-tracking": { scope: "Console", title: "Time tracking", summary: "Estimated active time in this console, by day, agent, project, conversation and named browser." },
  "chrome-extension": { scope: "Console", title: "Chrome extension", summary: "Use this console from Chrome’s side panel, and let agents work in your Chrome." },
  updates: { scope: "Console", title: "Updates", summary: "Check for updates and manage the builds running on this host." },
  "console-about": { scope: "Console", title: "About this console", summary: "The build serving this console across all agents." },
  "browser-data": { scope: "This browser", title: "Data & cache", summary: "Choose how much this browser loads and keeps. Applies to this device only." },
  "browser-notifications": { scope: "This browser", title: "Notifications", summary: "Choose whether this browser receives notifications. Applies to this device only." },
} as const satisfies Record<SettingsLeaf, { scope: Scope; title: string; summary: string | null }>;
const agentItems = ["new-conversations", "providers", "subagents", "usage"] as const;
const advancedItems = ["capabilities", "agent", "agent-about"] as const;
const consoleItems = ["console", "time-tracking", "chrome-extension", "updates", "console-about"] as const;
const browserItems = ["browser-data", "browser-notifications"] as const;
const firstLeaf = { Agent: "new-conversations", Console: "console", "This browser": "browser-data" } as const;
const nonAgentNotes = { Console: "Shared by all agents", "This browser": "This device only" } as const;
const ignoreNavigation = () => {};

function Status({ agent, dot = false }: { agent: AgentSummary; dot?: boolean }) {
  return <span className={`chat-status is-${agent.status === "online" ? "ready" : agent.status}`}>{dot && <i aria-hidden="true" />}{agent.status}</span>;
}
function NavBadge({ badge }: { badge: SettingsBadge }) {
  return <span className={`settings-nav-badge is-${badge.tone}`}>{badge.text}</span>;
}
function RelatedSettingsLink({ sourceId, leaf, children, onNavigate }: {
  readonly sourceId: string; readonly leaf: "providers" | "usage" | "new-conversations" | "console" | "browser-data" | "subagents"; readonly children: string;
  readonly onNavigate: (leaf: SettingsLeaf) => void;
}) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onNavigate(leaf);
  };
  return <a className="context-display-history-link settings-related-link" href={`?agent=${encodeURIComponent(sourceId)}&settings=${leaf}`} onClick={open}>{children}</a>;
}

export function AgentSettingsScreen({ section, intent = 0, layout, onClose, onNotice,
  onNavigate = ignoreNavigation, onBack = onClose, directLeaf = false, sourceId, onOpenConversation = ignoreNavigation,
  onOpenProject = ignoreNavigation, onOpenAutomations, capabilityAnchor, onSelectAgent, settingsEditor, managedSettings }: {
  readonly section: SettingsLeaf | null;
  readonly intent?: number;
  readonly layout: "split" | "stacked";
  readonly onClose: () => void;
  readonly onNotice: (message: string) => void;
  readonly onNavigate?: (leaf: SettingsLeaf | null) => void;
  readonly onBack?: () => void;
  readonly directLeaf?: boolean;
  readonly sourceId?: string;
  readonly onSelectAgent?: (sourceId: string) => void;
  readonly onOpenConversation?: (id: string) => void;
  readonly onOpenProject?: (id: string) => void;
  readonly onOpenAutomations?: () => void;
  readonly capabilityAnchor?: CapabilityAnchor;
  readonly settingsEditor?: AgentSettingsEditor;
  readonly managedSettings?: ReturnType<typeof useManagedSettingsOwner>;
}) {
  const store = useConsoleStore();
  const target = sourceId ?? store.selectedAgent?.sourceId;
  const localManaged = useManagedSettingsOwner(managedSettings ? undefined : target);
  const compound = managedSettings ?? localManaged;
  const agent = target === undefined ? null : store.selectedAgent?.sourceId === target
    ? store.selectedAgent : store.agents?.find(item => item.sourceId === target) ?? null;
  const editingProviders = section === "providers" && agent?.agentSettingsV2Groups?.includes("providers") === true;
  const editingSubagents = section === "subagents" && agent?.agentSettingsV2Groups?.includes("delegation") === true;
  const localEditor = useAgentSettingsEditor(agent, (section === "capabilities" || editingProviders || editingSubagents) && settingsEditor === undefined, target, compound);
  const editor = settingsEditor ?? localEditor;
  // Refresh after a confirmed file-only write. The latest status endpoint
  // suppresses verified history for a superseded config; the operation remains
  // accessible by ID. Hide the stale banner during that refresh as well.
  const refreshCompound = compound.refresh;
  const fileOnlyWrite = editor.complete?.kind === "saved" || editor.complete?.kind === "undone";
  useEffect(() => { if (fileOnlyWrite) void refreshCompound(); }, [fileOnlyWrite, editor.settled, refreshCompound]);
  const settingsCatalog = useSettingsCatalog(agent, editor, (section === "capabilities" || section === "subagents") && editor.snapshot !== undefined);
  const candidates = store.agents ?? [];
  const selectableAgents = agent && !candidates.some(item => item.sourceId === agent.sourceId) ? [agent, ...candidates] : candidates;
  const lastResolved = useRef<Pick<AgentSummary, "sourceId" | "label"> | null>(null);
  useEffect(() => { if (agent) lastResolved.current = { sourceId: agent.sourceId, label: agent.label }; }, [agent?.sourceId, agent?.label]);
  const applyLabel = agent?.label ?? (lastResolved.current?.sourceId === target ? lastResolved.current?.label : undefined) ?? target ?? "The agent";
  const appearance = useConsoleAppearanceDraft();
  const capabilitySession = useCapabilitySession();
  const [providerOwner, setProviderOwner] = useState<{ key: string; state: ProviderState } | null>(null);
  const [restartOwners, setRestartOwners] = useState<ReadonlyMap<string, { agent: AgentSummary; state: RestartState }>>(() => new Map());
  const onProviderChange = useCallback((key: string, state: ProviderState) => setProviderOwner({ key, state }), []);
  const onRestartChange = useCallback((owner: AgentSummary, state: RestartState | null) => {
    setRestartOwners(current => {
      const next = new Map(current);
      if (state === null) next.delete(owner.sourceId);
      else next.set(owner.sourceId, { agent: owner, state });
      return next;
    });
  }, []);
  const opensAgentOwners = section === null || (section !== "usage" && leaves[section].scope === "Agent");
  const [visitedAgent, setVisitedAgent] = useState(opensAgentOwners);
  useEffect(() => { if (opensAgentOwners) setVisitedAgent(true); }, [opensAgentOwners]);
  // A verified settings restart may arrive before discovery reports a new
  // generation. Refresh auth and settings together even in that window.
  const providerKey = JSON.stringify([agent?.sourceId, agent?.generation, compound.verifiedId]);
  const provider = providerOwner?.key === providerKey ? providerOwner.state : null;
  const credentialFences = editor.groups.filter(({ channelSetup, listener }) => channelSetup?.activation?.target === "credential-setup" || listener?.pending !== undefined);
  const fencedChannel = credentialFences.length === 1 ? credentialFences[0]?.group : undefined;
  const restarting = agent ? restartOwners.get(agent.sourceId)?.state ?? null : null;
  const restart = restarting === null || !credentialFences.length ? restarting : { ...restarting, confirming: false,
    disabled: `Restart isn’t offered while ${fencedChannel === "telegram" ? "Telegram " : fencedChannel === "slack" ? "Slack " : fencedChannel === "webhook" ? "Webhook " : fencedChannel === "openai-api" ? "OpenAI-compatible API " : ""}${fencedChannel === "webhook" || fencedChannel === "openai-api" ? "bearer" : "token"} setup is unfinished.` };
  // Retain already admitted work while another source is being inspected. A
  // confirmation alone is not admitted work and is discarded on leaving.
  const restartAgents = agent && (visitedAgent || opensAgentOwners) ? [agent] : [];
  for (const owner of restartOwners.values()) {
    if (owner.agent.sourceId !== agent?.sourceId && (owner.state.requesting || (owner.state.operationId !== undefined && owner.state.outcome === undefined))) {
      restartAgents.push(candidates.find(item => item.sourceId === owner.agent.sourceId) ?? owner.agent);
    }
  }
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
  const [expanded, setExpanded] = useState(() => ({ Agent: true, Console: !agent || registered?.scope === "Console", "This browser": registered?.scope === "This browser" }));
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
  const providerBadge = providerSettingsBadge(agent, provider?.statusRead === "ready" ? provider.status : null);
  const updatesBadge = updateSettingsBadge(useHostUpdate());
  const settingsReconnect = compound.currentReconnect;
  const editorPage = section === "capabilities" || section === "providers" || section === "subagents";
  const applyPage = editorPage || section === "agent";
  const superseded = fileOnlyWrite && settingsReconnect === "verified";
  const reconciling = editorPage && editor.flight && (compound.status?.save.kind === "unknown" || settingsReconnect === "verified");
  const showApply = compound.waiting || (compound.status !== undefined && !superseded && !reconciling);
  const compoundNotice = showApply && settingsReconnect !== "verified";
  const settingsBadge: SettingsBadge | undefined = compound.waiting ? { text: "Applying", tone: "accent" }
    : compound.status !== undefined && settingsReconnect !== "verified" ? settingsWarning("Needs attention") : undefined;
  const subagentCounts = subagentsBadgeCount(editor);
  const badges: Partial<Record<SettingsLeaf, SettingsBadge | undefined>> = {
    ...(compound.waiting ? {} : subagentCounts.issues ? { subagents: settingsWarning(`${subagentCounts.issues} to fix`) } : subagentCounts.drafts ? { subagents: settingsWarning("Unsaved") } : {}),
    providers: compound.waiting ? undefined : providerBadge,
    updates: updatesBadge,
    agent: settingsBadge,
    ...(appearance.dirty ? { console: settingsWarning("Unsaved") } : {}),
    ...(agent && hasSettingsDraft(draft, agent.runSettings.override) ? { "new-conversations": settingsWarning("Unsaved") } : {}),
    // An unconfirmed write outranks the draft it carries; the operator's own
    // unsaved edits come next; a reported problem outranks a completed save or Undo.
    ...(compound.waiting ? { capabilities: settingsBadge }
      : editor.issues.length ? { capabilities: settingsWarning(`${editor.issues.length} to fix`) }
      : editor.flight ? { capabilities: settingsWarning("Needs attention") }
      : editor.count ? { capabilities: settingsWarning("Unsaved") }
      : agent && capabilityNeedsAttention(agent, capabilitySession) ? { capabilities: settingsWarning("Needs attention") }
      : editor.complete?.kind === "saved" || editor.complete?.kind === "undone" ? { capabilities: settingsWarning("Restart pending") } : {}),
  };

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
      if (event.key !== "Escape" || event.defaultPrevented || (event.target instanceof Element && event.target.closest('[role="menu"]')) || document.querySelector('[data-slot="model-selector-content"], :is([role="dialog"], [role="alertdialog"])[aria-modal="true"]')) return;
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
  const previousTarget = useRef(target);
  useEffect(() => {
    previousEvents.current = null;
    if (previousTarget.current !== target) {
      previousTarget.current = target;
      setAnnouncement(agent ? `Showing settings for ${agent.label}.` : "The settings agent is unavailable.");
    }
  }, [target]);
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
  const unavailable = target !== undefined && (lastResolved.current?.sourceId === target || consoleHandoffTarget(window.location.href) !== target)
    ? `The requested agent ${target} is unavailable.` : noAgent;
  const renderScope = (scope: Scope) => {
    const isAgent = scope === "Agent";
    const badge = expanded[scope] ? undefined : aggregateSettingsBadges((isAgent ? [...agentItems, ...advancedItems] : scope === "Console" ? consoleItems : browserItems).map(item => badges[item]));
    return <li key={scope} className="settings-scope">
      <div className="dashboard-section-label settings-scope-head">
        <button type="button" className="dashboard-section-toggle settings-scope-toggle" aria-expanded={expanded[scope]} aria-controls={`${id}-${scopeKeys[scope]}`}
          aria-describedby={badge ? `${id}-badge-${scopeKeys[scope]}` : undefined} onClick={() => setExpanded(current => ({ ...current, [scope]: !current[scope] }))}>
          <span className="dashboard-section-chevron" aria-hidden="true"><Icon name="chevron" size={12} /></span>{scope}
          {(!isAgent || !agent || !expanded[scope]) && <span className={`settings-scope-note${isAgent && agent ? " is-name" : ""}`}>{isAgent ? agent?.label ?? (compound.waiting ? applyLabel : target === undefined ? "No agent connected" : "Unavailable") : nonAgentNotes[scope]}</span>}
        </button>
        {badge && <span id={`${id}-badge-${scopeKeys[scope]}`}><NavBadge badge={badge} /></span>}
      </div>
      <div className="settings-scope-body" id={`${id}-${scopeKeys[scope]}`} hidden={!expanded[scope]}>
        {isAgent ? <>
          {(agent || selectableAgents.length > 0) && <div className="settings-agent-switch">
            <SettingsAgentPicker agent={agent} sourceId={target} agents={selectableAgents} onSelect={onSelectAgent} isApplyingSource={compound.isApplying} />
            {agent && <AgentPinRow key={agent.sourceId} agent={agent} onError={message => {
              setAnnouncement(message);
              onNotice(message);
            }} />}
          </div>}
          {agent ? <>{renderLeaves(agentItems)}<div className="thread-search-group settings-leaf-group">Advanced</div>{renderLeaves(advancedItems)}</>
            : compound.status !== undefined ? renderLeaves(["capabilities", "agent"]) : <p className="agent-strip-empty settings-scope-empty">{unavailable}</p>}
        </> : renderLeaves(scope === "Console" ? consoleItems : browserItems)}
      </div>
    </li>;
  };
  const hasLeafPicker = mobile && registered?.scope === "Agent" && onSelectAgent !== undefined && (agent !== null || selectableAgents.length > 0);
  const backButton = (label: string) => <button type="button" className="project-back settings-back" aria-label={label} onClick={onBack}><Icon name="chevron-left" size={18} /></button>;
  const confirmRestart = (source: string): void => {
    if (source !== agent?.sourceId || !restart || restart.readState !== "ready") return;
    const inProgress = restart.requesting || (restart.operationId !== undefined && restart.outcome === undefined);
    if (!inProgress) {
      if (restart.disabled) return;
      restart.restartAgain();
    }
    navigate("agent");
  };
  const capabilityRestart = agent && restart ? { ...restart, restartAgain: () => confirmRestart(agent.sourceId) } : null;
  const consoleBuild = store.bootstrap?.console?.build;
  return <div className="settings-workspace" data-view={section === null ? "directory" : "page"} data-dir-motion={returning ? "back" : undefined} data-leaf-motion={pushed ? "push" : undefined} data-modal-surface="settings">
    {restartAgents.map(owner => <RestartOwnerBridge key={owner.sourceId} agent={owner} onChange={onRestartChange} />)}
    {agent && (visitedAgent || opensAgentOwners) && <ProvidersOwnerBridge key={providerKey} ownerKey={providerKey} agent={agent} onChange={onProviderChange} />}
    <div className="sr-only" role="status" aria-atomic="true">{announcement}</div>
    <nav ref={directory} className="settings-directory" aria-label="Settings">
      <header className="settings-header settings-directory-header">
        {mobile && backButton("Back from settings")}
        {mobile ? <h1 className="settings-directory-title" tabIndex={-1} ref={directoryTitle}>Settings</h1>
          : <button type="button" className="settings-directory-title" onClick={() => navigate(null)}>Settings</button>}
      </header>
      <div className="settings-directory-scroll" ref={directoryScroller}><ul className="settings-scopes">{scopes.map(renderScope)}</ul></div>
    </nav>
    <section className="settings-screen settings-page" data-leaf={section ?? "overview"} data-section={section ?? "index"} aria-labelledby={`${id}-title`}>
      <header className="settings-header">
        {mobile && backButton(directLeaf ? "Back from settings" : "Back to settings")}
        <div className="settings-title-block">
          <span className="eyebrow" title={registered?.scope === "Agent" && !hasLeafPicker ? agent?.label : undefined}>{registered?.scope === "Agent" ? `Agent${!hasLeafPicker && agent ? ` · ${agent.label}` : ""}` : registered?.scope ?? "Settings"}</span>
          <h1 ref={headerTitle} id={`${id}-title`} tabIndex={-1} className="settings-agent-name">{registered?.title ?? "Overview"}</h1>
        </div>
        {registered?.scope === "Agent" && !hasLeafPicker && agent && !compound.waiting && <Status agent={agent} dot />}
        {registered?.scope === "This browser" && <span className="chat-status settings-scope-flag">Not synced</span>}
        {hasLeafPicker &&
          <div className="settings-agent-switch settings-leaf-switch">
            <SettingsAgentPicker agent={agent} sourceId={target} agents={selectableAgents} onSelect={onSelectAgent} isApplyingSource={compound.isApplying} />
          </div>}
        {!mobile && <span className="settings-header-actions"><button type="button" className="icon-button" aria-label="Close settings" onClick={onClose}><Icon name="close" size={16} /></button></span>}
      </header>
      <main className="settings-content" ref={page}>
        <div className="settings-pane">
          {mobile && directLeaf && <button type="button" className="settings-button is-ghost" onClick={() => navigate(null)}>All settings</button>}
          {registered?.summary && <p className="settings-section-summary">{registered.summary}</p>}
          {agent && section === "providers" && <RelatedSettingsLink sourceId={agent.sourceId} leaf="usage" onNavigate={navigate}>View usage history</RelatedSettingsLink>}
          {agent && section === "usage" && <RelatedSettingsLink sourceId={agent.sourceId} leaf="providers" onNavigate={navigate}>Manage provider access</RelatedSettingsLink>}
          {registered?.scope === "Agent" && !agent && !compound.waiting && compound.status === undefined && <p className="settings-notice">{unavailable}</p>}
          {applyPage && showApply &&
            <ManagedSettingsStatusGroup key={`managed-settings:${target}`} owner={compound} label={applyLabel} compact={editorPage} offline={agent?.status !== "online"} />}
          {registered?.scope === "Agent" && agent?.status === "offline" && !compound.waiting && (!applyPage || !compoundNotice) && <div className="settings-notice">{agent.label} is offline. Changes that need the agent are paused. Using the agent config still works.</div>}
          {section === null && <div className="settings-group">
            {scopes.map(scope => <button key={scope} type="button" className="settings-row" disabled={scope === "Agent" && !agent}
              onClick={() => navigate(firstLeaf[scope])}>
              <span className="settings-row-copy"><span className="settings-row-title">{scope}</span><span className="settings-row-note">{scope === "Agent" ? agent?.label ?? (compound.waiting ? applyLabel : target === undefined ? "No agent connected" : "Unavailable") : nonAgentNotes[scope]}</span></span>
              <Icon name="chevron" size={14} />
            </button>)}
          </div>}
          {section === "new-conversations" && agent && <section data-settings-target="new-conversations" className="settings-page-section">
            <NewConversationsSection key={agent.sourceId} agent={agent} onNotice={message => { setAnnouncement(message); onNotice(message); }} onSaveError={message => { if (announcementSource.current === agent.sourceId) setAnnouncement(message); }} />
          </section>}
          <ActiveProviderIds.Provider value={provider?.status?.providers.map(({ providerId }) => providerId) ?? []}>
          {section === "providers" && agent && !compound.waiting && !(compoundNotice && agent.status === "offline") && <section className="settings-page-section">
            <ProviderSetup key={providerKey} agent={agent} editor={editor} catalog={settingsCatalog} navigate={navigate} compound={compound.save} runningCount={runningCountFor(agent, store.activeThreads)} />
            {provider ? <ProvidersSection agent={agent} controller={provider} compact={mobile || narrowPane} /> : <p className="settings-row-note">Loading provider status…</p>}
          </section>}
          {section === "subagents" && agent && !compound.waiting && <section className="settings-page-section" data-settings-target="subagents">
            <SubagentsSection key={agent.sourceId} agent={agent} editor={editor} catalog={settingsCatalog} navigate={navigate} compound={compound.save} runningCount={runningCountFor(agent, store.activeThreads)} mobile={mobile} />
          </section>}
          {section === "agent" && agent && !compound.waiting && (restart ? <AgentSection agent={agent} restart={restart} runningCount={agent.status === "offline" ? undefined : runningCountFor(agent, store.activeThreads)} /> : <p className="settings-row-note">Checking restart status…</p>)}
          {agent && <CapabilitiesSection key={JSON.stringify([agent.sourceId, compound.verifiedId])} applying={compound.waiting} active={section === "capabilities"} agent={agent} session={capabilitySession} restart={capabilityRestart} anchor={capabilityAnchor} editor={editor} catalog={settingsCatalog} compound={compound.save} managedNotice={compoundNotice} runningCount={runningCountFor(agent, store.activeThreads)} restartLink={() => navigate("agent")}
            link={(leaf, label) => leaf === "automations" ? (onOpenAutomations && agent.sourceId === store.selectedAgent?.sourceId && agent.cron?.read === true
              ? <button className="settings-button" type="button" onClick={onOpenAutomations}>Open Automations</button>
              : <span className="settings-row-note">Open them from this agent’s dashboard.</span>)
              : <RelatedSettingsLink sourceId={agent.sourceId} leaf={leaf} onNavigate={navigate}>{label}</RelatedSettingsLink>} />}
          </ActiveProviderIds.Provider>
          {section === "agent-about" && agent && <>
            <AgentAbout agent={agent} consoleBuild={consoleBuild} includeConsoleBuild={false} />
            <AgentLogoSettings key={agent.sourceId} agent={agent} />
          </>}
          {section === "console" && <div className="console-appearance appearance-pane"><ConsoleAppearanceFields draft={appearance} embedded /></div>}
          {section === "time-tracking" && <TimeTrackingScreen onOpenConversation={onOpenConversation} offline={!(store.hasServerSnapshot && store.connection === "live")} />}
          {section === "chrome-extension" && <ChromeExtensionSection agent={agent}
            live={store.hasServerSnapshot && store.connection === "live"} supported={store.bootstrap?.browserExtension?.agentCheckVersion === 1} />}
          {section === "updates" && <HostUpdatesScreen layout={layout} onClose={onClose} embedded />}
          {section === "console-about" && <><div className="settings-group"><BuildRow label="Console build" build={consoleBuild} /></div><button type="button" className="settings-button" onClick={() => navigate("updates")}>View updates</button></>}
          {section === "browser-data" && <BrowserDataSection />}
          {section === "browser-notifications" && <BrowserNotificationsSection />}
          {section === "usage" && <UsageAnalyticsScreen embedded agent={agent} onClose={onClose} onOpenConversation={onOpenConversation} onOpenProject={onOpenProject} />}
        </div>
      </main>
    </section>
  </div>;
}
