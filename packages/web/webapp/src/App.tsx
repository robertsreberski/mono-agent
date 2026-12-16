import { newConversation, renameConversation } from "./composer-commands";
import { findComposerInput } from "./composer-input";
import { SettingsDiscardDialog } from "./components/agent-settings/AgentSettingsReview";
import { useModalFocus } from "./use-modal-focus";
import { useManagedSettingsOwner } from "./components/agent-settings/ManagedSettingsStatus";
import { useAgentSettingsEditor } from "./components/agent-settings/use-agent-settings-editor";
import {
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useCapabilityFragment } from "./components/agent-settings/CapabilityTree";
import { AgentSettingsScreen } from "./components/agent-settings/AgentSettingsScreen";
import { isSettingsSection, mobileHistoryEntry, ownedSettingsEntry, pushMobileHistoryEntry, replaceMobileHistoryEntry, routeWriteState, type MobileHistoryEntry, type MobileScreen, type SettingsLeaf } from "./mobile-history";
import { closeSettingsHistory, consoleHandoffTarget, navigateSettingsHistory, parseSettingsParam, pushSettingsEntries, stripSettingsParam } from "./settings-navigation";
import { BrandMark } from "./components/BrandMark";
import { Chat } from "./components/Chat";
import { SidePanelBridge } from "./components/SidePanelBridge";
import type { AgentSummary } from "./types";
import { AgentMark } from "./components/dashboard/AgentMark";
import { Dashboard } from "./components/dashboard/Dashboard";
import { Icon, type IconName } from "./components/Icon";
import { TagSettingsSheet, type TagSettingsState } from "./components/tag/TagSettingsSheet";
import { ProjectSettingsSheet, type ProjectSettingsState } from "./components/project/ProjectSettingsSheet";
import { useConsoleStore } from "./console-store";
import {
  markLeanDataModeOffered,
  shouldOfferLeanDataMode,
  useDataModeSetting,
  writeDataModeSetting,
} from "./data-mode";
import { hasUnrecoverableComposerContent } from "./composer-draft";
import { useDocumentVisible } from "./document-visibility";
import { useConsoleTimeRecorder } from "./console-time-tracker";
import {
  hasHorizontalScrollAncestor,
  isMobileDrawerSwipe,
  type DrawerGesturePoint,
} from "./mobile-drawer-gesture";
import {
  applyServiceWorkerUpdate,
  checkForServiceWorkerUpdate,
  consoleBuildKey,
  noteConsoleBuild,
  settleServiceWorkerUpdateEagerness,
  useServiceWorkerUpdateEager,
  useServiceWorkerUpdateWaiting,
} from "./service-worker-update";
import { applyConsolePresentation } from "./theme";

interface PaletteAction {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly aliases?: string;
  readonly icon: IconName;
  readonly agentBadge?: Pick<AgentSummary, "label" | "logoUrl">;
  readonly disabled?: boolean;
  readonly run: () => void;
}

const DRAWER_SWIPE_EXCLUDED = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "[contenteditable='true']",
  "[role='dialog']",
  "[role='alertdialog']",
  ".browser-cache-backdrop",
  ".host-update-confirm-backdrop",
  "[data-slot='composer-trigger-popover']",
  "[data-slot='model-selector-content']",
  ".context-display-popover",
  ".image-row",
  ".markdown-table",
  ".markdown pre",
].join(",");
const MOBILE_DRAWER_MEDIA = "(max-width: 900px)";

/** Whether the shell shows one screen at a time rather than two columns. */
const isMobileViewport = (): boolean =>
  typeof window.matchMedia === "function" && window.matchMedia(MOBILE_DRAWER_MEDIA).matches;

/**
 * The two screens a phone shows one at a time. The Dashboard is the entrance;
 * a conversation is pushed over it and popped with the header's back control
 * or a right swipe. An open project page lives in the Dashboard slot and is
 * closed with its own header back control or the same right swipe.
 * A cron channel has an address of its own, and a notification cold start
 * carries `?thread=<id>`, so either URL lands on the conversation directly --
 * otherwise the notification's thread would be selected behind the dashboard.
 * Must stay in sync with `NOTIFICATION_OPEN_CONVERSATION_EVENT` in
 * notifications.tsx, which pushes this same screen for a warm notification.
 */
const NOTIFICATION_OPEN_CONVERSATION_EVENT = "mono-agent:open-conversation";
const notificationDashboardUrl = (href: string): string => {
  const url = new URL(href);
  url.searchParams.delete("thread");
  return url.href;
};

const initialMobileScreen = (): MobileScreen => {
  if (/^\/agents\//u.test(window.location.pathname)) return "conversation";
  try {
    // Mirror the provider's deep-link guard: only a non-empty thread value
    // names a conversation, so a bare `?thread=` stays on the dashboard.
    if (new URL(window.location.href).searchParams.get("thread")) return "conversation";
  } catch {
    return "dashboard";
  }
  return "dashboard";
};

interface DrawerGestureStart extends DrawerGesturePoint {
  readonly intent: "back" | "close-project" | "settings-back";
}

/**
 * The palette is closed almost all of the time, and while it is closed it has no
 * business subscribing to anything or building a list nobody can see. A shell
 * with no hooks of its own is what makes that early return legal.
 */
type PaletteSettingsProps = {
  readonly settingsSourceId?: string;
  readonly onOpenSettings: (leaf: SettingsLeaf | null) => void;
};

export function CommandPalette({ open, ...props }: { readonly open: boolean; readonly onClose: () => void } & PaletteSettingsProps) {
  if (!open) return null;
  return <OpenCommandPalette {...props} />;
}

const settingsCommands = [
  { id: "defaults", leaf: "new-conversations", label: "Settings: New conversations", aliases: "model defaults reasoning effort context 1m", icon: "settings", agent: true },
  { id: "providers", leaf: "providers", label: "Settings: Providers", aliases: "sign in login authenticate credentials subscription current limits", icon: "settings", agent: true },
  { id: "subagents", leaf: "subagents", label: "Settings: Subagents", aliases: "helpers delegation profiles background parallel agents persistent inline", icon: "settings", agent: true },
  { id: "usage", leaf: "usage", label: "Settings: Usage analytics", aliases: "quota usage history cost spend tokens", icon: "activity", agent: true },
  { id: "capabilities", leaf: "capabilities", label: "Settings: Capabilities", aliases: "advanced setup readiness enable features", icon: "settings", agent: true },
  { id: "restart", leaf: "agent", label: "Settings: Restart & status", aliases: "relaunch agent health last operation", icon: "settings", agent: true },
  { id: "agent-about", leaf: "agent-about", label: "Settings: About this agent", aliases: "agent build version commit source logo image", icon: "agent", agent: true },
  { id: "chrome-extension", leaf: "chrome-extension", label: "Settings: Chrome extension", aliases: "mono-agent for chrome side panel install download unpacked shared browser tab group pick", icon: "settings", agent: false },
  { id: "time-tracking", leaf: "time-tracking", label: "Settings: Time tracking", aliases: "time spent active usage hours today week productivity", icon: "activity", agent: false },
  { id: "console-about", leaf: "console-about", label: "Settings: About this console", aliases: "console build version commit", icon: "settings", agent: false },
  { id: "browser-data", leaf: "browser-data", label: "Settings: Data & cache", aliases: "this browser data mode lean full auto cache clear cached data", icon: "activity", agent: false },
  { id: "browser-notifications", leaf: "browser-notifications", label: "Settings: Notifications", aliases: "this browser push notifications alerts permission notification bell", icon: "bell", agent: false },
] as const satisfies readonly { id: string; leaf: SettingsLeaf; label: string; aliases: string; icon: IconName; agent: boolean }[];

function OpenCommandPalette({ onClose, onOpenSettings, settingsSourceId }: { readonly onClose: () => void } & PaletteSettingsProps) {
  const store = useConsoleStore();
  const [query, setQuery] = useState("");
  const settingsAgent = settingsSourceId === undefined || store.selectedAgent?.sourceId === settingsSourceId
    ? store.selectedAgent : store.agents.find(agent => agent.sourceId === settingsSourceId);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);

  useModalFocus(true, dialogRef, onClose, inputRef);

  const actions = useMemo<readonly PaletteAction[]>(
    () => [
      {
        id: newConversation.id,
        label: newConversation.label,
        hint: "⌘⇧O",
        icon: newConversation.icon,
        // Palette navigation does not edit the composer or discard its draft.
        disabled: !newConversation.surfaces.includes("palette") || !store.selectedAgent || store.selectionLoading || store.selectionError !== null,
        // The palette schedules after close; the shortcut handler rechecks
        // the live selection in that frame rather than using a stale store.
        run: () => window.dispatchEvent(new CustomEvent("mono-agent:new-thread")),
      },
      {
        id: "agent-settings",
        label: `Agent settings${settingsAgent ? ` · ${settingsAgent.label}` : ""}`,
        icon: "settings",
        aliases: "settings directory",
        run: () => onOpenSettings(null),
      },
      {
        id: "console-appearance",
        label: "Settings: Appearance",
        icon: "settings",
        aliases: "console appearance theme name icon monogram",
        run: () => onOpenSettings("console"),
      },
      {
        // Console-wide: reachable even when no agent is discovered or selected.
        id: "console-updates",
        label: "Settings: Updates",
        icon: "download",
        aliases: "console updates update available host rollout release",
        run: () => onOpenSettings("updates"),
      },
      {
        id: renameConversation.id,
        label: renameConversation.label,
        icon: renameConversation.icon,
        disabled: !renameConversation.surfaces.includes("palette") || !store.selectedThread,
        run: () => {
          if (!store.selectedThread) return;
          const title = window.prompt("Conversation title", store.selectedThread.title)?.trim();
          if (title) {
            void store.renameThread(store.selectedThread.id, title).catch(() => undefined);
          }
        },
      },
      {
        id: "focus",
        label: "Focus message composer",
        hint: "/",
        icon: "threads",
        run: () => findComposerInput()?.focus(),
      },
      {
        id: "archive-view",
        label: store.showArchived ? "Show active conversations" : "Show archived conversations",
        icon: store.showArchived ? "threads" : "archive",
        run: () => store.setShowArchived(!store.showArchived),
      },
      {
        id: "pin-agent",
        label: store.selectedAgent?.pinned
          ? `Unpin ${store.selectedAgent.label}`
          : `Pin ${store.selectedAgent?.label ?? "agent"}`,
        icon: "star",
        disabled: !store.selectedAgent,
        run: () => {
          const agent = store.selectedAgent;
          if (!agent) return;
          void store.setAgentPinned(agent.sourceId, !agent.pinned).catch(() => undefined);
        },
      },
      ...(store.hiddenOfflineAgentCount > 0
        ? [{
            id: "offline-agents",
            label: store.showOfflineAgents
              ? "Hide offline agents"
              : `Show ${store.hiddenOfflineAgentCount} offline agent${store.hiddenOfflineAgentCount === 1 ? "" : "s"}`,
            icon: (store.showOfflineAgents ? "eye-off" : "eye") as IconName,
            run: () => store.setShowOfflineAgents(!store.showOfflineAgents),
          }]
        : []),
      ...settingsCommands.map(({ id, label, aliases, icon, leaf, agent }) => ({
        id: `settings:${id}`, label, aliases, icon,
        disabled: agent && !settingsAgent,
        run: () => onOpenSettings(leaf),
      })),
      ...store.visibleAgents.map((agent) => ({
        id: `agent:${agent.sourceId}`,
        label: `Switch to ${agent.label}`,
        hint: agent.status,
        icon: "agent" as const,
        agentBadge: agent,
        run: () => store.selectAgent(agent.sourceId),
      })),
    ],
    [onOpenSettings, settingsAgent, store],
  );
  const normalized = query.trim().toLowerCase().normalize("NFC");
  const terms = normalized.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const visible = normalized !== "" && terms.length === 0 ? [] : actions.filter(action => {
    const searchable = `${action.label} ${action.aliases ?? ""}`.toLowerCase().normalize("NFC");
    return terms.every(term => searchable.includes(term));
  });

  const selectedAction = visible.find(action => !action.disabled);

  return (
    <div className="dialog-layer" role="presentation" onMouseDown={onClose}>
      <section
        ref={dialogRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="palette-search">
          <Icon name="search" size={17} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") onClose();
              if (event.key === "Enter" && selectedAction) {
                onClose();
                window.requestAnimationFrame(selectedAction.run);
              }
            }}
            placeholder="Type a command…"
            aria-label="Search commands"
          />
          <kbd>esc</kbd>
        </div>
        <div className="palette-results" role="listbox">
          {visible.map((action) => (
            <button
              key={action.id}
              type="button"
              role="option"
              aria-selected={action === selectedAction}
              disabled={action.disabled}
              onClick={() => {
                onClose();
                window.requestAnimationFrame(action.run);
              }}
            >
              {action.agentBadge ? <AgentMark className="palette-icon palette-agent-mark" label={action.agentBadge.label} url={action.agentBadge.logoUrl} />
                : <span className="palette-icon"><Icon name={action.icon} size={16} /></span>}
              <span>{action.label}</span>
              {action.hint && <kbd>{action.hint}</kbd>}
            </button>
          ))}
          {visible.length === 0 && <p>No matching commands</p>}
        </div>
        <footer>
          <span><kbd>↵</kbd> run</span>
          <span><kbd>⌘K</kbd> toggle</span>
        </footer>
      </section>
    </div>
  );
}

function InitialLoading() {
  return (
    <div className="initial-state" role="status">
      <BrandMark />
      <div className="initial-loader"><span /><span /><span /></div>
      <span>Discovering agents</span>
    </div>
  );
}

function FatalError() {
  const { error, retry } = useConsoleStore();
  return (
    <div className="fatal-state">
      <BrandMark />
      <span className="eyebrow">Console unavailable</span>
      <h1>Couldn’t reach the mono-agent service.</h1>
      <p>{error ?? "The local web service did not respond."}</p>
      <button type="button" className="primary-button" onClick={retry}>Try again</button>
      <small>No sign-in is required. Check that <code>mono-agent web start</code> or <code>mono-agent web run</code> is running on this machine.</small>
    </div>
  );
}

export function App() {
  const {
    loading,
    bootstrap,
    error,
    actionError,
    agents,
    clearActionError,
    clearError,
    closeProject,
    connection,
    hasServerSnapshot,
    hasRunningThread,
    openProjectId,
    openProjectById,
    retry,
    setConversationVisible,
    setNavigationDestination,
    selectThread,
    selectedAgent,
    selectedThreadId,
    detail,
    selectionError,
  } = useConsoleStore();
  const [screen, setScreen] = useState<MobileScreen>(initialMobileScreen);
  const [mobile, setMobile] = useState(isMobileViewport);
  const [palette, setPalette] = useState(false);
  const [settings, setSettings] = useState<{ readonly section: SettingsLeaf | null; readonly intent?: number; readonly sourceId?: string } | null>(() => {
    const owned = ownedSettingsEntry();
    if (owned !== null) return { section: owned.section, ...(owned.sourceId === undefined ? {} : { sourceId: owned.sourceId }) };
    const requested = parseSettingsParam(window.location.href);
    const sourceId = consoleHandoffTarget(window.location.href) ?? selectedAgent?.sourceId;
    return requested === undefined ? null : { section: requested, ...(sourceId === undefined ? {} : { sourceId }) };
  });
  const settingsOpen = settings !== null;
  const settingsSource = settings === null ? undefined : settings.sourceId ?? selectedAgent?.sourceId;
  const settingsAgent = selectedAgent?.sourceId === settingsSource ? selectedAgent : agents?.find(({ sourceId }) => sourceId === settingsSource);
  const managedSettings = useManagedSettingsOwner(settingsSource);
  const editingProviders = settings?.section === "providers" && settingsAgent?.agentSettingsV2Groups?.includes("providers") === true;
  const editingSubagents = settings?.section === "subagents" && settingsAgent?.agentSettingsV2Groups?.includes("delegation") === true;
  const settingsEditor = useAgentSettingsEditor(settingsAgent, settings?.section === "capabilities" || editingProviders || editingSubagents, settingsSource, managedSettings);
  const currentEditor = useRef(settingsEditor); currentEditor.current = settingsEditor;
  const [leavingSettings, setLeavingSettings] = useState<{ run: () => void; cancel?: (() => void) | undefined } | null>(null);
  const leavingRef = useRef(false);
  const authorizedTransition = useRef(false);
  const guardSettingsLoss = useCallback((nextSource: string | undefined, run: () => void, cancel?: () => void) => {
    const editor = currentEditor.current;
    if (authorizedTransition.current || editor.source === undefined || nextSource === editor.source) { run(); return; }
    if (editor.saving || leavingRef.current) { cancel?.(); return; }
    // Uncertain writes are separately retained by source. Only unsent editor
    // changes are discarded by a Settings transition.
    if (editor.discardableCount === 0) { run(); return; }
    leavingRef.current = true;
    setLeavingSettings({ run, cancel });
  }, []);
  const settingsHistory = useRef<{ state: unknown; href: string; index: number | undefined } | null>(null);
  const navigationIndex = () => (window as Window & { navigation?: { currentEntry?: { index: number } } }).navigation?.currentEntry?.index;
  useLayoutEffect(() => {
    if (settings !== null && !leavingRef.current) settingsHistory.current = { state: window.history.state, href: window.location.href, index: navigationIndex() };
    else if (settings === null) settingsHistory.current = null;
  }, [settings]);
  useEffect(() => {
    if (!settingsEditor.reloadLossRisk) return;
    const confirmReload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", confirmReload);
    return () => window.removeEventListener("beforeunload", confirmReload);
  }, [settingsEditor.reloadLossRisk]);

  const capabilityAnchor = useCapabilityFragment(settings?.section === "capabilities", settings?.sourceId ?? selectedAgent?.sourceId);
  const [tagSettings, setTagSettings] = useState<TagSettingsState | null>(null);
  const tagSettingsRef = useRef<HTMLElement>(null);
  const closeTagSettings = useCallback(() => setTagSettings(null), []);
  const [projectSettings, setProjectSettings] = useState<ProjectSettingsState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [leanOffer, setLeanOffer] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const dashboardRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const settingsInvokerRef = useRef<HTMLElement | null>(null);
  const projectSettingsRef = useRef<HTMLElement>(null);
  const drawerGestureRef = useRef<DrawerGestureStart | null>(null);
  const conversationOpen = mobile && screen === "conversation";
  const documentVisible = useDocumentVisible();

  /**
   * Whether the operator is actually LOOKING at the conversation.
   *
   * The unread marker is cleared on this and not on the selection. On a phone
   * the chat screen stays mounted behind the dashboard -- `inert`, out of the
   * tab order, showing nobody anything -- and in a backgrounded tab neither
   * screen is on show; a console that cleared the marker in either case would
   * mark conversations read that nobody has opened.
   */
  const conversationOnScreen = documentVisible && !settingsOpen && (!mobile || conversationOpen);
  useEffect(() => {
    setConversationVisible(conversationOnScreen);
  }, [conversationOnScreen, setConversationVisible]);
  // Console time counts toward a conversation only while its own messages are
  // on screen: the loaded (or cached, still refreshing) detail of the selected
  // id, never a failed or still-loading selection. Settings, a phone's list and
  // those placeholders are other console time; a hidden tab records nothing.
  const conversationDisplayed = conversationOnScreen && selectedThreadId !== null
    && detail?.thread.id === selectedThreadId && selectionError === null;
  useConsoleTimeRecorder(conversationDisplayed ? selectedThreadId : null, hasServerSnapshot);

  const openConversation = useCallback(() => guardSettingsLoss(undefined, () => {
    const wasSettingsOpen = settings !== null;
    setSettings(null);
    if (isMobileViewport()) {
      const current = mobileHistoryEntry(window.history.state);
      if (current?.surface !== "conversation") {
        // A cron selection pushes its URL before the Dashboard asks us to show
        // the conversation, copying the marker from the surface it left. Turn
        // that already-pushed route into the conversation entry instead of
        // pushing the same destination twice.
        if (current?.href !== undefined && current.href !== window.location.href) {
          replaceMobileHistoryEntry({ version: 1, surface: "conversation" });
        } else {
          pushMobileHistoryEntry({ version: 1, surface: "conversation" });
        }
      }
    }
    setScreen("conversation");
    if (!isMobileViewport() && wasSettingsOpen) window.setTimeout(() => chatRef.current?.focus(), 0);
  }), [guardSettingsLoss, settings]);
  const showDashboard = useCallback(() => {
    if (isMobileViewport() && mobileHistoryEntry(window.history.state)?.surface === "conversation") {
      setScreen("dashboard");
      window.history.back();
      return;
    }
    setScreen("dashboard");
  }, []);
  const closePalette = useCallback(() => setPalette(false), []);
  const restoreSettingsFocus = useCallback(() => {
    const invoker = settingsInvokerRef.current;
    window.setTimeout(() => {
      // Palette commands run on the next frame, after their option has unmounted;
      // the active element is then body, which is connected but not focusable.
      if (invoker?.isConnected && invoker !== document.body && invoker !== document.documentElement) invoker.focus();
      if (document.activeElement !== invoker || invoker === document.body) {
        const fallback = chatRef.current && !chatRef.current.inert && screen === "conversation" ? chatRef.current : dashboardRef.current;
        fallback?.focus();
      }
    }, 0);
  }, [screen]);
  const closeAgentSettings = useCallback(() => guardSettingsLoss(undefined, () => {
    setSettings(null);
    closeSettingsHistory();
    restoreSettingsFocus();
  }), [guardSettingsLoss, restoreSettingsFocus]);
  const backAgentSettings = useCallback(() => {
    if (ownedSettingsEntry()?.directoryChild === true) window.history.back();
    else closeAgentSettings();
  }, [closeAgentSettings]);
  const navigateSettings = useCallback((section: SettingsLeaf | null, kind: "internal" | "external", requestedSource?: string) => {
    const sourceId = requestedSource ?? settings?.sourceId ?? selectedAgent?.sourceId;
    guardSettingsLoss(sourceId, () => {
      const owned = ownedSettingsEntry();
      if (isMobileViewport() || owned !== null) {
        navigateSettingsHistory(section, isMobileViewport() ? kind : "external", sourceId);
        if (section === null && owned?.depth === 2) return; // popstate owns the directory.
      }
      setSettings(current => ({ section, intent: (current?.intent ?? 0) + 1, ...(sourceId === undefined ? {} : { sourceId }) }));
    });
  }, [guardSettingsLoss, selectedAgent?.sourceId, settings?.sourceId]);
  const openSettingsFromPalette = useCallback((leaf: SettingsLeaf | null) => {
    if (settings === null && document.activeElement instanceof HTMLElement) settingsInvokerRef.current = document.activeElement;
    navigateSettings(leaf, "external");
  }, [navigateSettings, settings]);
  const selectSettingsAgent = useCallback((sourceId: string) => guardSettingsLoss(sourceId, () => {
    const owned = ownedSettingsEntry();
    if (owned) replaceMobileHistoryEntry({ ...owned, sourceId });
    setSettings(current => current === null ? null : { ...current, sourceId });
  }), [guardSettingsLoss]);
  useEffect(() => {
    // Bootstrap and older history entries may arrive before discovery chooses an agent.
    if (settings !== null && settings.sourceId === undefined && selectedAgent) selectSettingsAgent(selectedAgent.sourceId);
  }, [selectSettingsAgent, selectedAgent, settings]);
  const closeProjectSettings = useCallback(() => setProjectSettings(null), []);
  const togglePalette = useCallback(() => setPalette((current) => !current), []);

  useEffect(() => {
    if (mobile || parseSettingsParam(window.location.href) === undefined) return;
    const stripped = stripSettingsParam(window.location.href);
    window.history.replaceState(routeWriteState(window.history.state, stripped, "replace"), "", stripped);
  }, [mobile]);

  // Back from a conversation opened in a report returns to that report.
  const settingsSectionRef = useRef<SettingsLeaf | null>(null);
  settingsSectionRef.current = settings?.section ?? null;
  const prepareUsageDestination = useCallback(() => {
    const href = stripSettingsParam(window.location.href);
    if (isMobileViewport()) {
      const entry = ownedSettingsEntry();
      const section = settingsSectionRef.current === "time-tracking" ? "time-tracking" : "usage";
      replaceMobileHistoryEntry({ ...entry, version: 1, surface: "settings", section, depth: entry?.depth ?? 1 }, href);
    } else {
      window.history.replaceState(routeWriteState(window.history.state, href, "replace"), "", href);
    }
  }, []);
  const openUsageConversation = useCallback((id: string) => guardSettingsLoss(undefined, () => {
    prepareUsageDestination();
    // selectThread may push a cron route; openConversation reuses that owned destination.
    selectThread(id);
    openConversation();
  }), [guardSettingsLoss, prepareUsageDestination, selectThread, openConversation]);
  const openUsageProject = useCallback((id: string) => guardSettingsLoss(undefined, () => {
    prepareUsageDestination();
    if (isMobileViewport()) pushMobileHistoryEntry({ version: 1, surface: "project", projectId: id });
    setSettings(null);
    openProjectById(id);
  }), [guardSettingsLoss, prepareUsageDestination, openProjectById]);

  const previousProjectIdRef = useRef<string | null>(openProjectId);
  const projectHistoryCloseRef = useRef(false);
  const mobileHistoryInitializedRef = useRef(false);

  // A project page is another pushed mobile surface. When it replaces a
  // conversation, replace that entry too: the project's Back contract returns
  // to the Dashboard, not to the conversation it replaced.
  useEffect(() => {
    const previousProjectId = previousProjectIdRef.current;
    previousProjectIdRef.current = openProjectId;
    if (!mobile) return;
    if (openProjectId !== null) {
      setScreen("dashboard");
      const current = mobileHistoryEntry(window.history.state);
      if (current?.surface === "settings") return;
      if (current?.surface === "project" && current.projectId === openProjectId) return;
      const projectEntry = { version: 1, surface: "project", projectId: openProjectId } as const;
      if (current === null) {
        replaceMobileHistoryEntry({ version: 1, surface: "dashboard" });
        pushMobileHistoryEntry(projectEntry);
      } else if (current.surface === "dashboard") pushMobileHistoryEntry(projectEntry);
      else replaceMobileHistoryEntry(projectEntry);
      return;
    }
    if (previousProjectId === null) return;
    if (projectHistoryCloseRef.current) {
      projectHistoryCloseRef.current = false;
      return;
    }
    if (mobileHistoryEntry(window.history.state)?.surface === "project") window.history.back();
  }, [mobile, openProjectId]);

  const closeMobileProject = useCallback(() => {
    const ownsProjectEntry = isMobileViewport()
      && mobileHistoryEntry(window.history.state)?.surface === "project";
    if (ownsProjectEntry) projectHistoryCloseRef.current = true;
    closeProject();
    if (ownsProjectEntry) window.history.back();
  }, [closeProject]);

  const automationsExit = useRef<"under-settings" | "under-conversation" | null>(null);
  const landOnAutomations = useCallback((entry: MobileHistoryEntry | null) => {
    if (entry?.surface !== "dashboard") {
      // A conversation opened from Usage leaves that leaf underneath it.
      // Preserve it for Back, but make this a new, explicit Dashboard entry.
      const target = new URL(stripSettingsParam(notificationDashboardUrl(window.location.href)));
      if (/^\/agents\//u.test(target.pathname)) target.pathname = "/";
      if (target.hash.startsWith("#capability-")) target.hash = "";
      pushMobileHistoryEntry({ version: 1, surface: "dashboard" }, target.href);
    }
    if (openProjectId !== null) {
      projectHistoryCloseRef.current = true;
      closeProject();
    }
    setSettings(null);
    setScreen("dashboard");
    // The store derives its tab from the URL on popstate. Claim Automations
    // after those handlers, rather than setting a tab the pop can overwrite.
    window.setTimeout(() => {
      setNavigationDestination("automations");
      dashboardRef.current?.focus();
    }, 0);
  }, [closeProject, openProjectId, setNavigationDestination]);
  const openSettingsAutomations = useCallback(() => guardSettingsLoss(undefined, () => {
    if (automationsExit.current !== null) return;
    if (!isMobileViewport()) {
      setNavigationDestination("automations");
      closeAgentSettings();
      return;
    }
    const owned = ownedSettingsEntry();
    if (owned !== null) {
      automationsExit.current = "under-settings";
      window.history.go(-owned.depth);
    } else landOnAutomations(mobileHistoryEntry(window.history.state));
  }), [guardSettingsLoss, closeAgentSettings, landOnAutomations, setNavigationDestination]);

  useEffect(() => {
    if (!mobile) {
      mobileHistoryInitializedRef.current = false;
      return;
    }
    if (mobileHistoryInitializedRef.current) return;
    mobileHistoryInitializedRef.current = true;
    const requested = parseSettingsParam(window.location.href);
    if (requested !== undefined) {
      const stripped = stripSettingsParam(window.location.href);
      window.history.replaceState(routeWriteState(window.history.state, stripped, "replace"), "", stripped);
    }
    const initialEntry = mobileHistoryEntry(window.history.state);
    if (initialEntry?.surface === "settings") {
      setSettings(current => ({ section: initialEntry.section, ...(initialEntry.sourceId === undefined ? {} : { sourceId: initialEntry.sourceId }), ...(current?.intent === undefined ? {} : { intent: current.intent }) }));
      return;
    }
    if (initialEntry === null) {
      const initialUrl = window.location.href;
      const dashboardUrl = screen === "conversation"
        ? notificationDashboardUrl(initialUrl)
        : initialUrl;
      replaceMobileHistoryEntry({ version: 1, surface: "dashboard" }, dashboardUrl);
      if (screen === "conversation") {
        pushMobileHistoryEntry({ version: 1, surface: "conversation" }, initialUrl);
      } else if (openProjectId !== null) {
        pushMobileHistoryEntry({ version: 1, surface: "project", projectId: openProjectId });
      }
      if (settings !== null || requested !== undefined) pushSettingsEntries(requested === undefined ? settings!.section : requested, settings?.sourceId);
      return;
    }
    // History entries created by the first release of this owner did not yet
    // record their URL. Upgrade the current entry in place so its next route
    // mutation can still be distinguished from an in-surface navigation.
    if (initialEntry.href === undefined) replaceMobileHistoryEntry(initialEntry);
    if (initialEntry.surface === "project") {
      setScreen("dashboard");
      if (openProjectId !== initialEntry.projectId) openProjectById(initialEntry.projectId);
      if (settings !== null || requested !== undefined) pushSettingsEntries(requested === undefined ? settings!.section : requested, settings?.sourceId);
      return;
    }
    if (openProjectId !== null) closeProject();
    setScreen(initialEntry.surface);
    if (settings !== null || requested !== undefined) pushSettingsEntries(requested === undefined ? settings!.section : requested, settings?.sourceId);
  }, [closeProject, mobile, openProjectById, openProjectId, screen, settings]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const entry = mobileHistoryEntry(event.state);
      if (automationsExit.current !== null) {
        if (automationsExit.current === "under-settings" && entry?.surface === "conversation") {
          automationsExit.current = "under-conversation";
          window.history.back();
          return;
        }
        automationsExit.current = null;
        landOnAutomations(entry);
        return;
      }
      // Source-less history entries predate a qualified picker. Within
      // Settings they inherit the current workspace owner, not Dashboard.
      const nextSource = entry?.surface === "settings" ? entry.sourceId ?? settingsSource : undefined;
      const prior = settingsHistory.current;
      const cancel = () => {
        if (!prior) return;
        const index = navigationIndex();
        if (index !== undefined && prior.index !== undefined && index !== prior.index) window.history.go(prior.index - index);
        else if (prior.href !== window.location.href || entry?.surface !== "settings") window.history.pushState(prior.state, "", prior.href);
      };
      guardSettingsLoss(nextSource, () => {
        if (entry?.surface === "settings") {
          setSettings(current => ({ section: entry.section, intent: (current?.intent ?? 0) + 1, ...(nextSource === undefined ? {} : { sourceId: nextSource }) }));
          return;
        }
        setSettings(null);
        if (settingsOpen) restoreSettingsFocus();
        if (!mobile || entry === null) return;
        if (entry.surface === "project") {
          setScreen("dashboard");
          if (openProjectId !== entry.projectId) openProjectById(entry.projectId);
          return;
        }
        if (openProjectId !== null) {
          projectHistoryCloseRef.current = true;
          closeProject();
        }
        setScreen(entry.surface);
      }, cancel);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [closeProject, guardSettingsLoss, landOnAutomations, mobile, openProjectById, openProjectId, restoreSettingsFocus, settingsOpen, settingsSource]);

  // A notification names a conversation, not a screen: selecting its thread
  // without pushing it leaves the chat behind the mobile dashboard. The
  // notifications provider dispatches this after `selectThread` for both the
  // warm service-worker message and the cold-start `?thread=` deep link. On
  // desktop both panels are always drawn, so this is a no-op there.
  useEffect(() => {
    window.addEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, openConversation);
    return () => window.removeEventListener(NOTIFICATION_OPEN_CONVERSATION_EVENT, openConversation);
  }, [openConversation]);

  const startDrawerGesture = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    drawerGestureRef.current = null;
    if (
      event.touches.length !== 1
      || typeof window.matchMedia !== "function"
      || !window.matchMedia(MOBILE_DRAWER_MEDIA).matches
    ) return;

    const touch = event.touches[0];
    if (!touch) return;
    const target = event.target instanceof Element ? event.target : null;
    const selection = window.getSelection();
    // Two pushed surfaces have somewhere to go back to: the conversation pops
    // to the Dashboard, and an open project page closes to the agent's
    // conversations. The plain entrance screen owns no shell gesture, so its
    // agent strip and lists keep every horizontal swipe for themselves.
    const intent = settingsOpen ? "settings-back" as const : screen === "conversation"
      ? "back" as const
      : screen === "dashboard" && openProjectId !== null
        ? "close-project" as const
        : null;
    if (intent === null) return;
    const excluded = target?.closest(DRAWER_SWIPE_EXCLUDED) ?? null;
    if (excluded !== null) return;
    if (
      hasHorizontalScrollAncestor(target, event.currentTarget)
      || (selection !== null && !selection.isCollapsed)
    ) return;

    drawerGestureRef.current = { x: touch.clientX, y: touch.clientY, intent };
  }, [openProjectId, screen, settings]);

  const finishDrawerGesture = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const start = drawerGestureRef.current;
    drawerGestureRef.current = null;
    if (!start || event.touches.length > 0) return;

    const touch = event.changedTouches[0];
    if (!touch) return;
    const end = { x: touch.clientX, y: touch.clientY };
    if (!isMobileDrawerSwipe(start, end, "right")) return;

    event.preventDefault();
    if (start.intent === "settings-back") backAgentSettings();
    else if (start.intent === "close-project") closeMobileProject();
    else showDashboard();
  }, [closeMobileProject, backAgentSettings, showDashboard]);

  const cancelDrawerGesture = useCallback(() => {
    drawerGestureRef.current = null;
  }, []);

  useModalFocus(tagSettings !== null, tagSettingsRef, closeTagSettings);
  useModalFocus(projectSettings !== null, projectSettingsRef, closeProjectSettings);

  // Neither screen is a modal: nothing traps focus, and nothing needs to be
  // dismissed. Focus just follows the screen that arrived, so a keyboard is
  // not left on a surface that is now hidden.
  const lastScreenRef = useRef<MobileScreen | null>(null);
  useEffect(() => {
    if (!mobile) { lastScreenRef.current = null; return; }
    if (lastScreenRef.current === null) { lastScreenRef.current = screen; return; }
    if (lastScreenRef.current === screen) return;
    lastScreenRef.current = screen;
    const root = screen === "conversation" ? chatRef.current : dashboardRef.current;
    // The arriving phone screen can still be translated outside the viewport.
    // Transfer keyboard focus without asking the browser to reveal it mid-slide.
    if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
  }, [mobile, screen]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mobileDrawerViewport = window.matchMedia(MOBILE_DRAWER_MEDIA);
    const onChange = (event: MediaQueryListEvent) => setMobile(event.matches);
    setMobile(mobileDrawerViewport.matches);
    mobileDrawerViewport.addEventListener("change", onChange);
    return () => mobileDrawerViewport.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    const onCommand = () => togglePalette();
    const onNotice = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      if (detail?.message) setNotice(detail.message);
    };
    const onAgentSettings = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: unknown; sourceId?: unknown }>).detail;
      const requested = detail?.section;
      const section = isSettingsSection(requested) ? requested : null;
      if (settings === null && document.activeElement instanceof HTMLElement) settingsInvokerRef.current = document.activeElement;
      setPalette(false);
      if (!isMobileViewport() && settings !== null && requested === undefined) {
        closeAgentSettings();
        return;
      }
      navigateSettings(section, "external", section === "usage" && typeof detail?.sourceId === "string" ? detail.sourceId : undefined);
    };
    const onTagSettings = (event: Event) => {
      const detail = (event as CustomEvent<TagSettingsState | undefined>).detail;
      if (detail !== undefined) { setPalette(false); setTagSettings(detail); }
    };
    const onProjectSettings = (event: Event) => {
      setPalette(false);
      const detail = (event as CustomEvent<ProjectSettingsState | undefined>).detail;
      if (detail === undefined) return;
      setProjectSettings(detail);
    };
    window.addEventListener("mono-agent:command", onCommand);
    window.addEventListener("mono-agent:notice", onNotice);
    window.addEventListener("mono-agent:agent-settings", onAgentSettings);
    window.addEventListener("mono-agent:tag-settings", onTagSettings);
    window.addEventListener("mono-agent:project-settings", onProjectSettings);
    return () => {
      window.removeEventListener("mono-agent:command", onCommand);
      window.removeEventListener("mono-agent:notice", onNotice);
      window.removeEventListener("mono-agent:agent-settings", onAgentSettings);
      window.removeEventListener("mono-agent:tag-settings", onTagSettings);
      window.removeEventListener("mono-agent:project-settings", onProjectSettings);
    };
  }, [closeAgentSettings, navigateSettings, settings, togglePalette]);

  useEffect(() => {
    if (!notice && !actionError) return;
    const timer = window.setTimeout(() => {
      setNotice(null);
      clearActionError();
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [actionError, clearActionError, notice]);

  const { hostName, displayName, theme, iconVersion } = bootstrap?.console ?? {};
  useEffect(() => {
    if (hostName === undefined || displayName === undefined || theme === undefined) return;
    return applyConsolePresentation({ hostName, displayName, theme, iconVersion });
  }, [hostName, displayName, theme, iconVersion]);

  /**
   * Whether the ordinary shell is what is on screen.
   *
   * The two states below return before any toast is rendered, so an offer made
   * while one of them is up is marked as offered and never seen -- and, being
   * once per install, never made again. It waits for a console that can show it.
   */
  const shellReady = Boolean(bootstrap) || (!loading && !error);

  // A home-screen install whose browser cannot describe the network is the one
  // case Auto cannot answer, so the console says so -- once, and only once,
  // marked as offered before it is shown so a reload cannot nag.
  useEffect(() => {
    if (!shellReady || !shouldOfferLeanDataMode()) return;
    markLeanDataModeOffered();
    setLeanOffer(true);
  }, [shellReady]);

  // The offer is about Auto. An operator who set the mode -- from the palette,
  // from the sidebar, or by taking the offer -- has answered it, and a notice
  // still on screen after that is stale.
  const dataModeSetting = useDataModeSetting();
  useEffect(() => {
    if (dataModeSetting !== "auto") setLeanOffer(false);
  }, [dataModeSetting]);

  /**
   * A staged build takes over on the next quiet moment, not on arrival.
   *
   * Read from a ref at the event rather than depended on: what matters is what
   * is true WHEN the operator comes back, and re-arming the listener on every
   * status change would be a listener per streamed frame. Kept current in an
   * effect rather than during render, because a render is not allowed to write
   * to a ref another render might read.
   */
  const busyRef = useRef(hasRunningThread);
  useEffect(() => {
    busyRef.current = hasRunningThread;
  }, [hasRunningThread]);
  const updateWaiting = useServiceWorkerUpdateWaiting();
  useEffect(() => {
    if (!updateWaiting) return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      // A reload takes the page apart. Two things it would destroy, and neither
      // is recoverable: a turn this tab is WATCHING -- any held conversation,
      // not just the listed ones, because the listing is one agent's one
      // bucket -- and whatever the operator has STAGED in the composer, whose
      // attachment bytes live only in assistant-ui's in-memory runtime.
      // Composer TEXT is retained on the device and comes back after the
      // reload, so it defers a build only where the browser refused to keep it.
      //
      // Either one defers it. The notice stays on screen throughout, so an
      // operator who would rather have the new build now still can.
      if (busyRef.current || hasUnrecoverableComposerContent()) return;
      applyServiceWorkerUpdate();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [updateWaiting]);

  /**
   * A build the operator just asked for from this page -- the Updates screen
   * replaced the console and the new worker is staged -- is taken at once, on
   * the same terms as the foreground rule above. If a turn is running or the
   * composer holds something a reload would lose, it is NOT taken when that
   * clears: the notice stays, and the ordinary quiet moments apply.
   */
  const updateEager = useServiceWorkerUpdateEager();
  useEffect(() => {
    if (!updateWaiting || !updateEager) return;
    settleServiceWorkerUpdateEagerness();
    if (busyRef.current || hasUnrecoverableComposerContent()) return;
    applyServiceWorkerUpdate();
  }, [updateEager, updateWaiting]);

  /**
   * The browser never checks the worker script because the console behind an
   * open page was replaced: to this page that is only a reconnect. So it is
   * asked to look whenever the page has reason to think the console moved --
   * back in the foreground, back on a live stream after a drop (the first
   * connection is covered by the registration itself), or a server answer
   * naming a different console build. Only SERVER answers count: a cold start
   * first draws this device's copy from the last visit, whose build is the old
   * one by definition.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") checkForServiceWorkerUpdate();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const streamDroppedRef = useRef<"never-live" | "live" | "dropped">("never-live");
  useEffect(() => {
    if (connection === "live") {
      if (streamDroppedRef.current === "dropped") checkForServiceWorkerUpdate();
      streamDroppedRef.current = "live";
    } else if (streamDroppedRef.current === "live") {
      streamDroppedRef.current = "dropped";
    }
  }, [connection]);
  const consoleBuild = hasServerSnapshot ? consoleBuildKey(bootstrap?.console?.build) : undefined;
  useEffect(() => {
    noteConsoleBuild(consoleBuild);
  }, [consoleBuild]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "SELECT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      const modalOpen = Boolean(document.querySelector(
        '[role="dialog"][aria-modal="true"]:not([aria-hidden="true"]), [data-slot="model-selector-content"], [data-modal-surface="settings"]',
      ));
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (palette) {
          setPalette(false);
          return;
        }
        if (modalOpen) return;
        togglePalette();
        return;
      }
      if (modalOpen) return;
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("mono-agent:new-thread"));
        return;
      }
      if (!typing && event.key === "/") {
        event.preventDefault();
        findComposerInput()?.focus();
      }
      if (event.key === "Escape") {
        setPalette(false);
        // On a phone, Escape is the keyboard's back: the pushed conversation
        // pops to the Dashboard beneath it.
        if (isMobileViewport()) showDashboard();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [palette, showDashboard, togglePalette]);

  const store = useConsoleStore();
  useEffect(() => {
    const onNewThread = () => {
      if (store.selectedAgent && !store.selectionLoading && store.selectionError === null) {
        void store.createThread().catch(() => undefined);
      }
    };
    window.addEventListener("mono-agent:new-thread", onNewThread);
    return () => window.removeEventListener("mono-agent:new-thread", onNewThread);
  }, [store]);

  if (loading && !bootstrap) return <InitialLoading />;
  if (error && !bootstrap) return <FatalError />;

  return (
    <div
      className={`app-shell${settingsOpen ? " is-settings-open" : ""}`}
      onTouchStart={startDrawerGesture}
      onTouchEnd={finishDrawerGesture}
      onTouchCancel={cancelDrawerGesture}
    >
      <SidePanelBridge chatVisible={!settingsOpen && (!mobile || conversationOpen)} />
      {/*
        * ONE Dashboard, mounted once. It is the desktop left column and the
        * phone's entrance screen, and the difference between them is these
        * attributes -- remounting it per breakpoint would throw away a query
        * mid-typing and a list mid-scroll on every rotation. Whichever screen
        * a phone is not showing is hidden from assistive technology and out
        * of the tab order; nothing here is modal.
        */}
      <div
        ref={dashboardRef}
        className="dashboard-panel"
        role="navigation"
        aria-label="Dashboard"
        tabIndex={-1}
        aria-hidden={(settingsOpen && mobile || conversationOpen) || undefined}
        inert={settingsOpen && mobile || conversationOpen}
      >
        {/* A row is marked as the open conversation only where that
            conversation is on screen: beside the list on a desktop, and on a
            phone only once it has been pushed over this one. */}
        <Dashboard
          onNavigate={openConversation}
          onCloseProject={closeMobileProject}
          highlightSelected={!settingsOpen && (!mobile || conversationOpen)}
          settingsOpen={settingsOpen}
        />
      </div>
      <div
        ref={chatRef}
        className={`chat-region${conversationOpen ? " is-open" : ""}`}
        tabIndex={-1}
        aria-hidden={(settingsOpen || mobile && !conversationOpen) || undefined}
        inert={settingsOpen || mobile && !conversationOpen}
      >
        <Chat onBack={showDashboard} openChromeSettings={() => openSettingsFromPalette("chrome-extension")} />
      </div>

      {/*
        * The console draws before anything is asked for now, so a snapshot that
        * FAILED no longer reaches the fatal screen -- there is a projection, and
        * it is this browser's copy from the last visit. Persistent and
        * dismissible rather than a toast: it is a state, not an event.
        */}
      {error && (
        <div className="console-error" role="alert">
          <span>
            {hasServerSnapshot
              ? error
              // The one thing the message itself cannot say.
              : `${error} Showing what this browser had stored.`}
          </span>
          <button type="button" className="console-error-retry" onClick={retry}>Try again</button>
          <button type="button" aria-label="Dismiss error" onClick={clearError}>
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      {leanOffer && (
        <div className="toast is-offer" role="status">
          <span>
            This browser can’t report the connection, so Auto stays on Full.
            Lean loads pictures and apps only when you tap them.
          </span>
          <button
            type="button"
            className="toast-action"
            onClick={() => {
              writeDataModeSetting("lean");
              setLeanOffer(false);
            }}
          >
            Use Lean
          </button>
          <button
            type="button"
            aria-label="Dismiss data mode suggestion"
            onClick={() => setLeanOffer(false)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      {/*
        * One offer row at a time: `.toast.is-offer` has its own place above an
        * ordinary toast, and two of them would sit on top of each other. The
        * data-mode offer is shown once per install and clears itself.
        */}
      {updateWaiting && !updateDismissed && !leanOffer && (
        <div className="toast is-offer" role="status">
          <span>A new version of the console is ready.</span>
          <button
            type="button"
            className="toast-action"
            onClick={applyServiceWorkerUpdate}
          >
            Reload now
          </button>
          <button
            type="button"
            aria-label="Dismiss update notice"
            onClick={() => setUpdateDismissed(true)}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      <CommandPalette open={palette} onClose={closePalette} onOpenSettings={openSettingsFromPalette} {...(settings?.sourceId === undefined ? {} : { settingsSourceId: settings.sourceId })} />
      {settings !== null && (
        <div className="settings-region">
          <AgentSettingsScreen section={settings.section} intent={settings.intent ?? 0}
            layout={mobile ? "stacked" : "split"} onClose={closeAgentSettings} onBack={backAgentSettings}
            onNavigate={section => navigateSettings(section, "internal")} onSelectAgent={selectSettingsAgent}
            directLeaf={settings.section !== null && ownedSettingsEntry()?.directoryChild !== true}
            {...(settings.sourceId === undefined ? {} : { sourceId: settings.sourceId })}
            onNotice={setNotice} onOpenConversation={openUsageConversation} onOpenProject={openUsageProject} onOpenAutomations={openSettingsAutomations} capabilityAnchor={capabilityAnchor} settingsEditor={settingsEditor} managedSettings={managedSettings} />
        </div>
      )}
      {leavingSettings && <SettingsDiscardDialog count={settingsEditor.discardableCount} label={settingsAgent?.label ?? "this agent"} leaving
        cancel={() => { leavingRef.current = false; setLeavingSettings(null); leavingSettings.cancel?.(); }}
        discard={() => {
          leavingRef.current = false;
          setLeavingSettings(null);
          settingsEditor.discard();
          authorizedTransition.current = true;
          try { leavingSettings.run(); } finally { authorizedTransition.current = false; }
        }} />}
      <TagSettingsSheet sheet={tagSettings} onClose={closeTagSettings} dialogRef={tagSettingsRef} />
      <ProjectSettingsSheet sheet={projectSettings} onClose={closeProjectSettings} dialogRef={projectSettingsRef} />
      {(notice || actionError) && (
        <div className="toast" role={settingsOpen && !actionError ? undefined : "alert"}>
          <span>{notice ?? actionError}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => {
              setNotice(null);
              clearActionError();
            }}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
