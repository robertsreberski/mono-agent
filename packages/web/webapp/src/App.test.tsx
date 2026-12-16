import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteComposerAttachments, resetComposerDraft, writeComposerDraft } from "./composer-draft";
import { readDataModeSetting, resetDataModeSession, writeDataModeSetting } from "./data-mode";
import { recordDataUsage, resetDataUsage } from "./data-usage";
import {
  noteOwnConsoleUpdate,
  registerServiceWorkerUpdates,
  resetServiceWorkerUpdates,
} from "./service-worker-update";
import { agent } from "./test/fixtures";
import { api, ApiError } from "./api";
import { createSettingsFixture } from "./test/agent-settings-fixture";
import { capabilitySnapshot, capabilityActions } from "./test/capability-fixtures";
import { expandCapability } from "./test/capability-tree-queries";
import "./styles.css";

const storeMock = vi.hoisted(() => ({
  loading: false,
  bootstrap: { console: { hostName: "console-host", displayName: "console-host", theme: "ocean" as const } },
  error: null,
  actionError: null,
  clearActionError: vi.fn(),
  agents: [],
  visibleAgents: [],
  selectedAgent: null,
  selectionLoading: false,
  selectionError: null,
  selectedThread: null,
  hasRunningThread: false,
  openProjectId: null as string | null,
  openProjectById: vi.fn(),
  closeProject: vi.fn(),
  showArchived: false,
  showOfflineAgents: false,
  hiddenOfflineAgentCount: 0,
  createThread: vi.fn(),
  renameThread: vi.fn(),
  setAgentPinned: vi.fn(),
  setAgentRunDefaults: vi.fn(),
  clearAgentRunDefaults: vi.fn(),
  catalogByProvider: {}, catalogBySource: {},
  ensureProviderCatalog: vi.fn(),
  setShowArchived: vi.fn(),
  setShowOfflineAgents: vi.fn(),
  selectAgent: vi.fn(),
  clearCachedData: vi.fn(async (): Promise<import("./thread-persistence").CacheClearResult> => ({ status: "cleared" })),
  clearError: vi.fn(),
  retry: vi.fn(),
  retrySelection: vi.fn(),
  hasServerSnapshot: true,
  connection: "live" as "connecting" | "live" | "reconnecting" | "offline",
  setConversationVisible: vi.fn(),
}));

vi.mock("./console-store", () => ({
  useConsoleStore: () => storeMock,
}));

const timeRecorder = vi.hoisted(() => vi.fn());
vi.mock("./console-time-tracker", () => ({ useConsoleTimeRecorder: timeRecorder }));
vi.mock("./components/BrandMark", () => ({
  BrandMark: () => <span>mono-agent</span>,
}));

vi.mock("./components/Chat", () => ({
  Chat: ({ onBack }: { readonly onBack: () => void }) => (
    <main>
      Chat
      <button type="button" onClick={onBack}>Back to dashboard</button>
    </main>
  ),
}));

vi.mock("./components/dashboard/Dashboard", () => ({
  Dashboard: ({
    onNavigate,
    onCloseProject,
  }: {
    readonly onNavigate?: () => void;
    readonly onCloseProject?: () => void;
  }) => (
    <div data-testid="dashboard">
      <button type="button" onClick={onNavigate}>Open a conversation</button>
      {storeMock.openProjectId !== null && (
        <button type="button" onClick={onCloseProject}>Back to project conversations</button>
      )}
    </div>
  ),
}));

import { App, CommandPalette } from "./App";

it("shows marks only for the agent-switch commands without changing their accessible names", () => {
  const logoUrl = `/api/v1/agents/alpha/logo/${"a".repeat(64)}`;
  const original = storeMock.visibleAgents;
  storeMock.visibleAgents = [agent("alpha", { label: "Alpha Agent", logoUrl }), agent("beta", { label: "Beta Agent" })] as never[];
  try {
    render(<CommandPalette open onClose={vi.fn()} onOpenSettings={vi.fn()} />);
    const alpha = screen.getByRole("option", { name: /^Switch to Alpha Agent/ });
    const beta = screen.getByRole("option", { name: /^Switch to Beta Agent/ });
    const about = screen.getByRole("option", { name: "Settings: About this agent" });
    const image = alpha.querySelector("img");
    expect(image).toHaveAttribute("src", logoUrl);
    expect(image).toHaveAttribute("alt", "");
    expect(beta).toHaveTextContent("BA");
    expect(about.querySelector(".palette-agent-mark")).toBeNull();
  } finally { storeMock.visibleAgents = original; }
});

beforeEach(() => {
  localStorage.clear();
  document.title = "mono-agent";
  storeMock.selectionLoading = false;
  storeMock.selectionError = null;
  storeMock.selectedAgent = null;
  storeMock.openProjectId = null;
  storeMock.openProjectById.mockClear();
  storeMock.closeProject.mockClear();
  storeMock.createThread.mockReset().mockResolvedValue(undefined);
});

describe("App new-conversation shortcut", () => {
  afterEach(() => {
    storeMock.selectedAgent = null;
    storeMock.selectionLoading = false;
    storeMock.selectionError = null;
  });

  it("does not bypass an unresolved selection", () => {
    storeMock.selectedAgent = agent("beta", { label: "Beta" }) as never;
    storeMock.selectionLoading = true;
    render(<App />);

    fireEvent.keyDown(window, { key: "o", metaKey: true, shiftKey: true });

    expect(storeMock.createThread).not.toHaveBeenCalled();
  });

  it("does not bypass a failed selection", () => {
    storeMock.selectedAgent = agent("beta", { label: "Beta" }) as never;
    storeMock.selectionError = "bucket unavailable" as never;
    render(<App />);

    fireEvent.keyDown(window, { key: "o", metaKey: true, shiftKey: true });

    expect(storeMock.createThread).not.toHaveBeenCalled();
  });

  it("still opens a conversation once selection has settled", () => {
    storeMock.selectedAgent = agent("beta", { label: "Beta" }) as never;
    render(<App />);

    fireEvent.keyDown(window, { key: "o", metaKey: true, shiftKey: true });

    expect(storeMock.createThread).toHaveBeenCalledTimes(1);
  });
});

/** What the retired agent rail wrote, and what a returning browser still has. */
const LEGACY_RAIL_WIDTH_KEY = "mono-agent.web.agent-rail-width";

describe("App viewport layout", () => {
  it("gives the desktop shell one navigation column and no width preference", () => {
    // There is one navigation surface now, at one width. Nothing reads or
    // writes a stored rail width any more, and a browser that has one is not
    // owed a migration -- only silence.
    localStorage.setItem(LEGACY_RAIL_WIDTH_KEY, "204");
    const { container } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell");

    expect(shell).not.toBeNull();
    expect(getComputedStyle(shell!).gridTemplateColumns).toBe("340px minmax(0, 1fr)");
    expect(screen.getAllByTestId("dashboard")).toHaveLength(1);
    expect(localStorage.getItem(LEGACY_RAIL_WIDTH_KEY)).toBe("204");
  });

  it("is a navigation region on desktop rather than a modal drawer", () => {
    const { container } = render(<App />);

    const panel = container.querySelector<HTMLElement>(".dashboard-panel");
    expect(panel).toHaveAttribute("role", "navigation");
    expect(panel).not.toHaveAttribute("aria-modal");
    expect(panel).not.toHaveAttribute("inert");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("constrains the grid row so long conversation lists cannot push the composer off-screen", () => {
    const { container } = render(<App />);
    const shell = container.querySelector<HTMLElement>(".app-shell");

    expect(shell).not.toBeNull();
    expect(getComputedStyle(shell!).gridTemplateRows).toBe("minmax(0, 1fr)");
  });

  it("applies the host identity and selected theme to browser chrome", () => {
    render(<App />);

    expect(document.title).toBe("console-host · mono-agent");
    expect(document.documentElement).toHaveAttribute("data-console-theme", "ocean");
  });

  it("keeps both panels drawn when a notification arrives on desktop", () => {
    // The notification bridge pushes the phone's conversation screen. Desktop
    // draws both panels at once, so the same event must leave it alone.
    window.history.replaceState(null, "", "/");
    const { container } = render(<App />);
    const panel = container.querySelector<HTMLElement>(".dashboard-panel");
    const chatRegion = container.querySelector<HTMLElement>(".chat-region");
    expect(panel).not.toBeNull();
    expect(chatRegion).not.toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent("mono-agent:open-conversation", {
        detail: { threadId: "thread-1" },
      }));
    });

    expect(chatRegion!).not.toHaveClass("is-open");
    expect(panel!).not.toHaveAttribute("inert");
    expect(panel!).not.toHaveAttribute("aria-hidden");
    expect(chatRegion!).not.toHaveAttribute("inert");
  });

  it("does not hide the dashboard for a notification deep link on desktop", () => {
    window.history.replaceState(null, "", "/?thread=thread-1");
    try {
      const { container } = render(<App />);
      const panel = container.querySelector<HTMLElement>(".dashboard-panel");
      const chatRegion = container.querySelector<HTMLElement>(".chat-region");

      expect(panel).not.toHaveAttribute("inert");
      expect(chatRegion).not.toHaveAttribute("inert");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("does not add mobile history entries for desktop navigation", () => {
    const pushState = vi.spyOn(window.history, "pushState");
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Open a conversation" }));

    expect(pushState).not.toHaveBeenCalled();
    pushState.mockRestore();
  });
});

describe("App mobile screens", () => {
  beforeEach(() => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(max-width: 900px)",
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
    window.history.replaceState(null, "", "/");
    vi.spyOn(window.history, "back").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "matchMedia");
  });

  const swipe = (
    target: Element,
    start: { readonly x: number; readonly y: number },
    end: { readonly x: number; readonly y: number },
  ) => {
    fireEvent.touchStart(target, {
      touches: [{ clientX: start.x, clientY: start.y }],
    });
    fireEvent.touchEnd(target, {
      touches: [],
      changedTouches: [{ clientX: end.x, clientY: end.y }],
    });
  };

  const panel = (container: HTMLElement): HTMLElement => {
    const found = container.querySelector<HTMLElement>(".dashboard-panel");
    if (!found) throw new Error("Expected one dashboard panel");
    return found;
  };
  const chat = (container: HTMLElement): HTMLElement => {
    const found = container.querySelector<HTMLElement>(".chat-region");
    if (!found) throw new Error("Expected one chat region");
    return found;
  };
  const openConversation = () => fireEvent.click(screen.getByRole("button", { name: "Open a conversation" }));
  const navigateHistory = (state: unknown, path = "/") => {
    window.history.replaceState(state, "", path);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  };

  describe("Capabilities workspace ownership", () => {
    const atlas = agent("atlas", { label: "Atlas" });
    const grove = agent("grove", { label: "Grove", agentSettingsVersion: 1, supportsCapabilitySetup: true, supportsCapabilityActions: true });
    const historyState = (section: "capabilities" | null, sourceId?: string) => ({
      monoAgentMobileNavigation: { version: 1, surface: "settings", section, depth: section === null ? 1 : 2, href: window.location.href,
        ...(sourceId === undefined ? {} : { sourceId }) },
    });
    beforeEach(() => {
      storeMock.selectedAgent = atlas as never;
      storeMock.agents = [atlas, grove] as never[];
      storeMock.visibleAgents = [atlas, grove] as never[];
      window.history.replaceState(historyState("capabilities", "grove"), "", "/");
      vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
      vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
      vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
    });
    afterEach(() => { storeMock.agents = []; storeMock.visibleAgents = []; });

    async function editName() {
      await screen.findByRole("heading", { name: "Configuration recovery" });
      const identity = await expandCapability("identity");
      fireEvent.change(await within(identity).findByRole("textbox", { name: "Name" }), { target: { value: "Grove Research" } });
      const changes = screen.getByRole("region", { name: "Unsaved changes" });
      expect(changes).toBeVisible();
      return changes;
    }

    it("fences late workspace reads across a retained restart and verifies fresh evidence without a generation change", async () => {
      const backend = createSettingsFixture();
      const status = { id: "apply", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 }, restart: "unknown" } as const;
      const waiting = { ...status, reconnect: "waiting", waitingUntil: new Date(Date.now() + 60_000).toISOString(),
        recovery: { status: "unavailable", reason: "down_unverified" } } as const;
      const verified = { ...status, reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } } as const;
      let finish!: () => void;
      const confirmation = new Promise<typeof verified>(resolve => { finish = () => resolve(verified); });
      vi.spyOn(api, "managedSettingsStatus").mockResolvedValueOnce(waiting).mockReturnValue(confirmation);
      let rejectOld!: () => void;
      const stale = new Promise<never>((_, reject) => { rejectOld = () => reject(new Error("Old process")); });
      const settings = vi.spyOn(api, "agentSettings").mockReturnValueOnce(stale).mockImplementation(async () => backend.read());
      const setup = vi.mocked(api.capabilitySetup).mockReturnValueOnce(stale);
      const actions = vi.mocked(api.capabilityActions).mockReturnValueOnce(stale);
      const view = render(<App />);
      expect(await screen.findByRole("list", { name: "Settings progress" })).toHaveTextContent("Restart not confirmed");
      storeMock.agents = [atlas, { ...grove, providers: [] }] as never[];
      view.rerender(<App />);
      for (const mock of [settings, setup, actions]) {
        expect(mock).toHaveBeenCalledOnce();
        expect(mock.mock.calls[0]?.[1]?.aborted).toBe(true);
      }
      await act(async () => finish());
      expect(await screen.findByRole("heading", { name: "Running the saved settings" }, { timeout: 4000 })).toBeVisible();
      await editName();
      await act(async () => rejectOld());
      expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Grove Research");
      expect(screen.queryByText(/validation is unavailable|Enable availability could not be verified|Saved settings are unavailable/)).toBeNull();
      for (const mock of [settings, setup, actions]) expect(mock).toHaveBeenCalledTimes(2);
    });

    it.each([0, undefined])("keeps the interruption warning when the running count is %s", async count => {
      storeMock.agents = [atlas, { ...grove, runningCount: count }] as never[];
      const backend = createSettingsFixture();
      vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
      vi.spyOn(api, "managedSettingsEligibility").mockResolvedValue({ available: true });
      vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
      vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_, input) => backend.preview(input));
      render(<App />);
      const changes = await editName();
      fireEvent.click(within(changes).getByRole("button", { name: "Review changes" }));
      const review = await screen.findByRole("dialog");
      const restart = await within(review).findByRole("button", { name: "Save & restart" });
      expect(restart).toHaveAccessibleDescription(/Restart stops running conversations, jobs and monitors/);
      expect(restart).toHaveAccessibleDescription(count === 0 ? /No running conversations reported/ : /conversation count is unknown/);
    });

    it("keeps the qualified agent and its draft on Back to an older source-less directory", async () => {
      const backend = createSettingsFixture();
      vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
      render(<App />);
      await editName();
      act(() => navigateHistory(historyState(null)));
      expect(screen.getByRole("heading", { name: "Overview" })).toBeVisible();
      expect(screen.getByRole("button", { name: /Agent Grove/ })).toBeVisible();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      act(() => navigateHistory({ monoAgentMobileNavigation: { version: 1, surface: "dashboard" } }));
      expect(screen.getByRole("alertdialog", { name: "Discard 1 unsaved change?" })).toHaveTextContent("Grove");
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      act(() => navigateHistory(historyState("capabilities", "grove")));
      expect(screen.queryByRole("region", { name: "Unsaved changes" })).not.toBeInTheDocument();
    });

    it("leaves an unconfirmed submission without a discard dialog but protects it from reload offscreen", async () => {
      const backend = createSettingsFixture();
      vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
      vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_source, input) => backend.preview(input));
      const save = vi.spyOn(api, "saveAgentSettings").mockRejectedValue(new ApiError("Unconfirmed", 502, "agent_settings_outcome_unknown"));
      const unload = () => fireEvent(window, new Event("beforeunload", { cancelable: true }));
      render(<App />);
      const changes = await editName();
      expect(unload()).toBe(false);
      fireEvent.click(within(changes).getByRole("button", { name: "Review changes" }));
      const review = await screen.findByRole("dialog");
      const submit = await within(review).findByRole("button", { name: "Save only" });
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      await screen.findByText("Save not confirmed.");
      act(() => navigateHistory({ monoAgentMobileNavigation: { version: 1, surface: "dashboard" } }));
      expect(screen.queryByRole("heading", { name: "Capabilities" })).not.toBeInTheDocument();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(unload()).toBe(false);
      act(() => navigateHistory(historyState("capabilities", "grove")));
      expect(await screen.findByText("Save not confirmed.")).toBeVisible();
      expect(save).toHaveBeenCalledTimes(1);
    });
  });

  it("uses browser history for conversation Back and Forward without stale screen state", () => {
    window.history.replaceState({ foreignOwner: "preserved" }, "", "/");
    const pushState = vi.spyOn(window.history, "pushState");
    const { container } = render(<App />);
    const dashboardState = window.history.state;
    expect(dashboardState).toMatchObject({
      foreignOwner: "preserved",
      monoAgentMobileNavigation: { version: 1, surface: "dashboard" },
    });

    openConversation();
    const conversationState = window.history.state;
    expect(conversationState).toMatchObject({
      foreignOwner: "preserved",
      monoAgentMobileNavigation: { version: 1, surface: "conversation" },
    });

    act(() => navigateHistory(dashboardState));
    expect(chat(container)).not.toHaveClass("is-open");

    act(() => navigateHistory(conversationState));
    expect(chat(container)).toHaveClass("is-open");

    act(() => navigateHistory(dashboardState));
    openConversation();
    expect(chat(container)).toHaveClass("is-open");
    expect(window.history.state).toMatchObject({
      monoAgentMobileNavigation: { version: 1, surface: "conversation" },
    });
    expect(pushState).toHaveBeenCalledTimes(2);
  });

  it("seeds a reload-safe Dashboard URL behind a notification deep link", () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    window.history.replaceState(
      { notification: "foreign" },
      "",
      "/?campaign=push&thread=thread-1&view=compact",
    );
    replaceState.mockClear();
    const first = render(<App />);

    expect(replaceState).toHaveBeenCalledWith(
      expect.objectContaining({
        notification: "foreign",
        monoAgentMobileNavigation: expect.objectContaining({ version: 1, surface: "dashboard" }),
      }),
      "",
      "http://localhost:3000/?campaign=push&view=compact",
    );
    expect(window.history.state).toMatchObject({
      monoAgentMobileNavigation: { version: 1, surface: "conversation" },
    });

    const dashboardState = replaceState.mock.calls[0]?.[0];
    act(() => navigateHistory(dashboardState, "/?campaign=push&view=compact"));
    expect(chat(first.container)).not.toHaveClass("is-open");

    first.unmount();
    const reloaded = render(<App />);
    expect(chat(reloaded.container)).not.toHaveClass("is-open");
    expect(window.location.search).toBe("?campaign=push&view=compact");
  });

  it("converts a cron route push from a project into one conversation entry", () => {
    const { container, rerender } = render(<App />);
    const dashboardState = window.history.state;

    storeMock.openProjectId = "project-web";
    rerender(<App />);
    const projectState = window.history.state;
    const replaceState = vi.spyOn(window.history, "replaceState");
    const pushState = vi.spyOn(window.history, "pushState");

    // console-store.selectThread pushes the cron route while preserving state,
    // then ProjectPage's row calls the shell's onNavigate callback.
    window.history.pushState(window.history.state, "", "/agents/alpha/cron/nightly");
    const routePushCount = pushState.mock.calls.length;
    openConversation();
    expect(pushState).toHaveBeenCalledTimes(routePushCount);
    const conversationState = window.history.state;
    expect(replaceState).toHaveBeenLastCalledWith(
      expect.objectContaining({
        monoAgentMobileNavigation: expect.objectContaining({
          version: 1,
          surface: "conversation",
          href: "http://localhost:3000/agents/alpha/cron/nightly",
        }),
      }),
      "",
      "http://localhost:3000/agents/alpha/cron/nightly",
    );

    act(() => navigateHistory(projectState));
    expect(chat(container)).not.toHaveClass("is-open");
    fireEvent.click(screen.getByRole("button", { name: "Back to project conversations" }));
    expect(window.history.back).toHaveBeenCalledTimes(1);

    storeMock.openProjectId = null;
    rerender(<App />);
    act(() => navigateHistory(dashboardState));
    expect(chat(container)).not.toHaveClass("is-open");

    act(() => navigateHistory(projectState));
    expect(storeMock.openProjectById).toHaveBeenCalledWith("project-web");
    storeMock.openProjectId = "project-web";
    rerender(<App />);
    act(() => navigateHistory(conversationState, "/agents/alpha/cron/nightly"));
    expect(storeMock.closeProject).toHaveBeenCalled();
    expect(chat(container)).toHaveClass("is-open");
  });

  it("restores an ordinary conversation screen from its history state after reload", () => {
    window.history.replaceState({
      monoAgentMobileNavigation: { version: 1, surface: "conversation" },
    }, "", "/");

    const { container } = render(<App />);

    expect(chat(container)).toHaveClass("is-open");
    expect(panel(container)).toHaveAttribute("inert");
  });

  it("backs out of a project and restores it on Forward", () => {
    const { container, rerender } = render(<App />);
    const dashboardState = window.history.state;

    storeMock.openProjectId = "project-web";
    rerender(<App />);
    const projectState = window.history.state;
    expect(projectState).toMatchObject({
      monoAgentMobileNavigation: {
        version: 1,
        surface: "project",
        projectId: "project-web",
      },
    });

    act(() => navigateHistory(dashboardState));
    expect(storeMock.closeProject).toHaveBeenCalledTimes(1);
    expect(chat(container)).not.toHaveClass("is-open");

    storeMock.openProjectId = null;
    rerender(<App />);
    act(() => navigateHistory(projectState));
    expect(storeMock.openProjectById).toHaveBeenCalledWith("project-web");
  });

  it("attributes console time only to a conversation actually on screen, not a stale selection behind the dashboard", () => {
    Object.assign(storeMock, { selectedThreadId: "thread-on-screen", detail: { thread: { id: "thread-on-screen" }, messages: [] }, selectionError: null });
    timeRecorder.mockClear();
    try {
      const view = render(<App />);
      expect(timeRecorder).toHaveBeenLastCalledWith(null, true);
      openConversation();
      expect(timeRecorder).toHaveBeenLastCalledWith("thread-on-screen", true);
      // A cached detail that is still refreshing stays the conversation on screen.
      Object.assign(storeMock, { detailLoading: true });
      view.rerender(<App />);
      expect(timeRecorder).toHaveBeenLastCalledWith("thread-on-screen", true);
      // A failed load shows an error, and the previous conversation's detail is not this one.
      Object.assign(storeMock, { detailLoading: false, selectionError: "Conversation could not be loaded" });
      view.rerender(<App />);
      expect(timeRecorder).toHaveBeenLastCalledWith(null, true);
      Object.assign(storeMock, { selectionError: null, selectedThreadId: "thread-next" });
      view.rerender(<App />);
      expect(timeRecorder).toHaveBeenLastCalledWith(null, true);
      Object.assign(storeMock, { selectedThreadId: "thread-on-screen" });
      view.rerender(<App />);
      fireEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
      expect(timeRecorder).toHaveBeenLastCalledWith(null, true);
    } finally {
      Object.assign(storeMock, { selectedThreadId: null, detail: null, selectionError: null, detailLoading: false });
    }
  });

  it("calls the conversation visible only while it is the screen being shown", () => {
    storeMock.setConversationVisible.mockClear();
    render(<App />);

    // The chat region is mounted -- and inert, behind the dashboard. Nobody is
    // looking at it, so nothing it holds may be marked read.
    expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(false);

    openConversation();
    expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    expect(storeMock.setConversationVisible).toHaveBeenLastCalledWith(false);
  });

  it("lands on the Dashboard, with the conversation pushed away and out of reach", () => {
    const { container } = render(<App />);

    // A screen, not a drawer: a navigation region and nothing modal.
    expect(panel(container)).toHaveAttribute("role", "navigation");
    expect(panel(container)).toHaveAttribute("aria-label", "Dashboard");
    expect(panel(container)).not.toHaveAttribute("aria-modal");
    expect(panel(container)).not.toHaveAttribute("aria-hidden");
    expect(panel(container)).not.toHaveAttribute("inert");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(chat(container)).not.toHaveClass("is-open");
    expect(chat(container)).toHaveAttribute("aria-hidden", "true");
    expect(chat(container)).toHaveAttribute("inert");
  });

  it("lands on the conversation when the address names a cron channel", () => {
    window.history.replaceState(null, "", "/agents/alpha/cron/nightly");
    const { container } = render(<App />);

    expect(chat(container)).toHaveClass("is-open");
    expect(panel(container)).toHaveAttribute("inert");
  });

  it("pushes the conversation on a navigation action and pops it from the header", () => {
    const { container } = render(<App />);

    openConversation();
    expect(chat(container)).toHaveClass("is-open");
    expect(chat(container)).not.toHaveAttribute("inert");
    expect(panel(container)).toHaveAttribute("aria-hidden", "true");
    expect(panel(container)).toHaveAttribute("inert");

    fireEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    expect(window.history.back).toHaveBeenCalledTimes(1);
    expect(chat(container)).not.toHaveClass("is-open");
    expect(panel(container)).not.toHaveAttribute("inert");
  });

  it("opens the conversation when a notification names a thread", () => {
    // Warm notification click: the provider selects the thread and dispatches
    // this event. The shell must push the chat over the dashboard instead of
    // leaving the selection behind it.
    const { container } = render(<App />);
    expect(chat(container)).not.toHaveClass("is-open");

    act(() => {
      window.dispatchEvent(new CustomEvent("mono-agent:open-conversation", {
        detail: { threadId: "thread-1" },
      }));
    });

    expect(chat(container)).toHaveClass("is-open");
    expect(chat(container)).not.toHaveAttribute("inert");
    expect(panel(container)).toHaveAttribute("aria-hidden", "true");
    expect(panel(container)).toHaveAttribute("inert");
  });

  it("lands on the conversation when the address carries a notification thread", () => {
    // Cold start: the service worker opened `/?thread=<id>`. The phone must
    // land on the chat directly, the same as for a cron channel address.
    window.history.replaceState(null, "", "/?thread=thread-1");
    try {
      const { container } = render(<App />);

      expect(chat(container)).toHaveClass("is-open");
      expect(panel(container)).toHaveAttribute("inert");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("stays on the dashboard for an empty notification thread value", () => {
    // No thread is named, so there is no conversation to open: a bare
    // `?thread=` must leave the phone on its entrance screen, matching the
    // provider which ignores empty deep-link values.
    window.history.replaceState(null, "", "/?thread=");
    try {
      const { container } = render(<App />);

      expect(chat(container)).not.toHaveClass("is-open");
      expect(chat(container)).toHaveAttribute("inert");
      expect(panel(container)).not.toHaveAttribute("inert");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("brings the dashboard slot back when a project opens from the conversation", () => {
    storeMock.openProjectId = null;
    const { container, rerender } = render(<App />);
    openConversation();
    expect(chat(container)).toHaveClass("is-open");
    const replaceState = vi.spyOn(window.history, "replaceState");

    // Saving "New project…" from the conversation's picker opens the project
    // page, which lives in the dashboard slot. It replaces the conversation's
    // history step so the project's own Back still returns to the Dashboard.
    storeMock.openProjectId = "project-web";
    rerender(<App />);
    expect(chat(container)).not.toHaveClass("is-open");
    expect(chat(container)).toHaveAttribute("inert");
    expect(panel(container)).not.toHaveAttribute("inert");
    expect(replaceState).toHaveBeenCalledWith(
      expect.objectContaining({
        monoAgentMobileNavigation: expect.objectContaining({
          version: 1,
          surface: "project",
          projectId: "project-web",
        }),
      }),
      "",
      "http://localhost:3000/",
    );
    storeMock.openProjectId = null;
  });

  it("pops the conversation on Escape", () => {
    const { container } = render(<App />);
    openConversation();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(chat(container)).not.toHaveClass("is-open");
  });

  it("pops the conversation after a deliberate right swipe across it", () => {
    const { container } = render(<App />);
    openConversation();
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    swipe(shell!, { x: 180, y: 240 }, { x: 256, y: 250 });

    expect(chat(container)).not.toHaveClass("is-open");
  });

  it("ignores a short drag or a vertical scroll", () => {
    const { container } = render(<App />);
    openConversation();
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    swipe(shell!, { x: 180, y: 240 }, { x: 243, y: 245 });
    swipe(shell!, { x: 180, y: 240 }, { x: 250, y: 320 });

    expect(chat(container)).toHaveClass("is-open");
  });

  it("does not compete with interactive controls", () => {
    const { container } = render(<App />);
    openConversation();
    const back = screen.getByRole("button", { name: "Back to dashboard" });

    swipe(back, { x: 12, y: 30 }, { x: 100, y: 32 });

    expect(chat(container)).toHaveClass("is-open");
  });

  it("pops from ordinary transcript text", () => {
    const { container } = render(<App />);
    openConversation();
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    const message = document.createElement("div");
    const messageContent = document.createElement("p");
    messageContent.textContent = "Swipe across this response";
    message.className = "message";
    message.append(messageContent);
    shell!.append(message);
    swipe(messageContent, { x: 40, y: 200 }, { x: 130, y: 204 });

    expect(chat(container)).not.toHaveClass("is-open");
  });

  it("leaves active text selections and native horizontal scrollers in control", () => {
    const { container } = render(<App />);
    openConversation();
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    // The pushed screen took focus; jsdom collapses a range added while a
    // focusable element holds it, which no browser does, so let go first.
    (document.activeElement as HTMLElement | null)?.blur();
    const selected = document.createElement("p");
    selected.textContent = "Selected response text";
    shell!.append(selected);
    const range = document.createRange();
    range.selectNodeContents(selected);
    window.getSelection()?.addRange(range);
    swipe(selected, { x: 40, y: 200 }, { x: 130, y: 204 });
    window.getSelection()?.removeAllRanges();
    expect(chat(container)).toHaveClass("is-open");

    const scroller = document.createElement("div");
    const scrollContent = document.createElement("span");
    scroller.style.overflowX = "auto";
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 240 },
    });
    scroller.append(scrollContent);
    shell!.append(scroller);
    swipe(scrollContent, { x: 40, y: 240 }, { x: 130, y: 244 });

    expect(chat(container)).toHaveClass("is-open");
  });

  it("owns no gesture on the entrance screen, so its strip keeps every swipe", () => {
    // The agent strip is a horizontal scroller and the lists scroll; a swipe
    // on the plain Dashboard is theirs. Only pushed surfaces have a back.
    const { container } = render(<App />);
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    swipe(panel(container), { x: 220, y: 240 }, { x: 140, y: 245 });
    swipe(panel(container), { x: 140, y: 240 }, { x: 220, y: 245 });

    expect(chat(container)).not.toHaveClass("is-open");
    expect(panel(container)).not.toHaveAttribute("inert");
    expect(storeMock.closeProject).not.toHaveBeenCalled();
  });

  it("closes the open project after a deliberate right swipe across it", () => {
    // The project page lives in the dashboard slot; its visible Back control
    // calls closeProject, and the same swipe must do the same.
    storeMock.openProjectId = "project-web";
    const { container } = render(<App />);
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    swipe(shell!, { x: 40, y: 200 }, { x: 130, y: 204 });

    expect(storeMock.closeProject).toHaveBeenCalledTimes(1);
    expect(window.history.back).toHaveBeenCalledTimes(1);
    expect(chat(container)).not.toHaveClass("is-open");
    expect(panel(container)).not.toHaveAttribute("inert");
  });

  it("leaves the open project alone for short drags, vertical scrolls and claimed surfaces", () => {
    storeMock.openProjectId = "project-web";
    const { container } = render(<App />);
    const shell = container.querySelector(".app-shell");
    expect(shell).not.toBeNull();

    swipe(shell!, { x: 180, y: 240 }, { x: 243, y: 245 });
    swipe(shell!, { x: 180, y: 240 }, { x: 250, y: 320 });
    expect(storeMock.closeProject).not.toHaveBeenCalled();

    const control = screen.getByRole("button", { name: "Open a conversation" });
    swipe(control, { x: 12, y: 30 }, { x: 100, y: 32 });
    expect(storeMock.closeProject).not.toHaveBeenCalled();

    (document.activeElement as HTMLElement | null)?.blur();
    const selected = document.createElement("p");
    selected.textContent = "Selected project text";
    shell!.append(selected);
    const range = document.createRange();
    range.selectNodeContents(selected);
    window.getSelection()?.addRange(range);
    swipe(selected, { x: 40, y: 200 }, { x: 130, y: 204 });
    window.getSelection()?.removeAllRanges();
    expect(storeMock.closeProject).not.toHaveBeenCalled();

    const scroller = document.createElement("div");
    const scrollContent = document.createElement("span");
    scroller.style.overflowX = "auto";
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 240 },
    });
    scroller.append(scrollContent);
    shell!.append(scroller);
    swipe(scrollContent, { x: 40, y: 240 }, { x: 130, y: 244 });
    expect(storeMock.closeProject).not.toHaveBeenCalled();
  });
});

describe("App snapshot failure", () => {
  afterEach(() => {
    storeMock.error = null;
    storeMock.hasServerSnapshot = true;
  });

  it("keeps a failed snapshot in front of the operator, behind what the device restored", () => {
    // The console now draws before anything is asked for, so `error` is no
    // longer only the fatal screen's business: without a banner, a dead server
    // behind a restored listing shows as stale content and a small pill.
    storeMock.error = "The web console request failed." as unknown as null;
    storeMock.hasServerSnapshot = false;
    render(<App />);

    const banner = screen.getByRole("alert");
    expect(banner).toHaveTextContent("The web console request failed.");
    expect(banner).toHaveTextContent("Showing what this browser had stored.");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(storeMock.retry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(storeMock.clearError).toHaveBeenCalledTimes(1);
  });
});

describe("App command palette", () => {
  it("disables new conversation while the current selection has failed", () => {
    storeMock.selectedAgent = agent("beta", { label: "Beta" }) as never;
    storeMock.selectionError = "bucket unavailable" as never;
    render(<App />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });

    expect(screen.getByRole("option", { name: /^New conversation\b/iu })).toBeDisabled();
  });

  it("offers the shared conversation actions without enabling rename for a new chat", () => {
    render(<App />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByRole("option", { name: /^New conversation/u })).toBeVisible();
    expect(screen.getByRole("option", { name: "Rename conversation" })).toBeDisabled();
  });

  it("opens browser data from the cache command without clearing anything", async () => {
    storeMock.clearCachedData.mockClear();
    render(<App />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Search commands" }), { target: { value: "clear cached data" } });
    fireEvent.click(screen.getByRole("option", { name: "Settings: Data & cache" }));
    expect(await screen.findByRole("heading", { name: "Data & cache" })).toBeVisible();
    expect(storeMock.clearCachedData).not.toHaveBeenCalled();
  });
});

describe("App data mode", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "matchMedia");
    resetDataUsage();
    // The module remembers a once-per-install offer in memory as well as in
    // storage, for a device that refuses storage -- so a test that made one has
    // to put that back too.
    resetDataModeSession();
    localStorage.clear();
    storeMock.loading = false;
    storeMock.bootstrap = { console: { hostName: "console-host", displayName: "console-host", theme: "ocean" as const } };
  });

  const standalone = (matches: boolean): void => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: matches && query.includes("standalone"),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
    });
  };

  it("opens data mode from the palette without cycling it, then applies the chosen setting immediately", async () => {
    recordDataUsage(2_048);
    render(<App />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Search commands" }), { target: { value: "lean" } });
    fireEvent.click(screen.getByRole("option", { name: "Settings: Data & cache" }));
    expect(await screen.findByRole("radio", { name: "Auto" })).toBeChecked();
    expect(screen.getByText("~2 KiB")).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: "Lean" }));
    expect(readDataModeSetting()).toBe("lean");
    expect(screen.getByRole("radio", { name: "Lean" })).toBeChecked();
  });

  it("offers Lean once to a home-screen install that cannot read the network", async () => {
    // iOS Safari reports no connection at all, so Auto can never resolve to
    // Lean there. Rather than guessing, the console says so once.
    standalone(true);
    const first = render(<App />);

    const offer = await screen.findByRole("status");
    expect(offer).toHaveTextContent("Auto stays on Full");
    fireEvent.click(screen.getByRole("button", { name: "Use Lean" }));
    expect(readDataModeSetting()).toBe("lean");
    first.unmount();

    // Offered once, and never again — including on the next visit.
    writeDataModeSetting("auto");
    render(<App />);
    expect(screen.queryByRole("button", { name: "Use Lean" })).toBeNull();
  });

  it("never offers Lean to a console running in an ordinary browser tab", () => {
    standalone(false);
    render(<App />);
    expect(screen.queryByRole("button", { name: "Use Lean" })).toBeNull();
  });

  it("waits for a shell that can actually show the offer", async () => {
    // It is offered ONCE per install, and the two pre-shell states return
    // before any toast is rendered -- so an offer made while the console was
    // still discovering agents was marked as offered, never seen, and never
    // made again.
    standalone(true);
    storeMock.loading = true;
    storeMock.bootstrap = null as unknown as (typeof storeMock)["bootstrap"];
    const first = render(<App />);
    expect(screen.queryByRole("button", { name: "Use Lean" })).toBeNull();
    // The visit ends there -- the operator put the phone down, the OS reclaimed
    // the PWA. Nothing was shown, so nothing may have been spent.
    first.unmount();

    storeMock.loading = false;
    storeMock.bootstrap = { console: { hostName: "console-host", displayName: "console-host", theme: "ocean" as const } };
    render(<App />);

    expect(await screen.findByRole("button", { name: "Use Lean" })).toBeVisible();
  });

  it("takes the offer down once the operator has answered it", async () => {
    // The offer is about Auto. Setting the mode anywhere -- the palette, the
    // sidebar footer, another tab -- answers it, and a notice still on screen
    // after that is telling the operator about a decision they have made.
    standalone(true);
    render(<App />);
    expect(await screen.findByRole("button", { name: "Use Lean" })).toBeVisible();

    await act(async () => { writeDataModeSetting("full"); });

    expect(screen.queryByRole("button", { name: "Use Lean" })).toBeNull();
  });
});

describe("App service worker update", () => {
  const visibility = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  afterEach(() => {
    resetServiceWorkerUpdates();
    resetComposerDraft();
    Reflect.deleteProperty(document, "visibilityState");
    storeMock.hasRunningThread = false;
  });

  /** Registers, then plays the worker's "a new build is staged" callback. */
  const stageUpdate = (): ReturnType<typeof vi.fn> => {
    const apply = vi.fn(async () => undefined);
    let needRefresh = (): void => undefined;
    registerServiceWorkerUpdates((options) => {
      needRefresh = options.onNeedRefresh ?? needRefresh;
      return apply;
    });
    needRefresh();
    return apply;
  };

  it("does not take the page from under a turn this tab is watching", () => {
    // ANY held conversation, not the listed ones: the sidebar shows one agent's
    // one bucket, and a turn running on another agent -- or past the listed
    // page -- is still one whose stream this reload would drop.
    storeMock.hasRunningThread = true;
    const apply = stageUpdate();
    render(<App />);

    visibility("visible");

    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("new version");
  });

  it("does not throw away composer content nothing puts back", () => {
    // Typed text is retained on the device and comes back after the reload, so
    // it must NOT hold a build back: a draft forgotten in one conversation would
    // otherwise pin this console to an old shell for as long as it sat there.
    // Staged attachments are the opposite — their bytes live in the assistant-ui
    // runtime alone, and a reload is the end of them.
    writeComposerDraft("agent", "thread", "unsent");
    noteComposerAttachments(true);
    const apply = stageUpdate();
    render(<App />);

    visibility("visible");
    expect(apply).not.toHaveBeenCalled();

    // The attachment is gone; the text stays, and no longer defers anything.
    noteComposerAttachments(false);
    visibility("hidden");
    visibility("visible");
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("takes the staged build the moment an idle console comes back", () => {
    const apply = stageUpdate();
    render(<App />);

    visibility("hidden");
    expect(apply).not.toHaveBeenCalled();

    visibility("visible");

    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("reloads on the operator's own word, whatever is running", () => {
    storeMock.hasRunningThread = true;
    writeComposerDraft("agent", "thread", "unsent");
    const apply = stageUpdate();
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));

    expect(apply).toHaveBeenCalledTimes(1);
  });

  /** A worker the fake registration below moves through its states. */
  class FakeWorker extends EventTarget {
    state: ServiceWorkerState = "installing";
    move(state: ServiceWorkerState): void {
      this.state = state;
      this.dispatchEvent(new Event("statechange"));
    }
  }

  /** The registration `registerSW` hands over, with `update()` observable. */
  const registerWorker = (): {
    readonly apply: ReturnType<typeof vi.fn>;
    readonly update: ReturnType<typeof vi.fn>;
    readonly stage: () => void;
  } => {
    const apply = vi.fn(async () => undefined);
    const update = vi.fn(async () => undefined);
    const registration = Object.assign(new EventTarget(), {
      active: Object.assign(new FakeWorker(), { state: "activated" as ServiceWorkerState }),
      installing: null as FakeWorker | null,
      waiting: null as FakeWorker | null,
      update,
    });
    registerServiceWorkerUpdates((options) => {
      options.onRegisteredSW?.("/sw.js", registration as unknown as ServiceWorkerRegistration);
      return apply;
    }, { reload: vi.fn() });
    const stage = (): void => {
      const worker = new FakeWorker();
      registration.installing = worker;
      registration.dispatchEvent(new Event("updatefound"));
      registration.installing = null;
      registration.waiting = worker;
      act(() => worker.move("installed"));
    };
    return { apply, update, stage };
  };

  const withBuild = (commit: string) => ({
    ...originalBootstrap,
    console: { ...originalBootstrap.console, build: { version: "1.0.0", commit } },
  });
  const originalBootstrap = storeMock.bootstrap;
  afterEach(() => {
    storeMock.bootstrap = originalBootstrap;
    storeMock.hasServerSnapshot = true;
    storeMock.connection = "live";
  });

  it("takes the build the operator just asked for at once when nothing would be lost", () => {
    const { apply, stage } = registerWorker();
    render(<App />);

    noteOwnConsoleUpdate();
    stage();

    // No trip to the background and back: the Updates screen replaced the
    // console from this page, and this page is the one still on the old build.
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(true);
  });

  it("defers the operator's own build behind a running turn, and does not take it when the turn ends", () => {
    storeMock.hasRunningThread = true;
    const { apply, stage } = registerWorker();
    const view = render(<App />);

    noteOwnConsoleUpdate();
    stage();
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("A new version of the console is ready.");

    // The end of a turn is the moment the operator starts READING it.
    storeMock.hasRunningThread = false;
    view.rerender(<App />);
    expect(apply).not.toHaveBeenCalled();

    // The ordinary quiet moment still takes it.
    visibility("hidden");
    visibility("visible");
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("does not take an ordinary staged build while the page stays in front", () => {
    const { apply, stage } = registerWorker();
    render(<App />);

    stage();

    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible();
  });

  it("looks for a new worker when a server answer names a different console build", () => {
    const { update } = registerWorker();
    storeMock.bootstrap = withBuild("a".repeat(40)) as typeof storeMock.bootstrap;
    const view = render(<App />);
    expect(update).not.toHaveBeenCalled();

    // The same build again is no reason to look.
    storeMock.bootstrap = withBuild("a".repeat(40)) as typeof storeMock.bootstrap;
    view.rerender(<App />);
    expect(update).not.toHaveBeenCalled();

    storeMock.bootstrap = withBuild("b".repeat(40)) as typeof storeMock.bootstrap;
    view.rerender(<App />);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("does not count the build of this device's copy from the last visit", () => {
    // A cold start draws the stored copy first; its build is old by definition.
    const { update } = registerWorker();
    storeMock.hasServerSnapshot = false;
    storeMock.bootstrap = withBuild("a".repeat(40)) as typeof storeMock.bootstrap;
    const view = render(<App />);

    storeMock.hasServerSnapshot = true;
    storeMock.bootstrap = withBuild("b".repeat(40)) as typeof storeMock.bootstrap;
    view.rerender(<App />);

    expect(update).not.toHaveBeenCalled();
  });

  it("looks for a new worker when the stream comes back after a drop", () => {
    // A console restart is, to an open page, only this.
    const { update } = registerWorker();
    storeMock.connection = "connecting";
    const view = render(<App />);
    storeMock.connection = "live";
    view.rerender(<App />);
    // The first connection is covered by the registration's own check.
    expect(update).not.toHaveBeenCalled();

    storeMock.connection = "reconnecting";
    view.rerender(<App />);
    storeMock.connection = "live";
    view.rerender(<App />);

    expect(update).toHaveBeenCalledTimes(1);
  });

  it("looks for a new worker when the page comes back to the foreground", () => {
    const { update } = registerWorker();
    render(<App />);

    visibility("hidden");
    expect(update).not.toHaveBeenCalled();
    visibility("visible");

    expect(update).toHaveBeenCalledTimes(1);
  });

  it("offers a plain reload when the console changed under a browser without a worker", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const reload = vi.fn();
    registerServiceWorkerUpdates(() => {
      throw new Error("Service workers are unavailable.");
    }, { reload });
    storeMock.bootstrap = withBuild("a".repeat(40)) as typeof storeMock.bootstrap;
    const view = render(<App />);
    expect(screen.queryByRole("button", { name: "Reload now" })).toBeNull();

    storeMock.bootstrap = withBuild("b".repeat(40)) as typeof storeMock.bootstrap;
    view.rerender(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));

    expect(reload).toHaveBeenCalledTimes(1);
    debug.mockRestore();
  });

  it("keeps the deferral armed after the notice is dismissed", () => {
    storeMock.hasRunningThread = true;
    const apply = stageUpdate();
    const view = render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss update notice" }));
    expect(screen.queryByRole("button", { name: "Reload now" })).toBeNull();

    storeMock.hasRunningThread = false;
    view.rerender(<App />);
    visibility("visible");
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
